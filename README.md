<p align="center">
  <a href="https://github.com/norepfy/pi-buff"><img src="assets/pi-search.svg" width="96" height="96" alt="pi-search"></a>
</p>

<h1 align="center">pi-search</h1>

<p align="center">
  <a href="README.zh.md">简体中文</a> · <a href="https://github.com/norepfy/pi-buff">pi-buff</a>
</p>

Keyless web search, anchor-aware page reading, and local PDF extraction for [Pi](https://pi.dev/)—ordered fallback, zero setup required.

Default search chain: **Exa MCP → Parallel MCP → Keenable** ([ranking basis](https://github.com/norepfy/pi-buff/blob/main/tests/packages/pi-search/bench/providers.md)). Page reading tries direct HTTP first, then Jina Reader and Keenable Fetch on failure or empty extraction. Link text is a local result regardless of length.

## Install

```sh
pi install npm:pi-buff-search
```

Choose one source (Git alternative, also used by `pibuff`: `pi install git:github.com/norepfy/pi-search`, which clones the full repo). Before switching sources, remove the old one first in its original scope (`pi remove npm:pi-buff-search` or `pi remove git:github.com/norepfy/pi-search`).

<details>
<summary>Install from a lightweight ZIP instead</summary>

[Download the lightweight ZIP](https://github.com/norepfy/pi-search/archive/refs/heads/main.zip) (no benchmarks, tests, or Git history), extract it to a permanent directory, and run inside `pi-search-main`:

```sh
npm ci --omit=dev
pi install .
```

To update a local install, replace the files, rerun `npm ci --omit=dev`, and restart Pi.

</details>

## Quick example: `read_page`

```js
read_page({ url })                              // Extracted text; keeps #section anchor
read_page({ url, limit: 12000 })                // Cap characters for this call only
read_page({ url, match: ["Revenue", "Cost"] })  // Locate multiple snippets on one page
read_page({ url, offset: 12000, limit: 8000 })  // Use the offset returned previously
read_page({ url, body: true })                  // Include text outside the main article
read_page({ url, links: true, match: "Guide" }) // Show the URLs behind matching links
read_page({ url, mobile: true, body: true })    // Request the mobile representation
read_page({ url, mobile: true, recordId: "42" }) // Check a specific reply by exact ID
```

**If a needed fact is still unverified:** `mobile`, `body`, `links` and `recordId` are opt-in and only use enabled direct HTTP. Try `mobile: true` for a different representation even if the first read found some of the facts. Keep `mobile: true` when switching that view to `body` or `recordId`. Mobile changes the user agent, not cookies or login state. Body reads broader HTML text (ignoring section anchors), not rendered JavaScript. Direct HTTP text omits link targets; `links` is the body view with absolute URLs after link text, except those with recognized credentials. Instead of body or links, `recordId` looks for one unambiguous author/text pair on a matching embedded record, both also present in page text. It accepts limited JSON and data assignments without executing code or dumping state. This is evidence from the page, not authentication. A miss does not prove absence. These options are never tried automatically. Cacheable pages reuse the same response across views, not across user agents.

On the first result page of a non-mobile direct HTML read, an explicit screen alternate with a max-width condition can prompt you to try `mobile: true` on the same URL if evidence is missing. The advertised link is never shown or followed, and changing user agents may return the same content.

Direct HTTP decodes gzip responses before extracting text, with size limits on both the wire response and the decoded bytes.

By default, without `match` or `limit`, pages are bounded only by Pi's single-output safety limits (currently 50 KiB or 2,000 lines) and remaining context. Overflow returns `… offset=N`—a UTF-16 offset, not a page number; keep the same URL, reader, presentation, and match options and never add offsets manually. Restart Pi fully after upgrading to clear cached modules.

## `/setup-search`

> **Before enabling providers:** Checking a provider authorizes sending queries or URLs to that service (API calls may be billed). Setting an API key alone does not enable it. To keep page reads local-only, set `"read": ["http"]`. Keyless services can still rate-limit. All web content, search snippets, extracted text, and spill files are untrusted.

- `Tab` switches Search / Read · `↑`/`↓` or `j`/`k` moves · `Space` toggles without reordering
- `Shift+Arrow` or `J`/`K` reorders (including disabled items) · `p` on Search changes only parallelism (`Auto` / `1` / `2` / `3`)
- `c` on either tab edits `maxChars` (500–30,000). The same cap applies to all results in one search combined and to each page read. `Enter` applies the edit (blank keeps the current value); `Esc` discards it.
- `d` in the menu removes `maxChars`: search defaults to 6,000 characters, with no extra cap on page reads. Setting `6000` explicitly caps both.
- In the menu, `Enter` saves changes for the next call. `Esc` discards all changes. Neither affects calls in progress.

Config lives at `~/.pi/agent/search/settings.json` (Pi agent directory):

```json
{
  "search": ["exa-mcp", "parallel-mcp", "keenable"],
  "width": 2,
  "read": ["gh", "http", "jina"]
}
```

This searches the first two providers in parallel, falling back to the third only if neither returns usable results. Disabling all entries on a page blocks that category of requests. Settings apply only to `pi-search`.

<details>
<summary>Providers, API keys & safety rules</summary>

- **Search IDs:** Default menu order is informed by [NEEDLE](https://keenableai.github.io/needle/#top) (static snapshot `2026-12-28`, no live ranking dependency). Verified NEEDLE overall ranks: `perplexity` (83%), `keenable-api` (79%), `exa-lite` (77%), `brave` (76%), `parallel` (73%), `deepseek` (67%). Unranked local ordering: anonymous keyless endpoints `exa-mcp`, `parallel-mcp`, `keenable` (from local [providers.md](https://github.com/norepfy/pi-buff/blob/main/tests/packages/pi-search/bench/providers.md)), then `codex` and `openai`. The menu checks local config only and makes no validation requests.
- **API keys:** Standard env vars override JSON `apiKeys` (lowercase provider name, e.g. `exa`): `KEENABLE_API_KEY`, `EXA_API_KEY`, `PERPLEXITY_API_KEY`, `PARALLEL_API_KEY`, `BRAVE_API_KEY`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`. `openai` and `deepseek` fall back to Pi's matching API key.
- **`codex` vs `openai`:** `codex` uses Pi's `openai-codex` subscription; `openai` is a separate billed OpenAI API Credits channel (off by default, `"openaiModel": "gpt-5-mini"`).
- **Read IDs:** `http` (local), `jina`, `keenable`, `exa-mcp` (anonymous remote; enable separately), `gh` (off by default; reads repos/issues/PRs via GitHub CLI, may include private data).
- **Forwarding & origin rules:** GitHub URLs (`github.com`, `githubusercontent.com` and subdomains) and URLs with queries stay local by default. To allow an enabled hosted reader to fetch a public link, add e.g. `"publicUrls": ["https://example.org/news?page=2"]` to `search/settings.json`. Only that URL matches, including its full query but excluding the fragment. Never list signed links or secrets. Recognized credentials in queries or fragments (e.g. `xsec_token`, `access_token`, `signature`, `pwd`) and Agent Link invitations override this exception: public HTTPS origins only, no hosted reader, no search forwarding, no page cache or spill file, and credentials withheld in citations. This does not scrub the original message or tool arguments from Pi history. Unknown credential formats may not be recognized. This does not enable any service or send local content. Hosted services handle DNS and redirects themselves; if local DNS fails, reading stops without guessing alternate domains. Origin `404`/`410` adds a stale/missing notice on remote fallbacks. Search snippets do not prove a link works.

</details>

<details>
<summary>Parallelism, caps, caching, PDF & spill files</summary>

- **Parallelism & width:** Default `width: "auto"` hits the preferred provider and falls back on failure, rate limits, timeouts, or no valid links. Agents may pass `sources: 2` or `3` to query adjacent keyless providers in parallel (queries × sources multiply requests; 2×2 = up to 4). In parallel mode, each batch selects the first enabled entry per distinct provider in active order before same-provider alternatives (`exa-lite`/`exa-mcp`, `parallel`/`parallel-mcp`, `keenable-api`/`keenable`, `codex`/`openai`), keeping other enabled entries of the same provider as failure-only backups. Results interleave by unique URL across provider slots. Fixed widths (`1`, `2`, `3`) override `sources`; `width: 1` strictly follows active order one entry at a time. Keyed/subscription providers are off by default and never expand in parallel under `Auto`. Existing `search` and `read` arrays (even empty) are never auto-appended; `menuOrder` affects the menu only.
- **Caps:** 1–4 queries per search; `limit` is merged results per query (default 3 single / 5 batch, range 1–10). A tool’s `limit` cannot raise the `maxChars` cap.
- **`read_page` matching & PDF:** Honors `#anchors` (headings, legacy anchors, collapsible details). `match` takes 1–16 literals on one extraction (not all must match), prioritizing distinct hits, merging overlaps, and preserving numbers/dates at cut edges when possible. Direct HTTP parses `application/pdf` locally with Poppler `pdftotext` (if executable on `PATH`) or bundled `unpdf`—text only, no OCR, 1-based physical PDF page numbers, `#page=121` scoping, 6 MB download / 8 s parse / ~3 MB text budget. Falls back according to enabled order on failure/empty/overflow (use only `http` to keep URLs local).
- **Caching & spill files:** Direct HTTP caches up to 8 bodies (500k chars, 60 s) plus last extracted text (no DOM tree); GitHub, remote extractions, failures, and `no-store` responses are not cached. Page wording does not trigger fallback or prevent caching. Scripted pages with only navigation or controls can yield labelled `embedded data` from JSON without executing scripts. If the result is a waiting page, try another enabled `reader`. Anonymous searches (`keenable`, `exa-mcp`, `parallel-mcp`) coalesce concurrent identical requests and cache up to 16 successes (30 s); HTTP 429 honors `Retry-After` (up to 60 s, default 5 s). Keyed/subscription searches are not reused. Long bodies or unmatched `match` queries may write a local spill file (extracted text only; up to 8/session, FIFO eviction, cleaned on exit/switch/reload; disabled via `"spillToFile": false`; never written for GitHub, query strings, or `no-store`). Pass `reader` to pick another enabled reader without invoking unrelated remote services; misses do not retry automatically.

</details>
