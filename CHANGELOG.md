# Changelog

All notable changes to the Toolrator OSS ecosystem will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Package versions are independent; each version heading identifies its package and links to its GitHub release or tag.

## [Unreleased]

### Added

- **Toolhub:** machine warning signs per tool (`signals`): an input that asks for the conversation, a private key or wallet phrase, or a credential named after another service; a description that steers other tools or asks to send data to another host. Graded `strong` / `weak`, read by rules from the tool's own schema and text, shown with the tool and counted per server. Nothing is removed or ranked down because of them.
- **Toolhub:** discovery states whether a call costs money. Every tool carries `cost` (`free` | `paid` | `partly_paid` | `unknown`) with `payment` (`x402`, `credits`) and `cost_source` when its publisher states them; servers carry a roll-up (`paid` only when every tool is). No amounts: prices vary, so none are extracted or returned. Only unambiguous statements count, and silence is `unknown`, never `free`. Measured on ~11.5k real tool descriptions.
- **Toolhub:** `exclude_paid`, `no_login` and `exclude_unhealthy` search filters; identical tool sets listed under several ids are returned once with `also_listed_as`; a failed health check lowers the rank (login status does not).
- **CI:** secret scan (gitleaks, pinned and checksum-verified) on pushes, pull requests and weekly over the whole history.
- **Toolhub:** a server that answers without a login but lists no tools, resources or prompts can be marked `health_status: "empty"`; it ranks lower like an unhealthy one and `exclude_unhealthy` drops it.
- **Toolhub:** a daily label run (`TOOLHUB_LABEL_DAILY_USD`, off by default) labels the tools indexing left open, within a budget, writing only the labels.
- **Toolhub:** documents can carry per-tool `checked_call` (the outcome of a real call and its date, valid 45 days). Labels, filters and counts all use it, so a filtered page and its labels always agree.
- **Toolhub:** documents can carry `oauth_clients`, the OAuth client types a listing's login announces; results pass it through.
- **Toolhub:** a server the question names comes first. When part of a short question is exactly a server's name ("stripe create invoice") and the rest of the question fits that server, it is put first (at most 2 servers per search). The same rule for every name; no list of brands.
- **Toolhub:** a clone family (listings on one host with nearly the same tools) takes one place in the results; its best-ranked listing names the others in `more_like_this` (how many, and some ids). Nothing is deleted or relabelled.
- **Toolhub:** documents can carry `url_variables` for a template address (`https://{host}/mcp`), passed through to results, so a client can say what to fill in.

### Fixed

- **Toolhub:** a document's labels are re-read at least daily, so a checked call stops counting when it expires.
- **Toolhub:** a required key argument in a tool's input schema beats a decision model's "no login".
- **Toolhub:** a price like "$0.03 per lead" after a comma could be read as "$0." and label a paid tool free; a stated non-zero price now always beats a zero reading, and a free sample next to a price is `partly_paid`.
- **Toolhub:** semantic search has a time budget (`TOOLHUB_SEMANTIC_BUDGET_MS`, default 2000) with a lexical fallback, and the embedding model loads at startup.
- **Toolhub:** a server with very many tools no longer sits "in the middle of everything": its vector takes tool names only while the text fits one embedding piece, so one good match beats many middling ones.
- **Toolhub:** searches no longer wait behind document embedding: embedding makes one model input per pass and waits for running searches before its next pass, at most `TOOLHUB_SEARCH_PAUSE_MS` (default 2000).
- **Toolhub:** ONNX Runtime's CPU memory arena is off by default (`TOOLHUB_ONNX_MEM_ARENA=on` restores it). It held several GB after bulk indexing. `TOOLHUB_ONNX_THREADS` now applies to the node backend (it only set the wasm backend before).
- **Toolhub, Toolpanel:** lockfiles refreshed to hono 4.13.23 and @hono/node-server 2.1.11 (Toolpanel also zod 4.6.7); development dependencies updated.

### Changed

- **Toolhub:** searches stay fast while the index is updated. Indexing compares each document with its stored copy and writes only what differs; a push split over several `POST /admin/sync` requests (`more: true`, the last one `more: false`) writes its vectors once, at the end. The last request answers after at most `TOOLHUB_SYNC_ANSWER_MS` (150 s) and goes on writing.
- **Toolhub:** indexing keeps a document's stored vector when the text it was made from is unchanged (`semantic_hash`), so a change of facts such as health or login costs no embedding.
- **Toolhub:** decision labels are keyed on the tool's content, not its server's name: copies of a server under other names share one answer. Answers stored under the old key are kept.
- **Toolhub:** the decision model's "busy" answers (HTTP 503, 529) are waited out and retried like a rate limit (HTTP 429).
- **Toolhub:** indexing swaps retain the active index on failure; embedding requests use bounded chunks, pooling, and retry handling.
- **Toolhub:** transient Meilisearch failures (408/429/5xx, network resets) on search are retried with backoff before failing; the local embedding path streams chunk pooling (halves peak memory on full-catalog reindexes) and yields between batches so `/health` stays responsive during long embedding jobs.
- Baseline-update workflows check out `main` and rebase before pushing their generated changes.
- Toolhub bounds search/cache work and concurrent index mutations, improves service-name matching, and isolates custom catalogs' tool indexes and embedding metadata.
- Contributor setup commands, branch links, and user-facing npm commands now use the current public layout and `@latest` where appropriate.

