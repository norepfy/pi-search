import { hash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A bounded set of session artifacts, never a source for future network reads.
export function extractionFiles() {
  const files = new Map();
  let dir,
    closed = false,
    serial = 0;
  let pending = Promise.resolve();

  async function store(text) {
    if (closed) return;
    const key = hash("sha256", text);
    if (files.has(key)) return files.get(key);
    dir ??= await mkdtemp(join(tmpdir(), "pi-search-"));
    if (files.size >= 8) {
      const first = files.keys().next().value;
      await rm(files.get(first), { force: true });
      files.delete(first);
    }
    const path = join(dir, ++serial + ".txt");
    await writeFile(path, text, { flag: "wx", mode: 0o600 });
    files.set(key, path);
    return path;
  }

  return {
    save(text) {
      // Serialize writes so concurrent tools share one directory and file budget.
      pending = pending.then(() => store(text)).catch(() => undefined);
      return pending;
    },
    async close() {
      closed = true;
      await pending;
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}
