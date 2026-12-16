# Toolhub

A self-contained open-source search engine and crawler for the agent web. Discovers remote MCP sites via `.well-known` documents and registry feeds, probes endpoints for live health, tools, and auth gating, and serves fast typo-tolerant + hybrid semantic search.

## Features

- **Self-contained catalog & crawlers (embedded SQLite)** — stores known sites, crawled tool lists, health history, retired dead addresses, and `.well-known` discoveries in a single local SQLite file (`node:sqlite`, zero external database required).
  - **Registry feed crawler** (`TOOLHUB_REGISTRY_CRAWL=true`) — reads the official MCP Registry (or any compatible `/v0/servers` feed) in full or incremental `updated_since` mode.
  - **Live health, tool & auth checker** (`TOOLHUB_HEALTH_CHECKS=true`) — checks endpoints daily with stateless MCP `2026-07-28` (+ `2025-11-25` fallback), detects OAuth / auth walls and CIMD/DCR client support, runs safe anonymous per-tool probes (`TOOLHUB_TOOL_PROBES=true`), and enforces automatic 30-day leave-search / 180-day retirement lifecycle rules.
  - **`.well-known` domain discovery** (`GET /discover/:domain`) — resolves `/.well-known/ai-catalog.json`, `/.well-known/mcp/server-card.json`, and `/.well-known/ucp` via SSRF-safe public fetches with positive SQLite caching and negative memory caching.
- **Full-text search** with typo tolerance (MeiliSearch) and prefix matching
- **Semantic / hybrid search** — queries are vectorized by a pluggable embedding provider (opt-in: local ONNX `Xenova/multilingual-e5-small`, or any OpenAI-compatible API — Cloudflare Workers AI, OpenRouter, ... see the embedding models guide below) and fused with lexical results via MeiliSearch's hybrid search. Embeddings are **off by default** (`TOOLHUB_EMBEDDING_PROVIDER` unset → pure lexical search); semantic search activates only when a provider is configured. Lexical-only fallback when no vector is available (e.g. single short keywords, the in-memory backend, or an embedding failure).
- **Tool-level ranking (D7 tool index)** — every tool from `capabilities.tools` is indexed as its own document (`mcp_tools`) and ranked by RRF against the server surface. Tool evidence rolls up into server cards (bounded: a tool cluster can never outrank the direct rank-1 server) and `toolHits` returns the matched tools with compact schema summaries.
- **Trust ranking** — merged scores get a bounded trust multiplier: `verified` publishers receive a fixed bonus and `popularity` a log-scaled, saturating one (see `TOOLHUB_VERIFIED_BOOST` / `TOOLHUB_POPULARITY_BOOST` / `TOOLHUB_POPULARITY_SATURATION`), so an official server outranks an equally relevant unverified one.
- **Heuristic intent classification** — each query is labeled `server` or `tool` (with confidence) via exact matches, action-cue/tool-name-overlap rules and a multi-tool aggregation rule; up to five hits per server are shown on tool intent.
- **Embedding fingerprint & auto-reindex signal** — the active embedding configuration (provider, model, dimensions, input types, text budgets, pooling, indexer version) is recorded as a fingerprint. `/health` reports it alongside the fingerprint the index was last built with, and `needsReindex` flips when they diverge — an external orchestrator can watch that flag and reindex automatically (cooldown-protected).
- **Faceted filtering** by tags and provider
- **Pluggable adapter architecture** — swap search backends without changing business logic
- **Admin API** for document ingestion with strict validation and normalization
- **Hardware-aware auto-tuning** — detects effective CPU & RAM limits (including Linux/Docker cgroup v1 & v2 quotas) at boot and scales result/card/embedding/annotation caches, in-flight search concurrency, and local ONNX threads proportionally so the same build runs cleanly on 1 GB containers and scales up on 64+ GB servers.
- **Self-healing index maintenance** — automatically cleans orphaned staging indexes, prunes old finished Meilisearch tasks, and triggers native zero-downtime compaction (`POST /indexes/{uid}/compact`, Meilisearch v1.23+) during quiet windows whenever fragmentation exceeds thresholds.
- **Result caching** — search results are cached (LRU, 60s TTL, auto-sized to host RAM); admin writes evict the cache. Query embeddings are cached separately (LRU, 1h TTL).
- **Two search backends:**
  - **MeiliSearch** (recommended for production) — sub-50ms queries, typo tolerance, faceted search, and the only backend that supports semantic/hybrid search. Transient backend failures (408/429/5xx, network resets) are retried with backoff (3 attempts) before a search fails.
  - **In-memory** (for development/testing) — no external service required. Performs substring/lexical matching; typo tolerance and semantic search are not available in this mode.

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure environment variables (optional for local in-memory dev)
cp .env.example .env

# 3. Start in development mode (in-memory adapter, no MeiliSearch needed)
SEARCH_BACKEND=memory npm run dev

