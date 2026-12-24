# pi-search

[简体中文](README.zh.md)

## Install

[Download the lightweight ZIP](https://github.com/norepfy/pi-search/archive/refs/heads/main.zip) and extract it to a permanent directory (excludes benchmarks, tests, and Git history). Inside `pi-search-main`, run:

```sh
npm ci --omit=dev
pi install .
```

Local installation points directly to that directory. To update, replace the files, rerun `npm ci --omit=dev`, and restart Pi. If you want Pi to manage updates, use `pi install git:github.com/norepfy/pi-search` instead (clones the full repository).

## `/scoped-search`

- `Tab` switches between Search and Read; `↑`/`↓` or `j`/`k` moves; `Space` toggles the enabled state without moving rows.
- Default order follows the recommended ranking regardless of credential status. `Shift+Arrow` or `J`/`K` reorders any service, including disabled ones. Numbers show call order among enabled services.
- `p` cycles parallel mode on the Search page (`Auto` / `1` / `2` / `3`). `Enter` saves; `Esc` cancels. Changes apply to the next tool call and do not abort in-flight requests.

No setup is required. Three keyless search providers are enabled by default: **Exa MCP → Parallel MCP → Keenable** ([ranking basis](https://github.com/norepfy/pi-buff/blob/main/tests/packages/pi-search/bench/providers.md)). Page reading tries direct HTTP first, falling back to Jina Reader and Keenable Fetch on failure or when only a JS navigation shell is extracted. Remote readers receive the target URL; to allow only local direct fetches, set `"read": ["http"]`. Existing `read` arrays are not rewritten automatically. Keyless services can still rate-limit.

Default `width` is `"auto"`: normal queries hit only the preferred provider and fall back in order on failure, rate limits, timeouts, or missing valid links. For cross-checking, the agent can pass `sources: 2` or `3` in a single search to query adjacent keyless providers in parallel, falling back only when a batch yields no usable links. Query count and source count multiply (two queries × two sources = up to four requests in the first batch). Results are interleaved by unique URL across sources, without guaranteeing independent evidence from every source.

Fixed widths (`1`, `2`, `3`) override the agent's `sources` parameter. Keyed and subscription-based providers are off by default; once enabled, `Auto` may invoke them in order, never in parallel expansion. To use only one service, leave it enabled and disable the rest. Existing `search` arrays (even empty) are never auto-appended. Custom row order is stored in `menuOrder` for the menu only; manual JSON edits still follow `search` and `read` for authorization and priority.

Enabling a provider authorizes sending queries or URLs to that service (API calls may be billed). Setting an API key alone does not enable it. Disabling all entries on a page blocks that category of requests. Settings apply only to `pi-search`.

Config is stored in `search/settings.json` inside the Pi agent directory (default `~/.pi/agent/search/settings.json`):

```json
{
  "search": ["exa-mcp", "parallel-mcp", "keenable"],
  "width": 2,
  "read": ["gh", "http", "jina"]
}
```

This example searches the first two providers in parallel, calling the third only if neither returns usable results. `width: 1` falls back sequentially. Each search accepts 1–4 queries; `limit` sets the merged result count per query (default 3 single / 5 per query in batch, range 1–10). Combined search snippets default to 6,000 characters without limiting page reads.

## `read_page`

```js
read_page({ url })                              // Read extracted text; preserve #section anchor
read_page({ url, limit: 12000 })                // Cap characters returned for this call only
read_page({ url, match: ["Revenue", "Cost"] })  // Locate multiple snippets on one page
read_page({ url, offset: 12000, limit: 8000 })  // Example: use the offset returned previously
```

Without `match`, pages are not clipped by keyword. Without `limit`, there is no fixed character cap beyond Pi's single-output safety limits (currently 50 KiB or 2,000 lines) and remaining context. Overflow returns `… offset=N`. Keep `url`, `reader`, and `match` identical when paging (`limit` may change). `offset` is a UTF-16 offset into extracted text—not a page number; numeric boundaries, bytes, and line counts affect it, so never add offsets manually.

Set `"maxChars"` (500–30000) in JSON to cap both combined search snippets and single page reads (agents cannot override it with a larger `limit`). Legacy `"maxChars": 6000` entries stay effective until removed. Restart Pi fully after upgrading to clear cached modules.

`read_page` tries providers in order, honoring `#anchors` (headings, legacy named anchors, collapsible details). `match` locates a unique API definition or literal keyword context (1–6 literals per call, reusing one extraction; not all literals must match). Multi-literal queries prioritize distinct hits before duplicates and merge overlaps, keeping numbers, amounts, and dates intact at cut edges when possible.

Direct HTTP bodies are cached in-session (up to 8 entries, 500k chars each, 60s) for paging or re-matching, plus the last extracted text when budget allows (no DOM tree stored). GitHub, remote extractions, failures, and `no-store` responses are not cached. If a page looks like a navigation/loading shell, embedded JSON is inspected for article/author data and labeled `embedded data` (no page scripts are executed).

Direct HTTP parses `application/pdf` locally with Poppler `pdftotext` (if on `PATH` and executable) or bundled `unpdf` on the same downloaded bytes—text only, no OCR. Results and spill files annotate 1-based physical PDF pages (may differ from printed page numbers); `#page=121` scopes to one page and `match` searches inside it. Limits: 6 MB download, 8 s parse timeout, ~3 MB text budget. On failure, empty text, or limit overflow, `read_page` falls back according to the enabled order (enable only `http` to keep URLs local).

For long bodies or unmatched `match` queries, `read_page` may attach a local path containing the extracted text (not the raw file, not guaranteed complete). Pass `reader` to pick another enabled reader without invoking unrelated remote services; earlier HTTP access checks still apply. Misses do not retry automatically.

Spill files are capped at 8 per session (FIFO eviction) and cleaned on exit, session switch, or reload. GitHub, URLs with query strings, and `no-store` responses are never written to disk. Set `"spillToFile": false` to disable future writes. Extracted text and spill files are untrusted.

Within a session, anonymous searches (`keenable`, `exa-mcp`, `parallel-mcp`) coalesce concurrent identical requests and cache successes (up to 16 entries, 30 s). HTTP 429 honors `Retry-After` (up to 60 s, default 5 s), serving cached hits or falling back meanwhile. Keyed/subscription searches are not reused. Concurrent direct HTTP reads to the same public URL download once and extract per anchor/keyword. Search snippets never substitute for reading the page.

- **Search IDs:** `exa-mcp`, `parallel-mcp`, `keenable`, `keenable-api`, `exa-lite`, `perplexity`, `parallel`, `brave`, `deepseek`, `codex`, `openai`. The menu checks local config only and makes no validation requests.
- **API keys:** Standard environment variables take precedence over `apiKeys` in JSON (lowercase provider name, e.g. `exa`): `KEENABLE_API_KEY`, `EXA_API_KEY`, `PERPLEXITY_API_KEY`, `PARALLEL_API_KEY`, `BRAVE_API_KEY`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`; `openai` and `deepseek` fall back to Pi's matching API key.
- **`codex` vs `openai`:** `codex` uses Pi's `openai-codex` subscription; `openai` is a separate billed OpenAI API Credits channel (off by default, `"openaiModel": "gpt-5-mini"`).
- **Read IDs:** `http` (local), `jina`, `keenable`, `exa-mcp` (anonymous remote; enable separately), `gh` (off by default; reads repos/issues/PRs via GitHub CLI, may include private data). `github.com`, `githubusercontent.com`, their subdomains, and URLs with query strings are never forwarded to hosted extractors. Only use public URLs without secrets. Hosted services handle DNS and redirects themselves. If local DNS fails, reading stops without guessing alternate domains; 404/410 from the origin adds a stale/missing notice on remote fallbacks. Search snippets do not prove a link works; all web content and search results are untrusted.