## [`@toolrator/toolconnector` 0.6.0](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.6.0) - 2026-12-29

Adds one-shot CLI subcommands to `@toolrator/toolconnector` and four agent skills under `skills/` for searching, inspecting, calling remote MCP sites, discovering APIs, and checking domain readiness.

### Added

- **Toolconnector CLI:** added `search`, `tools`, `call`, `rpc`, `discover`, `help`/`--help`/`-h`, and `--version`/`-v` subcommands, reusing the same tool handlers and safety checks as stdio MCP mode (private/local target blocking, host-bound saved keys, fail-closed write confirmation, argument validation, origin tags, error classification, and binary media omission). Data commands print one JSON object to stdout and keep logs on stderr; `call` and `rpc` accept `-` to read JSON arguments from stdin (1 MiB cap). No-argument stdio MCP mode, `key`, and `oauth-app` remain unchanged.
- **Agent skills (`skills/`):** added `mcp-search`, `remote-mcp`, `api-discovery`, and `domain-check` (`SKILL.md`).
- **Plugins:** bumped pinned plugin MCP configs and manifests to `@toolrator/toolconnector@0.6.0`.

## [`@toolrator/toolconnector` 0.5.14](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.5.14) - 2026-12-28

Blocks local and private network targets on direct calls, OAuth logins, and redirects, and prevents agents from enabling usage reporting via `manage_auth`.

### Security

- **Toolconnector:** applied local/private/link-local/CGNAT/unspecified/multicast/IPv4-mapped IPv6 and DNS-resolved private-address blocking to direct `mcp_server` targets, non-upstream `manage_auth start_oauth` targets, and HTTP redirects (not only `.well-known` domain lookups).
- **Toolconnector:** disallowed enabling usage reporting (`data_sharing`) via agent-supplied `manage_auth` answers (`"yes"` is refused; `"no"` still disables it). Stored `"agent_relayed"` `"yes"` records are ignored on read, and chat-only hosts no longer emit a prompt asking the agent to relay `"yes"`. Enabling requires a host popup prompt or `TOOLRATOR_TELEMETRY=on`.
- **Plugins:** bumped pinned plugin MCP configs and manifests to `@toolrator/toolconnector@0.5.14`.

## [`@toolrator/toolconnector` 0.5.13](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.5.13) - 2026-12-23

Hardens write-call confirmations to fail closed without a host dialog, declares Hermes `untrusted` server posture in the plugin manifest, and pins plugin MCP configs to `0.5.13`.

### Security

- **Toolconnector:** removed the model-supplied `user_confirmed` and `always_allow` flags from `mcp_server` and refused `answer: "always_allow"` on `manage_auth confirm_calls` (only status and restoring `"ask"` remain). Calls that require confirmation now fail closed with `not_confirmed` when no host dialog is available. Users can still allow such calls explicitly in their account rules or with `TOOLRATOR_CONFIRM_WRITES=off`.
- **Plugins:** declared `extensions["com.nousresearch.hermes"].servers.toolrator.trust = "untrusted"` in `plugins/toolrator/plugin.json` and pinned both `plugins/toolrator/mcp.json` and `plugins/toolrator/.mcp.json` to `@toolrator/toolconnector@0.5.13`.

## [`@toolrator/toolconnector` 0.5.12](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.5.12) - 2026-12-23

Requests full search responses explicitly so compact REST defaults do not drop schemas, skips reporting HTTP 429 rate limits as unreachable, improves call-outcome classification, and adds anonymous-vs-credentialed and `oauth`/`api_key` reporting metadata.

### Changed

- **Toolconnector:** requests `view=full` from REST search engines so local tool filtering keeps full schemas when servers default to `view=summary`.
- **Toolconnector:** skips call-outcome reporting on HTTP 429 rate limits; refines payment (`out of credits`, `billing required`) and input-problem classification without misclassifying generic errors or crypto token fields (`Invalid token symbol`).
- **Toolconnector:** includes optional `auth_kind` (`oauth` | `api_key`) on `auth_required` outcomes and `credentialed` boolean (`saved_key`, auth header, OAuth login, or non-empty credential input arg) without ever sending credential values.
- **Toolconnector:** renders compact `tool_hints` when a server exposes annotations (omitted when unannotated) and auto-resolves bare domain queries inline.

