# 🔌 Toolconnector

**The local stdio MCP client for the agent web: search indexed sites, resolve domains via `.well-known`, and connect directly to remote MCP endpoints.**

Part of [**Toolrator**](https://github.com/toolrator/Toolrator) ([toolrator.org](https://toolrator.org)).

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://www.apache.org/licenses/LICENSE-2.0)
[![Protocol: MCP](https://img.shields.io/badge/Protocol-MCP%202026--07--28-blueviolet)](https://modelcontextprotocol.io/specification/2026-07-28)
[![Type: Local stdio Server](https://img.shields.io/badge/Type-Local%20stdio%20Server-success)](#)

---

## 🟢 Project Status

The connector exposes three tools: search the agent web, connect to a site's MCP endpoint, and sign in when a site asks. Search and open sites work without any account or login. It uses modern MCP 2026-07-28 and retains tested compatibility with older stdio clients. Nothing is shared with Toolrator unless the user says yes (see [Sharing call outcomes](#-sharing-call-outcomes-opt-in-asked-once)). See [`MCP-FEATURES.md`](./MCP-FEATURES.md) for protocol coverage.

**Requirements**: Node.js >= 20.

---

## 📦 Installation

**Pick your app:** [toolrator.org/install](https://toolrator.org/install) shows the quickest way for each app.

**Claude Desktop:** download [`toolrator.mcpb`](https://toolrator.org/install/toolrator.mcpb), open Claude Desktop Settings → Desktop app → Extensions → Manage, and drag the file onto that page. Claude runs the connector with its own Node.js, so nothing else is needed. Every `toolconnector-v*` release on GitHub carries this file.

**Any agent that can edit its own settings** (ChatGPT's Codex, Windsurf, Antigravity, Cline, Kilo Code, Codebuff): paste the install prompt from [toolrator.org/install](https://toolrator.org/install).

**One click** (your app asks before it adds anything): [Cursor](https://cursor.com/install-mcp?name=toolrator&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkB0b29scmF0b3IvdG9vbGNvbm5lY3RvckBsYXRlc3QiXX0%3D) · [VS Code](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D) · [VS Code Insiders](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D&quality=insiders) · [Kiro](https://kiro.dev/launch/mcp/add?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D). LM Studio and Goose buttons are on [toolrator.org/docs/getting-started](https://toolrator.org/docs/getting-started) (GitHub does not allow links that open an app).

**As a plugin**, from the plugin catalog in this repository:

| App | Install |
|---|---|
| Claude Code | `/plugin marketplace add toolrator/Toolrator`, then `/plugin install toolrator@toolrator` |
| GitHub Copilot CLI | `copilot plugin marketplace add toolrator/Toolrator`, then `copilot plugin install toolrator@toolrator` |
| Codex (CLI and the ChatGPT desktop app) | `codex plugin marketplace add toolrator/Toolrator`, then install Toolrator from `/plugins` |
| Gemini CLI | `gemini extensions install https://github.com/toolrator/Toolrator` |
| Codebuff, Freebuff | `/import` if Toolrator is already set up in Claude Code, Codex, Cursor or Antigravity; otherwise add the `mcpServers` block from [Quick Start](#-quick-start--configuration) to `~/.agents/mcp.json` |

**By hand:** this package is published publicly on the NPM registry. You can run it instantly using `npx`:

```bash
npx -y @toolrator/toolconnector@latest
```

Alternatively, you can install it globally:

```bash
npm install -g @toolrator/toolconnector
```

---

## 🎯 What is Toolconnector?

The **Toolconnector** is a lightweight, local **stdio Model Context Protocol (MCP) server** designed to run directly on the client machine. 

`toolconnector` acts as a **direct agent-web client**. By installing `toolconnector` locally, your AI agent can search any configured search-engine backend (toolrator.org, self-hosted Toolhub/Toolpanel, or custom engines), resolve websites by domain, and connect straight to remote MCP endpoints from your machine.

Toolconnector exposes exactly **3 tools**, so the agent's context window carries three tool definitions instead of hundreds of site schemas. No login is needed to search or connect to open sites; sign-in is only for sites that ask for it (see [Signing in and keys](#-signing-in-and-keys-only-when-a-server-asks)).

---

## 📈 Sharing call outcomes (opt-in, asked once)

Search ranks indexed sites by what actually works for agents. To learn that, the connector can report **the outcome of calls to sites it found through search** — but only after the user says yes. Until then nothing is sent.

**How the question reaches the user:**

1. On the first search, if the app can show a small form (MCP elicitation), the connector asks there: *share — yes / no*. A yes, a no, or closing the box all leave the search answer untouched.
2. If the app cannot show a form, the search answer starts with a `question_for_user` block. The agent is asked to put the question to the user in its own words and pass on the answer with `manage_auth { action: "data_sharing", answer: "yes" | "no" }`. Such an answer is stored as relayed by the agent. The agent must never answer for the user.
3. The question comes at most once per session and stops after three sessions without an answer. Search never waits for it.
4. `TOOLRATOR_TELEMETRY` in the MCP client's `env` block is an answer that wins over everything else: `on`/`true`/`1`/`yes` = yes, `off`/`false`/`0`/`no` = no. With it set, no question is asked.

With your own toolpanel as the upstream there is no question and nothing is sent: the reports are about what toolrator.org's search lists.

The answer is kept in `data-sharing.json` in the config directory and can be changed any time (`manage_auth { action: "data_sharing", answer: "no" }`, or delete the file to be asked again). A later "no" also drops anything still queued.

With a yes, the connector sends to the configured upstream (`/api/usage/outcomes`):

| Sent | Example |
|---|---|
| Server URL — only if it came from a search result in this session; query string removed | `https://met-mcp.example/mcp` |
| Tool name | `get_forecast` |
| Outcome class | `ok`, `empty`, `invalid_arguments`, `tool_not_found`, `auth_required`, `payment_required`, `unreachable`, `server_error` |
| Rank it was picked from, and the search words | `2`, `weather forecast city` — lowercase words in any language; e-mail addresses, URLs, numbers and strings that look like keys or tokens are removed **on your machine** before sending. Names in your search words cannot be recognised and may be included |
| A random install id (local file `install-id.json`, replaced every 30 days) and the connector version | |

**Never sent:** tool arguments, tool results, headers, tokens, your identity, or any URL you did not find through Toolrator search (private, internal and hand-typed servers are never reported). The server stores a keyed hash of the install id, never your IP address, and deletes raw rows after 35 days. A signal only affects ranking once at least 3 independent installs agree. A yes also turns on a few anonymous counters (`name: "toolconnector"`, `action`, `ok`).

**Not covered by the question, so you know:** a `mcp_server` call with a bare domain as `target` (e.g. `allbirds.com`) asks the configured upstream which MCP server that domain announces; the domain name is sent for that lookup.

Delivery is best effort with a bounded queue; failed batches are dropped and never block or fail a tool call. Design: why each rule exists is explained in the project's usage-ranking notes and the privacy policy at https://toolrator.org/privacy.

---

## 🏗️ How it Works (Architecture)


```mermaid
graph TD
    subgraph Local [Client Machine]
        Agent[🤖 Local AI Agent <br/> Claude / Cursor / CLI]
        Agent <-->|stdio JSON-RPC| TC[🔌 Toolconnector <br/> stdio MCP Server]
    end
    
    subgraph Execution [External Servers]
        TC <-->|Streamable HTTP / SSE| ExtHTTP[🌐 External Streamable HTTP MCP]
    end
```

---

## 🛠️ Unified Tool Specifications

The `toolconnector` exposes exactly **3 client-facing tools** to your AI agent:

### 1. `search_mcp_ecosystem`
* **Purpose**: Find MCP servers and tools for a capability the agent does not have (e.g. "send an email"), across the configured search engines.
* **Parameters** (all optional; `{ query: "send an email", limit: 5 }` is a complete call):
  * `engine` (enum): Which configured search engine to query (see [Pluggable Search Engines](#-pluggable-search-engines)). Defaults to the first engine — the implicit `${CONNECTOR_PRODUCT_NAME}-default` (default id `toolconnector-default`) when no custom engines are set; if no engines exist at all, the enum is `["none"]`.
  * `arguments` (record): Engine-specific search arguments, passed through to the engine as-is. The engine's schema (`schemaUrl`) is fetched and surfaced in the tool description to guide argument construction, but arguments are not validated at runtime.
  * `query`, `limit`, `offset`: shortcuts for the same keys inside `arguments` (models often flatten the call).
  * `detail` (`"names"` | `"compact"` | `"full"`): `compact` is the default; `names` lists servers only (about a third of the size).
  * `exclude_paid`, `exclude_unhealthy` (booleans): drop tools stated or seen as paid; drop servers whose endpoint did not answer at the last check. Forwarded to the engine and also applied to what this machine has observed (see below).
  * `cost`, `login` (label lists, e.g. `cost: ["free", "partly_paid"]`, `login: ["none"]` = usable without signing in): keep only tools with these labels; the tools listed per server are narrowed too. Forwarded to the engine and applied locally, so older engines still filter. Unknown fields are refused with what to write instead (e.g. the removed `no_login` and `auth` point to `login`).
  * `where` (object): a custom MongoDB-style condition over `server.*` and `tool.*` fields, evaluated locally and never executed as code — e.g. `{ "tool.read_only": true, "server.tool_count": { "$lte": 30 } }`. Malformed conditions are rejected with what to write instead. It is applied to one page of engine results (about three times `limit`, at most 50); when more follow, the answer says which results were checked and where to continue.
  * `tools_per_server` (0–20, default 3).
  * Label definitions and semantics: [toolhub/ACCESS-LABELS.md](https://github.com/toolrator/Toolrator/blob/main/packages/toolhub/ACCESS-LABELS.md).
* **Returns**: For Toolrator/toolhub engines, a compact, call-ready summary by default: ranked servers, each with `target` (the URL to pass to `mcp_server`), `health` (reachable at the last check, not proof a call returns data), `last_checked`, `also_listed_as` (the same server under other ids), `tool_count`, `has` (the kinds of tools the server has: `free`, `partly_paid`, `paid`, `no_login`, `oauth`, `api_key`, `login_required`), `tools_by_access` (counts, when not all tools are listed), `signed_in_here` (a login for this server is stored on this machine), `login_note` (the server's OAuth login announces no way to accept this connector, read from its own metadata), `agents_30d` (installs whose calls worked / tried), and up to 3 `relevant_tools`, each with `name`, `description`, a one-line `input` signature and a `before_call` line, for example *"needs a key or token from the user · reads only (publisher's word)"* or *"login and cost not stated (not the same as free)"*; when every shown tool of a server has the same line, it is said once on the result instead. Payment fields of x402-style tools are left out of `input`, with a note: the connector cannot pay. Then `other_matching_tools`, `more_results` + `next_offset` when there is a next page, and — with the first search of a session only — a `how_to_use` line that spells out these meanings.
* **Call memory (local only)**: the connector remembers what each `tools/call` actually returned (ok, `auth_required`, `payment_required`, failed) in `call-outcomes.json` in the config directory — server URL and tool name only, never arguments or results. This file itself is never sent. Search results then show `your_calls`, and `before_call` says what your own last call got. `detail: "full"` returns the engine's raw response; engines with another response shape are always passed through unchanged.

### 2. `mcp_server`
* **Purpose**: Generic JSON-RPC passthrough to any external MCP server — list tools/resources/prompts, call tools, fetch content, and manage long-running tasks by supplying the protocol `method` + `params`. The server's raw response is returned.
* **Parameters**:
  * `target` (string, required): External http(s) URL of the MCP server, or a bare domain (`allbirds.com`): the connector asks the configured upstream which MCP server that domain announces and calls it when there is exactly one (several are listed back for the agent to choose; none gives `server_not_found`).
  * `headers` (record, optional): extra HTTP headers for this call. Not needed for a host with a saved key or a stored login.
  * `method` (string, required): MCP JSON-RPC method, e.g. `tools/list`, `tools/call`, `resources/list`, `resources/read`, `prompts/list`, `prompts/get`, `tasks/get`, `tasks/update`, `tasks/cancel`. Any app-level method is forwarded; protocol plumbing (`initialize`, `ping`, `notifications/*`) is blocked — the connector manages the connection.
  * `params` (record, optional): JSON-RPC params object — e.g. `{ name, arguments }` for `tools/call`, `{ uri }` for `resources/read`, `{ name, arguments }` for `prompts/get`, `{ taskId, inputResponses }` for `tasks/update`.
  * `max_chars` (integer, 200–500000, default 100000): cap the result; the start of the tool's text and data is kept as `{ truncated: true, chars_total, head }`.
  * `match` (string, optional, `tools/list` only): keep tools whose name or description contains any of the space-separated words (`tools_total` gives the full count).
* **Behavior notes**:
  * Pictures and sound in a tool's answer reach the app as such (PNG, JPEG, GIF, WebP and audio; at most 10 per answer, 5 MB of base64 each), not as base64 inside the text.
  * A `tools/call` whose argument names the tool's schema does not know (or that misses required ones) gets an `argument_warning` with `expected_input` — servers often ignore unknown arguments and answer with a default. Schemas come from earlier search results and `tools/list` answers; no extra request.
  * `structuredContent` that repeats the text content is sent once; a 401 recommends `start_oauth` only when the server publishes OAuth metadata (otherwise it says an API key is needed); rate limits and CDN error pages are reported as such.
  * A `tools/list` of a server a search listed in this session carries `changed_since_search` (tool names and a note) when the server now describes a tool differently than the search index did: the labels and warning signs in the search result are about the old text. Whitespace and an index copy cut short do not count; hidden text the index removed does.
  * `tools/list` responses with more than 6 tools are summarized transparently (each tool shows a `param_hint` listing its parameters) to save context; smaller listings return full `inputSchema`s.
  * Long-running `tools/call` responses may carry `_meta.task_id` — poll it with `tasks/get`.
  * Elicitation (`resultType: "input_required"`) is supported: retry `tools/call` with `params { requestState, inputResponses }`.
  * Unknown methods are forwarded raw; errors are classified into structured error types (`auth_required`, `resource_not_found`, `header_mismatch`, etc.) and say what to do next. For `tools/call`, the connector checks the server's tool list to tell an unknown tool (`tool_not_found` + `available_tools`) from rejected arguments (`invalid_arguments` + `expected_input`); `auth_required` names the exact `manage_auth` call with the server's URL; unreachable hosts get a plain cause. The upstream text is kept in `upstream_message`.
  * A tool result with `isError: true` makes the whole `mcp_server` result an error, and carries the tool's `expected_input` when the failure looks like an argument problem.
  * **Confirm before acting**: a call that acts as the user (a key they saved for the host, their stored login, or a credential header the agent sends) to a tool not marked read-only first asks the user in the app's own question box (*allow once / allow for this session / always allow / deny*). *Always allow* saves the preference locally (`confirm-writes.json`) so future login/key calls run automatically across sessions. Anything else except *allow* or *allow for this session* returns `not_confirmed` and the call is not made. Model-supplied confirmation flags are never accepted: an app that cannot show a question box (or declines it by itself) gets `not_confirmed` and nothing is sent (the user can allow such calls in their Toolrator account's connector rules or by setting `TOOLRATOR_CONFIRM_WRITES=off`). Calls without the user's credentials and tools marked read-only (by the search or the server's own `tools/list`, which the connector reads before it asks) are not asked. `TOOLRATOR_CONFIRM_WRITES`: `on` asks for every tool not marked read-only and accepts only the question box (and ignores *always allow*), `off` asks for none.
  * **Connector rules in the user's account**: with `TOOLRATOR_CONFIRM_WRITES` unset, the user's own rule on the upstream (on toolrator.org: *My account → Connector rules*) decides. The connector reads it with its own login, at most every five minutes, and keeps a copy while the upstream cannot be reached. It can only be changed in the user's signed-in browser: no tool of this connector or of the upstream's MCP server changes it, and the upstream refuses a change made with a key or token. A call that ran unasked because of it says whose rule it was (`allowed_by_account_rule`), so a stranger's account shows up. Not signed in, or no rule read yet: asked. Logging out ends it.
* **Returns**: The server's response envelope with `origin` — `search_result` (found by search in this session), `announced_by_domain` (a domain `target` was resolved; `from_domain` says which) or `not_from_search` — and `used_saved_key: true` when a saved key was sent. Transport bookkeeping (`_meta` server identity, `ttlMs`, `cacheScope`) is dropped.

### 3. `manage_auth`
* **Purpose**: Sign-in (OAuth 2.1 against the Toolrator cloud or any MCP server that fronts an OAuth 2.1 authorization server), status/logout, and recording the user's answer to the data-sharing question.
* **Parameters**:
  * `action` (required): `"status"`, `"start_oauth"`, `"complete_oauth"`, `"oauth_status"`, `"oauth_logout"`, `"logout"`, `"data_sharing"`, or `"confirm_calls"` (always all eight — the schema is static so cached client schemas never go stale). Fields an action does not read, unknown fields and wrong values are refused with what to write instead, never silently dropped.
  * `target` (string, optional): For `start_oauth` — the MCP server URL to authenticate against (default: the configured upstream's `/mcp` endpoint; `https://toolrator.org/mcp` by default).
  * `scopes` (string[], optional): For `start_oauth` — OAuth scopes to request. Default: the scopes the server itself publishes; for the Toolrator cloud, those that cover search-engine configuration.
  * `redirect_url` (string, optional): Required for `complete_oauth` — the full post-approval redirect URL to paste back.
  * `answer` (`"yes"` | `"no"` | `"ask"`, optional): For `data_sharing` — the user's own answer (`"yes"`/`"no"`). For `confirm_calls` — `"ask"` to turn confirmations back on (disabling confirmations requires the app's dialog, account rules, or `TOOLRATOR_CONFIRM_WRITES=off`). Leave it out to see the current setting. An answer set in the client config (`TOOLRATOR_TELEMETRY`) cannot be changed this way.
* **Returns**: Login instructions (device code or paste-back URL), unified login state (authenticated = API key **or** OAuth), or stored-connection status (tokens masked).
* **Auto-apply**: after a successful OAuth login the connector re-pulls the remote search-engine configuration with the new access token and applies it immediately — changes made at toolrator.org/mcp reach the connector without a restart.

### Stale-tool-list compensation

The connector advertises `tools.listChanged` and sends `notifications/tools/list_changed` whenever its tool schemas change (e.g. on login). Clients are expected to re-fetch `tools/list`, but many harnesses currently ignore that notification and keep serving the session-start list. To stay usable with them, the connector detects when the client's list is stale and compensates **in-band**: failed calls get an explanation of the likely cause plus the tool's current JSON schema (so the model can retry correctly on its next call), and successful calls of an affected tool get a one-time notice. Fresh clients see none of this.

---

## ⚠️ Structured Error Architecture

When a tool execution against an upstream MCP server fails, `mcp_server` with `method: "tools/call"` returns a structured JSON payload rather than a plain string:

```json
{
  "error_code": "auth_required",
  "reason": "...",
  "required_step": "Call manage_auth { action: 'start_oauth', target: 'https://...' }"
}
```

For a server that wants a key instead of a login, `required_step` gives the terminal command for saving one (see [Signing in and keys](#-signing-in-and-keys-only-when-a-server-asks)).

Standard error codes:
* `auth_required` (401 — upstream server requires authentication)
* `server_not_found` (404 — lookup error)
* `tool_not_found` (-32601, or -32602 from `tools/call` when the tool is missing — carries `available_tools`)
* `resource_not_found` (-32602 — unknown resource)
* `invalid_arguments` (-32602 from `tools/call` for a tool that exists — carries `expected_input`)
* Alongside an error: `other_candidates` (untried servers of the search that listed the failed one), `may_have_run` (connection ended after the request may have arrived), `error_in_answer` (an error the server did not mark as one).
* `payment_required` (HTTP 402 / x402 payment challenge; the connector cannot pay, and no amount is given because prices vary — the server's own message is passed on as `upstream_message`). A tool *result* carrying a payment challenge comes back with a `payment_required` block instead.
* `unsupported_protocol_version` (-32022 — MCP version mismatch)
* `header_mismatch` (-32020 — HTTP header validation failure)
* `method_not_supported` (the server is there but lacks the requested method)
* `not_confirmed` (the call acts as the user, or `TOOLRATOR_CONFIRM_WRITES` is on, and the user did not allow it or the app cannot ask; `required_step` says how to go on)
* `execution_failed` (catch-all for upstream errors; a rate limit carries `retry_after_seconds` when the server stated a wait)

A tool answer that asks for a key or login carries a `login_needed` block instead of `expected_input`.

---

## ⚡ Quick Start & Configuration

Since `toolconnector` is a standard stdio MCP server, it can be added to any compliant host.

### One-shot CLI (0.6.0+)

You can also run single commands directly from a terminal or agent skill without registering a stdio MCP server (every data command prints one JSON object to stdout and logs to stderr; exit code `0` on success, `1` on error):

```bash
npx -y @toolrator/toolconnector@latest search "weather forecast" --login none --exclude-paid --limit 5
npx -y @toolrator/toolconnector@latest tools cloudflare.com --match "dns"
npx -y @toolrator/toolconnector@latest call https://earthbrowser.com/mcp get_earth_now '{"limit":3}'
echo '{"limit":3}' | npx -y @toolrator/toolconnector@latest call https://earthbrowser.com/mcp get_earth_now -
npx -y @toolrator/toolconnector@latest rpc https://example.com/mcp resources/list
npx -y @toolrator/toolconnector@latest discover cloudflare.com
npx -y @toolrator/toolconnector@latest --help
```

CLI mode reuses the same safety checks as MCP mode (private-target blocking, host-bound saved keys, argument checks, origin tags, and error classification). Non-read-only calls using saved keys or logins fail closed with `not_confirmed` in CLI mode unless allowed by `TOOLRATOR_CONFIRM_WRITES=off` or your account's connector rules.

Run with no arguments to start the stdio MCP server (default). `key` and `oauth-app` subcommands remain unchanged.

### ⚙️ Environment Configuration

You can configure `toolconnector` via plain environment variables. There is no `.env` loader — set the variables in your MCP client config (most clients support an `env` block per server, e.g. the `env` object next to `command`/`args` in Claude Desktop's `mcpServers` entry) or export them in the shell that launches the connector. `.env.example` documents every knob as a reference.

Available environment variables:

- `CONNECTOR_API_KEY`: Pre-configured API key (machine credential; skips interactive OAuth login).
- `CONNECTOR_CONFIG_DIR`: Directory for local state (`search-engines.json`, `oauth-tokens.json`, `schemas/`). A `credentials.json` placed here by hand is also read at boot. Defaults to an OS-specific path (see [Config directory](#config-directory)).
- `CONNECTOR_UPSTREAM_URL`: Base URL for authentication endpoints (default: `https://toolrator.org`). Used as the neutral fallback so non-technical / remotely-hosted users without toolpanel still get the `auto` flow; override to point at your own upstream.
- `CONNECTOR_DEFAULT_UPSTREAM_URL`: Default base URL fallback when `CONNECTOR_UPSTREAM_URL` is unset (default: `https://toolrator.org`).
- `CONNECTOR_PRODUCT_NAME`: Product name driving product-derived identifiers — the config-dir subfolder, the implicit-default search-engine id (`<productName>-default`), and any user-facing string that mentions the product. The auth-management tool name itself (`manage_auth`) is fixed and NOT interpolated. Default: `toolconnector`.
- `TOOLPANEL_URL`: Base URL of a self-hostable **toolpanel** instance (default: `http://127.0.0.1:7800`). When set and active, the connector prefers toolpanel over `CONNECTOR_UPSTREAM_URL` for the authoritative search-engine config. See [`toolpanel`](https://github.com/toolrator/Toolrator/tree/main/packages/toolpanel).
- `TOOLPANEL_DISCOVERY`: `auto` (default) or `off`. When `auto`, the connector probes `TOOLPANEL_URL` at boot (and on each re-resolve) to decide if toolpanel is alive before preferring it. When `off`, the probe is skipped in `auto` mode — the connector goes straight to `CONNECTOR_UPSTREAM_URL`. Note: with `CONNECTOR_SEARCH_CONFIG_MODE=toolpanel`, the liveness probe always runs regardless of this setting.
- `TOOLPANEL_PROBE_PATH`: Path appended to `TOOLPANEL_URL` for the liveness probe (default: `/.well-known/toolpanel-alive`).
- `TOOLPANEL_PROBE_TIMEOUT_MS`: Probe timeout in milliseconds (default: `1500`).
- `CONNECTOR_LOG_LEVEL`: Log level: `debug`, `info`, `warn`, or `error` (default: `info`).
- `CONNECTOR_SEARCH_CONFIG`: Absolute path to a custom search-engines JSON file. Overrides the config-dir file (see [Pluggable Search Engines](#-pluggable-search-engines)).
- `CONNECTOR_SEARCH_CONFIG_MODE`: `auto` (default), `toolpanel`, or `file`. Controls how search engines are resolved.
  - `auto` — authenticated: prefer toolpanel (when `TOOLPANEL_URL` is set and reachable), fall back to `CONNECTOR_UPSTREAM_URL`, then to the local file. Unauthenticated: local file → implicit-default engine.
  - `toolpanel` — authenticated: only use toolpanel (`TOOLPANEL_URL` must be set and reachable). If toolpanel is unreachable, fall back to the local `search-engines.json` file; `CONNECTOR_UPSTREAM_URL` is never contacted.
  - `file` — always use the local `search-engines.json` (or `CONNECTOR_SEARCH_CONFIG`) and never pull from any server.
- `CONNECTOR_ALLOW_REMOTE_STDIO`: set to `1` to run `mcp-stdio` engines that arrive from the hosted upstream. Off by default: a remote config may not start programs on your machine. Engines in your own `search-engines.json`, in `CONNECTOR_SEARCH_CONFIG`, or from a local toolpanel are not affected.
- `CONNECTOR_REMOTE_TOKEN_ENV`: comma-separated names of environment variables a remote config may use as an engine credential (`auth.tokenEnv`). Empty by default: a remote config cannot make the connector send one of your variables to a host it names. Free-text `notes` of remote engines are never shown to the agent.
- `TOOLRATOR_TELEMETRY`: the user's answer to the data-sharing question, fixed in the config: `on` (yes) or `off` (no). Unset (default): the user is asked once (see [Sharing call outcomes](#-sharing-call-outcomes-opt-in-asked-once)).
- `TOOLRATOR_CONFIRM_WRITES`: which calls wait for the user's *allow*. Unset (default): the user's account rule, else calls that act as the user and are not marked read-only. `on`: every `tools/call` of a tool not marked read-only, and only in the app's own question box. `off`: none (for example an unattended agent; the user then accepts what the agent does with their keys). Set here, it wins over the account rule.
- `TOOLCONNECTOR_VERSION`: Connector version reported to MCP clients (default: derived from `package.json`).

### 💬 Claude Desktop Configuration
The easiest way is the one-file install: download [`toolrator.mcpb`](https://toolrator.org/install/toolrator.mcpb), open Claude Desktop Settings → Desktop app → Extensions → Manage, and drag the file onto that page. To configure it by hand instead (needs Node.js 20 or newer), add this to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "toolrator": {
      "command": "npx",
      "args": [
        "-y",
        "@toolrator/toolconnector@latest"
      ]
    }
  }
}
```

### Config directory

Local state is stored in `CONNECTOR_CONFIG_DIR`, or the following OS default (where `<productName>` is `CONNECTOR_PRODUCT_NAME`, default `toolconnector`):

- **Windows**: `%APPDATA%\<productName>`
- **macOS**: `~/Library/Application Support/<productName>`
- **Linux**: `$XDG_CONFIG_HOME/<productName>` (falls back to `~/.config/<productName>`)

This directory holds `search-engines.json` (your own engine list; only you write it), `search-engines.remote.json` (the list your account or toolpanel sent last), `oauth-tokens.json`, `oauth-pending.json` (an in-flight grant, if any), `call-outcomes.json` (what your `tools/call`s returned, per server URL and tool name; local only), `data-sharing.json` (the answer to the data-sharing question), `install-id.json` (a random id, replaced every 30 days; sent only with a yes), `host-keys.json` (keys saved with `toolconnector key set`, 0600), `oauth-clients.json` (your own OAuth apps and the connector's registrations at login servers, 0600), and a `schemas/` subdirectory (a per-engine cache of schemas fetched from each engine's `schemaUrl`). A `credentials.json` placed here by hand is read at boot as an API-key credential; the connector no longer writes one.

---

## 🔐 Signing in and keys (only when a server asks)

Search and calls to open servers need nothing. Two cases need something from the user:

**A server with a login (OAuth).** When a call answers `auth_required` and the server publishes OAuth metadata, the answer names the call: `manage_auth { action: "start_oauth", target }`. The user approves in the browser; the connector stores the tokens and attaches them to every later call to that server. Which client id the login runs as, in the MCP spec's order: the user's own app for that login server (below); else the connector's client id metadata document, where the login server accepts those (`client_id_metadata_document_supported`); else the connector registers itself there once (RFC 7591, as a native app with the paste-back address) and reuses that registration. A login server that offers none of these is named before any page opens, and the agent is told to use a key or the user's own app.

**A login that accepts only apps registered with it in advance** (GitHub, company identity providers). Register an OAuth app there with the callback URL `http://127.0.0.1:49152/callback` (or turn on its device flow), then save its client id once in a terminal:

```bash
npx -y @toolrator/toolconnector oauth-app set https://api.example.com/mcp <client-id>            # an app without a secret
npx -y @toolrator/toolconnector oauth-app set https://api.example.com/mcp <client-id> --secret   # asks for the secret, hidden
npx -y @toolrator/toolconnector oauth-app list                                                   # apps and registrations (no secrets shown)
npx -y @toolrator/toolconnector oauth-app remove https://api.example.com/mcp                     # also forgets a registration made there
```

It is kept for that login server (issuer) only, in `oauth-clients.json` (0600), and never set through the chat, so a prompt injection cannot swap in another app.

**A server that wants an API key.** The key is never pasted into the chat. The error answer gives the user a command to run once in a terminal:

```bash
npx -y @toolrator/toolconnector key set api.example.com            # sent as "Authorization: Bearer <key>"
npx -y @toolrator/toolconnector key set api.example.com x-api-key  # sent in another header
npx -y @toolrator/toolconnector key list                           # hosts with a key (masked)
npx -y @toolrator/toolconnector key remove api.example.com
```

The key is typed hidden (or piped in), stored in `host-keys.json` (0600), and sent to that exact host only — a redirect to another host is refused while it is attached. The agent never sees it, so a prompt injection cannot read it out. Answers then carry `used_saved_key: true`; if the server still refuses, the answer says the saved key was refused. Set `CONNECTOR_CONFIG_DIR` the same way for the terminal and the MCP client if you changed it.

`CONNECTOR_API_KEY` (env) and a hand-placed `credentials.json` remain valid **machine credentials for the Toolrator upstream**; `logout` clears them.

```mermaid
sequenceDiagram
    autonumber
    actor User as User
    actor Agent as AI Agent
    participant TC as 🔌 Toolconnector
    participant AS as 🔑 Authorization Server

    Agent->>TC: manage_auth action: "start_oauth"
    TC->>AS: Discover AS metadata (RFC 9728 PRM → RFC 8414)
    TC->>AS: POST device_authorization_endpoint (RFC 8628)
    AS-->>TC: verification_uri (+ user_code)
    TC-->>Agent: Prints user instructions
    Agent-->>User: "Open http://... and approve the sign-in"

    Note over User: User approves in the browser

    TC->>AS: POST token endpoint (grant_type=device_code) — background polling
    AS-->>TC: access_token + refresh_token
    TC-->>Agent: Auth complete! Tokens stored; remote config re-pulled and applied.
```

Upstreams without a device endpoint fall back to **authorization-code + PKCE with paste-back** (see below).

The connector uses `POST /api/auth/verify-key` (with retry/backoff) to validate stored credentials and `GET /api/connector/config/auto` to fetch the authoritative search-engine list — self-hosted upstreams must implement both; both endpoints accept an OAuth access token as the bearer in place of an API key. A stored credential that keeps failing verification (401 on all retries) logs the user out and clears stored credentials.

## 🔏 OAuth 2.1

The connector speaks full OAuth 2.1 — see [`OAUTH.md`](./OAUTH.md) for the grant-type explainer and what a remote/CLI client can and cannot do:

- **`manage_auth action: "start_oauth"`** — discovers the authorization server via Protected Resource Metadata (RFC 9728), then runs the **device grant** (RFC 8628) when advertised (Toolrator cloud: open the URL, approve, done — the connector polls in the background) or **authorization-code + PKCE with paste-back** otherwise (the browser lands on a dead loopback page; the user copies the full redirect URL back). CSRF `state` is checked constant-time, `iss` (RFC 9207) is validated, and PKCE S256 is always enforced.
- **Tokens live in `<configDir>/oauth-tokens.json`** (0600, atomic writes), keyed by authorization-server issuer with the target recorded; the pending PKCE verifier is stored the same way in `oauth-pending.json`. No token material is ever logged or returned by tools (status output is masked).
- **Automatic attachment**: `mcp_server` calls to a server with stored OAuth tokens get the bearer injected by the transport (and refreshed on 401) — no headers needed. Explicit `headers` still win and remain the last-resort escape hatch; they are refused when they would replace a saved key's header.
- **Config auto-apply**: the access token doubles as the upstream credential for `verify-key` / `config/auto`, so a login at toolrator.org/mcp applies the remote engine configuration immediately.
- The legacy API-key device flow has been **removed** — OAuth 2.1 is the only interactive login. The API key itself remains valid as a machine credential: set `CONNECTOR_API_KEY`, or drop a `credentials.json` into the config dir. Nothing in the connector *writes* `credentials.json` any more (the removed flow was its only writer), and `logout` deletes it.

---

## 🔍 Pluggable Search Engines

By default, `search_mcp_ecosystem` queries the implicit-default engine (id `${CONNECTOR_PRODUCT_NAME}-default`, default `toolconnector-default`) pointing at the resolved upstream's `/api/search`. You can add custom search backends (private, self-hosted, or third-party indexes) that show up as selectable `engine` values on that tool.

### Where to configure

Engines are defined as a **JSON array** in a file named `search-engines.json`. It is resolved in this order:

1. `CONNECTOR_SEARCH_CONFIG` — absolute path to a JSON file, if set.
2. `<config-dir>/search-engines.json` — see [Config directory](#config-directory) (e.g. `%APPDATA%\toolconnector\search-engines.json` on Windows).
3. `<config-dir>/search-engines.remote.json` — the list your account or toolpanel sent last (not in mode `file`). The connector writes it and removes it at logout.
4. Implicit default — a single `${CONNECTOR_PRODUCT_NAME}-default` engine pointing at `${CONNECTOR_UPSTREAM_URL}/api/search`.

A ready-to-copy template is provided in [`search-engines.example.json`](./search-engines.example.json).

### Resolution mode (`CONNECTOR_SEARCH_CONFIG_MODE`)

- **`auto`** (default): When authenticated, the connector pulls the authoritative engine list **preferentially from your toolpanel instance** (if `TOOLPANEL_URL` is set and reachable), otherwise from your configured upstream (`CONNECTOR_UPSTREAM_URL`). Your own `search-engines.json` is never changed, but only used when unauthenticated, toolpanel is unreachable, and `CONNECTOR_UPSTREAM_URL` is unreachable or returns a non-200. Manage engines from your toolpanel or upstream account UI.
- **`toolpanel`**: The connector only uses `${TOOLPANEL_URL}/api/connector/config/auto` as the authoritative source when authenticated. If toolpanel is unreachable, it falls back to the local `search-engines.json` file and never contacts `CONNECTOR_UPSTREAM_URL`. Use this to guarantee a self-hosted control panel is the source of truth whenever it's online.
- **`file`**: The connector always uses the local `search-engines.json` (or `CONNECTOR_SEARCH_CONFIG`) and never pulls from any server. Use this if you want your local file edits to be authoritative.

### Engine schema

Each entry is validated against the following structure. Unknown fields are ignored.

```json
{
  "id": "internal-wiki",
  "label": "Internal Wiki Search",
  "transport": "http",
  "endpoint": "http://localhost:4034/search",
  "schemaUrl": "http://localhost:4034/schema",
  "notes": "Queries internal docs. Use for company policy or dev guidelines.",
  "timeoutMs": 5000,
  "enabled": true
}
```

| Field | Required | Description |
| --- | --- | --- |
| `id` | yes | Lowercase kebab-case ID (`^[a-z0-9-]+$`), max 64 chars. Must be unique; duplicates are skipped. |
| `label` | yes | Human-readable name, max 80 chars. |
| `transport` | yes | `"http"`, `"mcp-http"`, `"mcp-sse"`, or `"mcp-stdio"`. |
| `endpoint` | yes | Endpoint URL, or the command to run for `mcp-stdio`. |
| `args` | for `mcp-stdio` | Command arguments array. Required when `transport` is `"mcp-stdio"`. |
| `schemaUrl` | no | URL to the engine's argument schema (fetched and surfaced in the `search_mcp_ecosystem` tool description; arguments are passed through unvalidated). |
| `auth` | no | `{ "type": "bearer" \| "basic" \| "header", "tokenEnv": "ENV_VAR", "headerName": "X-..." }`. `headerName` is required when `type` is `"header"`. |
| `notes` | no | Free-text note, max 500 chars. |
| `timeoutMs` | no | Request timeout in ms (default `10000`). |
| `enabled` | no | Set `false` to keep the config but skip registering the engine (default `true`). |

> **HTTP behavior**: The implicit default engine (and any engine with id `toolhub-default`) is queried via legacy `GET /api/search?q=&limit=&offset=`; custom `http` engines are queried via `POST` to `endpoint` with the JSON arguments as body. `mcp-http` / `mcp-sse` engines call the `search` tool on the remote MCP server; `mcp-stdio` spawns `endpoint` with `args`.

> **Credentials**: never put secrets in the JSON. Use `auth.tokenEnv` to reference an environment variable; the connector reads the token from the environment at runtime and warns if it is missing.

---

## 🧪 Testing & Validation

### Run Tests Locally
Run the new native unit and E2E test suite using:

```bash
npm test
```

Or target specific test suites directly:

```bash
# Run E2E tests only
npm run test:e2e

# Run Compliance tests only
npm run test:compliance
```

### Typecheck

```bash
npm run typecheck
```

---

## 📋 Protocol Compliance

This package implements **MCP 2026-07-28** — the official stable revision of the Model Context Protocol (released 2026-07-28). Every applicable feature is implemented:

| Change | SEP | Status |
|---|---|---|
| Stateless protocol (no `initialize` handshake) | SEP-2575 | ✅ |
| `server/discover` / per-request `_meta` capabilities | SEP-2575 | ✅ |
| Streamable HTTP transport + SSE fallback | SEP-2243 | ✅ |
| Multi Round-Trip Requests (MRTR / `input_required`) | SEP-2322 | ✅ |
| Tasks extension (`tasks/get`, `tasks/update`, `tasks/cancel`) | SEP-2663 | ✅ |
| `CacheableResult` (`ttlMs`, `cacheScope`) | SEP-2549 | ✅ |
| Error codes `-32020`/`-32022` (`-32021` translated by SDK) | — | ✅ |

See the **[full compliance matrix → `MCP-FEATURES.md`](./MCP-FEATURES.md)** for the complete per-feature tracking with spec references and test linkages.

Legacy `2025-11-25` servers are handled automatically via SDK fallback negotiation.

---

## ❓ FAQ

**Q: Can I use this without an internet connection?**
A: Yes. Point `TOOLPANEL_URL` to a local toolpanel instance, or use `CONNECTOR_SEARCH_CONFIG_MODE=file` with a local `search-engines.json`.

**Q: Where is my config stored?**
A: See [Config directory](#config-directory) — OS-specific paths under `%APPDATA%`, `~/Library/Application Support`, or `~/.config`.

**Q: Does it work with any MCP client?**
A: Yes — any client that supports stdio MCP servers (Claude Desktop, Cursor, VS Code with GitHub Copilot, custom agents).

**Q: Why isn't Toolrator in the Claude or ChatGPT directory?**
A: Both directories only list software that connects to servers its publisher owns, or to servers the directory already approved. The connector's job is the opposite: your agent finds and calls servers that other people run. So Toolrator is installed from [toolrator.org/install](https://toolrator.org/install), npm and this repository instead.

**Q: How do I add a custom search backend?**
A: Add an entry to `search-engines.json` (see [Pluggable Search Engines](#-pluggable-search-engines)) or configure it via toolpanel's admin UI.

---

## 🤝 Contributing

This package is part of the [Toolrator OSS ecosystem](https://github.com/toolrator/Toolrator).

- Run tests: `npm test`
- Typecheck: `npm run typecheck`
- Test runner: Node.js built-in `node --test` (no Jest/Vitest)

See [`CONTRIBUTING.md`](https://github.com/toolrator/Toolrator/blob/main/CONTRIBUTING.md) and [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md).

---

## 🙏 Acknowledgements

- [MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk) — `@modelcontextprotocol/client` and `@modelcontextprotocol/server` v2
- [Hono](https://hono.dev/) — HTTP test harness framework
- [Zod](https://zod.dev/) — Schema validation

---

## 📄 License

Apache License 2.0 © Toolrator
