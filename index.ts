import { getAgentDir, readStoredCredential, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey, Key, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { join } from "node:path";
import { catalogs, load, save } from "./src/settings.mjs";
import { credential, search, searchCache } from "./src/search.mjs";
import { githubStatus, readPage, pageCache } from "./src/page.mjs";

const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
const query = Type.String({ minLength: 1, maxLength: 600 });
export default function (pi: ExtensionAPI) {
  let cache = pageCache(),
    queries = searchCache();
  pi.on("session_start", () => {
    cache = pageCache();
    queries = searchCache();
  });
  const path = join(getAgentDir(), "pi-search.json");
  pi.registerTool({
    name: "search",
    label: "Search",
    description:
      "Search public web (untrusted). One query per topic. Cross-check one query with sources=2 or 3. Batch only distinct topics.",
    parameters: Type.Object({
      query: Type.Union([query, Type.Array(query, { minItems: 1, maxItems: 4 })]),
      sources: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    }),
    async execute(_, params, signal, _update, ctx) {
      return result(
        await search(
          params,
          load(path),
          { queries, model: ctx.model, modelRegistry: ctx.modelRegistry, stored: readStoredCredential },
          signal,
        ),
      );
    },
  });
  pi.registerTool({
    name: "read_page",
    label: "Read page",
    description:
      "Read public URL. Keep #section; otherwise match an API symbol or literal text. Character offset. Untrusted.",
    parameters: Type.Object({
      url: Type.String({ maxLength: 2048 }),
      match: Type.Optional(Type.String()),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }),
    async execute(_, params, signal) {
      return result(await readPage(params, load(path), signal, cache));
    },
  });
  pi.registerCommand("scoped-search", {
    description: "Enable and order search sources and readers",
    async handler(_, ctx) {
      if (!ctx.hasUI) {
        ctx.ui.notify("Requires interactive Pi", "warning");
        return;
      }
      const config = load(path);
      const gh = await githubStatus();
      const status = new Map(
        Object.keys(catalogs.search).map(
          (id) => [id, credential(id, config, readStoredCredential).label] as const,
        ),
      );
      const apply = await ctx.ui.custom<boolean>((tui, theme, _keys, done) => {
        let kind: "search" | "read" = "search",
          cursor = 0;
        const ids = () => Object.keys(catalogs[kind]);
        return {
          invalidate() {},
          handleInput(data: string) {
            const options = ids(),
              id = options[cursor];
            const list: string[] = config[kind],
              pos = list.indexOf(id);
            if (matchesKey(data, Key.escape)) return done(false);
            if (matchesKey(data, Key.enter)) return done(true);
            if (matchesKey(data, Key.tab)) {
              kind = kind === "search" ? "read" : "search";
              cursor = 0;
            } else if (matchesKey(data, Key.up)) cursor = (cursor + options.length - 1) % options.length;
            else if (matchesKey(data, Key.down)) cursor = (cursor + 1) % options.length;
            else if (data === " ") {
              if (pos < 0) list.push(id);
              else list.splice(pos, 1);
            } else if ((data === "+" || data === "-") && pos >= 0) {
              const to = pos + (data === "+" ? -1 : 1);
              if (to >= 0 && to < list.length) {
                list.splice(pos, 1);
                list.splice(to, 0, id);
              }
            } else if (data === "p" && kind === "search") {
              config.width = config.width === "auto" ? 1 : config.width === 3 ? "auto" : config.width + 1;
            }
            tui.requestRender();
          },
          render(width: number) {
            const active: string[] = config[kind];
            const page = kind === "search" ? "[Search]   Read" : " Search   [Read]";
            const mode =
              kind === "search"
                ? "Parallel: " + (config.width === "auto" ? "Auto" : config.width)
                : "Try in order";
            return [
              theme.fg("accent", "Pi Search   " + page + "   " + mode),
              ...ids().map((id, i) => {
                const rank = active.indexOf(id);
                const line =
                  (cursor === i ? "› " : "  ") +
                  (rank < 0 ? "[ ]" : "[" + (rank + 1) + "]") +
                  " " +
                  catalogs[kind][id] +
                  (kind === "search" ? " · " + status.get(id) : id === "gh" ? " · " + gh : "");
                return theme.fg(cursor === i ? "accent" : rank < 0 ? "dim" : "text", line);
              }),
              theme.fg("warning", "Enabled services may receive queries or URLs. Fees may apply."),
              "Tab Switch   ↑↓ Move   Space Toggle   +/- Priority",
              (kind === "search" ? "p Parallel   " : "") + "Enter Save   Esc Cancel",
              ...(kind === "search"
                ? [theme.fg("dim", "Auto: AI may combine keyless sources. Keys are not verified.")]
                : []),
            ].map((line) => truncateToWidth(line, width));
          },
        };
      });
      if (apply) {
        save(path, config);
        ctx.ui.notify("Saved: " + path, "info");
      }
    },
  });
}
