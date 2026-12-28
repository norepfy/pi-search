// Inspect data, never run page scripts. Only accept JSON or a single data
// assignment. Some serializers use undefined in place of missing values.
function state(script) {
  if (script.hasAttribute("src")) return;
  let raw = script.textContent;
  if (!raw || raw.length > 250000) return;
  if (!["application/json", "application/ld+json"].includes(script.getAttribute("type"))) {
    const assignment = raw.match(/^\s*(?:window\s*\.\s*|(?:const|let|var)\s+)[\w$]+\s*=\s*(?=[{\[])/);
    if (!assignment) return;
    raw = raw.slice(assignment[0].length).trimEnd().replace(/;$/, "");
    // Skip quoted strings, including escaped quotes.
    raw = raw.replace(/"(?:[^"\\]|\\.)*"|\bundefined\b/g, (token) => token === "undefined" ? "null" : token);
  }
  try {
    return JSON.parse(raw);
  } catch {
    return;
  }
}

const compact = (text) => text.replace(/\s+/g, " ").trim();

// A route parameter or a reference to another object is not an attributed
// record. Require the exact ID, author and text together, corroborated by the
// page. Do not emit other IDs, links, profiles or arbitrary application state.
export function record(scripts, body, id) {
  const visible = compact(body);
  const results = new Set();
  for (const script of scripts) {
    const stack = [state(script)];
    while (stack.length) {
      const row = stack.pop();
      if (!row || typeof row !== "object") continue;
      for (const child of Object.values(row)) {
        if (child && typeof child === "object") stack.push(child);
      }
      if (row.id !== id && !(Number.isSafeInteger(row.id) && String(row.id) === id)) continue;
      const text = row.articleBody ?? row.text ?? row.content;
      const author = row.author ?? row.user;
      const name = typeof author === "string" ? author : author?.name ?? author?.nickname ?? author?.nickName;
      if (typeof text !== "string" || typeof name !== "string") continue;
      const message = compact(text), by = compact(name);
      if (!message || !by || !visible.includes(message) || !visible.includes(by)) continue;
      results.add(by + ":\n" + text.trim());
    }
  }
  if (results.size === 1) return results.values().next().value;
}