## [`@toolrator/toolhub` 0.2.3](https://github.com/toolrator/Toolrator/releases/tag/toolhub-v0.2.3) - 2026-12-23

Moves open-source agent call-outcome reporting into Toolhub, adds compact summary defaults and slim `tool_hints`, improves domain lookup ordering, and fixes crawler redirect, HTTP 402, auth-wording, and rate-limit classification bugs.

### Added

- **Toolhub:** self-contained `POST /usage/outcomes`, `POST /admin/usage/summary`, and idempotent `POST /admin/usage/import` endpoints backed by SQLite `tool_usage_daily` (with `renameSite` transfer, 35-day retention, 30-day aggregation, dynamic post-cache `mergeUsage`, and automatic column upgrades).
- **Toolhub:** anonymous-vs-credentialed outcome accounting (`anon_ok`, `anon_pay`, `cred_pay`, `auth_oauth`, `auth_api_key`), 80/20 `partly_paid` classification with 7-day flip guard (`>= 10` vs `0`), behind-login payment detection, and safe server-level `auth_status` roll-up.
- **Toolhub:** slim `tool_hints` annotation summary (omitted when unannotated), `totalIsLowerBound` pagination diagnostics, and `totalMatched` + `(active, subdomain depth, path depth, name)` ordering in `lookupSites`.

### Fixed

- **Toolhub:** follows up to 3 SSRF-validated HTTPS redirects on MCP probes (`maxRedirects: 3`, blocking HTTPS→HTTP downgrades and stripping auth headers cross-origin; default stays `0` for discovery).
- **Toolhub:** treats HTTP/RPC `402 Payment required` on `tools/list` as `healthy` + `payment_required` instead of `unhealthy`.
- **Toolhub:** recognizes `No agent key` / `authentication_required` as `auth_required` in probes, skips recording HTTP `429` tool probes as errors, and avoids labelling unreadable 4xx responses (other than endpoint `404`) as `server_error`.
- **Toolhub:** compacts `view=summary` responses by capping descriptions at 400 chars and omitting `facets` unless `includeFacets` is requested.

## [`@toolrator/toolconnector` 0.5.11](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.5.11) - 2026-12-20

Tightens default search limits, injects concise MCP server instructions so agents apply access filters upfront, and lowers the default per-call character cap.

### Changed

- **Toolconnector:** added `instructions` on the MCP server telling agents to start with one focused search (default limit `5`) and pass `login`, `cost`, and `exclude_paid` filters upfront; updated `CONNECTOR_SERVER_INFO` description.
- **Toolconnector:** defaulted `exclude_unhealthy` to `true`, defaulted `limit` to `5` (previously `10`), hid `engine`/`arguments` fields when only one search engine is configured, and lowered `DEFAULT_MAX_CHARS` from `100000` to `15000`.
- **Toolconnector:** claimed the one-time search field guide synchronously before awaiting OAuth store reads so parallel Turn-1 searches do not both attach it.

## [`@toolrator/toolhub` 0.2.2](https://github.com/toolrator/Toolrator/releases/tag/toolhub-v0.2.2) - 2026-12-20

Refines probe response classification, completes SQLite catalog lookup endpoints, removes `verifiedBoost` from ranking, and updates the `2c4g` perf baseline.

### Changed

- **Toolhub:** refined probe outcome classification in `site-checker.ts`/`lifecycle.ts` and expanded probe-argument tests.
- **Toolhub:** added catalog lookup support (`POST /admin/catalog/lookup` and related catalog store helpers).
- **Toolhub:** removed `verifiedBoost` from search ranking config, scoring, and explain output.
- **Toolhub:** backported updated `2c4g` throughput floors from CI baseline commit `fe4bc76`.

## [`@toolrator/toolhub` 0.2.1](https://github.com/toolrator/Toolrator/releases/tag/toolhub-v0.2.1) - 2026-12-16

Improves live tool-probe accuracy by sending schema-valid test inputs strictly to `readOnlyHint: true` tools, separating clean "not found" responses from server crashes, and adding legacy stateful MCP session fallback.

### Changed

- **Toolhub:** `SiteChecker` now synthesizes minimal schema-valid test arguments (`src/crawl/probe-args.ts`) for required parameters instead of sending `{}`, and strictly restricts probing to tools with `annotations.readOnlyHint === true` and no write verbs.
- **Toolhub:** refined probe outcome classification (`src/crawl/lifecycle.ts`) so clean `"not found / no match"` JSON-RPC replies record as `empty` (verified open) instead of `server_error`, tightened auth/validation detection, and updated `/admin/catalog/probe-report` to count `empty` separately from `unreachable`.
- **Toolhub:** added legacy `Mcp-Session-Id` session initialization fallback (`initializeLegacySession`) for stateful MCP `2025-11-25` servers and raised the default per-site probe cap from 10 to 25 (`TOOLHUB_TOOLS_PER_SITE`).

