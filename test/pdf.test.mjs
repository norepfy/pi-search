import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { extractionFiles } from "../src/extractions.mjs";
import { pageCache, readPage } from "../src/page.mjs";
import { pdfText } from "../src/pdf.mjs";

const url = "https://93.184.216.34/report";
const config = { read: ["http"], maxChars: 500, localPdf: true };

function serve(t, bytes, headers = {}) {
  return t.mock.method(https, "get", (_, options, cb) => {
    const response = Readable.from([Buffer.from(bytes)]);
    response.statusCode = 200;
    response.headers = { "content-type": "application/pdf; version=1.7", ...headers };
    cb(response);
    return new EventEmitter();
  });
}

// Exercise the real process boundary without requiring Poppler on the test host.
function parser(t, code) {
  const dir = mkdtempSync(join(tmpdir(), "pi-pdf-test-"));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.PATH = dir;
  if (code) writeFileSync(join(dir, "pdftotext"), "#!" + process.execPath + "\n" + code, { mode: 0o700 });
}

test("PDF excerpts and grep results identify the physical page even after blank pages", async (t) => {
  const page = "header\n" + "prior row\n".repeat(100) + "Revenue    101    202";
  const body = "Revenue    11    22\f\f" + page + "\fLast page\f";
  const cache = pageCache(async () => ({ pdf: body }));
  const files = extractionFiles();
  t.after(() => files.close());
  const read = (params) => readPage({ url, ...params }, config, null, cache, files);
  const hits = await read({ match: "revenue" });
  assert.match(hits, /\[PDF p\. 1\]\nRevenue 11 22\n\[PDF p\. 3\][^]*Revenue 101 202/);
  assert.doesNotMatch(hits, /header|Last page/);
  const path = hits.match(/Extracted text: (.+)$/)[1];
  assert.match(readFileSync(path, "utf8"), /\[PDF p\. 3\] Revenue    101    202/);
  const third = await read({ url: url + "#page=3", match: "Revenue" });
  assert.doesNotMatch(third, /11 22/);
  assert.ok(third.endsWith(path));
  assert.match(await read({ offset: 500 }), /\[PDF p\. 3\]\n[^]*offset=1000/);
  assert.match(await read({ url: url + "#page=2" }), /No match in extracted text/);
  assert.match(await read({ match: "not there" }), /No match in extracted text/);
});

test("the opt-in parser gets PDF bytes on stdin; concurrent queries share one direct read", {
  skip: process.platform === "win32",
}, async (t) => {
  parser(t, String.raw`
    const { readFileSync } = require("node:fs");
    if (process.argv.slice(2).join(" ") !== "-layout -enc UTF-8 - -") process.exit(1);
    if (readFileSync(0, "utf8") !== "%PDF-source") process.exit(2);
    process.stdout.write("Alpha\fBeta\f");
  `);
  const get = serve(t, "%PDF-source");
  const cache = pageCache();
  const read = (params, c = config) => readPage({ url, ...params }, c, null, cache);
  const [a, b] = await Promise.all([read({ match: "Alpha" }), read({ url: url + "#page=2" })]);
  assert.match(a, /\[PDF p\. 1\]\nAlpha/);
  assert.match(b, /\[PDF p\. 2\]\nBeta/);
  assert.match(await read({}), /Beta/);
  assert.equal(get.mock.callCount(), 1);
  assert.match(get.mock.calls[0].arguments[1].headers.accept, /application\/pdf/);
  await assert.rejects(read({}, { ...config, localPdf: false }), /Read failed/);
  assert.doesNotMatch(get.mock.calls[1].arguments[1].headers.accept, /application\/pdf/);
});

test("missing pdftotext and malformed documents respect the existing fallback scope", async (t) => {
  parser(t);
  serve(t, "%PDF-data");
  const remote = t.mock.method(globalThis, "fetch", async () => new Response("hosted"));
  const c = { ...config, read: ["http", "jina"] };
  await assert.rejects(readPage({ url, reader: "http" }, c), /pdftotext not found/);
  await assert.rejects(readPage({ url: url + "?private" }, c), /Read failed/);
  assert.equal(remote.mock.callCount(), 0);
  assert.match(await readPage({ url }, c), /\[jina\][^]*hosted/);
  assert.equal(remote.mock.callCount(), 1);
  await assert.rejects(pdfText(Buffer.from("<html>")), /Invalid PDF/);
});

test("image-only and oversized input do not become successful reads or cached files", {
  skip: process.platform === "win32",
}, async (t) => {
  parser(t, String.raw`process.stdout.write("\n\f\f");`);
  await assert.rejects(pdfText(Buffer.from("%PDF-scan")), /No extractable PDF text/);
  const get = serve(t, "%PDF-scan");
  const cache = pageCache();
  const files = { save: t.mock.fn() };
  for (let i = 0; i < 2; i++) await assert.rejects(readPage({ url }, config, null, cache, files), /Read failed/);
  assert.equal(get.mock.callCount(), 2);
  get.mock.restore();
  serve(t, "%PDF-" + "x".repeat(6000000));
  await assert.rejects(readPage({ url }, config, null, cache, files), /PDF exceeds 6 MB/);
  assert.equal(files.save.mock.callCount(), 0);
});

test("PDFs inherit no-store, cancellation and explicit hosted-reader restrictions", {
  skip: process.platform === "win32",
}, async (t) => {
  parser(t, 'process.stdout.write("evidence ".repeat(200));');
  const get = serve(t, "%PDF-data", { "cache-control": "no-store" });
  const files = { save: t.mock.fn() };
  const cache = pageCache();
  for (let i = 0; i < 2; i++) assert.match(await readPage({ url }, config, null, cache, files), /evidence/);
  assert.equal(files.save.mock.callCount(), 0);
  assert.equal(get.mock.callCount(), 2);
  t.mock.method(globalThis, "fetch", async () => new Response("remote"));
  const c = { ...config, read: ["http", "jina"] };
  assert.match(await readPage({ url, reader: "jina" }, c, null, cache), /remote/);
  assert.doesNotMatch(get.mock.calls[2].arguments[1].headers.accept, /application\/pdf/);
  const stop = new AbortController();
  const pending = pdfText(Buffer.from("%PDF-data"), stop.signal);
  stop.abort();
  await assert.rejects(pending, { name: "AbortError" });
});
