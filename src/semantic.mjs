import { parseDocument } from "htmlparser2";

const skip = new Set(["script", "style", "template", "nav", "footer", "noscript", "head"]);
const blocks = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "dt", "dd", "br"]);
const heading = /^h[1-6]$/;

// Walk only visible elements. Never descend into hidden or inert subtrees.
function next(node) {
  while (node && !node.next) node = node.parent;
  return node?.next;
}
function hidden(node) {
  return skip.has(node.name) || node.attribs?.hidden !== undefined;
}
function closest(node, tags) {
  while (node && !tags.includes(node.name)) node = node.parent;
  return node;
}

function content(root, stop = root.next, omitControls = false) {
  let text = "";
  for (let node = root; node && node !== stop;) {
    if (!hidden(node) && !(omitControls && (node.name === "a" || node.name === "button"))) {
      if (node.type === "text") text += node.data;
      else if (node.name === "tr" || node.name === "summary") text += "\n";
      else if (node.name === "th" || node.name === "td") text += " ";
      if (node.children?.length) {
        node = node.children[0];
        continue;
      }
    }
    while (node) {
      if (blocks.has(node.name)) text += "\n";
      if (node === root.parent || node.next) break;
      node = node.parent;
    }
    if (!node || node === root.parent) break;
    node = node.next;
  }
  return text;
}

function section(target) {
  if (!target) return;
  const summary = closest(target, ["summary"]);
  const details = summary && closest(summary, ["details"]);
  if (details) return content(details);
  let h = closest(target, ["h1", "h2", "h3", "h4", "h5", "h6"]);
  if (!h && target.name === "a" && !target.children.length) {
    let after = target.next;
    while (after && !after.name) after = after.next;
    if (heading.test(after?.name) && !hidden(after)) h = after;
  }
  if (h) {
    let end = h.next;
    while (end && !(heading.test(end.name) && end.name <= h.name && !hidden(end))) end = end.next;
    const rest = h.next && content(h.next, end);
    if (rest?.trim()) return content(h) + rest;
  }
  const parent = closest(target, ["dl", "article", "section"]);
  if (parent) return content(parent);
}

// htmlparser2 also underlies linkedom. Avoid building a browser DOM and
// running global CSS queries when only one semantic range is needed.
export function semantic(html, id, focus) {
  const document = parseDocument(html);
  const literal = focus.match?.trim().toLowerCase();
  let main,
    named,
    definition,
    count = 0;
  for (let node = document.children[0]; node;) {
    if (hidden(node)) {
      node = next(node);
      continue;
    }
    const attrs = node.attribs;
    if (attrs) {
      if (id && attrs.id === id) {
        const result = section(node);
        if (result?.trim()) {
          focus.section = true;
          return result;
        }
        named = undefined;
        id = undefined;
      }
      if (id && node.name === "a" && attrs.name === id) named ??= node;
      if (node.name === "main" || attrs.role === "main") {
        main ??= node;
        if (!id && !literal) break;
      }
      if (literal && node.name === "dt" && attrs.id && content(node).toLowerCase().includes(literal)) {
        count++;
        definition = node;
      }
    }
    node = node.children?.[0] ?? next(node);
  }
  const result = section(named) || section(count === 1 ? definition : null);
  if (result?.trim()) {
    focus.section = true;
    return result;
  }
  if (main) {
    const text = content(main).trim();
    // Only the full extractor checks for published data on a controls-only page.
    if (text && (!/<script\b/i.test(html) || content(main, main.next, true).trim())) return text;
  }
}
