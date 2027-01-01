import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import ipaddr from "ipaddr.js";
import { sessionCache } from "./cache.mjs";
import { credentials, redact, redactLinks } from "./credentials.mjs";
import { record } from "./record.mjs";
import { numericEdge, pageWindow } from "./boundary.mjs";
import { PdfFailure, pdfText, pdfView } from "./pdf.mjs";
import { clip, failureReason, mcpContent, request, SourceError } from "./search.mjs";

export const MAX_MATCH = 16;
const decompress = promisify(gunzip);
const mobileAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

// Bind reuse to the address checked for this hop, not just its host.
// Node's agent already unrefs idle sockets; bound them across hosts too.
function pinned(Agent) {
  return new class extends Agent {
    getName(options) {
      return super.getName(options) + ":" + options.checkedAddress;
    }
  }({ keepAlive: true, maxTotalSockets: 32, timeout: 5000 });
}
const httpAgent = pinned(http.Agent);
const httpsAgent = pinned(https.Agent);

export const readers = {
  http: "HTTP · Direct",
  "exa-mcp": "Exa MCP · sends URL",
  jina: "Jina Reader · sends URL",
  keenable: "Keenable Fetch · sends URL",
  gh: "GitHub · gh",
};

// Local credential lookup only. No network validation or token in the parent process.
export function githubStatus() {
  return new Promise((resolve) => {
    const child = spawn("gh", ["auth", "token", "--hostname", "github.com"], {
      stdio: "ignore",
      timeout: 2000,
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    });
    child.once("error", (err) => resolve(err.code === "ENOENT" ? "Not installed" : "Unavailable"));
    child.once("close", (code) =>
      resolve(code === 0 ? "Signed in" : code === null ? "Unavailable" : "Not signed in"),
    );
  });
}

class Blocked extends Error {}
class Denied extends Error {}
class Unresolved extends Error {}
class Missing extends Error {}
async function check(url) {
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) throw new Blocked();
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await lookup(host, { all: true }).catch((error) => {
    if (error.code === "ENOTFOUND") throw new Unresolved();
    throw error;
  });
  if (!addresses.length || addresses.some(({ address }) => ipaddr.process(address).range() !== "unicast"))
    throw new Blocked();
  return addresses[0];
}

function sensitive(url) {
  return Boolean(url.search || /(^|\.)(github\.com|githubusercontent\.com)\.?$/i.test(url.hostname));
}

// Only direct public HTTP reads; never share across sessions or cache failures.
export function pageCache(fetchPage = direct, now = Date.now) {
  const pages = sessionCache(8, now);
  return async (url, caller, output) => {
    // Fragments aren't sent over HTTP. A private read must not join an
    // ordinary request for the same fragmentless URL or lose its redactions.
    if (output?.secrets?.size) return fetchPage(url, caller, 0, output);
    const { checkOnly, mobile } = output ?? {};
    const key = (checkOnly ? "check:" : mobile ? "mobile:" : "") + url.href;
    const result = await pages(key, caller, async (signal) => {
      const policy = { ttl: sensitive(url) ? 0 : 60000, checkOnly, mobile, secrets: credentials(url) };
      let text;
      try {
        text = await fetchPage(url, signal, 0, policy);
      } catch (error) {
        // Even an unsupported response (e.g. binary) can prohibit storage.
        return { value: { error, policy }, ttl: 0 };
      }
      const body = text?.html ?? text?.pdf ?? text;
      const reusable = policy.ttl && body?.length <= 500000 && /\S/.test(body);
      // Only this cached response owns its last selection. Do not retain a DOM.
      const value = reusable && text.html ? { ...text, last: null } : text;
      return { value: { page: value, policy }, ttl: reusable ? policy.ttl : 0 };
    });
    if (output) Object.assign(output, { ttl: result.policy.ttl, secrets: result.policy.secrets });
    if (result.error) throw result.error;
    return result.page;
  };
}