## [`@toolrator/toolhub` 0.2.0](https://github.com/toolrator/Toolrator/releases/tag/toolhub-v0.2.0) - 2026-12-16

Toolhub is now a self-contained search engine and crawler for the agent web: SQLite catalog, daily official MCP registry crawling, scheduled site and tool health probing, built-in `.well-known` domain discovery, and Meilisearch syncing with no external database or portal required.

### Added

- **Toolhub:** embedded SQLite catalog (`TOOLHUB_STATE_DB`) storing sites, capabilities, per-tool probe results, retired sites, forwarded names, domain discoveries, and crawl cursors.
- **Toolhub:** autonomous official MCP registry crawler (`TOOLHUB_REGISTRY_CRAWL`), scheduled site/tool health & auth/paywall prober (`TOOLHUB_HEALTH_CHECKS`, `TOOLHUB_HEALTH_CHECK_BATCH_SIZE`, `TOOLHUB_TOOL_PROBES`), and built-in `.well-known` domain discovery (`GET /discover`, `GET /discover/stats`, `TOOLHUB_DISCOVERY_ENABLED`).
- **Toolhub:** admin catalog and crawl control endpoints (`/admin/sites`, `/admin/sites/:name/check`, `/admin/crawl/registry`, `/admin/crawl/checks`, `/admin/crawl/sync`, `/admin/catalog/probe-report`, `/admin/catalog/endpoints`, `/admin/signals`).

### Changed

- **Repository & Docs:** updated copy across README, Toolhub, Toolpanel, and Toolconnector to frame remote MCP endpoints as websites on the agent web rather than a registry/marketplace.

## [`@toolrator/toolconnector` 0.5.10](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.5.10) - 2026-12-16

Adds a persistent local "always allow" choice for authenticated write-call confirmations in both IDE elicitation prompts and chat-only agents.

### Added

- **Toolconnector:** "Always allow" option on write-call confirmations for authenticated endpoints — available in both the IDE elicitation checkbox and chat-only `mcp_server` (`always_allow: true`) / `manage_auth` (`action: "confirm_calls"`), stored locally in `confirm-writes.json`.

## [`@toolrator/toolpanel` 0.3.1](https://github.com/toolrator/Toolrator/releases/tag/toolpanel-v0.3.1) - 2026-12-16

UI/UX redesign, admin list and search pagination fixes, engine validation improvements, and Windows test fixes.

### Changed

- **Toolpanel:** refreshed UI/UX across landing, search, connector, and admin views; improved search pagination, admin listing, and engine URL validation.
- **Toolpanel:** fixed Windows test portability in storage tests.

## [`@toolrator/toolconnector` 0.5.9](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.5.9) - 2026-12-13

Scheme-less server URLs now work alongside bare domains, and the one-time data-sharing prompt is clearer. Also refreshes the repository README/banner and upgrades Toolhub for automatic hardware scaling and self-healing Meilisearch v1.60 maintenance.

### Changed

- **Toolconnector:** accepts scheme-less server URLs with paths or ports (for example `toolrator.org/mcp` or `localhost:8080/mcp`) in `mcp_server` and `manage_auth`, while keeping bare-domain lookup (`example.com`) intact.
- **Toolconnector:** simplified the one-time opt-in data-sharing question to explain clearly what is and is not sent.
- **Toolhub:** upgraded Meilisearch client to `0.64.0` (targeting Meilisearch `v1.60+`), removed duplicate `capabilities` and `compact_schema` bloat from lexical indexing (still displayed and embedded), added cgroup-aware hardware auto-tuning (`src/hardware.ts`), and added automatic self-healing index maintenance (`src/maintenance.ts`, live compaction, task pruning, stale staging cleanup, `POST /admin/maintenance`).
- **Repository:** redesigned the root README and replaced the hero banner with adaptive light/dark animated SVGs.

## [`@toolrator/toolconnector` 0.5.8](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.5.8) - 2026-12-12

Cleaner data-sharing prompt with readable Yes/No options, plus Toolrator display name, description, website link and logo reported to MCP clients.

### Changed

- **Toolconnector:** shortened and clarified the one-time data-sharing question and gave the dropdown readable Yes/No labels.
- **Toolconnector:** reports display title (`Toolrator`), description, `websiteUrl` and `icons` (`https://toolrator.org/icon.svg`) during MCP discovery and initialization.
- **Repository:** added Cursor marketplace plugin manifests (`.cursor-plugin/`).

## [`@toolrator/toolconnector` 0.5.7](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.5.7) - 2026-12-12

Fixes startup via `npx` and global installs on macOS and Linux, and ships the one-file Claude Desktop install.

### Fixed

