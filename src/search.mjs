import { sessionCache } from "./cache.mjs";
import { numericEdge } from "./boundary.mjs";
import { credentials, hasCredentialUrl, redactLinks } from "./credentials.mjs";

// Only return our own messages and known codes. Provider errors can contain credentials.
export class SourceError extends Error {}

export function failureReason(error, timer) {
  if (timer.aborted || error?.name === "TimeoutError") return "timeout";
  if (error instanceof SourceError) return error.message;
  if (error instanceof SyntaxError) return "invalid JSON";
  const code = error?.cause?.code ?? error?.code;
  if (["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT"].includes(code)) return code;
  if (code === "ERR_ENCODING_NOT_SUPPORTED" || code === "ERR_ENCODING_INVALID_ENCODED_DATA")
    return "invalid or unsupported text encoding";
  return "no usable response";
}

export const DEFAULT_SEARCH_CHARS = 6000;
export const anonymousSources = Object.freeze(["exa-mcp", "parallel-mcp", "keenable"]);

// Default catalog order informed by NEEDLE (https://keenableai.github.io/needle/#top, snapshot 2026-12-28).
// No live ranking dependency.
// Verified NEEDLE overall ranks: perplexity-fast 83%, Keenable 79%, exa-lite 77%,
// brave-llmcontext 76%, parallel-fast 73%, deepseek 67%.
// Local ordering (not ranked on NEEDLE): anonymous keyless endpoints (bench/providers.md),
// then OpenAI subscription / credits.
export const searches = {
  perplexity: "Perplexity Fast",
  "keenable-api": "Keenable API",
  "exa-lite": "Exa Lite",
  brave: "Brave LLM Context",
  parallel: "Parallel Fast",
  deepseek: "DeepSeek",
  "exa-mcp": "Exa MCP",
  "parallel-mcp": "Parallel MCP",
  keenable: "Keenable · anonymous",
  codex: "OpenAI · Codex subscription",
  openai: "OpenAI API · Credits",
};

export function providerOf(id) {
  return id === "codex" || id === "openai" ? "openai" : id.split("-")[0];
}

