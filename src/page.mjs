import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import ipaddr from "ipaddr.js";
import { sessionCache } from "./cache.mjs";
import { mcpContent, request } from "./search.mjs";

export const readers = {
  http: "HTTP · Direct",
  gh: "GitHub · gh",
  "exa-mcp": "Exa MCP · sends URL",
  jina: "Jina Reader · sends URL",
  keenable: "Keenable Fetch · sends URL",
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
async function check(url) {
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) throw new Blocked();
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await lookup(host, { all: true });
  if (!addresses.length || addresses.some(({ address }) => ipaddr.process(address).range() !== "unicast"))
    throw new Blocked();
  return addresses[0];
}

// Only direct public HTTP reads; never share across sessions or cache failures.
export function pageCache(fetchPage = direct, now = Date.now) {
  const pages = sessionCache(8, now);
  return (url, caller) =>
    pages(url.href, caller, async (signal) => {
      const policy = { ttl: 60000 };
      const text = await fetchPage(url, signal, 0, policy);
      const body = text?.html ?? text;
      const reusable =
        body?.trim() &&
        policy.ttl &&
        body.length <= 500000 &&
        !/^(?:just a moment\b)|<title>just a moment\b/im.test(body.trim());
      return { value: text, ttl: reusable ? policy.ttl : 0 };
    });
}

