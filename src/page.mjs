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

// Pin the socket to a validated address, including after every redirect.
async function direct(url, signal, depth = 0) {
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
  const type = response.headers["content-type"] ?? "";
  const status = response.statusCode;
  if (status >= 300 && status < 400 && response.headers.location) {
    response.destroy();
    if (depth >= 4) throw new Blocked();
    return direct(new URL(response.headers.location, url), signal, depth + 1);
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
  const [{ parseHTML }, { Readability }] = await Promise.all([import("linkedom"), import("@mozilla/readability")]);
  const { document } = parseHTML(text);
  for (const node of document.querySelectorAll("script,style,nav,footer,noscript")) node.remove();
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
      kind === "issues" ? "issue" : "pr", "view", num, "-R", slug,
      "--json", "title,author,state,body,comments",
      "--jq", '[.title, ("@" + .author.login + " · " + .state), .body, (.comments[] | "@" + .author.login + ": " + .body)] | join("\\n")',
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

export async function readPage({ url: value, match, offset = 0 }, config, parent) {
  const failed = [];
  try {
    const url = new URL(value);
    url.hash = "";
    const git = /^(www\.)?github\.com\.?$/i.test(url.hostname);
    for (const id of config.read) {
      parent?.throwIfAborted();
      if (id === "gh" && !git) continue;
      if (git && id !== "http" && id !== "gh") continue;
      const timer = AbortSignal.timeout(15000);
      const signal = parent ? AbortSignal.any([parent, timer]) : timer;
      let text;
      try {
        if (id !== "http") await check(url);
        if (id === "http") text = await direct(url, signal);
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
          .replace(/\n{3,}/g, "\n\n");
        if (!text || /^just a moment\b/i.test(text)) throw Error();
      } catch (e) {
        if (e instanceof Blocked) throw e;
        parent?.throwIfAborted();
        failed.push(id);
        continue;
      }
      if (match) {
        const needle = match.toLowerCase(),
          lower = text.toLowerCase(),
          parts = [];
        let end = 0;
        for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, end)) {
          const start = Math.max(end, at - 160);
          end = at + needle.length + 220;
          parts.push(text.slice(start, end));
        }
        text = parts.join("\n…\n") || "No match";
      }
      const next = offset + config.maxChars;
      return (
        "[" +
        id +
        "] " +
        url.href +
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