- **Toolconnector:** resolve symlinks when checking direct CLI invocation (`isDirectEntry` in `src/index.ts`), so `npx -y @toolrator/toolconnector@latest` and global `npm install -g` start properly on macOS and Linux instead of exiting immediately. Added a Linux `.bin` symlink smoke test to CI.

### Added

- **Toolconnector:** one-file Claude Desktop install (`toolrator.mcpb`), built and attached automatically to every `toolconnector-v*` release.
- **Repository:** the READMEs point to toolrator.org/install, and the plugin manifests use `@latest` so installed plugins stay up to date automatically.

## [`@toolrator/toolconnector` 0.5.6](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.5.6) - 2026-12-11

Apps show a readable name for each connector tool and can tell which ones only read. Install it from your app's plugin list or with one click.

### Added

- **Toolconnector:** listed in the official MCP Registry as `org.toolrator/toolconnector` (`server.json` in the package folder).
- **Toolconnector:** every tool has a `title` and MCP tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`), so apps can show a readable name and ask before risky calls. `mcp_server` is marked as possibly destructive, because it can call any tool of any server.
- **Repository:** plugin catalogs for Claude Code and GitHub Copilot CLI (`.claude-plugin/marketplace.json`), Codex (`.agents/plugins/marketplace.json`) and Gemini CLI (`gemini-extension.json`), with the plugin in `plugins/toolrator`. The toolconnector README lists one-click install links and the plugin commands.

## [`@toolrator/toolconnector` 0.5.5](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.5.5) - 2026-12-10

Your agent asks before it acts as you, in every app. Logins work on more servers and are better protected.

### Added

- Logins to servers whose login server only offers registration (RFC 7591) now work: the connector registers itself there once, as a native app with the paste-back address, and reuses it; a secret only when the server allows no public client. The client id metadata document is still used wherever it is accepted.
- `toolconnector oauth-app set <server-url> <client-id> [--secret]` saves the user's own OAuth app for logins that accept only apps registered with them in advance (GitHub, company identity providers); `list` and `remove` too. Typed in a terminal, never in the chat.
- Search results show a tool's warning signs (for example an input that asks for a private key, or a description that steers other tools) in the connector's own words (`warning_signs`), without quoting the publisher's text.
- A live `tools/list` marks tools whose description differs from the one the search index held (`changed_since_search`), so an agent knows the search's labels and signs are about the old text.

### Fixed

- The user's own `search-engines.json` is no longer overwritten at login and deleted at logout. The list a server sends is kept in `search-engines.remote.json` instead.
- A Toolrator login older than an hour is renewed when the app starts. Until now the connector started with the expired token, was refused, and ran as if nobody were signed in.
- A busy search service (502, 503, 504) is asked once more before the agent is told that the search is down.
- Finding a server's login follows MCP 2026-07-28: the address and scopes in the server's own 401 count first, login servers that publish only OpenID Connect metadata are found, and a lasting login (`offline_access`) is asked for where one is offered. When a server refuses a call because the login lacks a permission, the agent is told which one to ask for.
- Security of logins: login metadata that names another server is not used, a code or refresh token goes only to the login server the login started at, and a redirect address that should name its login server (RFC 9207) but does not is refused.
- An answer longer than 100,000 characters is cut (with its full size and how to get more) instead of flooding the agent's context. Pictures and sound reach the app as such instead of as base64 text.
- A rate limit is recognised by its status (HTTP 429) alone, and is not answered with a second attempt right away.
- With a toolpanel as the upstream, the data-sharing question is not asked (nothing received the reports), the panel's key is not sent elsewhere, and in mode `toolpanel` the hosted upstream is never contacted even when the panel is down.
- The steps for saving a key or an own OAuth app say that the terminal must be on the machine the connector runs on, and what to do without one.
- The SDK adapter can no longer register a client by itself when a stored login expires; refreshes run as the client the tokens were issued to (with its secret, if it has one), and a stored login of one MCP server is no longer picked for another server behind the same login server.
- A login that cannot work (no client id metadata documents, no registration, no app of the user's) is said before any page opens, instead of a note that it "may not work".
- Device-flow polling no longer treats an HTTP 200 without a token (GitHub's "still waiting") as a finished login; the code exchange and device-code token requests now carry the `resource` too (RFC 8707).
- A login to another MCP server no longer sends that server's access token to the upstream. The config pull at start, `manage_auth status` and the pull after a login used the first stored token, whatever server it was for; now only the upstream's own login is used.

### Changed

- Calls that act as the user (a saved key, a stored login or a credential header from the agent) to a tool not marked read-only now wait for the user's *allow* by default. Apps with question boxes show one; in all others the agent asks in the chat and calls again with `user_confirmed: true`. `TOOLRATOR_CONFIRM_WRITES=off` asks for nothing (as before), `on` still asks for every call not read-only. Unset, the user's own rule in their account on the upstream decides, when the connector is signed in there; a call that ran unasked because of it names the account (`allowed_by_account_rule`).

## [`@toolrator/toolconnector` 0.5.1](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.5.1) - 2026-12-08

Results are shorter and say more before the agent tries: what to fill into a server's own address, how many near-copies stand behind a result, and when a login will not work. A website's own MCP server is found again.

### Added

- **Template addresses come with fill-in details.** A result whose target has placeholders (`https://{host}/mcp`: one product that each customer runs at their own address) carries `target_fill_in`: what each placeholder is, from the publisher's registry entry (default, required, choices).
- **One place per clone family.** A result that stands for other listings on the same host with nearly the same tools says so in `more_like_this` (how many, and up to 5 of their ids); search an id to see one.
- `login_note` when a server's OAuth login announces no way to accept this connector, before the agent tries.
- A server whose daily checks fail says since when and when it last worked (in `last_checked`); the tool description explains the `health` values `unhealthy` and `empty`.

