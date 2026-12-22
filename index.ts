import { getAgentDir, readStoredCredential, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey, Key, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { join } from "node:path";
import { catalogs, load, save } from "./src/settings.mjs";
import { anonymousSources, credential, search, searchCache } from "./src/search.mjs";
import { githubStatus, readPage, pageCache } from "./src/page.mjs";
import { extractionFiles } from "./src/extractions.mjs";

const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
const query = Type.String({ minLength: 1, maxLength: 600 });
export default function (pi: ExtensionAPI) {
  let cache = pageCache(),
    queries = searchCache();
  let files: ReturnType<typeof extractionFiles> | undefined;
  pi.on("session_shutdown", async () => {
    await files?.close();
    files = undefined;
  });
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
      reader: Type.Optional(Type.String({ description: "Try one enabled reader by ID." })),
    }),
    async execute(_, params, signal) {
      files ??= extractionFiles();
      return result(await readPage(params, load(path), signal, cache, files));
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
      const configured = new Set<string>();
      const status = new Map<string, string>();
      for (const id of Object.keys(catalogs.search)) {
        const { key, label } = credential(id, config, readStoredCredential);
        if (key || (id === "codex" && label === "Signed in via Pi")) configured.add(id);
        status.set(id, label);
      }
      const apply = await ctx.ui.custom<boolean>((tui, theme, _keys, done) => {
        let kind: "search" | "read" = "search",
          cursor = 0;
        // Keep menu-only logic here: /reload can retain the previous .mjs exports.
        const group = (id: string) => (configured.has(id) ? 0 : anonymousSources.includes(id) ? 1 : 2);
        const searchRows = Object.keys(catalogs.search).sort((a, b) => group(a) - group(b));
        const ids = () => {
          const active: string[] = config[kind];
          const rows = kind === "search" ? searchRows : Object.keys(catalogs.read);
          return [...active, ...rows.filter((id) => !active.includes(id))];
        };
        const pdfEnabled = () => config.localPdf !== false;
        let hint = "";
        return {
          invalidate() {},
          handleInput(data: string) {
            const options = ids(),
              id = options[cursor];
            const list: string[] = config[kind],
              pos = list.indexOf(id);
            hint = "";
            if (matchesKey(data, Key.escape)) return done(false);
            if (matchesKey(data, Key.enter)) return done(true);
            if (matchesKey(data, Key.tab)) {
              kind = kind === "search" ? "read" : "search";
              cursor = 0;
            } else if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
              cursor = (cursor + options.length - 1) % options.length;
            } else if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
              cursor = (cursor + 1) % options.length;
            } else if (data === " ") {
              if (pos < 0) list.push(id);
              else list.splice(pos, 1);
              cursor = ids().indexOf(id);
            } else if (matchesKey(data, "p") && kind === "read") {
              config.localPdf = !pdfEnabled();
            } else if (matchesKey(data, "p")) {
              config.width = config.width === "auto" ? 1 : config.width === 3 ? "auto" : config.width + 1;
            } else {
              const up = matchesKey(data, Key.shift(Key.up)) || matchesKey(data, Key.shift("k"));
              const down = matchesKey(data, Key.shift(Key.down)) || matchesKey(data, Key.shift("j"));
              if (up || down) {
                const to = pos + (up ? -1 : 1);
                if (pos < 0) hint = "Press Space to enable this service first.";
                else if (to < 0 || to >= list.length) hint = up ? "Already first." : "Already last.";
                else {
                  [list[pos], list[to]] = [list[to], list[pos]];
                  cursor = to;
                }
              }
            }
            tui.requestRender();
          },
          render(width: number) {
            const active: string[] = config[kind];
            const page = kind === "search" ? "[Search]   Read" : " Search   [Read]";
            const mode =
              kind === "search"
                ? "Parallel: " + (config.width === "auto" ? "Auto" : config.width)
                : "Try in order   p Local PDF (HTTP): " + (pdfEnabled() ? "On" : "Off");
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
              theme.fg("warning", hint || "Enabled services may receive queries or URLs. Fees may apply."),
              "↑↓ or j/k Select   Shift+↑↓ or J/K Reorder   Space Toggle   Tab Switch",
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
