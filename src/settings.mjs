import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { anonymousSources, searches } from "./search.mjs";
import { readers } from "./page.mjs";

export const catalogs = { search: searches, read: readers };

const minChars = 500, maxChars = 30000;
export const charRange = `${minChars}–${maxChars}`;
export function validMaxChars(value) {
  return Number.isInteger(value) && value >= minChars && value <= maxChars;
}

export function load(path) {
  let json;
  try {
    json = readFileSync(path, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw Error("Cannot read search/settings.json");
  }
  try {
    const raw = JSON.parse(json ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error();
    const config = {
      search: [...anonymousSources],
      read: ["http", "jina", "keenable"],
      width: "auto",
      ...raw,
    };
    if (config.publicUrls !== undefined) {
      if (!Array.isArray(config.publicUrls)) throw Error();
      config.publicUrls = config.publicUrls.map(value => {
        if (typeof value !== "string") throw Error();
        const url = new URL(value);
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port) throw Error();
        url.hash = "";
        return url.href;
      });
    }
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
      (config.spillToFile !== undefined && typeof config.spillToFile !== "boolean") ||
      !["auto", 1, 2, 3].includes(config.width) ||
      (config.maxChars !== undefined && !validMaxChars(config.maxChars))
    )
      throw Error();
    return config;
  } catch {
    throw Error(`Invalid search/settings.json: check search/read IDs, publicUrls, spillToFile, width (auto or 1–3) and maxChars (${charRange})`);
  }
}

export function save(path, config) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp, path);
}
