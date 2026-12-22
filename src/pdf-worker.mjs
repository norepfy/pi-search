// Only loaded in the fallback child. Pass bytes, never a URL, to PDF.js.
import { readFileSync } from "node:fs";
import { extractText } from "unpdf";

const { text } = await extractText({ data: readFileSync(0), verbosity: 0 });
// Reserve form feeds for physical page boundaries, including blank pages.
process.stdout.write(text.map((page) => page.replaceAll("\f", " ") + "\f").join(""));