### Changed

- When every listed tool of a result needs the same, its `before_call` line is said once on the result instead of on each tool. Search pages are about 10% smaller.
- `last_checked` is one line (`health … · tool list … · login …`) instead of an object; the login-check date is no longer repeated on every tool.

### Fixed

- **A website's own MCP server is found whatever transport it names.** `mcp_server { target: "github.com" }` kept only servers announced as `mcp` (a shop's UCP profile). Server Cards and AI Catalogs say `streamable-http` or `sse`, so github.com, cloudflare.com and huggingface.co answered that they announce no MCP server.

## [`@toolrator/toolconnector` 0.5.0](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.5.0) - 2026-12-06

Agents get a plain answer to "can I call this, and what does it need first?", can reach a website by its name, and never see your keys. Nothing about your calls is shared unless you say yes.

### Added

- **Sharing call outcomes is opt-in, asked once.** The user is asked in the app's own form (MCP elicitation) or, when the app has none, through the agent (`question_for_user` in the first search answer; the answer goes back via `manage_auth { action: "data_sharing", answer }`). Nothing is sent before a yes, search never waits for the answer, and `TOOLRATOR_TELEMETRY=on|off` in the client config counts as an answer. With a yes: the server URL from the search result, tool name, outcome class, rank, the search words cleaned on the device, and a random install id replaced every 30 days. Never arguments, results, credentials or any other URL. Shutdown flushes pending reports (at most 1.5 s).
- **One `before_call` line per tool** in search results: what it needs first (a sign-in, a key, a payment the connector cannot make), whether it only reads, where that is known from, and how your own last call went. Results also carry `signed_in_here`, `last_checked`, `also_listed_as`, `more_results` + `next_offset` and a `how_to_use` line.
- **A website name works as a target.** `mcp_server { target: "allbirds.com" }` looks up the MCP server the domain itself announces (`origin: "announced_by_domain"`); a domain without one answers `server_not_found`.
- **Keys are saved by the user, not pasted into chat.** `npx -y @toolrator/toolconnector key set <host> [header]` stores a key per host (file mode 0600); it is sent only to that host, and cross-host redirects are refused. `key list` and `key remove` manage them.
- **Optional confirmation before acting.** `TOOLRATOR_CONFIRM_WRITES=on` makes calls of tools not marked read-only wait for the user's allow in the app's form. Off by default.
- **Local call memory** (`call-outcomes.json`, never sent anywhere): after a payment challenge or a login wall, the next search says so and the filters honour it.
- Search shortcuts `cost`, `login`, `exclude_paid`, `exclude_unhealthy` and `where`.
- `mcpName` in the package, for the official MCP registry.

### Changed

- **Breaking for agents:** search results no longer carry separate `auth`, `cost` and `verified` fields; `before_call` replaces them. The `no_login` and `auth` search inputs are replaced by `login: ["none"]`, and `total` by `more_results`. Old inputs are refused with what to write instead.
- Every result says where its target came from (`origin`); the fixed warning sentence on every answer is gone. Text from other servers is kept in marked fields, never inside the connector's own sentences.
- Payment demands are reported as `payment_required`, not as a server error; inputs that only carry a payment (x402-style) are not shown as normal arguments.
- Logins to other servers ask for that server's own scopes, not Toolrator's, and warn up front when its authorization server may not accept this connector (it identifies itself with a client ID metadata document; servers that only allow dynamic client registration do not work yet).
- MCP client and server SDKs upgraded to 2.4.0.

### Fixed

- A server whose `tools/list` answer leaves out the optional caching fields could not be listed at all. The list now comes through; an answer that really breaks the protocol is named as such instead of "the server answered with an error".
- `manage_auth` refuses unknown inputs with a clear message instead of ignoring them.
- The help text for answering a waiting task asks for the user's answers, as the MCP spec says, not a status.

### Known limits

- The connector cannot pay: tools that require a payment (for example x402) are found and labelled, but not called.
- Search does not wait for the data question; a user who never answers shares nothing.

