import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { anonymousSources, searches } from "./search.mjs";
import { readers } from "./page.mjs";

export const catalogs = { search: searches, read: readers };
// Keep enabled rows in execution order; credentials only affect the disabled rows.
export function menuRows(kind, active, configured) {
  const other = Object.keys(catalogs[kind]).filter((id) => !active.includes(id));
  if (kind === "search") {
    const group = (id) => (configured.has(id) ? 0 : anonymousSources.includes(id) ? 1 : 2);
    other.sort((a, b) => group(a) - group(b));
  }
  return [...active, ...other];
}

export function load(path) {
  let json;
  try {
    json = readFileSync(path, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw Error("Cannot read pi-search.json");
  }
  try {
    const raw = JSON.parse(json ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error();
    const config = {
      search: [...anonymousSources],
      read: ["http", "jina", "keenable"],
      width: "auto",
      maxChars: 6000,
      ...raw,
    };
    for (const [kind, items] of Object.entries(catalogs)) {
      const ids = config[kind];
      if (
        !Array.isArray(ids) ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => typeof id !== "string" || !Object.hasOwn(items, id))
      )
        throw Error();
    }
    if (
      !["auto", 1, 2, 3].includes(config.width) ||
      !Number.isInteger(config.maxChars) ||
      config.maxChars < 500 ||
      config.maxChars > 30000
    )
      throw Error();
    return config;
  } catch {
    throw Error("Invalid pi-search.json: check search/read IDs, width (auto or 1–3) and maxChars (500–30000)");
  }
}

export function save(path, config) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp, path);
}
