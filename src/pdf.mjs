import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

export class PdfFailure extends Error {}

// Both parsers get the same bytes, process limits and cancellation signal.
function run(command, args, bytes, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { env: { PATH: process.env.PATH }, signal, timeout: 8000, killSignal: "SIGKILL", maxBuffer: 3000000 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    // A missing executable or early exit can close the pipe before the write finishes.
    child.stdin?.on("error", () => {});
    child.stdin?.end(bytes);
  });
}

export async function pdfText(bytes, signal) {
  if (bytes.toString("latin1", 0, 5) !== "%PDF-") throw new PdfFailure("Invalid PDF");
  const pdf = await run("pdftotext", ["-layout", "-enc", "UTF-8", "-", "-"], bytes, signal)
    .catch((error) => {
      // Only a missing or unusable binary warrants another engine, not a bad PDF or timeout.
      signal?.throwIfAborted();
      if (!["ENOENT", "EACCES", "EPERM"].includes(error.code)) throw error;
      const worker = fileURLToPath(new URL("./pdf-worker.mjs", import.meta.url));
      return run(process.execPath, ["--max-old-space-size=256", worker], bytes, signal);
    })
    .catch(() => {
      signal?.throwIfAborted();
      throw new PdfFailure("PDF extraction failed");
    });
  if (!pdf.trim()) throw new PdfFailure("No extractable PDF text");
  // Bound the expansion of page and line labels even on pathological output.
  let budget = 3000000 - pdf.length;
  for (const char of pdf) {
    if (char === "\f" || char === "\n" || char === "\r") budget -= 16;
    if (budget < 0) throw new PdfFailure("PDF text limit exceeded");
  }
  return { pdf };
}

export function pdfView(pdf, fragment, select, offset) {
  const pages = pdf.replace(/\f$/, "").split("\f");
  const target = /^#page=(\d+)$/i.exec(fragment);
  let text = "",
    continued = () => "";
  const repeats = [];
  function append(label, part) {
    if (text) text += "\n";
    // If the slice starts inside the label, only restore the missing prefix.
    const base = text.length;
    if (base < offset && offset < base + label.length + part.length)
      continued = (start) => label.slice(0, start - base);
    text += label + part;
  }
  for (const [i, page] of pages.entries()) {
    if (target && Number(target[1]) !== i + 1) continue;
    const [part, rest] = select(page.trim());
    const label = "[PDF p. " + (i + 1) + "]\n";
    if (part) append(label, part);
    if (rest) repeats.push([label, rest]);
  }
  if (repeats.length) text += "\n…";
  for (const [label, rest] of repeats) append(label, rest);
  return {
    text,
    continued,
    // grep/read can start anywhere in a saved report, far from its page header.
    file: () => pages.map((page, i) => page.replace(/^(.+)$/gm, "[PDF p. " + (i + 1) + "] $1")).join("\n"),
  };
}