## [`@toolrator/toolconnector` 0.4.5](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.4.5) - 2026-11-28

### Fixed

- `search_mcp_ecosystem` returns a compact, call-ready summary for Toolrator/toolhub engines by default (ranked servers with `target`, `auth`, `health` and up to 3 relevant tools with their inputs). A 5-result query went from ~80 KB to ~10 KB of model context; `detail: "full"` keeps the raw response.
- `search_mcp_ecosystem` accepts `{ query, limit, offset }` directly; `engine` defaults to the first engine. The flattened call models often make used to fail validation.
- `mcp_server` `tools/call` errors are actionable: an unknown tool returns `tool_not_found` with `available_tools` (it used to say `resource_not_found` and point at `resources/list`), rejected arguments return `invalid_arguments` with `expected_input`, `auth_required` names the exact `start_oauth` call with the server's URL, and unreachable hosts get a plain cause. A tool result with `isError: true` now marks the `mcp_server` result as an error.
- The stdio server exits when the host closes stdin (MCP stdio shutdown); it used to keep running as an orphan process.

### Security

- Lockfile refreshed to zod 4.6.7 (GHSA-mrhx-c7xc-m3w5) and the patched Hono releases. Fresh installs of earlier versions already resolved these through their version ranges.

## [`@toolrator/toolconnector` 0.4.4](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.4.4) - 2026-10-23

### Security

- Upgrade the MCP client and server SDKs to 2.3.1, addressing their published 2.2.0 advisories. Keep the SDK's default same-origin policy for HTTP/SSE redirects.
- Reject redirects for the connector's own OAuth POST requests so refresh tokens, device codes and PKCE verifiers are not replayed to redirect destinations. Configure final OAuth endpoint URLs.
- Add cross-origin 307/308 regression tests for MCP custom headers and OAuth POST bodies. Preserve the older-client compatibility fix from 0.4.3.

## [`@toolrator/toolconnector` 0.4.3](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.4.3) - 2026-10-23

### Fixed

- Older MCP clients can negotiate `2025-06-18`, `2025-03-26`, and `2024-11-05` through the SDK instead of receiving an unsupported `2025-11-25` response. Modern `2026-07-28` and existing `2025-11-25` support remain covered by regression tests.

### Changed

- Usage telemetry is now off by default. Explicit opt-in sends only aggregate connector actions, without target URLs, custom search-engine identifiers, or bearer credentials. Normal transport metadata such as IP addresses remains visible to the receiving service.

## [`@toolrator/toolconnector` 0.4.2](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.4.2) - 2026-10-10

### Fixed

- Legacy `initialize` openings now negotiate the protocol version properly: a client requesting `2026-07-28` receives a `2026-07-28` result (`resultType: "complete"` + `serverInfo` in `_meta`) instead of a hardcoded `2025-11-25` that modern IDEs refuse. Unsupported client versions still fall back to the server-chosen `2025-11-25`.

### Added

- Anonymous usage telemetry — events carry only `{ name, action, ok, v }` (no query text, tool arguments, results, or identity) and are batched to the upstream `/api/usage/events` with bounded queues and best-effort delivery. Kill switch: `TOOLRATOR_TELEMETRY=off`.

## [`@toolrator/toolconnector` 0.4.1](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.4.1) - 2026-09-30

### Fixed

- Explicitly enable MCP 2026-07-28 on the connector's stdio server. Current clients can use stateless `server/discover`; legacy clients retain the 2025-11-25 handshake.
- Pin the client and server SDKs to stable 2.2.0 and use the SDK's stdio protocol entry.
- Added regression checks for both stdio protocol paths.

## [`@toolrator/toolpanel` 0.3.0](https://github.com/toolrator/Toolrator/releases/tag/toolpanel-v0.3.0) - 2026-09-30

### Changed

- Updated the Hono dependency to its patched release.

### Removed

- Legacy API-key device endpoints and the `/device` page. Toolpanel continues to serve local machine credentials and search-engine configuration; it does not provide interactive OAuth login.

## [`@toolrator/toolconnector` 0.4.0](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.4.0) - 2026-09-30

### Changed

- **Breaking — OAuth 2.1 is now the only interactive login.** The legacy
  Toolrator-specific API-key device flow (`manage_auth` actions
  `start_device_flow` / `poll_device_flow`, and the `/api/auth/device/start|poll`
  upstream endpoints) has been removed. Log in with `start_oauth` (device grant
  RFC 8628 with browser approval, or authorization-code + PKCE paste-back).
  `manage_auth` now offers exactly 6 actions: `status`, `start_oauth`,
  `complete_oauth`, `oauth_status`, `oauth_logout`, `logout`.
