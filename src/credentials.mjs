// Classify the original link before dropping its fragment. Never rebuild
// signed queries for transport or use page wording to decide access.
export function credentials(url) {
  const values = new Set();
  if (url.username) values.add(url.username);
  if (url.password) values.add(url.password);
  // Agent Link's deposit capability is the first path component, including
  // on file/message endpoints. Punctuation can follow a URL in prose.
  if (/\.trycloudflare\.com\.?$/i.test(url.hostname) || (url.hostname === "127.0.0.1" && url.port)) {
    const prefix = /^\/((?:[a-z0-9]|%[a-f0-9]{2}){24})(?![a-z0-9])/i.exec(url.pathname)?.[1];
    if (prefix) {
      values.add(prefix);
      try { values.add(decodeURIComponent(prefix)); } catch { /* Keep the raw form private. */ }
    }
  }
  for (const fields of [url.search.slice(1), url.hash.slice(1).replaceAll("?", "&")]) {
    if (!fields) continue;
    const pairs = fields.split("&").filter(Boolean);
    let i = 0;
    for (const [name, value] of new URLSearchParams(fields)) {
      const raw = pairs[i++];
      if (!value || !/(?:token|signature|(?:^|[-_])sig|api[-_]?key|share[-_]?red[-_]?id|share[-_]?id|^(?:pwd|passcode|password))$/i.test(name)) continue;
      values.add(raw.slice(raw.indexOf("=") + 1));
      values.add(value);
      values.add(encodeURIComponent(value));
    }
  }
  return values;
}

// Adjacent citations (including Chinese punctuation) need not have whitespace.
const links = /https?:\/\/(?:(?!https?:\/\/)[^\s<>"'])+/gi;
const privateLink = link => URL.canParse(link) && credentials(new URL(link)).size > 0;

export function hasCredentialUrl(text) {
  for (const [link] of text.matchAll(links)) if (privateLink(link)) return true;
  return false;
}

export function redactLinks(text) {
  return text.replace(links, link => privateLink(link) ? "[private link]" : link);
}

export function redact(text, secrets) {
  if (!secrets.size) return text;
  // Redact before matching or pagination can split a secret. Match once so a
  // shorter value cannot partially expose a longer one or expand the marker.
  const patterns = [...secrets].sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text.replace(new RegExp(patterns.join("|"), "g"), "[redacted]");
}