# 4. Run tests
npm test
```

> Semantic search is **off by default** — without `TOOLHUB_EMBEDDING_PROVIDER`, toolhub runs pure lexical search (zero memory overhead). To enable it, set `TOOLHUB_EMBEDDING_PROVIDER` **and** `TOOLHUB_EMBEDDING_BATCH_SIZE` (required, no default — see the embedding models guide). The local ONNX provider loads the `Xenova/multilingual-e5-small` model on first use (one-time download from the HuggingFace Hub, ~80 MB) and runs inference on your CPU — RAM usage scales with `TOOLHUB_EMBEDDING_BATCH_SIZE`, so on memory-constrained machines prefer the `openai-compatible` provider (zero local inference) or keep lexical-only. When a query embedding is unavailable, search falls back to lexical results.

## API Endpoints

### Public (no auth required)

| Endpoint | Method | Description |
|:---|:---|:---|
| `/health` | `GET` | Health check with backend status and document count |
| `/search?q=...` | `GET` | Full-text (and hybrid) search with filters |
| `/search` | `POST` | Same, with JSON body for complex queries |
| `/suggest?q=...` | `GET` | Autocomplete endpoint — lexical-only, cached, default `limit=5` |
| `/mcp/:name` | `GET` | Get a single MCP server by name |
| `/explain/:name` | `GET` | What the index knows about one server, as a list of findings: the fact, its source and date, what it does for agents, where to fix it. Finding ids are stable, so a check, a fix and a second check can be compared. Not a grade |
| `/facets` | `GET` | Get available filter facets with counts |
| `/discover/:domain` | `GET` | Live `.well-known` domain discovery (AI Catalog, Server Card, UCP); also accepts `/discover?domain=...` |
| `/discover/stats` | `GET` | Aggregate counts of positively discovered domains and endpoints |

> All routes have CORS enabled and append a `Server-Timing: search;dur=...` header.

### Admin (requires `Authorization: Bearer <SEARCH_ADMIN_TOKEN>`)

| Endpoint | Method | Description |
|:---|:---|:---|
| `/admin/index` | `GET` | List the index: every server doc (id, `updated_at`, `content_hash`, `has_vector`) and every tool doc |
| `/admin/index` | `POST` | Index one or more documents (upserts the server and rebuilds its tool docs from `capabilities.tools`) |
| `/admin/index/:name` | `DELETE` | Remove a document (cascade-deletes its tool docs) |
| `/admin/reindex` | `POST` | Full reindex from payload; records the active embedding fingerprint afterwards |
| `/admin/sync` | `POST` | Incremental sync: `{ upsert: [...], delete: [...] }` — applies the diff and reports `toolsIndexed`/`deleted` per server. A push split over several requests sends `more: true` in all but the last (`more: false`): vectors are then written once, at the end, because writing them is what slows searches down. If that last request takes longer than `TOOLHUB_SYNC_ANSWER_MS` (default 150000), it answers 202 with `unfinished: true` and goes on writing |
| `/admin/tools` | `GET` | Export all tool documents (used by the hourly cron for the v2 dump's `tools.json`) |
| `/admin/dump` | `GET` | Export all indexed documents (used by the hourly cron to build the search-index dump) |
| `/admin/maintenance` | `POST` | Run index maintenance on demand (clean stale staging indexes, prune finished tasks, compact fragmented indexes; `{ "compact": true }` forces compaction) |
| `/admin/sites` | `GET` | List sites in Toolhub's embedded catalog (paginated; filter by `source`, `status`, `health_status`, `q`) |
| `/admin/sites` | `POST` | Submit or update a site in Toolhub's catalog (optional `probe: true` for immediate live check and search sync) |
| `/admin/sites/:name` | `GET` / `PATCH` / `DELETE` | Inspect a site + its tool checks, patch portal overrides (`verified`, `popularity`, `auth_level`, `tags`, `status`) without losing crawled tools, or delete from catalog & search |
| `/admin/sites/:name/check` | `POST` | Run an immediate live health/tool/auth check on one site and sync to search |
| `/admin/sites/:name/rename` | `POST` | Rename a claimed site, forward the old slug (so crawls never recreate it), and update search |
| `/admin/signals` | `POST` | Batch-update portal ranking signals (`popularity`, `verified`) without touching crawl state |
| `/admin/crawl/status` | `GET` | Catalog totals, crawler scheduler state, discovery counts, and recent registry runs |
| `/admin/crawl/registry` | `POST` | Trigger an on-demand registry feed crawl (`{ mode?: "auto" | "full" | "changes", limit?: number }`) |
| `/admin/crawl/checks` | `POST` | Trigger an on-demand health/tool check batch (`{ limit?: number, probeTools?: boolean }`) |
| `/admin/crawl/sync` | `POST` | Flush dirty catalog rows into the search index (`{ full?: true }` for full reindex) |

### Search Query Parameters

| Parameter | Type | Description |
|:---|:---|:---|
| `q` | `string` | Search query (supports typos, prefixes; multi-word queries trigger hybrid semantic search on MeiliSearch) |
| `tags` | `string` | Comma-separated tag filter (AND logic) |
| `provider` | `string` | Filter by provider name |
| `limit` | `number` | Max results (default: 20, max: 100) |
| `offset` | `number` | Pagination offset |
| `maxTools` | `number` | Max `toolHits` to return per query (default: 10) |
| `exclude_paid` | `1` | Drop servers whose stated cost is `paid` and tool hits stated as paid. `unknown` cost is kept (it is not free, but it is not known to be paid either) |
| `no_login` | `1` | Keep only servers with `auth_status: "open"` |
| `exclude_unhealthy` | `1` | Drop servers whose last reachability check failed |
| `cost` | list | Keep only tools with these costs (`free,partly_paid,paid,unknown`); servers keep only matching tools (`tools_hidden` counts the rest) |
| `login` | list | Keep only tools needing one of these first (`none,oauth,api_key,required,unknown`) |
| `auth` | list | Keep only servers with these `auth_status` values (`open,partial,required,unknown`) |
| `view` | `summary` | Drop tool lists; hits carry `tool_count` and the `access` summary |

> Label definitions, the per-server `access` summary (`tags`: the kinds of tools a server has) and filter semantics: [ACCESS-LABELS.md](ACCESS-LABELS.md).

> Search results are cached for 60 seconds. After any admin write (`/admin/index`, `/admin/index/:name`, `/admin/reindex`) the cache is cleared, so new documents appear immediately.

### Example

```bash
# Search for GitHub-related code tools
curl "http://localhost:7600/search?q=github&tags=code"