// Pin the socket to a validated address, including after every redirect.
async function direct(url, signal, depth = 0, policy = {}) {
  const ip = await check(url);
  signal.throwIfAborted();
  const response = await new Promise((resolve, reject) => {
    (url.protocol === "https:" ? https : http)
      .get(
        url,
        {
          agent: false,
          signal,
          family: ip.family,
          lookup: (_, opts, cb) => cb(null, ip.address, ip.family),
          headers: { "user-agent": "pi-search/0.1", accept: "text/html,text/plain,text/markdown" },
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
  if (status === 401 || status === 403) {
    response.destroy();
    throw new Denied();
  }
  if (status >= 300 && status < 400 && response.headers.location) {
    response.destroy();
    if (depth >= 4) throw new Blocked();
    return direct(new URL(response.headers.location, url), signal, depth + 1, policy);
  }
  if (status !== 200 || !/^text\/|^application\/(?:json|xhtml\+xml)/i.test(type)) {
    response.destroy();
    throw Error();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    if ((size += chunk.length) > 3000000) throw Error();
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString();
  if (!type.includes("html")) return text;
  return { html: text };
}

// A fragment may name a heading (not a container), or an old-style anchor
// immediately before it. Keep nested topics but stop at the next peer.
function anchoredText(target) {
  if (!target) return;
  const details = target.closest("summary")?.closest("details");
  if (details) return details.textContent;
  const headings = "h1,h2,h3,h4,h5,h6";
  const heading =
    target.closest(headings) ??
    (target.matches("a:empty") && target.nextElementSibling?.matches(headings) ? target.nextElementSibling : null);
  if (heading) {
    const chunks = [heading.textContent];
    for (let node = heading.nextSibling; node; node = node.nextSibling) {
      if (node.matches?.(headings) && node.tagName <= heading.tagName) break;
      if (node.nodeType === 1 || node.nodeType === 3) chunks.push(node.textContent);
    }
    if (chunks.slice(1).join("").trim()) return chunks.join("");
  }
  return target.closest("dl,section,article")?.textContent;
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

export async function extract(text, fragment = "", focus = {}) {
  const [{ parseHTML }, { Readability }] = await Promise.all([import("linkedom"), import("@mozilla/readability")]);
  const { document } = parseHTML(text);
  for (const node of document.querySelectorAll("style,template,nav,footer,noscript,[hidden]")) node.remove();
  const scripts = document.querySelectorAll("script");
  for (const script of scripts) script.remove();
  // textContent omits cell and block boundaries when HTML is minified.
  for (const cell of document.querySelectorAll("th + th, td + td, th + td, td + th")) cell.before(" ");
  // Optional closing tags can leave adjacent rows nested in the parser.
  for (const row of document.querySelectorAll("tr, summary")) row.before("\n");
  for (const block of document.querySelectorAll("h1, h2, h3, h4, h5, h6, p, li, dt, dd, br")) block.after("\n");
  const main = document.querySelector("main, [role=main]");
  // A rendered navigation bar alone isn't evidence of a successful page read.
  if (scripts.length && document.body.textContent.trim().length < 200) {
    const copy = document.body.cloneNode(true);
    for (const link of copy.querySelectorAll("a,button")) link.remove();
    const remaining = copy.textContent.trim();
    focus.shell = !remaining || /^(?:loading[. …]*|please enable javascript.*)$/i.test(remaining);
    if (focus.shell) {
      const embedded = embeddedArticle(scripts);
      if (embedded) {
        focus.shell = false;
        focus.embedded = true;
        return embedded;
      }
    }
  }
  let target;
  try {
    if (fragment) {
      const id = decodeURIComponent(fragment.slice(1));
      target =
        document.getElementById(id) ??
        [...document.querySelectorAll("a[name]")].find((a) => a.getAttribute("name") === id);
    }
  } catch {}
  let section = anchoredText(target);
  // Documentation generators commonly put the qualified symbol in the definition id.
  if (!section && focus.match) {
    const symbol = focus.match.trim().toLowerCase().replace(/\(\)$/, "");
    const matches = [...document.querySelectorAll("dt[id]")].filter((node) => {
      const id = node.id.toLowerCase();
      return id === symbol || id.endsWith("." + symbol);
    });
    if (matches.length === 1) section = anchoredText(matches[0]);
  }
  if (section?.trim()) {
    focus.section = true;
    return section;
  }
  if (main?.textContent.trim()) return main.textContent;
  const fallback = document.body.innerText;
  const article = new Readability(document).parse();
  return article?.textContent?.trim() ? article.title + "\n" + article.textContent : fallback;
}

async function github(url, signal) {
  const [, owner, repo, kind, num] = url.pathname.split("/");
  if (![owner, repo].every((p) => /^[\w-][\w.-]*$/.test(p))) throw Error();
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
  else throw Error();
  return (
    await promisify(execFile)("gh", args, {
      signal,
      timeout: 12000,
      maxBuffer: 2000000,
      env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_PAGER: "cat" },
    })
  ).stdout;
}

export async function readPage({ url: value, match, offset = 0 }, config, parent, cache) {
  const failed = [];
  let partial;
  try {
    const url = new URL(value);
    const local = new URL(url);
    url.hash = "";
    const git = /^(www\.)?github\.com\.?$/i.test(url.hostname);
    const localOnly = url.search || /(^|\.)(github\.com|githubusercontent\.com)\.?$/i.test(url.hostname);
    const order =
      git && config.read.includes("gh") ? ["gh", ...config.read.filter((id) => id !== "gh")] : config.read;
    for (const id of order) {
      parent?.throwIfAborted();
      if (id === "gh" && !git) continue;
      if (localOnly && id !== "http" && id !== "gh") continue;
      const timer = AbortSignal.timeout(15000);
      const signal = parent ? AbortSignal.any([parent, timer]) : timer;
      let text;
      const focus = { match, section: false };
      try {
        if (id !== "http") await check(url);
        if (id === "http") {
          const page = cache && !git ? await cache(url, signal) : await direct(url, signal);
          text = typeof page === "string" ? page : await extract(page.html, local.hash, focus);
        }
        if (id === "gh") text = await github(url, signal);
        if (id === "exa-mcp") {
          const content = await mcpContent(
            "https://mcp.exa.ai/mcp",
            "web_fetch_exa",
            { urls: [url.href], maxCharacters: 40000 },
            signal,
          );
          text = content.map((item) => item.text).join("\n");
        }
        if (id === "jina") text = await request("https://r.jina.ai/" + url.href, signal, null, {}, true);
        if (id === "keenable")
          text = (
            await request(
              "https://api.keenable.ai/v1/fetch/public",
              signal,
              { urls: [url.href] },
              { "X-Keenable-Title": "pi-search" },
            )
          ).results[0].content;
        text = text
          .trim()
          .replace(/[ \t]+/g, " ")
          .replace(/ *\r?\n[ \r\n]*/g, "\n");
        if (!text || /^just a moment\b/i.test(text)) throw Error();
      } catch (e) {
        if (e instanceof Blocked || e instanceof Denied) throw e;
        parent?.throwIfAborted();
        failed.push(id);
        continue;
      }
      if (match?.trim() && !(focus.section && text.length <= config.maxChars)) {
        const literal = match.trim().toLowerCase();
        const lower = text.toLowerCase();
        // A request for fn() often points to a signature such as fn(arg).
        const needle = /[\w$]\(\)$/.test(literal) && !lower.includes(literal) ? literal.slice(0, -1) : literal;
        const parts = [];
        let end = 0;
        for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, end)) {
          const start = Math.max(end, at - 160);
          end = at + needle.length + 400;
          parts.push(text.slice(start, end));
        }
        text = parts.join("\n…\n") || "No match";
      }
      const next = offset + config.maxChars;
      const result =
        "[" +
        id +
        (focus.embedded ? " · embedded data" : "") +
        "] " +
        (id === "http" ? local.href : url.href) +
        "\n" +
        text.slice(offset, next) +
        (text.length > next ? "\n… offset=" + next : "");
      if (!focus.shell || focus.section) return result;
      partial = result;
    }
    if (partial) return partial;
  } catch (e) {
    parent?.throwIfAborted();
    if (e instanceof Denied) throw Error("Access denied by site");
    throw Error("Invalid or non-public URL");
  }
  throw Error(failed.length ? "Read failed: " + failed.join(", ") : "No applicable reader in /scoped-search");
}
