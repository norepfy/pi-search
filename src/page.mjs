import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import ipaddr from "ipaddr.js";
import { request } from "./search.mjs";

export const readers = {
  http: "HTTP · local",
  gh: "GitHub · gh (signed in)",
  jina: "Jina Reader · sends URL",
  keenable: "Keenable Fetch · sends URL",
};

class Blocked extends Error {}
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
  const pages = new Map();
  return async (url, signal) => {
    const key = url.href;
    const cached = pages.get(key);
    if (cached?.until > now()) return cached.text;
    pages.delete(key);
    const policy = { ttl: 60000 };
    const text = await fetchPage(url, signal, 0, policy);
    const body = text?.html ?? text;
    if (
      body?.trim() &&
      policy.ttl &&
      body.length <= 500000 &&
      !/^(?:just a moment\b)|<title>just a moment\b/im.test(body.trim())
    ) {
      if (pages.size >= 8) pages.delete(pages.keys().next().value);
      pages.set(key, { text, until: now() + policy.ttl });
    }
    return text;
  };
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

export async function extract(text, fragment = "", focus = {}) {
  const [{ parseHTML }, { Readability }] = await Promise.all([import("linkedom"), import("@mozilla/readability")]);
  const { document } = parseHTML(text);
  for (const node of document.querySelectorAll("script,style,template,nav,footer,noscript,[hidden]"))
    node.remove();
  // textContent omits cell and block boundaries when HTML is minified.
  for (const cell of document.querySelectorAll("th + th, td + td, th + td, td + th")) cell.before(" ");
  // Optional closing tags can leave adjacent rows nested in the parser.
  for (const row of document.querySelectorAll("tr, summary")) row.before("\n");
  for (const block of document.querySelectorAll("h1, h2, h3, h4, h5, h6, p, li, dt, dd, br")) block.after("\n");
  const main = document.querySelector("main, [role=main]");
  let target;
  try {
    if (fragment) target = document.getElementById(decodeURIComponent(fragment.slice(1)));
  } catch {}
  let section = target?.closest("dl,section,article");
  // Documentation generators commonly put the qualified symbol in the definition id.
  if (!section && focus.match) {
    const symbol = focus.match.trim().toLowerCase().replace(/\(\)$/, "");
    const matches = [...document.querySelectorAll("dt[id]")].filter((node) => {
      const id = node.id.toLowerCase();
      return id === symbol || id.endsWith("." + symbol);
    });
    if (matches.length === 1) section = matches[0].closest("dl");
  }
  if (section?.textContent.trim()) {
    focus.section = true;
    return section.textContent;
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
  try {
    const url = new URL(value);
    const local = new URL(url);
    url.hash = "";
    const git = /^(www\.)?github\.com\.?$/i.test(url.hostname);
    for (const id of config.read) {
      parent?.throwIfAborted();
      if (id === "gh" && !git) continue;
      if (git && id !== "http" && id !== "gh") continue;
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
        if (e instanceof Blocked) throw e;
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
      return (
        "[" +
        id +
        "] " +
        (id === "http" ? local.href : url.href) +
        "\n" +
        text.slice(offset, next) +
        (text.length > next ? "\n… offset=" + next : "")
      );
    }
  } catch {
    parent?.throwIfAborted();
    throw Error("Invalid or non-public URL");
  }
  throw Error(failed.length ? "Read failed: " + failed.join(", ") : "No applicable reader in /scoped-search");
}
