import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, getAgentDir, readStoredCredential, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, Key, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { join } from "node:path";
import { catalogs, charRange, load, save, validMaxChars } from "./src/settings.mjs";
import { credential, DEFAULT_SEARCH_CHARS, search, searchCache } from "./src/search.mjs";
import { githubStatus, MAX_MATCH, readPage, pageCache } from "./src/page.mjs";
import { extractionFiles } from "./src/extractions.mjs";

const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
const query = Type.String({ minLength: 1, maxLength: 600 });
export default function (pi: ExtensionAPI) {
  let cache = pageCache(),
    queries = searchCache();
  let files: ReturnType<typeof extractionFiles> | undefined;
  function resetSession() {
    const closing = files?.close();
    files = undefined;
    cache = pageCache();
    queries = searchCache();
    return closing;
  }
  pi.on("session_shutdown", resetSession);
  pi.on("session_start", resetSession);
  const path = join(getAgentDir(), "search", "settings.json");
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
      "Read a public document (incl. PDF) or #section. Extracted text by default; match literals for excerpts. Character limit and offset. Untrusted. " +
      "Set links: true when you need the URL behind any link; never guess it. " +
      "If any needed fact is still unverified, try body for omitted HTML text or mobile for a different representation. Keep mobile: true when switching that view to body or recordId.",
    parameters: Type.Object({
      url: Type.String({ maxLength: 2048 }),
      mobile: Type.Optional(Type.Boolean({ description: "Try a mobile user agent. Direct HTTP only." })),
      body: Type.Optional(Type.Boolean({
        description: "Read broader HTML text including replies outside the article. Direct HTTP only.",
      })),
      links: Type.Optional(Type.Boolean({
        description: "Read body text with link URLs, which other http views omit. Combine with match. Direct HTTP only.",
      })),
      recordId: Type.Optional(Type.String({
        minLength: 1, maxLength: 256,
        description: "Check one exact embedded record ID against page text instead of body. Direct HTTP only.",
      })),
      match: Type.Optional(Type.Union([Type.String(), Type.Array(query, { minItems: 1, maxItems: MAX_MATCH })])),
      limit: Type.Optional(Type.Integer({ minimum: 1 })),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      reader: Type.Optional(Type.String({ description: `Try one reader if enabled: ${Object.keys(catalogs.read).join(", ")}.` })),
    }),
    async execute(_, params, signal, _update, ctx) {
      // Use Pi's output envelope, tightened to one byte per remaining token when space is low.
      const usage = ctx?.getContextUsage?.();
      const remaining = usage ? usage.contextWindow - (usage.tokens ?? 0) : Infinity;
      const maxBytes = Math.min(DEFAULT_MAX_BYTES, remaining);
      if (maxBytes < 4) throw Error("Not enough context to read. Compact first.");
      files ??= extractionFiles();
      return result(await readPage(params, load(path), signal, cache, files, { maxBytes, maxLines: DEFAULT_MAX_LINES }));
    },
  });
  pi.registerCommand("setup-search", {
    description: "Configure search sources, readers, parallelism and output limits",
    async handler(_, ctx) {
      if (!ctx.hasUI) {
        ctx.ui.notify("Requires interactive Pi", "warning");
        return;
      }
      const config = load(path);
      const gh = await githubStatus();
      const status = new Map<string, string>();
      for (const id of Object.keys(catalogs.search)) {
        status.set(id, credential(id, config, readStoredCredential).label);
      }
      // Catalog order is the starting layout, not permission to use a service.
      // Keep the enabled IDs authoritative even after manual JSON edits.
      const rows = (kind: "search" | "read") => {
        const active: string[] = config[kind];
        const recommended = Object.keys(catalogs[kind]);
        const saved = config.menuOrder?.[kind];
        const known = Array.isArray(saved) ? saved.filter((id) => recommended.includes(id)) : [];
        const ids = [...new Set([...known, ...recommended])];
        let next = 0;
        return ids.map((id) => {
          const enabled = active.includes(id);
          return { id: enabled ? active[next++] : id, enabled };
        });
      };
      const menu = { search: rows("search"), read: rows("read") };
      const state = () => JSON.stringify([menu, config.width, config.maxChars]);
      const initial = state();
      const apply = await ctx.ui.custom<boolean>((tui, theme, _keys, done) => {
        let kind: "search" | "read" = "search",
          cursor = 0;
        let hint = "";
        let chars: Input | undefined;
        return {
          invalidate() {},
          handleInput(data: string) {
            const options = menu[kind];
            hint = "";
            if (chars) {
              chars.handleInput(data);
              return tui.requestRender();
            }
            if (matchesKey(data, Key.escape)) return done(false);
            if (matchesKey(data, Key.enter)) return done(true);
            if (matchesKey(data, "c")) {
              chars = new Input({ prompt: "Chars: ", placeholder: "Keep current" });
              chars.onEscape = () => { chars = undefined; };
              chars.onSubmit = (value) => {
                const digits = value.trim();
                if (digits && (!/^\d+$/.test(digits) || !validMaxChars(Number(digits)))) {
                  hint = `Enter a whole number from ${charRange}.`;
                  return;
                }
                if (digits) config.maxChars = Number(digits);
                chars = undefined;
              };
            } else if (matchesKey(data, "d")) {
              delete config.maxChars;
            } else if (matchesKey(data, Key.tab)) {
              kind = kind === "search" ? "read" : "search";
              cursor = 0;
            } else if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
              cursor = (cursor + options.length - 1) % options.length;
            } else if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
              cursor = (cursor + 1) % options.length;
            } else if (data === " ") {
              options[cursor].enabled = !options[cursor].enabled;
            } else if (matchesKey(data, "p") && kind === "search") {
              config.width = config.width === "auto" ? 1 : config.width === 3 ? "auto" : config.width + 1;
            } else {
              const up = matchesKey(data, Key.shift(Key.up)) || matchesKey(data, Key.shift("k"));
              const down = matchesKey(data, Key.shift(Key.down)) || matchesKey(data, Key.shift("j"));
              if (up || down) {
                const to = cursor + (up ? -1 : 1);
                if (to < 0 || to >= options.length) hint = up ? "Already first." : "Already last.";
                else {
                  [options[cursor], options[to]] = [options[to], options[cursor]];
                  cursor = to;
                }
              }
            }
            tui.requestRender();
          },
          render(width: number) {
            const limit = config.maxChars === undefined
              ? `Chars: Default (search ${DEFAULT_SEARCH_CHARS}, no extra page cap)`
              : `Chars: ${config.maxChars} per search or page read`;
            if (chars) {
              return [
                theme.fg("accent", limit),
                `New limit for both search and page reads (${charRange})`,
                ...chars.render(width),
                theme.fg("warning", hint),
                "Enter Apply   Esc Back",
              ].map((line) => truncateToWidth(line, width));
            }
            const labels: Record<string, string> = catalogs[kind];
            let rank = 0;
            const page = kind === "search" ? "[Search]   Read" : " Search   [Read]";
            const mode =
              kind === "search"
                ? "Parallel: " + (config.width === "auto" ? "Auto" : config.width)
                : "Try in order";
            return [
              theme.fg("accent", "Pi Search   " + page + "   " + mode),
              limit,
              ...menu[kind].map(({ id, enabled }, i) => {
                const line =
                  (cursor === i ? "› " : "  ") +
                  (enabled ? "[" + ++rank + "]" : "[ ]") +
                  " " +
                  labels[id] +
                  (kind === "search" ? " · " + status.get(id) : id === "gh" ? " · " + gh : "");
                return theme.fg(cursor === i ? "accent" : enabled ? "text" : "dim", line);
              }),
              theme.fg("warning", hint || "Enabled services may receive queries or URLs. Fees may apply."),
              "↑↓ or j/k Select   Shift+↑↓ or J/K Reorder   Space Toggle   Tab Switch",
              (kind === "search" ? "p Parallel   " : "") + "c Edit chars   d Default chars   Enter Save   Esc Cancel",
              ...(kind === "search"
                ? [theme.fg("dim", "Auto: AI may combine keyless sources. Keys are not verified.")]
                : []),
            ].map((line) => truncateToWidth(line, width));
          },
        };
      });
      if (apply && state() !== initial) {
        const order: Record<string, string[]> = {};
        for (const kind of ["search", "read"] as const) {
          const ids = menu[kind].map((row) => row.id);
          config[kind] = menu[kind].filter((row) => row.enabled).map((row) => row.id);
          const recommended = Object.keys(catalogs[kind]);
          if (ids.some((id, i) => id !== recommended[i])) order[kind] = ids;
        }
        config.menuOrder = Object.keys(order).length ? order : undefined;
        save(path, config);
        ctx.ui.notify("Saved: " + path, "info");
      }
    },
  });
}