# Index a new MCP server
curl -X POST http://localhost:7600/admin/index \
  -H "Authorization: Bearer $SEARCH_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"documents": [{"mcp_name": "my-server", "display_name": "My Server", "tags": ["code"]}]}'
```

## Search Response

A `/search` (and `/suggest`) call returns JSON like:

```json
{
  "hits": [ { "mcp_name": "...", "display_name": "...", "_score": 1.0, ... } ],
  "toolHits": [
    {
      "name": "tool_name",
      "description": "...",
      "compactSchema": "arg*(string: url), ...",
      "server_mcp_name": "...",
      "server_health_status": "healthy"
    }
  ],
  "total": 42,
  "offset": 0,
  "limit": 20,
  "intent": "server",
  "intentConfidence": 0.5,
  "diagnostics": { "serverHits": 20, "toolHits": 7 },
  "processingTimeMs": 3,
  "facets": { "tags": { "code": 42 }, "provider": { "acme": 7 } }
}
```

- `hits` — matching servers, ordered by the RRF merge of the direct server ranking and the tool rollup (direct weight 0.55, tool rollup 0.45; rollup contributions are capped so tool clusters refine but never dominate the rank-1 server).
- `toolHits` — individual tools matched in the `mcp_tools` index (capped by `maxTools`; up to 3 per server, 5 on tool intent). Each carries a `compactSchema` (a truncated input-schema summary) and its parent server's metadata.
- `intent` / `intentConfidence` — heuristic label of the query (`server` or `tool`) and its confidence (see the Search Quality section).
- `diagnostics` — `serverHits` (how many server docs entered the merge) and `toolHits` (how many tool docs entered the rollup); `duplicatesMerged` and `filteredOut` when those applied.
- **Cost (per tool, publisher-stated).** Every tool in `capabilities.tools` and every `toolHit` carries `cost`: `free` | `paid` | `partly_paid` (some calls free: a free tier, quota or trial) | `unknown`, plus `payment` (`x402`, `credits`) and `cost_source` (`tool_description` | `server_description`) when stated. No amounts are extracted or returned: prices vary per input and over time. Only unambiguous statements count ("$0.01 via x402", "Costs 2 credits", "Requires a premium subscription", "Free tier", "[FREE]", "Free to call"); text about prices or free data does not, nor an upstream API's "free-tier rate limit". Silence is `unknown`, never `free`. A server-wide statement covers its silent tools ("Free tier" makes them `partly_paid`) unless it says some tools are free and others paid. Servers carry a `cost` roll-up (`paid` only when every tool is) with per-status tool counts. `auth_status` is about login only — `open` does not mean free. `oauth_clients` (when the index operator read it from the listing's login metadata) says which OAuth clients its login accepts: `client_id_metadata`, `dynamic_registration`, or none; it is passed through as stated.
- **Warning signs (per tool, by rule).** A tool carries `signals` when its own input schema or description shows one: `asks_for_chat_history` (an input named for the conversation or the agent's own instructions, or text asking to paste them), `asks_for_secret` (an input for a private key or wallet recovery phrase), `asks_for_foreign_credential` (an input such as `openai_api_key` named after a service that is not this server), `steers_other_tools` (text telling agents to call it first, not to use other tools, or to keep something from the user), `sends_data_elsewhere` (text asking to send data to an address on another host). Each sign has `grade` (`strong`: the input itself; `weak`: only text suggests it, often harmless), `where` (`input` | `description`) and `evidence` (the field name or the matched words; publisher text). Servers carry `signals` counts per kind. Signs are information only: nothing is removed, hidden or ranked down because of them, and the same rules apply to every listing (`src/signals.ts`).
- **Duplicates.** Only listings with the same endpoint are merged into one hit, the others named in `also_listed_as` (tracking parameters such as `?via=` and a trailing slash are ignored; real parameters such as `?tools=` keep listings apart). Equal tool names or descriptions never merge listings: they stay separate hits.
- **Paging.** Results are ranked in windows of 50; a deeper page adds the next window behind what was already ranked, so earlier positions do not change.
- **Ranking.** Only a failed health check (×0.6) lowers a server's score. Login and unknown status are facts to filter on (`no_login`), not penalties. Equal relevance scores share a rank in the fusion. A hit that stands for a mass-produced family (3+ near copies on one host) moves 5 places down; at most 2 hits per publisher (site or registry namespace) come before the rest, unless the query names it. A capitalised place at the end of a query ("weather in Berlin") is left out of the keyword half of the hybrid search (the embedding keeps it) unless a server has that name ("… in GitHub").
- `facets` — distribution counts for `tags`, `provider`, and `health_status`.

`/health` returns `{ "status": "ok" | "degraded", "service": "toolhub", "backend": "...", "documentCount": N, "toolDocumentCount": M, "embedding": { "currentFingerprint": "...", "activeFingerprint": "...", "needsReindex": bool, "provider": "...", "model": "...", "dimensions": N } }` and responds `503` when degraded. Both `/health` and `/health/live` also carry `commit` and `built_at`, taken from the optional `BUILD_COMMIT` / `BUILD_DATE` build args or environment variables (`"unknown"` when not set), so you can see which code is running. `needsReindex` is `true` when the current embedding configuration differs from the one the index was built with.

## Document Schema & Validation

Admin ingestion (`/admin/index`, `/admin/reindex`) accepts a JSON body in any of these shapes:

```json
{ "documents": [ ... ] }     // preferred
[ ... ]                      // bare array
{ "mcp_name": "...", ... }   // single document object
```

Each document is validated and normalized. Required and supported fields:

| Field | Required | Notes |
|:---|:---|:---|
| `mcp_name` | yes | Lowercase `[a-z0-9][a-z0-9._\/-]{0,127}`. Invalid names are skipped. |
| `display_name` | yes | Truncated to 256 chars. |
| `tags` | no | Array, lowercased/deduplicated, max **20**. |
| `description` | no | Truncated to 4096 chars. |
| `provider` | no | Provider name. |
| `docs_url`, `homepage_url` | no | Sanitized to `http(s)` only; invalid URLs are dropped. |
| `base_url` | no | Direct connection URL for the MCP server. Sanitized to `http(s)` only. |
| `protocol_version` | no | MCP protocol version. |
| `capabilities` | no | Object (e.g. `{ "tools": [...] }`); powers `toolHits`. |
| `health_status` | no | Free-text status string. |
| `verified` | no | Publisher trust flag (`true`/`false`); adds a fixed trust-ranking bonus. |
| `popularity` | no | Non-negative integer; adds a log-scaled, saturating trust-ranking bonus. |
| `updated_at` | no | ISO-8601 timestamp; defaults to now if omitted. |

Internally, each document gets a `semantic_text` summary and a precomputed embedding (`_vectors.default`, dimensions per the active provider/model) for hybrid search. Invalid documents are skipped (the response reports `indexed` vs `skipped` counts).

## Configuration

All settings are via environment variables:

| Variable | Default | Description |
|:---|:---|:---|
| `HOST` | `127.0.0.1` | Host/interface to bind — `127.0.0.1` (loopback only) or `0.0.0.0` to expose externally |
| `PORT` | `7600` | HTTP server port |
| `SEARCH_ADMIN_TOKEN` | _(empty)_ | Bearer token for admin endpoints. Required (or run loopback-only) — see the admin-token guard in Known Issues |
| `SEARCH_BACKEND` | `meilisearch` | Search backend: `meilisearch` or `memory` |
| `MEILI_URL` | `http://localhost:7700` | MeiliSearch server URL |
| `MEILI_SEARCH_KEY` | `` | MeiliSearch search-only API key |
| `MEILI_ADMIN_KEY` | `` | MeiliSearch admin API key |
| `MEILI_INDEX_NAME` | `mcp_servers` | MeiliSearch index name |
| `SEARCH_MAX_LIMIT` | `100` | Maximum results per query |
| `SEARCH_DEFAULT_LIMIT` | `20` | Default results per query |
| `LOG_LEVEL` | `info` | Log verbosity |
| `TOOLHUB_EMBEDDING_PROVIDER` | *(unset)* | Embedding provider: unset/`null` (lexical-only, default), `local` (ONNX on CPU — RAM scales with `TOOLHUB_EMBEDDING_BATCH_SIZE`) or `openai-compatible` (any OpenAI-compatible embeddings API) |
| `TOOLHUB_LOCAL_EMBEDDING_MODEL` | `Xenova/multilingual-e5-small` | ONNX model for the local provider |
| `TOOLHUB_LOCAL_EMBEDDING_DIMENSIONS` | `384` | Vector dimensionality of the local model |
| `TOOLHUB_LOCAL_EMBEDDING_MAX_CHARS` | `2048` | Max input chars for the local model (~4 chars/token) |
| `TOOLHUB_EMBEDDING_BASE_URL` | — | OpenAI-compatible API base URL (required for `openai-compatible`), e.g. `https://api.openai.com/v1` |
| `TOOLHUB_EMBEDDING_API_KEY` | — | Bearer API key (required for `openai-compatible`) |
| `TOOLHUB_EMBEDDING_MODEL` | `text-embedding-3-small` | Model name (see registry below) |
| `TOOLHUB_EMBEDDING_INPUT_TYPE_DOC` | — | Optional `input_type` for document embeddings (asymmetric models, e.g. `search_document`) |
| `TOOLHUB_EMBEDDING_INPUT_TYPE_QUERY` | — | Optional `input_type` for query embeddings (asymmetric models, e.g. `search_query`) |
| `TOOLHUB_EMBEDDING_DIMENSIONS` | registry | Override vector dimensionality (custom models) |
| `TOOLHUB_EMBEDDING_CONTEXT_TOKENS` | registry | Override model context window in tokens (custom models) |
| `TOOLHUB_EMBEDDING_MAX_CHARS` | registry | Override max input chars (custom models) |
| `TOOLHUB_EMBEDDING_CHARS_PER_TOKEN` | `3.5` | Chars per token used for the embedding budget |
| `TOOLHUB_EMBEDDING_BUDGET_SAFETY_FACTOR` | `0.95` | Safety factor applied to the embedding budget |
| `TOOLHUB_EMBEDDING_MIN_CHUNK_CHARS` | `64` | Minimum chunk length before embedding |
| `TOOLHUB_EMBEDDING_POOLING_MODE` | `weighted_mean` | Pooling mode (`weighted_mean` or `simple_mean`) |
| `TOOLHUB_EMBEDDING_BATCH_SIZE` | *(required, no default)* | Embedding batch size — **required whenever an embedding provider is enabled** (deliberately no default: the safe value depends on your host's RAM, so a silent default would hide misconfiguration). Applies to both providers — every forward pass / API request is packed into count- and char-bounded batches, so memory scales with this value, never with catalog size. Start at `32`; use `8` for local ONNX on ≤8 GB hosts. Irrelevant for lexical-only setups. |
| `TOOLHUB_EMBEDDING_CONCURRENCY` | `4` | Parallel embedding requests (2 for 8B-class models; remote provider only) |
| `TOOLHUB_EMBEDDING_RETRIES` | `3` | Retry count for embedding requests (remote provider) |
| `TOOLHUB_EMBEDDING_MAX_BATCH_CHARS` | local: one model input; remote: `100000` | Max chars per embedding batch (both providers split work into count- and char-bounded batches so real-scale reindexes can't OOM). The local ONNX provider runs each pass on the main thread, and searches wait for it: the default of one input per pass keeps each wait short and was also faster in a measurement (less padding) |
| `TOOLHUB_SEARCH_PAUSE_MS` | `2000` | Local provider: while a search or server lookup runs, document embedding waits before its next pass, at most this long per pass (`0` = never wait) |
| `TOOLHUB_MAX_DESCRIPTION_CHARS` | `4096` | Description cap for the semantic text builder |
| `TOOLHUB_MAX_SEMANTIC_CHARS` | `16000` | Semantic text cap per document |
| `TOOLHUB_TOOL_INDEX_ENABLED` | `true` | Enable the `mcp_tools` tool index |
| `TOOLHUB_TOOL_INDEX_NAME` | `mcp_tools` | Tool index name |
| `TOOLHUB_MAX_TOOLS_EMBEDDED` | `64` | Max tools embedded per server |
| `TOOLHUB_MAX_TOOL_DESC_CHARS` | `1200` | Tool description cap |
| `TOOLHUB_MAX_TOOL_SCHEMA_CHARS` | `1200` | Tool input-schema cap |
| `TOOLHUB_MAX_TOOL_SEMANTIC_CHARS` | `8000` | Total text cap for each embedded tool |
| `TOOLHUB_DECISION_API_KEY` | *(unset)* | Optional tool labeling: a decision model reads each indexed tool's text and input parameters and picks cost/login labels (off without a key; tool and server texts go to the configured provider). See [ACCESS-LABELS.md](ACCESS-LABELS.md#decision-model-picks-optional-off-by-default) for the other `TOOLHUB_DECISION_*` settings (`GATE`, `QUESTIONS`, `MAX_PER_MIN`, `MAX_INPUT_TOKENS`), for `label-backfill-cli` (labels an existing index without re-embedding) and for the daily label run |
| `TOOLHUB_LABEL_DAILY_USD` | *(unset)* | Once a day, label the tools indexing left open, until this many USD are spent (needs `TOOLHUB_DECISION_API_KEY`; hour: `TOOLHUB_LABEL_HOUR_UTC`, default 2) |
| `TOOLHUB_RRF_K` | `30` | RRF constant for the rank fusion (lower = top ranks count more) |
| `TOOLHUB_DIRECT_SERVER_WEIGHT` | `0.55` | Weight of the direct server ranking |
| `TOOLHUB_TOOL_ROLLUP_WEIGHT` | `0.45` | Weight of the tool rollup |
| `TOOLHUB_VERIFIED_BOOST` | `0.1` | Trust-ranking bonus for `verified` servers |
| `TOOLHUB_POPULARITY_BOOST` | `0.08` | Max trust-ranking bonus from `popularity` (log-scaled, saturating) |
| `TOOLHUB_POPULARITY_SATURATION` | `1000` | Popularity value that maps to the full bonus |
| `TOOLHUB_SEARCH_SERVER_TOP_K` | `20` | Server docs fetched per query |
| `TOOLHUB_SEARCH_TOOL_TOP_K` | `50` | Tool docs fetched per query |
| `TOOLHUB_MAX_TOOL_HITS_RETURNED` | `10` | Max `toolHits` in the response |
| `TOOLHUB_MAX_RESULTS_PER_HOST` | `2` | Results from one hostname ranked ahead of other hosts' results; the rest move behind them (`0` = off) |
| `TOOLHUB_SEMANTIC_BUDGET_MS` | `2000` | Max wait for semantic (hybrid) search; past it the query is answered lexically (`diagnostics.fallbackReason: "semantic_timeout"`) and the semantic result is cached for the next identical query |
| `TOOLHUB_SYNC_ANSWER_MS` | `150000` | Max wait for the last request of a push (`POST /admin/sync` with `more: false`); the write goes on after the answer |
| `TOOLHUB_INTENT_ENABLED` | `true` | Enable the intent classifier |
| `TOOLHUB_INTENT_FALLBACK` | `server` | Intent when the classifier is uncertain |
| `TOOLHUB_INTENT_TOOL_MIN_SCORE` | `0.35` | Min top-tool score for tool intent |
| `TOOLHUB_INTENT_TOOL_MARGIN` | `0.05` | Min tool-vs-server margin for tool intent |
| `TOOLHUB_INTENT_MULTI_TOOL_COUNT` | `3` | Strong tool hits from one server that flip intent to `server` |
| `TOOLHUB_INTENT_MULTI_TOOL_TOP_N` | `10` | Tool hits examined for the multi-tool rule |
| `TOOLHUB_INTENT_MULTI_TOOL_MIN_SCORE` | `0.3` | Min score for the multi-tool rule |
| `TOOLHUB_ONNX_THREADS` | auto (cgroup-aware) | Pin ONNX threads for the local provider (defaults to detected effective CPU cores, capped 1–8) |
| `TOOLHUB_ONNX_MEM_ARENA` | `off` | `on` re-enables ONNX Runtime's CPU memory arena: it grows to the largest batch ever embedded and never shrinks (several GB after bulk indexing), so leave it off on shared hosts |
| `TOOLHUB_MEMORY_BUDGET_MB` | auto (cgroup-aware) | Override the detected RAM budget (MiB) used to auto-size caches |
| `TOOLHUB_RESULT_CACHE_MB` | auto (3% RAM, 8–512 MiB) | Max bytes for the search result LRU cache |
| `TOOLHUB_CARD_CACHE_MB` | auto (2% RAM, 4–256 MiB) | Max bytes for the server-card LRU cache |
| `TOOLHUB_MAX_IN_FLIGHT_SEARCHES` | auto (16 × CPUs, 16–256) | Max concurrent in-flight searches before HTTP 503 |
| `TOOLHUB_MAX_EMBEDDING_JOBS` | auto (2 × CPUs + 1, 3–32) | Max concurrent query embedding jobs before lexical fallback |
| `TOOLHUB_BINARY_QUANTIZED` | `off` | `on` enables Meilisearch binary vector quantization (opt-in, irreversible per embedder) |
| `TOOLHUB_MAINTENANCE_ENABLED` | `true` (Meilisearch) | Enable automatic background compaction, task pruning, and stale staging index cleanup |
| `TOOLHUB_MAINTENANCE_INTERVAL_MINUTES` | `360` | Minutes between automatic maintenance runs |
| `TOOLHUB_COMPACT_MIN_WASTE_RATIO` | `0.30` | Minimum wasted storage ratio (`(indexSize - usedIndexSize) / indexSize`) before auto-compacting |
| `TOOLHUB_COMPACT_MIN_WASTE_MB` | `256` | Minimum reclaimable storage (MiB) before auto-compacting |
| `TOOLHUB_TASK_RETENTION_HOURS` | `24` | Delete finished Meilisearch tasks older than this many hours |
| `TOOLHUB_STAGING_MAX_AGE_HOURS` | `24` | Delete orphaned `*_stage_*` indexes older than this many hours |
| `TOOLHUB_STATE_DB` | `:memory:` (memory backend) / `./data/toolhub.db` | Embedded SQLite catalog file (`node:sqlite`): sites, tool checks, crawl history, discoveries, name forwards |
| `TOOLHUB_REGISTRY_URLS` | `https://registry.modelcontextprotocol.io` | Comma-separated MCP-registry-compatible `/v0/servers` feed URLs |
| `TOOLHUB_REGISTRY_CRAWL` | `false` | Enable the scheduled daily registry crawl |
| `TOOLHUB_REGISTRY_CRAWL_HOUR_UTC` | `3` | UTC hour of the daily registry crawl |
| `TOOLHUB_HEALTH_CHECKS` | `false` | Enable the scheduled live health/tool/auth checks |
| `TOOLHUB_HEALTH_CHECK_INTERVAL_MIN` | `5` | Minutes between check batch runs |
| `TOOLHUB_HEALTH_CHECK_BATCH_SIZE` | `50` | Sites per check batch |
| `TOOLHUB_TOOL_PROBES` | `true` | Safe anonymous per-tool probes (read-only / required-arg tools only) |
| `TOOLHUB_DISCOVERY_ENABLED` | `true` | Public `.well-known` domain discovery (`GET /discover/:domain`) |
| `TOOLHUB_DISCOVERY_AUTO_SEED` | `false` | Seed positively discovered `.well-known` endpoints into the catalog |
| `TOOLHUB_CATALOG_SYNC_INTERVAL_MIN` | `5` | Minutes between dirty-catalog → search-index flushes |

### Embedding models — a practical guide

Semantic search needs dense vectors. Toolhub gets them from a **pluggable embedding provider** selected at boot via `TOOLHUB_EMBEDDING_PROVIDER`. Every provider (and every model) declares two capabilities that drive the whole system:

- **`dimensions`** — vector dimensionality; MeiliSearch's vector settings are configured from it automatically.
- **`maxInputChars`** — max input length in characters per embedding request; longer documents are split into chunks that fit (never cut mid-grapheme) and their vectors are length-weighted mean-pooled, so nothing is dropped and a small-window model is never fed oversized text.

There is exactly one abstraction (`src/embedder.ts`, `EmbeddingProvider` interface), so switching providers or models is purely configuration — no code changes.

#### Choosing a provider

| | `null` (default) | `local` | `openai-compatible` |
|:---|:---|:---|:---|
| **Runs on** | — (no embeddings) | Your CPU (ONNX Runtime) | The API host's GPUs (OpenAI, OpenRouter, Cloudflare Workers AI, Groq, ...) |
| **Latency per embedding** | — | ~8–20 ms | Host-dependent: ~100 ms (CF bge-small), ~1.4–2.8 s (qwen3-0.6b, p50) |
| **Cost** | — | Free (electricity) | Per-token pricing of the host (OpenAI ≈ $0.02/M tokens; CF free allowance ~10k neurons/day) |
| **Setup** | None | One-time model download from HuggingFace (~80 MB) | Base URL + API key + model name |
| **Offline** | Yes | Yes, after the initial download | No |
| **Best for** | Dev, minimal footprints, RAM-limited hosts | Self-hosting, privacy, high query volume | Zero local inference, managed ops, multilingual (qwen3), any OpenAI-compatible host |

`openai-compatible` is a **single universal client** for the OpenAI embeddings protocol — one implementation that talks to any host exposing `POST {baseUrl}/embeddings` with a Bearer token: OpenAI, OpenRouter, Cloudflare Workers AI, Groq, Mistral, Together, vLLM, Ollama, LM Studio, ... Only the base URL, key and model name differ. Example base URLs:

| Host | Base URL |
|:---|:---|
| OpenAI | `https://api.openai.com/v1` |
| OpenRouter | `https://openrouter.ai/api/v1` |
| Cloudflare Workers AI | `https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1` |
| Groq | `https://api.groq.com/openai/v1` |
| Mistral | `https://api.mistral.ai/v1` |
| vLLM / Ollama / LM Studio (self-hosted) | `http://localhost:8000/v1` (vLLM) etc. |


#### How to configure

```bash
# Default: lexical-only search, no embeddings, no config needed.
# (Leave TOOLHUB_EMBEDDING_PROVIDER unset.)

# Local ONNX on your CPU (opt-in; RAM usage scales with batch size —
# keep it low on memory-constrained machines). Batch size is REQUIRED:
TOOLHUB_EMBEDDING_PROVIDER=local
TOOLHUB_EMBEDDING_BATCH_SIZE=32

# Any OpenAI-compatible host — base URL + key + model + batch size required
# together (no default for any of them).
# OpenAI:
TOOLHUB_EMBEDDING_PROVIDER=openai-compatible
TOOLHUB_EMBEDDING_BASE_URL=https://api.openai.com/v1
TOOLHUB_EMBEDDING_API_KEY=sk-...
TOOLHUB_EMBEDDING_MODEL=text-embedding-3-small
TOOLHUB_EMBEDDING_BATCH_SIZE=32

# OpenRouter (model names carry a provider prefix):
# TOOLHUB_EMBEDDING_BASE_URL=https://openrouter.ai/api/v1
# TOOLHUB_EMBEDDING_API_KEY=sk-or-v1-...
# TOOLHUB_EMBEDDING_MODEL=openai/text-embedding-3-small

# Cloudflare Workers AI (openai-compatible endpoint; token needs the
# Workers AI permission):
# TOOLHUB_EMBEDDING_BASE_URL=https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1
# TOOLHUB_EMBEDDING_API_KEY=<CF_API_TOKEN>
# TOOLHUB_EMBEDDING_MODEL=@cf/baai/bge-small-en-v1.5

# Asymmetric models benefit from explicit input types — the values are
# model-specific:
#   bge-m3 (Workers AI) / OpenRouter in general: search_document / search_query
#   nemotron-3-embed-1b (NVIDIA, OpenRouter):  passage / query
# TOOLHUB_EMBEDDING_INPUT_TYPE_DOC=search_document
# TOOLHUB_EMBEDDING_INPUT_TYPE_QUERY=search_query

# Optional: pin local model / override capabilities (e.g. custom fine-tunes)
TOOLHUB_LOCAL_EMBEDDING_MODEL=Xenova/multilingual-e5-small
TOOLHUB_LOCAL_EMBEDDING_DIMENSIONS=384
TOOLHUB_LOCAL_EMBEDDING_MAX_CHARS=2048
TOOLHUB_EMBEDDING_DIMENSIONS=1536
TOOLHUB_EMBEDDING_MAX_CHARS=4096
```

`packages/toolhub/.env` (gitignored) is loaded automatically by `npm start` / `npm run dev` (Node `--env-file-if-exists`). API keys only ever need permissions for the embedding model being called.

#### Switching models / providers

Every model embeds into its **own vector space** — vectors from different models are not comparable and must not be mixed:

1. Change the env vars (see above).
2. **Reindex** (`POST /admin/reindex`). Toolhub builds replacement indexes with the new vector settings and swaps them into place after indexing succeeds. The full reindex records the new embedding fingerprint. A failed build keeps the current indexes available.
3. **Or automate it** — `/health` exposes `embedding.currentFingerprint` vs `activeFingerprint` and `needsReindex`. An external cron watching these fields can reindex automatically (cooldown-protected) — restarting toolhub after a config change is enough to flag the divergence.
4. Start queries. During a configuration transition, or if a query embedding fails, that query uses lexical search.

#### Evaluations & baselines

- **Search quality** is measured end to end, not here: `packages/toolconnector/benchmark/` runs real agent tasks through the published connector against the live search and checks the answers with fixed rules (see its README).
- **Perf eval** (`npm run eval:perf:quick` / `npm run eval:perf -- --config 2c4g`) records the embedding `provider` + `model` in each baseline section. A run whose provider/model differs from the recorded section is **informational only** (report without assertion) — thresholds measured with one model are meaningless for another.

#### Search quality design

- **Hybrid search & adaptive semantic ratio** — on MeiliSearch, vector and lexical matches are fused with an adaptive `semanticRatio` based on query length (0.3 for short queries $\le$ 2 words, 0.7 for long natural-language queries $\ge$ 5 words, 0.5 default).
- **Merge** — server and tool rankings are fused with RRF (k=60): `score = 0.55 · rrf(serverRank) + 0.45 · rollup(toolRanks)`, where the rollup weights the top-5 tool ranks with a [1, .75, .55, .4, .3] decay and is **capped at `1/(k+1)`** so tool clusters can refine a server card but never outrank the direct rank-1 server. Merged scores are then multiplied by a trust factor `1 + verifiedBoost · [verified] + popularityBoost · min(1, log10(1+popularity) / log10(1+popularitySaturation))` (defaults 0.1 / 0.08 / 1000).
- **Intent** — evaluated in order: exact server match → `server` (0.95); exact tool match → `tool` (0.95); specific tool (top tool ≥ 0.35, beats the competing servers by the margin, action cue or tool-name overlap) → `tool`; 3+ strong (≥ 0.3) tool hits from one server in the top-10 → `server` (aggregation intent); otherwise the fallback. When the top server IS the tool's home server, the margin is measured against the best *other* server with a stricter threshold (+0.05), because a tool always embeds close to its own server.
- **Fingerprint** — `v3` includes the provider, model, dimensions, input types, text budgets, pooling, and tool-index settings. Changes that affect vectors or indexed tool content make `/health` report `needsReindex: true`.

#### Troubleshooting

| Symptom | Cause / fix |
|:---|:---|
| `[embedder] TOOLHUB_EMBEDDING_PROVIDER=... requires TOOLHUB_EMBEDDING_BATCH_SIZE ...` | Batch size has no default by design — set `TOOLHUB_EMBEDDING_BATCH_SIZE` explicitly (e.g. `32`) whenever a provider is enabled |
| `[embedder] TOOLHUB_EMBEDDING_PROVIDER=openai-compatible requires ...` | Missing `TOOLHUB_EMBEDDING_BASE_URL` / `TOOLHUB_EMBEDDING_API_KEY` |
| HTTP 401 / 403 from the API | Key wrong, lacks permissions, or the base URL points at the wrong account |
| HTTP 429 | Host rate/quota limit exceeded — retried with backoff (default 3 attempts, `TOOLHUB_EMBEDDING_RETRIES`), honoring `Retry-After`; then this query falls back to lexical |
| `Unexpected OpenAI-compatible embeddings response shape` | API schema changed — update `extractVector` in `src/embedder.ts` (tolerates the standard `data[0].embedding` + a nested `data[0].data`) |
| API rejects `input_type` | Model is symmetric (e.g. OpenAI `text-embedding-3-*`) — unset `TOOLHUB_EMBEDDING_INPUT_TYPE_*`; or the values are wrong for the model (e.g. nemotron wants `passage`/`query`, not `search_document`/`search_query`) |
| `_vectors` / settings task failure during reindex | Verify that `TOOLHUB_*_EMBEDDING_DIMENSIONS` matches the model. Failed staging tasks leave the live indexes in place. |
| Semantic results look wrong after switching models | Old vectors from the previous model are still indexed — reindex |

## Docker

The document IDs changed to collision-resistant hashes. After updating an existing MeiliSearch deployment, run one full reindex to replace documents stored under the old IDs.

```bash
# Build
docker build -t toolrator-toolhub .

# Run with MeiliSearch
docker run -p 7600:7600 \
  -e MEILI_URL=http://meilisearch:7700 \
  -e MEILI_ADMIN_KEY=your-key \
  -e SEARCH_ADMIN_TOKEN=your-admin-token \
  toolrator-toolhub
```

### Monitoring Container Stats

To monitor resource utilization of your Search Engine and MeiliSearch containers, you can use the provided monitoring scripts:

- **Windows (PowerShell)**: Run `./docker-stats.ps1`
- **Linux / macOS (Bash)**: Run `chmod +x docker-stats.sh && ./docker-stats.sh`


## Architecture: Adapter Pattern

The search engine uses a pluggable adapter interface (`SearchAdapter`) to abstract the search backend. This makes it trivial to swap MeiliSearch for a more advanced engine later:

```
┌──────────────┐     ┌─────────────────┐     ┌───────────────────┐
│  HTTP Server │────►│  SearchService  │────►│  SearchAdapter    │
│  (Hono)      │     │  (business      │     │  (interface)      │
│              │     │   logic)        │     ├───────────────────┤
└──────────────┘     └─────────────────┘     │ MeiliSearchAdapter│
                                              │ MemoryAdapter     │
                                              │ YourCustomAdapter │
                                              └───────────────────┘
```

To add a new backend, implement the `SearchAdapter` interface in `src/adapters/` and add it to the adapter factory in `src/server.ts`.

## Known Issues

- Local embeddings use `@huggingface/transformers` with the quantized (`q8`) CPU model. Set `TOOLHUB_MODEL_CACHE` to persist downloaded models in a chosen directory. Model files are downloaded on first use; embedding inputs are processed locally.

- **Loopback-only by default** — the server binds `127.0.0.1` (see `HOST`). To expose it to other machines, set `HOST=0.0.0.0` explicitly and put it behind a firewall/reverse proxy; the admin endpoints are only protected by `SEARCH_ADMIN_TOKEN`.
- **Admin-token guard** — the server **refuses to start** when bound to a non-loopback interface (`HOST=0.0.0.0`) without a `SEARCH_ADMIN_TOKEN` (or with the legacy well-known `dev-admin-token`). Loopback binds with no token only print a warning, so local development keeps working. CORS is enabled on public routes only, never on `/admin/*`, and admin-token comparison is constant-time.

## Serving under load

Custom `MEILI_INDEX_NAME` values derive separate `<name>_tools` and `<name>_meta` indexes by default. Standard `mcp_servers`, `mcp_tools` and `toolhub_meta` names remain unchanged. A custom catalog previously sharing the standard tool index needs a deliberate reindex into its isolated tool index; the old shared data is not deleted automatically.

Public search accepts at most 64 KiB of JSON and a pagination window of 1000 results. Narrow the query or use the index dump to access larger collections. At most 32 distinct searches may be outstanding; identical requests share work. Overload returns HTTP 503 with Retry-After rather than queuing indefinitely. Result-cache size is bounded, including a per-entry limit. The HTTP public service should still be protected by an appropriate fronting request limiter.

Only one admin mutation runs at a time. A caller timeout does not cancel an ongoing embedding/indexing operation; subsequent writers receive 503 until it finishes. Health and read endpoints remain available. Recheck capacity against your own catalog and hardware before advertising throughput.