function charset(type) {
  return type?.match(/(?:^|;)\s*charset\s*=\s*["']?\s*([^"'\s;]+)/i)?.[1];
}

async function metaTags(html) {
  const { DomUtils, parseDocument } = await import("htmlparser2");
  return DomUtils.getElementsByTagName("meta", parseDocument(html));
}

async function pageEncoding(bytes, type, html) {
  const bom = bytes.toString("hex", 0, 3);
  if (bom === "efbbbf") return "utf-8";
  if (bom.startsWith("fffe")) return "utf-16le";
  if (bom.startsWith("feff")) return "utf-16be";
  const header = charset(type);
  if (header || !html) return header;

  // HTML encoding declarations belong in the first 1024 bytes. Parse tags,
  // not charset-like strings inside comments, scripts or unrelated metadata.
  for (const { attribs } of await metaTags(bytes.toString("latin1", 0, 1024))) {
    if (attribs.charset) return attribs.charset;
    if (attribs["http-equiv"]?.toLowerCase() === "content-type") {
      const encoding = charset(attribs.content);
      if (encoding) return encoding;
    }
  }
}

async function metaRefresh(html, base) {
  if (html.length > 4096 || !/\brefresh\b/i.test(html)) return null;
  for (const { attribs } of await metaTags(html)) {
    if (attribs["http-equiv"]?.toLowerCase() !== "refresh") continue;
    const match = attribs.content?.trim().match(/^0(?:\.0+)?\s*;\s*url\s*=\s*(["']?)(.+?)\1$/i);
    if (!match) continue;
    try {
      const target = new URL(match[2], base);
      target.hash = "";
      if (["http:", "https:"].includes(target.protocol) && target.href !== base.href) return target;
    } catch {}
  }
  return null;
}

// Pin the socket to a validated address, including after every redirect.
async function direct(url, signal, depth = 0, policy = {}) {
  if (sensitive(url)) policy.ttl = 0;
  if (depth) for (const secret of credentials(url)) policy.secrets.add(secret);
  if (policy.secrets.size) policy.ttl = 0;
  if (policy.secrets.size && url.protocol !== "https:") throw new Blocked();
  const ip = await check(url);
  signal.throwIfAborted();
  const response = await new Promise((resolve, reject) => {
    (url.protocol === "https:" ? https : http)
      .get(
        url,
        {
          agent: url.protocol === "https:" ? httpsAgent : httpAgent,
          checkedAddress: ip.address,
          signal,
          family: ip.family,
          lookup: (_, opts, cb) => cb(null, ip.address, ip.family),
          headers: {
            "user-agent": policy.mobile ? mobileAgent : "pi-search/0.1",
            accept: "text/html,text/plain,text/markdown,application/pdf",
            "accept-encoding": "gzip",
          },
        },
        resolve,
      )
      .on("error", reject);
  });
  const cc = response.headers["cache-control"] ?? "";
  if (/no-store|no-cache|private/i.test(cc)) policy.ttl = 0;
  const age = cc.match(/max-age=(\d+)/i);
  if (age) policy.ttl = Math.min(policy.ttl, Number(age[1]) * 1000);
  const type = response.headers["content-type"] ?? "";
  const status = response.statusCode;
  if (status === 404 || status === 410) {
    response.destroy();
    throw new Missing("HTTP " + status);
  }
  if (status === 401 || status === 403) {
    response.destroy();
    throw new Denied();
  }
  if (status >= 300 && status < 400 && response.headers.location) {
    response.destroy();
    if (depth >= 4) throw new SourceError("too many redirects");
    return direct(new URL(response.headers.location, url), signal, depth + 1, policy);
  }
  if (policy.checkOnly) {
    response.destroy();
    return "";
  }
  const pdf = /^application\/pdf(?:\s*;|$)/i.test(type);
  if (status !== 200 || (!pdf && !/^text\/|^application\/(?:json|xhtml\+xml)/i.test(type))) {
    response.destroy();
    throw new SourceError(status === 200 ? "unsupported content type" : "HTTP " + status);
  }
  const coding = response.headers["content-encoding"]?.trim().toLowerCase();
  if (coding && coding !== "identity" && coding !== "gzip") {
    response.destroy();
    throw new SourceError("unsupported HTTP content encoding");
  }
  const maxBytes = pdf ? 6000000 : 3000000;
  const tooLarge = pdf ? "PDF exceeds 6 MB" : "page exceeds 3 MB";
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    if ((size += chunk.length) > maxBytes) throw new SourceError(tooLarge);
    chunks.push(chunk);
  }
  let bytes = Buffer.concat(chunks);
  // Some origins send gzip even without negotiation. Bound both the wire
  // response and the expanded bytes before charset detection or PDF parsing.
  if (coding === "gzip") {
    bytes = await decompress(bytes, { maxOutputLength: maxBytes }).catch((error) => {
      throw new SourceError(error.code === "ERR_BUFFER_TOO_LARGE" ? tooLarge : "invalid HTTP gzip response");
    });
    signal.throwIfAborted();
  }
  if (pdf) return pdfText(bytes, signal);
  const html = /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(type);
  // Unsupported labels or malformed bytes must fall through to the next reader, not enter the cache.
  const encoding = await pageEncoding(bytes, type, html);
  const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (html) {
    const refresh = await metaRefresh(text, url);
    if (refresh) {
      if (depth >= 4) throw new SourceError("too many redirects");
      return direct(refresh, signal, depth + 1, policy);
    }
    return { html: text, url: url.href };
  }
  return text;
}

// On a script-only shell, try public article metadata or repeated attributed
// records. Parse strict JSON only; never run code or expose the full page state.
function embeddedArticle(scripts) {
  for (const script of scripts) {
    const raw = script.textContent;
    if (script.hasAttribute("src") || !raw || raw.length > 250000) continue;
    try {
      if (script.getAttribute("type") === "application/ld+json") {
        const data = JSON.parse(raw);
        for (const item of [data["@graph"] ?? data].flat()) {
          if (typeof item?.articleBody === "string" && item.articleBody.trim())
            return [item.headline, item.author?.name, item.articleBody]
              .filter((s) => typeof s === "string")
              .join("\n");
        }
      }
      let list = raw;
      if (script.getAttribute("type") !== "application/json") {
        const start = raw.match(/(?:^|\n)[ \t]*(?:const|let|var)\s+[\w$]+\s*=\s*(?=\[\s*\{)/);
        if (!start) continue;
        list = raw.slice(start.index + start[0].length);
        const end = list.search(/\]\s*;/);
        if (end < 0) continue;
        list = list.slice(0, end + 1);
      }
      const rows = JSON.parse(list);
      if (!Array.isArray(rows) || rows.length < 2) continue;
      const records = rows.map((row) => {
        const body = row?.articleBody ?? row?.text;
        const name = row?.author?.name ?? row?.author;
        if (typeof body === "string" && body.trim() && typeof name === "string" && name.trim())
          return body + " — " + name;
      });
      if (records.every(Boolean)) return records.join("\n");
    } catch {
      // Non-JSON scripts are not a reason to stop the configured reader chain.
    }
  }
}

function hasBodyText(document) {
  const walker = document.createTreeWalker(document.body, 4); // SHOW_TEXT
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.data.trim() && !node.parentElement.closest("a,button")) return true;
  }
  return false;
}

async function hasScreenAlternate(html) {
  // Only parse likely candidates; only actual head link elements are evidence.
  if (!/<link\s/i.test(html) || !/\balternate\b/i.test(html) || !/\bmax-(?:device-)?width\s*:/i.test(html)) return false;
  const { parseDocument } = await import("htmlparser2");
  const { children } = parseDocument(html);
  const root = children.find(node => node.name === "html")?.children ?? children;
  const head = root.find(node => node.name === "head");
  return head?.children.some(node => {
    if (node.name !== "link") return false;
    const { rel = "", media = "", href = "", type = "" } = node.attribs;
    const relations = rel.toLowerCase().split(/[\t\n\f\r ]+/);
    return relations.includes("alternate") && !relations.includes("stylesheet") &&
      (!type || /^(?:text\/html|application\/xhtml\+xml)$/i.test(type.trim())) &&
      /^(?:only\s+)?screen\s+and\s*\(\s*max-(?:device-)?width\s*:\s*\d+(?:\.\d+)?(?:px|em|rem)\s*\)$/i.test(media.trim()) &&
      Boolean(href.trim());
  }) ?? false;
}

async function selection(page, fragment, focus) {
  if (typeof page === "string") return page;
  const last = page.last;
  if (last && last.fragment === fragment && last.focus.match === focus.match &&
      last.focus.body === focus.body && last.focus.links === focus.links && last.focus.recordId === focus.recordId) {
    Object.assign(focus, last.focus);
    return last.text;
  }
  const text = await extract(page.html, fragment, focus, page.url);
  if (
    !focus.recordId && "last" in page &&
    text.trim() &&
    page.html.length + text.length + fragment.length + (focus.match?.length ?? 0) <= 500000
  ) {
    page.last = { fragment, focus, text };
  }
  return text;
}

// html, head and body tags are optional in HTML, but linkedom's head and body
// accessors insert empty elements unless both lead the root. Put them there.
function parsePage(parseHTML, html) {
  let { document } = parseHTML(html);
  if (document.documentElement?.localName !== "html") ({ document } = parseHTML("<html>" + html + "</html>"));
  const root = document.documentElement;
  const head = document.querySelector("head") ?? document.createElement("head");
  let body = document.querySelector("body");
  // Detach first: linkedom loses children when prepending a node already in place.
  head.remove();
  body?.remove();
  if (!body) {
    body = document.createElement("body");
    body.append(...root.childNodes);
    const title = body.querySelector(":scope > title");
    if (title) head.append(title);
  }
  root.prepend(head, body);
  return document;
}

export async function extract(text, fragment = "", focus = {}, source) {
  let id;
  try {
    if (fragment) id = decodeURIComponent(fragment.slice(1));
  } catch {}
  // Avoid building two trees for a stale fragment on an unstructured page.
  // An entity in an attribute may hide a valid target from literal lookup.
  const possibleId =
    id && (text.includes(id) || /\b(?:id|name)\s*=\s*(?:"[^"]*&|'[^']*&|[^\s"'<>]*&)/i.test(text));
  const broad = focus.body || focus.recordId;
  if (!broad && (possibleId || (focus.match && /<dt\b/i.test(text)) || /<main\b|role\s*=\s*["']?main\b/i.test(text))) {
    const { semantic } = await import("./semantic.mjs");
    const result = semantic(text, id, focus);
    if (result) return result;
  }
  const [{ parseHTML }, { Readability }] = await Promise.all([import("linkedom"), import("@mozilla/readability")]);
  const document = parsePage(parseHTML, text);
  const skip = broad ? "style,template,noscript,[hidden]" : "style,template,nav,footer,noscript,[hidden]";
  for (const node of document.querySelectorAll(skip)) node.remove();
  const scripts = document.querySelectorAll("script");
  for (const script of scripts) script.remove();
  // textContent omits cell and block boundaries when HTML is minified.
  for (const cell of document.querySelectorAll("th + th, td + td, th + td, td + th")) cell.before(" ");
  // Optional closing tags can leave adjacent rows nested in the parser.
  for (const row of document.querySelectorAll("tr, summary")) row.before("\n");
  for (const block of document.querySelectorAll("h1, h2, h3, h4, h5, h6, p, li, dt, dd, br")) block.after("\n");
  if (focus.links) {
    // Relative links resolve against the final URL or base, not the requested one.
    const base = document.querySelector("base[href]")?.getAttribute("href") ?? "";
    for (const a of document.querySelectorAll("a[href]")) {
      const link = URL.parse(a.getAttribute("href"), URL.parse(base, source) ?? source);
      if (/^https?:$/.test(link?.protocol) && !credentials(link).size) a.append(" <" + link.href + ">");
    }
  }
  if (broad) {
    const body = document.querySelector("body")?.innerText ?? "";
    if (!focus.recordId) return body;
    const result = record(scripts, body, focus.recordId);
    if (!result) throw new SourceError("no unique attributed record corroborated by page text; try body for broader text");
    return result;
  }
  const main = document.querySelector("main, [role=main]");
  // Navigation controls can coexist with an embedded article. Their text
  // is still a usable local result when there is no article to extract.
  if (scripts.length && !hasBodyText(document)) {
    const embedded = embeddedArticle(scripts);
    if (embedded) {
      focus.embedded = true;
      return embedded;
    }
    return document.body.innerText;
  }
  if (main?.textContent.trim()) return main.textContent;
  const fallback = document.body.innerText;
  const article = new Readability(document).parse();
  return article?.textContent?.trim() ? article.title + "\n" + article.textContent : fallback;
}

async function github(url, signal) {
  const [, owner, repo, kind, num] = url.pathname.split("/");
  if (![owner, repo].every((p) => /^[\w-][\w.-]*$/.test(p))) throw new SourceError("invalid GitHub repository");
  const slug = owner + "/" + repo;
  let args;
  if (!kind) args = ["repo", "view", slug];
  else if (["issues", "pull"].includes(kind) && /^\d+$/.test(num))
    // With piped stdout, --comments alone omits the original post.
    args = [
      kind === "issues" ? "issue" : "pr",
      "view",
      num,
      "-R",
      slug,
      "--json",
      "title,author,state,body,comments",
      "--jq",
      '[.title, ("@" + .author.login + " · " + .state), .body, (.comments[] | "@" + .author.login + ": " + .body)] | join("\\n")',
    ];
  else throw new SourceError("unsupported GitHub path");
  return (
    await promisify(execFile)("gh", args, {
      signal,
      timeout: 12000,
      maxBuffer: 2000000,
      env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_PAGER: "cat" },
    })
  ).stdout;
}

const gap = "\n…\n";

// Touching (but non-overlapping) windows keep their separator and paging offsets.
function merge(windows) {
  const merged = [];
  for (const [start, stop] of windows.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start < last[1]) last[1] = Math.max(last[1], stop);
    else merged.push([start, stop]);
  }
  return merged;
}

function excerpts(text, ranges) {
  return ranges.map(([start, stop]) => text.slice(start, stop)).join(gap);
}

function standalone(text, at) {
  return /(?:^|\n\n)[^\n]{0,80}$/.test(text.slice(Math.max(0, at - 82), at)) &&
    /^[^\n]{1,80}\n\n/.test(text.slice(at, at + 82));
}

// Unicode lowercasing expands U+0130 to two code points. Keep source slice
// positions in UTF-16 units by using its simple lowercase mapping instead.
function fold(text) {
  return text.replace(/[\p{Zs}\n]/gu, " ").replaceAll("\u0130", "i").toLowerCase();
}

// Reserve one window per literal before filling the remaining space with repeats.
function matchingText(text, terms, limit, seen, paged) {
  const lower = fold(text);
  const first = [], repeats = [], headings = [];
  // Reserve all literals before dividing the space for their context and labels.
  const room = terms.reduce((n, term) => n - term.length, limit);
  // Preserve existing offsets for up to six terms. For larger batches, page
  // the evidence rather than shrinking each excerpt down to a bare label.
  const minimum = terms.length > 6 ? 40 : 0;
  const context = terms.length === 1 ? 560 : Math.max(minimum, Math.min(560, Math.floor(room / terms.length) - 20));
  const before = Math.floor(context * 2 / 7);
  for (const literal of terms) {
    let best, end = 0;
    for (let at = lower.indexOf(literal); at >= 0; at = lower.indexOf(literal, end)) {
      const start = Math.max(end, at - before);
      const stop = at + literal.length + context - before;
      // A long companion term can exhaust the context budget. Still group
      // frequent repeats rather than allocating one window per character.
      end = best || seen.has(literal) ? Math.max(stop, at + 80) : stop;
      const window = [start, end];
      if (terms.length === 1) first.push(window);
      else if (seen.has(literal)) repeats.push(window);
      // A standalone heading is more useful than a reference to it in an index.
      else if (!paged && standalone(text, at)) {
        if (best) repeats.push(best);
        const heading = [Math.max(0, at - Math.min(80, before)), stop];
        first.push(heading);
        headings.push(heading);
        seen.add(literal);
      } else if (!best) best = window;
      else repeats.push(window);
    }
    if (best && !seen.has(literal)) {
      first.push(best);
      seen.add(literal);
    }
    if (terms.length === 1 && end > 0) seen.add(literal);
  }
  // Use otherwise free space for text below headings, sharing it across headings.
  if (headings.length) {
    // Two terms can identify the same heading, or a passage already inside it.
    // Count only visible characters, then redistribute space freed by overlap.
    for (let i = 0; i <= headings.length; i++) {
      const extra = Math.floor((limit - excerpts(text, merge(first)).length) / headings.length);
      if (extra < 1) break;
      for (const h of headings) h[1] = Math.min(h[0] + 2100, h[1] + extra);
    }
  }
  // Align before subtracting so the same number never appears in both tiers.
  for (const ranges of [first, repeats]) {
    for (const range of ranges) {
      range[0] = numericEdge(text, range[0]);
      range[1] = numericEdge(text, range[1], true);
    }
  }
  // Merge within each tier only: a chain of repeats must not displace a rare first hit.
  const primary = merge(first);
  let rest = merge(repeats);
  for (const [start, end] of primary) {
    if (!rest.length) break;
    rest = rest.flatMap(([a, b]) => {
      if (a >= end || b <= start) return [[a, b]];
      const ranges = [];
      if (a < start) ranges.push([a, start]);
      if (b > end) ranges.push([end, b]);
      return ranges;
    });
  }
  return [excerpts(text, primary), excerpts(text, rest)];
}

/** @param {{url: string, match?: string | string[], offset?: number, reader?: string, limit?: number, mobile?: boolean, body?: boolean, links?: boolean, recordId?: string}} params */
export async function readPage({ url: value, match, offset = 0, reader, limit, mobile, body, links, recordId }, config, parent, cache, files, output) {
  if (recordId !== undefined && (typeof recordId !== "string" || !recordId.trim() || recordId.length > 256))
    throw Error("recordId must be a non-empty string of at most 256 characters");
  if (recordId && (body || links)) throw Error("Choose recordId or body/links, not both.");
  body ||= links;
  if (mobile || body || recordId) {
    if (reader && reader !== "http") throw Error("mobile, body, links and recordId require direct HTTP.");
    reader = "http";
  }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
    throw Error("limit must be a positive integer");
  const ceiling = config.maxChars ?? Infinity;
  const size = Math.min(limit ?? Infinity, ceiling);
  if (reader !== undefined && !config.read.includes(reader))
    throw Error("Reader not enabled. Check /setup-search.");
  if (Array.isArray(match)) {
    if (!match.length || match.length > MAX_MATCH || ![...match].every((term) => typeof term === "string" && term.trim()))
      throw Error(`match must contain 1–${MAX_MATCH} non-empty strings`);
    if (match.length === 1) match = match[0];
  }
  const multi = Array.isArray(match);
  const terms = multi ? match : match?.trim() ? [match] : [];
  const literals = [...new Set(terms.map((term) => fold(term.trim())))];
  const failed = new Map();
  let missing;
  try {
    const url = new URL(value);
    const local = new URL(url);
    url.hash = "";
    const git = /^(www\.)?github\.com\.?$/i.test(url.hostname);
    const restricted = sensitive(url);
    const secrets = credentials(local);
    // Only user configuration can authorize sharing an otherwise private URL.
    // This never enables a reader, forwards gh output, or relaxes disk policy.
    const share = !secrets.size && (!restricted || config.publicUrls?.includes(url.href));
    const order = config.read.filter((id) => id !== "gh" && (share || id === "http"));
    if (git && !secrets.size && config.read.includes("gh")) order.unshift("gh");
    // Preserve any earlier direct access check even for explicitly selected hosted readers.
    const directFirst = order.includes("http") && order.indexOf("http") < order.indexOf(reader);
    const policy = { ttl: secrets.size ? 0 : 60000, checkOnly: directFirst, mobile, secrets };
    for (const id of order) {
      if (reader && id !== reader && !(id === "http" && directFirst)) continue;
      if (id !== "http" && policy.secrets.size) continue;
      parent?.throwIfAborted();
      const timer = AbortSignal.timeout(15000);
      const signal = parent ? AbortSignal.any([parent, timer]) : timer;
      let text, extracted, pdf, plain, screenAlternate;
      // A unique HTML definition may narrow a single query, never a batch.
      const focus = { match: multi ? undefined : match, section: false, body, links, recordId };
      try {
        if (id !== "http") await check(url);
        if (id === "http") {
          const page = cache && !git ? await cache(url, signal, policy) : await direct(url, signal, 0, policy);
          if (reader && id !== reader) continue;
          if ((body || recordId) && typeof page.html !== "string") throw new SourceError("HTML required for body, links or recordId");
          if (page.pdf) pdf = redact(redactLinks(page.pdf), policy.secrets);
          else {
            plain = typeof page === "string";
            text = await selection(page, local.hash, focus);
            if (!plain && !mobile && !recordId && offset === 0 && text.trim()) {
              screenAlternate = page.screenAlternate ?? await hasScreenAlternate(page.html);
              // Cache the flag as response metadata; never use the alternate URL.
              if ("last" in page) page.screenAlternate = screenAlternate;
            }
          }
        }
        if (id === "gh") text = await github(url, signal);
        if (id === "exa-mcp") {
          const content = await mcpContent(
            "https://mcp.exa.ai/mcp",
            "web_fetch_exa",
            { urls: [url.href], maxCharacters: 40000 },
            signal,
            policy,
          );
          text = content.map((item) => item.text).join("\n");
        }
        if (id === "jina") text = await request("https://r.jina.ai/" + url.href, signal, null, {}, true, policy);
        if (id === "keenable")
          text = (
            await request(
              "https://api.keenable.ai/v1/fetch/public",
              signal,
              { urls: [url.href] },
              { "X-Keenable-Title": "pi-search" },
              false,
              policy,
            )
          ).results[0].content;
        extracted = pdf ?? redact(redactLinks(text.trim()), policy.secrets);
        if (!extracted) throw new SourceError("no readable content");
      } catch (e) {
        if (e instanceof Blocked || e instanceof Denied || e instanceof Unresolved) throw e;
        if (e instanceof Missing) missing = e.message + " from site.";
        parent?.throwIfAborted();
        const reason = e instanceof PdfFailure ? e.message
          : id === "gh" && e.code === "ENOENT" ? "gh not installed"
          : id === "gh" && Number.isInteger(e.code) ? "exit " + e.code
          : failureReason(e, timer);
        failed.set(id, reason);
        continue;
      }
      const seen = new Set();
      const select = (part) => {
        if (plain && !literals.length) return [part];
        const normalized = part.replace(/[ \t]+/g, " ").replace(/ *\r?\n[ \r\n]*/g,
          multi && !pdf ? (s) => s.indexOf("\n") !== s.lastIndexOf("\n") ? "\n\n" : "\n" : "\n");
        if (!literals.length) return [normalized];
        if (focus.section && !local.hash && normalized.length <= ceiling && fold(normalized).includes(literals[0]))
          return [normalized];
        const hits = matchingText(normalized, literals, ceiling, seen, !!pdf);
        // If excerpts omit less than one line of a selected section, keep
        // its original order and ending instead of cutting off a final fact.
        if (focus.section && seen.size && normalized.length <= ceiling &&
            normalized.length <= hits[0].length + hits[1].length + 64) return [normalized];
        return hits;
      };
      const view = pdf && pdfView(pdf, local.hash, select, offset);
      text = view ? view.text : select(extracted).filter(Boolean).join(gap);
      const { start, next } = pageWindow(text, offset, size, output);
      const notes = [];
      if (text.length > next) notes.push("… offset=" + next);
      if (screenAlternate) notes.push("Page advertises a width-limited screen alternate. If evidence is missing, try mobile: true on the same URL.");
      if (multi && text) {
        const absent = terms.filter((term) => !seen.has(fold(term.trim())));
        if (absent.length) notes.push("No match in extracted text for: " +
          clip(absent.map(term => JSON.stringify(redact(redactLinks(term), policy.secrets))).join(", "), 240));
      }
      const hosted = id !== "http" && id !== "gh";
      if (hosted || !text) {
        const others = policy.secrets.size ? [] : order.filter((other) => other !== id && !failed.has(other));
        notes.push(
          "Extraction may be incomplete." + (others.length ? " Other readers: " + others.join(", ") : ""),
        );
      }
      if (
        files &&
        config.spillToFile !== false &&
        !restricted && !recordId &&
        policy.ttl &&
        (!text || text.length > next || extracted.length > size ||
          (output && Buffer.byteLength(extracted) > output.maxBytes))
      ) {
        parent?.throwIfAborted();
        const path = await files.save(view ? view.file() : extracted);
        parent?.throwIfAborted();
        if (path) notes.push((focus.section ? "Extracted section: " : "Extracted text: ") + path);
      }
      const source = policy.secrets.size
        ? redact(url.origin + url.pathname, policy.secrets) + " (query withheld)"
        : id === "http" ? local.href : url.href;
      return "[" +
        id + (mobile ? " · mobile" : "") +
        (pdf ? " · PDF text only" : recordId ? " · embedded record" : links ? " · links" : body ? " · body"
          : focus.embedded ? " · embedded data" : "") +
        "] " +
        source +
        "\n" +
        (missing ? missing + " Fallback may be stale. Verify another URL.\n" : "") +
        (text ? (view?.continued(start) ?? "") + text.slice(start, next) : "No match in extracted text.") +
        (notes.length ? "\n" + notes.join("\n") : "");
    }
  } catch (e) {
    parent?.throwIfAborted();
    if (e instanceof Denied) throw Error("Access denied by site");
    if (e instanceof Unresolved) throw Error("URL host did not resolve. Verify another URL before citing.");
    throw Error("Invalid or non-public URL");
  }
  if (missing) throw Error(missing + " Verify another URL before citing.");
  if (!failed.size) throw Error("No applicable reader. Check /setup-search. GitHub and query URLs stay local unless listed in publicUrls.");
  throw Error("Read failed: " + [...failed].map(([id, reason]) => `${id} (${reason})`).join(", "));
}
