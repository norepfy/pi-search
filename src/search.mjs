import { sessionCache } from "./cache.mjs";

export const anonymousSources = Object.freeze(["keenable", "exa-mcp", "parallel-mcp"]);

export const searches = {
  keenable: "Keenable · anonymous",
  "exa-mcp": "Exa MCP",
  "parallel-mcp": "Parallel MCP",
  "keenable-api": "Keenable API",
  "exa-lite": "Exa Lite",
  perplexity: "Perplexity Fast",
  parallel: "Parallel Fast",
  brave: "Brave LLM Context",
  deepseek: "DeepSeek",
  codex: "OpenAI · Codex subscription",
  openai: "OpenAI API · Credits",
};

export async function request(url, signal, body, headers = {}, raw = false) {
  const r = await fetch(url, {
    signal,
    redirect: "error",
    headers: {
      ...(body && { "content-type": "application/json" }),
      ...headers,
    },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
  if (!r.ok) {
    await r.body?.cancel();
    if (r.status === 404 && url === "https://api.openai.com/v1/responses") {
      throw Error("HTTP 404: check openaiModel and project access");
    }
    const error = Error("HTTP " + r.status);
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
    if ((size += bytes.length) > 4000000) throw Error("Too large");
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

export async function mcpContent(endpoint, name, args, signal) {
  const data = await request(
    endpoint,
    signal,
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    { accept: "application/json, text/event-stream" },
    true,
  );
  const result = (data.trim().startsWith("{") ? JSON.parse(data) : events(data).find((e) => e.id === 1))?.result;
  if (!result || result.isError) throw Error("MCP failure");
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
export function credential(id, config, stored = () => undefined, env = process.env) {
  if (anonymousSources.includes(id)) return { label: "Key free" };
  if (id === "codex") {
    return { label: stored("openai-codex")?.type === "oauth" ? "Signed in via Pi" : "Not signed in" };
  }
  const provider = id.split("-")[0];
  const valid = (key) => typeof key === "string" && key.trim() && !key.startsWith("$");
  const explicit = config.apiKeys?.[provider];
  if (valid(explicit)) return { label: "Key set in JSON", key: explicit.trim() };
  const fromEnv = env[provider.toUpperCase() + "_API_KEY"];
  if (valid(fromEnv)) return { label: "Key set in env", key: fromEnv.trim() };
  if (provider === "openai" || provider === "deepseek") {
    const pi = stored(provider);
    if (pi?.type === "api_key" && valid(pi.key) && !pi.key.startsWith("!")) {
      return { label: "Key set in Pi", key: pi.key.trim() };
    }
  }
  return { label: "Key missing" };
}

// Only use Pi's Codex subscription. Never substitute an OpenAI API key.
async function codex(query, ctx, signal) {
  const token = await ctx.modelRegistry.getApiKeyForProvider("openai-codex");
  if (!token?.includes(".")) throw Error("Missing subscription");
  const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  const account = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
  if (!account) throw Error("Missing subscription");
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
  if (!completed) throw Error("Incomplete Codex stream");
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
    const value =
      credential(id, config, ctx?.stored).key ??
      (id === "deepseek" ? await ctx?.modelRegistry?.getApiKeyForProvider("deepseek") : undefined);
    if (!value) throw Error("Missing key");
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
      if (!calls.length) throw Error("Missing web search");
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

const clean = (s, n) =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, n);

// Overlapping Han pairs match continuous prose and unfamiliar names. Split
// them out first so adjacent API names and version numbers remain intact.
function queryTerms(query) {
  const q = query.replace(/\bsite:\S+/gi, "").toLowerCase();
  const words = new Set();
  for (const pair of q.matchAll(/(?=(\p{Script=Han}{2}))/gu)) words.add(pair[1]);
  const rest = q.replace(/\p{Script=Han}+/gu, " ");
  for (const word of rest.match(/[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu) ?? [])
    if (word.length >= 3 || (word.length === 2 && /\d/.test(word))) words.add(word);
  const terms = [...words];
  return { terms, symbols: terms.filter((t) => /[._-]/.test(t)) };
}

// A search hit often starts in the previous API's changelog. Prefer the
// matching section and keep the source order of selected evidence.
function excerpt(raw, { terms, symbols }, limit) {
  let text = raw.replace(/\[([^\]\n]{1,140})\]\(https?:\/\/[^\s)]+\)/g, "$1");
  text = text.replace(/^\s*\|[-: |]+\|\s*$/gm, "");
  const sections = text.split(/(?=^#{1,6}\s)/m);
  const focused = sections.find(
    (s) => s.startsWith("#") && symbols.some((t) => s.split("\n", 1)[0].toLowerCase().includes(t)),
  );
  if (focused) text = focused;
  text = text.replace(/^#{1,6}[ \t]+/gm, "").replace(/^\||\|$/gm, "");
  const plain = clean(text, 4096);
  if ((plain.match(/\p{Script=Han}/gu)?.length ?? 0) > plain.length / 3) limit = Math.ceil(limit / 2);
  if (plain.length <= limit) return plain;
  // Keep a short paragraph intact: a qualifier, date or exception in its
  // second sentence may refer only to the subject in the first.
  const lines = text
    .replace(/^`{3,}[\w-]*[ \t]*$/gm, "")
    .split(/\n+|(?<=[。！？])\s*(?=\*\*)/)
    .flatMap((line) =>
      line.length <= limit / 2 && /[。！？]/u.test(line) ? [line] : line.split(/(?<=[。！？])\s*|(?<=[.!?])\s+/u),
    )
    .map((s) => s.trim())
    .filter(Boolean);
  let header;
  const ranked = lines
    .map((line, i) => {
      const lower = line.toLowerCase();
      const score = terms.reduce((n, t) => n + (lower.includes(t) ? (symbols.includes(t) ? 6 : 1) : 0), 0);
      // Keep numeric rows ahead of surrounding navigation and prose.
      if (!line.includes("|")) header = undefined;
      else header ??= i;
      const row = header !== undefined && /\d/.test(line);
      return { i, header, score: score && row ? score + 2 : score };
    })
    .sort((a, b) => b.score - a.score);
  if (!ranked[0]?.score || lines.length === 1) return clip(plain, Math.min(limit, 330));
  const chosen = new Set();
  let left = limit;
  for (const { header, i } of ranked) {
    if (chosen.has(i)) continue;
    const needsHeader = header !== undefined && header !== i && !chosen.has(header);
    const cost = lines[i].length + (needsHeader ? lines[header].length + 3 : 0);
    if (cost > left && chosen.size) continue;
    if (needsHeader) chosen.add(header);
    chosen.add(i);
    left -= cost + 3;
    if (left <= 0) break;
  }
  let previous = -1,
    result = "";
  for (const i of [...chosen].sort((a, b) => a - b)) {
    const separator = lines[i].includes("|") ? " ; " : " ";
    result += (i > previous + 1 ? " … " : result ? separator : "") + lines[i];
    previous = i;
  }
  return clip(result.trim() + (previous < lines.length - 1 ? "…" : ""), limit);
}

function hits(rows, n) {
  return rows
    .filter((r) => {
      if (!/^https?:\/\/\S+$/i.test(r?.url) || !URL.canParse(r.url)) return false;
      const u = new URL(r.url);
      return !u.username && !u.password;
    })
    .slice(0, n)
    .map((r) => ({
      url: r.url,
      title: clean(r.title, 130),
      snippet: String(
        r.snippet ||
          r.highlights ||
          r.excerpts ||
          r.snippets ||
          r.description ||
          r.summary ||
          r.content ||
          r.text ||
          "",
      ).slice(0, 4096),
    }));
}

// Keyed lookups never share results or rate limits across credentials.
export function searchCache(now = Date.now) {
  const cached = sessionCache(16, now);
  const paused = new Map();
  return (id, query, n, signal, load) => {
    if (!anonymousSources.includes(id)) return load(signal);
    return cached(JSON.stringify([id, query, n]), signal, async (s) => {
      if (paused.get(id) > now()) throw Error("HTTP 429");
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

// Preserve priority. In auto mode only adjacent anonymous sources may overlap.
function sourceBatches({ search, width }, sources) {
  const batches = [];
  const requested = [2, 3].includes(sources) ? sources : 1;
  for (const id of search) {
    const last = batches.at(-1);
    if (
      last &&
      last.length < (width === "auto" ? requested : width) &&
      (width !== "auto" || (anonymousSources.includes(id) && anonymousSources.includes(last[0])))
    )
      last.push(id);
    else batches.push([id]);
  }
  return batches;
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
    throw Error("Provide 1–4 queries and enable search in /scoped-search.");
  const n = params.limit ?? (queries.length > 1 ? 5 : 3);
  // Reserve enough of the output budget for each query, even if the first is verbose.
  const budget = Math.floor((config.maxChars + 1) / queries.length);
  const batches = sourceBatches(config, params.sources);
  const sections = await Promise.all(
    queries.map(async (q) => {
      const failures = [];
      for (const batch of batches) {
        signal?.throwIfAborted();
        const groups = await Promise.all(
          batch.map(async (id) => {
            const timeout = AbortSignal.timeout(id === "codex" || id === "openai" ? 60000 : 10000);
            try {
              const caller = signal ? AbortSignal.any([signal, timeout]) : timeout;
              const fetchHits = async (s) => hits(await run(id, q, n, config, ctx, s), n);
              const rows = await (ctx?.queries ? ctx.queries(id, q, n, caller, fetchHits) : fetchHits(caller));
              if (rows.length) return rows.map((r) => ({ ...r, id }));
              failures.push(id + ": empty");
            } catch (e) {
              signal?.throwIfAborted();
              const reason =
                /^(HTTP \d{3}|HTTP 404: check openaiModel and project access|Missing key|Missing subscription)$/.test(
                  e.message,
                )
                  ? e.message
                  : timeout.aborted
                    ? "timeout"
                    : "failed";
              failures.push(id + ": " + reason);
            }
            return [];
          }),
        );
        const terms = queryTerms(q);
        const excerpts = new Set();
        const seen = new Set(),
          lines = [];
        for (let j = 0; j < n && lines.length < n; j++)
          for (const group of groups) {
            if (lines.length >= n) break;
            const r = group.find((hit) => !seen.has(hit.url));
            if (!r) continue;
            seen.add(r.url);
            const snippet = excerpt(r.snippet, terms, lines.length ? 230 : 560);
            const repeat = excerpts.has(snippet) || snippet === r.title;
            excerpts.add(snippet);
            lines.push(`[${r.id}] ${r.title}\n${r.url}` + (snippet && !repeat ? "\n" + snippet : ""));
          }
        if (lines.length) return lines.join("\n");
      }
      return failures.join("; ");
    }),
  );
  return sections
    .map((s, i) => clip((sections.length > 1 ? "#" + (i + 1) + "\n" : "") + s, budget - 1))
    .join("\n");
}

export function clip(text, n) {
  return text.length <= n ? text : text.slice(0, n - 1) + "…";
}
