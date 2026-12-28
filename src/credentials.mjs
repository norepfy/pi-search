// Recognize credential fields, not hosts or page wording. Preserve the original
// URL for direct retrieval; never reconstruct a signed query for transport.
export function credentials(url) {
  const values = new Set();
  if (!url.search) return values;
  const pairs = url.search.slice(1).split("&").filter(Boolean);
  let i = 0;
  for (const [name, value] of url.searchParams) {
    const raw = pairs[i++];
    if (!value || !/(?:token|signature|(?:^|[-_])sig|api[-_]?key|share[-_]?red[-_]?id|share[-_]?id)$/i.test(name)) continue;
    values.add(raw.slice(raw.indexOf("=") + 1));
    values.add(value);
    values.add(encodeURIComponent(value));
  }
  return values;
}

export function hasCredentialUrl(text) {
  for (const [link] of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    if (URL.canParse(link) && credentials(new URL(link)).size) return true;
  }
  return false;
}

export function redact(text, secrets) {
  if (!secrets.size) return text;
  // Redact before matching or pagination can split a secret. Match once so a
  // shorter value cannot partially expose a longer one or expand the marker.
  const patterns = [...secrets].sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text.replace(new RegExp(patterns.join("|"), "g"), "[redacted]");
}
