// A fragment such as "5 basis points" is a different claim from "25 basis
// points". Keep ordinary numeric tokens intact, with a bounded lookaround
// so a long digit stream cannot stall pagination or blow up an excerpt.
export function numericEdge(text, at, right = false, budget = 64) {
  if (at <= 0 || at >= text.length || /\s/.test(text[at - 1] + text[at])) return at;
  const start = Math.max(0, at - 64);
  const area = text.slice(start, at + 64);
  for (const m of area.matchAll(/\(?[+−-]?[$€£¥￥]?\p{Nd}+(?:[.,:/–-]\p{Nd}+)*(?:[%％‰]|[万亿]元?)?\)?/gu)) {
    const lo = start + m.index, hi = lo + m[0].length;
    if (lo >= at) break;
    if (hi > at && m[0].length <= Math.min(budget, 64)) return right ? hi : lo;
  }
  return at;
}

// Only presentation depends on the requested size. Offsets always index the
// same selected text, even if the next call uses a different limit.
export function pageWindow(text, offset, limit, { maxBytes = Infinity, maxLines = Infinity } = {}) {
  let start = numericEdge(text, offset, false, limit);
  // Rewinding into a number wider than the host window would repeat the
  // same partial value forever. In that case continue at the exact offset.
  if (start < offset && Buffer.byteLength(text.slice(start, numericEdge(text, offset, true))) > maxBytes)
    start = offset;
  let end = start, bytes = 0, lines = 0, chars = 0;
  for (const ch of text.slice(start)) {
    if (chars >= limit || lines >= maxLines) break;
    bytes += Buffer.byteLength(ch);
    if (bytes > maxBytes) break;
    if (ch === "\n") lines++;
    end += ch.length;
    chars++;
  }
  const next = numericEdge(text, end, false, limit);
  return { start, next: next > offset ? next : end };
}
