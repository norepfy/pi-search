import { execFile } from "node:child_process";

export class PdfFailure extends Error {}

// Pipe bytes, never a URL or a filename. Keep form feeds until after selection:
// blank pages still count toward physical PDF page numbers.
export async function pdfText(bytes, signal) {
  if (bytes.toString("latin1", 0, 5) !== "%PDF-") throw new PdfFailure("Invalid PDF");
  const pdf = await new Promise((resolve, reject) => {
    const child = execFile(
      "pdftotext",
      ["-layout", "-enc", "UTF-8", "-", "-"],
      { env: { PATH: process.env.PATH }, signal, timeout: 8000, killSignal: "SIGKILL", maxBuffer: 3000000 },
      (error, stdout) => {
        if (!error) resolve(stdout);
        else if (signal?.aborted) reject(signal.reason);
        else reject(new PdfFailure(error.code === "ENOENT" ? "pdftotext not found" : "PDF extraction failed"));
      },
    );
    // A missing executable or early exit can close the pipe before the write finishes.
    child.stdin.on("error", () => {});
    child.stdin.end(bytes);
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
    continued = "";
  for (const [i, page] of pages.entries()) {
    if (target && Number(target[1]) !== i + 1) continue;
    const part = select(page.trim());
    if (!part) continue;
    const label = "[PDF p. " + (i + 1) + "]\n";
    if (text) text += "\n";
    if (text.length < offset && offset < text.length + label.length + part.length) continued = label;
    text += label + part;
  }
  return {
    text,
    continued,
    // grep/read can start anywhere in a saved report, far from its page header.
    file: () => pages.map((page, i) => page.replace(/^(.+)$/gm, "[PDF p. " + (i + 1) + "] $1")).join("\n"),
  };
}
