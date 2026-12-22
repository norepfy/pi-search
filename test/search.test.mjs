import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { search, lookup } from "../src/search.mjs";
import { load, save } from "../src/settings.mjs";
import { readPage } from "../src/page.mjs";

const config = { search: ["keenable", "exa-mcp", "parallel-mcp"], read: ["http"], width: 1, maxChars: 2000 };
const hit = (name) => ({ url: "https://example.org/" + name, title: name, snippet: "summary" });

test("scopes persist, including disabled-all; malformed settings cannot enable defaults", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-search-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settings.json");
  assert.deepEqual(load(path).search, ["keenable"]);
  save(path, { search: [], read: [] });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  await assert.rejects(search({ query: "a" }, load(path)), /enable search/);
  await assert.rejects(readPage({ url: "https://example.org" }, load(path)), /No applicable/);
  for (const raw of ['{"apiKeys":"secret"', '{"search":["unknown"]}', '{"width":0}']) {
    writeFileSync(path, raw);
    assert.throws(() => load(path), /^Error: Invalid pi-search.json/);
  }
});

test("parallel batches overlap across queries and sources; a failure preserves its sibling", async () => {
  const calls = [];
  const { promise, resolve } = Promise.withResolvers();
  const pending = search({ query: ["a", "b"] }, { ...config, width: 2 }, null, null, async (id, q) => {
    calls.push(id + q);
    await promise;
    if (id === "keenable") throw Error("SECRET");
    return [hit(q)];
  });
  assert.deepEqual(calls, ["keenablea", "exa-mcpa", "keenableb", "exa-mcpb"]);
  resolve();
  const text = await pending;
  assert.match(text, /org\/a/);
  assert.match(text, /org\/b/);
  assert.doesNotMatch(text, /SECRET/);
  assert.equal(calls.length, 4);
});

test("ordered retry on HTTP 429 and timeout, never calls a disabled provider", async () => {
  const calls = [];
  const result = await search({ query: "q" }, config, null, null, async (id) => {
    calls.push(id);
    if (id === "keenable") throw Error("HTTP 429");
    if (id === "exa-mcp") throw new DOMException("late", "TimeoutError");
    return [hit("ok")];
  });
  assert.deepEqual(calls, config.search);
  assert.match(result, /org\/ok/);
});

test("cancel stops fallback", async () => {
  const c = new AbortController();
  let calls = 0;
  await assert.rejects(
    search({ query: "x" }, config, null, c.signal, async () => {
      calls++;
      c.abort();
      throw Error();
    }),
    /abort/i,
  );
  assert.equal(calls, 1);
});

test("parallel merging deduplicates and respects total limit", async () => {
  const output = await search({ query: "q", limit: 3 }, { ...config, width: 2 }, null, null, async (id) => [
    hit("shared"),
    hit(id),
    hit("overflow"),
  ]);
  assert.equal(output.match(/org\/shared/g).length, 1);
  assert.match(output, /org\/exa-mcp/);
  assert.doesNotMatch(output, /overflow/);
});

test("anonymous providers never silently substitute credentials; MCP parses event streams", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.doesNotMatch(JSON.stringify(opts), /SECRET/);
    if (url.includes("keenable")) {
      assert.match(url, /search\/public$/);
      return Response.json({ results: [hit("public")] });
    }
    return new Response(
      "data: " +
        JSON.stringify({
          id: 1,
          result: { content: [{ text: "Title: Test\nURL: https://example.org/mcp\nText: text" }] },
        }) +
        "\n\n",
    );
  });
  for (const id of config.search) {
    const rows = await lookup(id, "q", 2, { apiKeys: { exa: "SECRET", keenable: "SECRET", parallel: "SECRET" } });
    assert.match(rows[0].url, /org\/(public|mcp)/);
  }
});

test("private targets never reach hosted readers", async (t) => {
  const mocked = t.mock.method(globalThis, "fetch", () => {
    throw Error();
  });
  for (const url of [
    "http://127.1",
    "http://[::1]",
    "http://169.254.169.254",
    "https://user:password@example.com",
    "file:///etc/passwd",
  ]) {
    await assert.rejects(
      readPage({ url }, { ...config, read: ["http", "jina", "keenable"] }),
      /Invalid or non-public/,
    );
  }
  assert.equal(mocked.mock.callCount(), 0);
});