export async function request(url, signal, body, headers = {}, raw = false, policy) {
  const r = await fetch(url, {
    signal,
    redirect: "error",
    headers: {
      ...(body && { "content-type": "application/json" }),
      ...headers,
    },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
  if (policy && /no-store|private/i.test(r.headers.get("cache-control") ?? "")) policy.ttl = 0;
  if (!r.ok) {
    await r.body?.cancel();
    if (r.status === 404 && url === "https://api.openai.com/v1/responses") {
      throw new SourceError("HTTP 404: check openaiModel and project access");
    }
    const error = new SourceError("HTTP " + r.status);
    if (r.status === 429) {
      const retry = r.headers?.get("retry-after")?.trim();
      const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
      error.retryMs = Number.isFinite(ms) ? Math.max(0, ms) : 5000;
    }
    throw error;
  }
  let text = "",
    size = 0;
  const decoder = new TextDecoder();
  for await (const bytes of r.body) {
    if ((size += bytes.length) > 4000000) throw new SourceError("response exceeds 4 MB");
    text += decoder.decode(bytes, { stream: true });
  }
  text += decoder.decode();
  return raw ? text : JSON.parse(text);
}

function events(text) {
  return text
    .split(/\r?\n/)
    .filter((s) => s.startsWith("data:") && !s.includes("[DONE]"))
    .map((s) => JSON.parse(s.slice(5)));
}

export async function mcpContent(endpoint, name, args, signal, policy) {
  const data = await request(
    endpoint,
    signal,
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    { accept: "application/json, text/event-stream" },
    true,
    policy,
  );
  const result = (data.trim().startsWith("{") ? JSON.parse(data) : events(data).find((e) => e.id === 1))?.result;
  if (!result || result.isError) throw new SourceError("MCP tool returned no valid result");
  return result.content;
}

async function mcp(endpoint, name, args, signal) {
  const content = await mcpContent(endpoint, name, args, signal);
  return content.flatMap(({ text = "" }) => {
    if (text.trim().startsWith("{")) return JSON.parse(text).results ?? [];
    return text.split(/(?=^Title: )/m).map((block) => ({
      url: block.match(/^URL: (.+)/m)?.[1]?.trim(),
      title: block.match(/^Title: (.+)/m)?.[1],
      snippet: block.split(/\n(?:Text|Highlights):\s*/)[1],
    }));
  });
}

// This is a local presence check, never a network probe or an OAuth refresh.
export function credential(id, config, stored, env = process.env) {
  if (anonymousSources.includes(id)) return { label: "Key free" };
  if (id === "codex") {
    return { label: stored?.("openai-codex")?.type === "oauth" ? "Signed in via Pi" : "Not signed in" };
  }
  const provider = id.split("-")[0];
  const valid = (key) => typeof key === "string" && key.trim() && !key.startsWith("$");
  const fromEnv = env[provider.toUpperCase() + "_API_KEY"];
  if (valid(fromEnv)) return { label: "Key set in env", key: fromEnv.trim() };
  const explicit = config.apiKeys?.[provider];
  if (valid(explicit)) return { label: "Key set in JSON", key: explicit.trim() };
  if (provider === "openai" || provider === "deepseek") {
    const pi = stored?.(provider);
    if (pi?.type === "api_key" && valid(pi.key) && !pi.key.trim().startsWith("!")) {
      return { label: "Key set in Pi", key: pi.key.trim() };
    }
    if (provider === "deepseek") return { label: "Pi · checked on use", resolveViaPi: provider };
  }
  return { label: "Key missing" };
}

// Only use Pi's Codex subscription. Never substitute an OpenAI API key.
async function codex(query, ctx, signal) {
  const token = await ctx.modelRegistry.getApiKeyForProvider("openai-codex");
  if (!token?.includes(".")) throw new SourceError("Missing subscription");
  const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  const account = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
  if (!account) throw new SourceError("Missing subscription");
  const stream = await request(
    "https://chatgpt.com/backend-api/codex/responses",
    signal,
    {
      model: ctx.model?.provider === "openai-codex" ? ctx.model.id : "gpt-5.4",
      store: false,
      stream: true,
      instructions: "Search the web. Return a brief summary with citations.",
      input: [{ role: "user", content: [{ type: "input_text", text: query }] }],
      tools: [{ type: "web_search" }],
      tool_choice: "required",
      include: ["web_search_call.action.sources"],
    },
    { authorization: "Bearer " + token, "chatgpt-account-id": account, accept: "text/event-stream" },
    true,
  );
  const frames = events(stream);
  const completed = frames.find((e) => e.type === "response.completed");
  if (!completed) throw new SourceError("Incomplete Codex stream");
  // Codex may send the cited message only in output_item.done, leaving final output empty.
  const final = completed.response?.output ?? [];
  const output = final.some((item) => item.type === "message")
    ? final
    : frames.filter((e) => e.type === "response.output_item.done").map((e) => e.item);
  return citations(output);
}

function citations(output) {
  return output
    .flatMap((i) => i.content ?? [])
    .flatMap((part) =>
      (part.annotations ?? [])
        .filter((a) => a.type === "url_citation")
        .map((a) => ({ ...a, snippet: part.text.slice(Math.max(0, a.start_index - 250), a.start_index) })),
    );
}

export async function lookup(id, query, n, config, ctx, signal) {
  const key = async () => {
    const { key, resolveViaPi } = credential(id, config, ctx?.stored);
    const value = resolveViaPi ? await ctx?.modelRegistry?.getApiKeyForProvider(resolveViaPi) : key;
    if (!value) throw new SourceError("Missing key");
    return value;
  };
  const bearer = async () => ({ authorization: "Bearer " + (await key()) });
  const xkey = async () => ({ "x-api-key": await key() });
  switch (id) {
    case "exa-mcp":
      return mcp("https://mcp.exa.ai/mcp", "web_search_exa", { query, numResults: n }, signal);
    case "parallel-mcp":
      return mcp(
        "https://search.parallel.ai/mcp",
        "web_search",
        { objective: query, search_queries: [query] },
        signal,
      );
    case "codex":
      return codex(query, ctx, signal);
    case "openai": {
      const response = await request(
        "https://api.openai.com/v1/responses",
        signal,
        {
          model: config.openaiModel ?? "gpt-5-mini",
          store: false,
          reasoning: { effort: "low" },
          instructions: "Search once and answer briefly with inline citations.",
          input: query,
          tools: [{ type: "web_search", search_context_size: "low" }],
          tool_choice: "required",
          max_tool_calls: 1,
          max_output_tokens: 700,
          include: ["web_search_call.action.sources"],
        },
        await bearer(),
      );
      const calls = response.output.filter(
        (item) => item.type === "web_search_call" && item.status === "completed",
      );
      if (!calls.length) throw new SourceError("No web search in response");
      const cited = citations(response.output);
      return cited.length ? cited : calls.flatMap((call) => call.action?.sources ?? []);
    }
    case "brave": {
      const data = await request(
        "https://api.search.brave.com/res/v1/llm/context",
        signal,
        { q: query, count: n },
        { "x-subscription-token": await key() },
      );
      return data.grounding?.generic;
    }
    case "keenable":
    case "keenable-api":
      return (
        await request(
          "https://api.keenable.ai/v1/search" + (id === "keenable" ? "/public" : ""),
          signal,
          { query, max_results: n, snippet_max_length: 1800 },
          { "X-Keenable-Title": "pi-search", ...(id === "keenable" ? {} : await xkey()) },
        )
      ).results;
    case "exa-lite":
      return (
        await request(
          "https://api.exa.ai/search",
          signal,
          { query, type: "lite", numResults: n, contents: { highlights: { maxCharacters: 600 } } },
          await xkey(),
        )
      ).results;
    case "parallel":
      return (
        await request(
          "https://api.parallel.ai/v1/search",
          signal,
          { objective: query, search_queries: [query], mode: "fast", max_results: n },
          await xkey(),
        )
      ).results;
    case "perplexity":
      return (
        await request(
          "https://api.perplexity.ai/search",
          signal,
          { query, max_results: n, search_type: "fast" },
          await bearer(),
        )
      ).results;
    case "deepseek":
      return (
        await request("https://api.deepseek.com/v1/tools/search", signal, { query, count: n }, await bearer())
      ).results;
  }
}

const clean = (s, n) => clip(String(s ?? "").replace(/\s+/g, " ").trim(), n);
// Keep short excerpts intact. Under pressure, rank passages by query overlap
// in both the line and its heading; a heading never filters out other sections.
function excerpt(raw, query, limit) {
  const text = raw.replace(/\[([^\]\n]{1,140})\]\(https?:\/\/[^\s)]+\)/g, "$1")
    .replace(/^[ \t]*\|[-: |]+\|[ \t]*$/gm, "")
    .replace(/^`{3,}[\w-]*[ \t]*$/gm, "");
  const words = (s) => s.toLowerCase().match(/[\p{L}\p{M}\p{N}_]+(?:[.-][\p{L}\p{M}\p{N}_]+)*/gu) ?? [];
  const terms = [...new Set(words(query.replace(/\bsite:\S+/gi, "")))].filter(t => t.length >= 3);
  let headingScore = 0;
  const ranked = text.split(/\n+|(?<=[.!?。！？])\s+/u).flatMap((raw) => {
    const heading = /^#{1,6}[ \t]+/.test(raw);
    const line = raw.replace(/^#{1,6}[ \t]+/, "").trim().replace(/^\||\|$/g, "").trim();
    if (!line) return [];
    const lower = line.toLowerCase();
    const tokens = new Set(words(line));
    const hits = terms.reduce((n, t) => n + (tokens.has(t) ? 1 : lower.includes(t) ? 0.25 : 0), 0);
    if (heading) headingScore = hits;
    return [{ line, score: hits + headingScore }];
  }).map((row, i) => ({ ...row, i }));
  const plain = clean(ranked.map(({ line }) => line).join(" "), 4096);
  if (plain.length <= limit) return plain;
  const lines = ranked.map(({ line }) => line);
  ranked.sort((a, b) => b.score - a.score || a.line.length - b.line.length);
  if (!ranked[0]?.score || lines.length === 1) return clip(plain, limit);
  const chosen = new Set();
  let left = limit;
  for (const { line, i } of ranked) {
    if (line.length > left && chosen.size) continue;
    chosen.add(i);
    left -= line.length + 3;
    if (left <= 0) break;
  }
  let previous = -1,
    result = "";
  for (const i of [...chosen].sort((a, b) => a - b)) {
    result += (i > previous + 1 ? " … " : result ? " " : "") + lines[i];
    previous = i;
  }
  return clip(result.trim() + (previous < lines.length - 1 ? "…" : ""), limit);
}

function hits(rows, n) {
  return rows
    .filter((r) => {
      if (!/^https?:\/\/\S+$/i.test(r?.url) || !URL.canParse(r.url)) return false;
      const u = new URL(r.url);
      return !u.username && !u.password && !credentials(u).size;
    })
    .slice(0, n)
    .map((r) => ({
      url: r.url,
      title: clean(redactLinks(String(r.title ?? "")), 130),
      snippet: clip(redactLinks(String(
        r.snippet ||
          r.highlights ||
          r.excerpts ||
          r.snippets ||
          r.description ||
          r.summary ||
          r.content ||
          r.text ||
          "",
      )), 4096),
    }));
}

// Keyed lookups never share results or rate limits across credentials.
export function searchCache(now = Date.now) {
  const cached = sessionCache(16, now);
  const paused = new Map();
  return (id, query, n, signal, load) => {
    if (!anonymousSources.includes(id)) return load(signal);
    return cached(JSON.stringify([id, query, n]), signal, async (s) => {
      if (paused.get(id) > now()) throw new SourceError("HTTP 429");
      try {
        const value = await load(s);
        const reuse = value.length && value.every((r) => r.url.length <= 2048);
        return { value, ttl: reuse ? 30000 : 0 };
      } catch (e) {
        if (e.retryMs > 0 && !s.aborted)
          paused.set(id, Math.max(paused.get(id) ?? 0, now() + Math.min(60000, e.retryMs)));
        throw e;
      }
    });
  };
}

// Preserve priority. Sequential mode follows active order strictly one entry at a time.
// Parallel mode selects the first enabled entry per distinct provider in active order;
// same-provider enabled entries stay in that provider's slot as failure-only backups.
// In auto mode, only adjacent anonymous sources may overlap.
function sourceBatches({ search, width }, sources) {
  const effective = width === "auto" ? sources : width;
  if (![2, 3].includes(effective)) return search.map((id) => [[id]]);

  const groupDistinct = (ids) => {
    const slots = [...Map.groupBy(ids, providerOf).values()];
    const batches = [];
    for (let i = 0; i < slots.length; i += effective) batches.push(slots.slice(i, i + effective));
    return batches;
  };

  if (width !== "auto") return groupDistinct(search);

  const batches = [];
  let anon = [];
  const flush = () => {
    if (anon.length) batches.push(...groupDistinct(anon));
    anon = [];
  };
  for (const id of search) {
    if (anonymousSources.includes(id)) anon.push(id);
    else {
      flush();
      batches.push([[id]]);
    }
  }
  flush();
  return batches;
}

function formatHits(rows, query, budget) {
  // Reserve whole citations in rank order before spending anything on evidence.
  const selected = [];
  for (const row of rows) {
    const label = `[${row.id}] `;
    const cost = label.length + 1 + row.url.length + (selected.length ? 1 : 0);
    if (cost > budget) continue;
    budget -= cost;
    selected.push({ row, label });
  }
  if (!selected.length)
    return rows.find((r) => r.url.length <= budget)?.url ?? "No complete URL fits this query's maxChars budget.";

  const excerpts = new Set();
  const lines = selected.map(({ row, label }) => {
    const title = budget ? clip(row.title, budget) : "";
    budget -= title.length;
    return label + title + "\n" + row.url;
  });
  for (const [i, { row }] of selected.entries()) {
    if (budget <= 1) break;
    const snippet = excerpt(row.snippet, query, i ? 230 : 560);
    if (!snippet || excerpts.has(snippet) || snippet === row.title) continue;
    excerpts.add(snippet);
    const extra = "\n" + clip(snippet, budget - 1);
    lines[i] += extra;
    budget -= extra.length;
  }
  return lines.join("\n");
}

export async function search(params, config, ctx, signal, run = lookup) {
  const queries = [
    ...new Set(
      [params.query]
        .flat()
        .map((q) => q.trim())
        .filter(Boolean),
    ),
  ];
  if (!queries.length || queries.length > 4 || !config.search.length)
    throw Error("Provide 1–4 queries and enable search in /setup-search.");
  if (queries.some(hasCredentialUrl)) throw Error("Do not send credential URLs to search. Use read_page locally.");
  const n = params.limit ?? (queries.length > 1 ? 5 : 3);
  // Reserve enough of the output budget for each query, even if the first is verbose.
  const budget = Math.floor(((config.maxChars ?? DEFAULT_SEARCH_CHARS) + 1) / queries.length);
  const batches = sourceBatches(config, params.sources);
  const sections = await Promise.all(
    queries.map(async (q, i) => {
      const heading = queries.length > 1 ? "#" + (i + 1) + "\n" : "";
      const available = budget - 1 - heading.length;
      const failures = [];
      for (const batch of batches) {
        signal?.throwIfAborted();
        const groups = await Promise.all(
          batch.map(async (slot) => {
            for (const id of slot) {
              signal?.throwIfAborted();
              const timeout = AbortSignal.timeout(id === "codex" || id === "openai" ? 60000 : 10000);
              try {
                const caller = signal ? AbortSignal.any([signal, timeout]) : timeout;
                const fetchHits = async (s) => hits(await run(id, q, n, config, ctx, s), n);
                const rows = await (ctx?.queries ? ctx.queries(id, q, n, caller, fetchHits) : fetchHits(caller));
                if (rows.length) return rows.map((r) => ({ ...r, id }));
                failures.push(id + ": empty");
              } catch (e) {
                signal?.throwIfAborted();
                failures.push(id + ": " + failureReason(e, timeout));
              }
            }
            return [];
          }),
        );
        const seen = new Set(),
          rows = [];
        for (let j = 0; j < n && rows.length < n; j++)
          for (const group of groups) {
            if (rows.length >= n) break;
            const r = group.find((hit) => !seen.has(hit.url));
            if (!r) continue;
            seen.add(r.url);
            rows.push(r);
          }
        if (rows.length) return heading + formatHits(rows, q, available);
      }
      return heading + clip(failures.join("; "), available);
    }),
  );
  return sections.join("\n");
}

export function clip(text, n) {
  return text.length <= n ? text : text.slice(0, numericEdge(text, n - 1)) + "…";
}