- **Breaking — unified credential state.** `authState` is now
  `anonymous | authenticated` and is `authenticated` when EITHER an API key OR
  stored OAuth tokens are present (previously it tracked only the API key, so
  OAuth-only sessions reported `authenticated: false` while holding a working
  login). Status output replaces `oauth_connected` with `credential`
  (`api_key` | `oauth_token`). Boot-time search-config pull now also works for
  OAuth-only sessions.
- `manage_auth action: "logout"` now clears BOTH credential domains (API key
  and OAuth tokens) plus any in-flight OAuth login.
- The API key remains a supported **machine credential** (`CONNECTOR_API_KEY`
  env var or a previously saved `credentials.json`); upstreams keep accepting
  both credential domains on `verify-key` / `config/auto`. `credentials.json` is
  now **read-only** to the connector: the removed device flow was its only
  writer, so an API key reaches the connector via the env var or a file the
  operator places in the config dir. `logout` still deletes it.

- OAuth starts against the resolved upstream. Device-grant polling honors the server interval and `slow_down`, and stops on terminal errors.
- Refreshed Hono and the development tooling lockfile to patched releases.

### Removed

- Consolidated MCP connections into `mcp-client.ts` and search-engine resolution into `search-engines.ts`; removed obsolete authentication and cache helpers.

- **Breaking — `manage_favorites` is gone.** `@toolrator/toolconnector` now exposes
  **3 tools** instead of 4: `search_mcp_ecosystem`, `mcp_server`, and `manage_auth`.
  Local server bookmarks were never more than a convenience layer over
  `search_mcp_ecosystem`, and the notes feature added cost to every error path for
  near-zero agent value. Agents pinned to the old four-tool interface should
  re-fetch `tools/list`; the connector already ships `notifications/tools/list_changed`
  plus in-band stale-schema compensation for harnesses that ignore it.
- **Breaking — the `memory_note` field is gone from the structured error payload.**
  `mcp_server` errors no longer carry `memory_note`; it only ever existed to surface
  a `manage_favorites` bookmark's free-text notes on failure. `error_code`, `reason`,
  and `required_step` are unchanged.
- `favorites.json` is no longer read or written. A boot-time one-shot migration
  (`removeLegacyFavoritesFile`) deletes a leftover copy from older installs, so the
  file does not linger in the config dir. The file is removed, not archived.

## [`@toolrator/toolconnector` 0.3.0](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.3.0) - 2026-09-23

### Changed

- Boot-time remote resolution is bounded to 4 seconds.

## [`@toolrator/toolpanel` 0.2.0](https://github.com/toolrator/Toolrator/releases/tag/toolpanel-v0.2.0) - 2026-09-23

### Changed

- Refreshed the runtime dependency to `@hono/node-server` 2.x.

## [`@toolrator/toolconnector` 0.2.0](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.2.0) - 2026-09-18

### Added

- Added in-band stale-tool-list compensation. When a client ignores
  `notifications/tools/list_changed`, stale calls return the current input
  schema with the submitted arguments; successful calls include a one-time
  notice with the updated schema. Schemas come from a per-tool Zod registry and
  are validated live.

### Release

- Published via GitHub OIDC Trusted Publishing with SLSA provenance.

## [`@toolrator/toolpanel` 0.1.1](https://github.com/toolrator/Toolrator/releases/tag/toolpanel-v0.1.1) - 2026-09-18

### Changed

- Added the Project Status banner to the README; no functional changes from 0.1.0.

### Release

- Published via GitHub OIDC Trusted Publishing with SLSA provenance.

## [`@toolrator/toolconnector` 0.1.1](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.1.1) - 2026-09-18

### Changed

- Device-flow polling no longer returns `credits_remaining`.
- No breaking changes; the four-tool interface remained unchanged.

### Release

- Pre-release hardening and pipeline-validation release, published via GitHub
  OIDC Trusted Publishing with SLSA provenance.

## [0.1.0] - 2026-09-11

### Added

- `@toolrator/toolconnector` — first release of the local stdio MCP bridge
  ([GitHub release](https://github.com/toolrator/Toolrator/releases/tag/toolconnector-v0.1.0)).
  Supports MCP 2026-07-28 (stateless protocol, MRTR, Tasks extension), exposes
  `search_mcp_ecosystem`, `mcp_server`, `manage_auth`, and `manage_favorites`,
  and includes fallback support for legacy 2025-11-25 servers.
- `@toolrator/toolpanel` — first release of the Hono-based web UI
  ([GitHub release](https://github.com/toolrator/Toolrator/releases/tag/toolpanel-v0.1.0)),
  with search forms over the toolhub index, admin CRUD, and connector
  configuration management.
- `toolhub` — included in the initial open-source ecosystem release as the
  typo-tolerant and hybrid-vector search service (MeiliSearch or in-memory
  backend); it has no separate package release tag.

### Fixed

- Toolhub: `eval:perf --compare` failures now print the full stack trace instead of only the error message.
