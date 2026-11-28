# 🔌 Toolconnector

**The local stdio bridge connecting any local AI agent to search-engine backends (via toolpanel or any compatible upstream).**

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://www.apache.org/licenses/LICENSE-2.0)
[![Protocol: MCP](https://img.shields.io/badge/Protocol-MCP%202026--07--28-blueviolet)](https://modelcontextprotocol.io/specification/2026-07-28)
[![Type: Local stdio Server](https://img.shields.io/badge/Type-Local%20stdio%20Server-success)](#)

---

## 🟢 Project Status

The connector exposes three tools for discovery, remote execution, and authentication. It uses modern MCP 2026-07-28, retains tested compatibility with older stdio clients, and keeps remote boot resolution bounded. See [`MCP-FEATURES.md`](./MCP-FEATURES.md) for protocol coverage and the usage section below for optional aggregate counts.

**Requirements**: Node.js >= 20.

---

## 📦 Installation

This package is published publicly on the NPM registry. You can run it instantly using `npx`:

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

`toolconnector` acts as the **universal adapter**. By installing `toolconnector` locally, your local AI agent gains instant, secure, and authenticated access to any configured search-engine backend (via toolpanel or a compatible upstream) and external MCP servers.

Toolconnector exposes exactly **3 tools**, so the agent's context window carries three tool definitions instead of dozens. Interactive login uses OAuth; API keys remain supported as machine credentials.

---

## 📈 Usage telemetry (optional, off by default)

Set `TOOLRATOR_TELEMETRY=on` in the MCP client's environment to opt in to aggregate success/failure counts. Unset, empty, or unknown values disable collection; `off` explicitly disables it.

Events contain only the fixed identifier `name: "toolconnector"`, `action: "call" | "search"`, `ok`, and the connector version. Endpoint URLs, private hosts, engine identifiers, queries, arguments and results are excluded. No bearer credentials or cookies accompany these requests. The receiving network service still sees the connection's IP address; this is not a network-anonymity guarantee.

Delivery is best effort with a bounded in-memory queue. Failed batches are discarded and never block a tool call. This measures aggregate product use, not which individual MCP servers a person uses.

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
  * `detail` (`"compact"` | `"full"`): `compact` is the default.
* **Returns**: For Toolrator/toolhub engines, a compact, call-ready summary by default: ranked servers, each with `target` (the URL to pass to `mcp_server`), `auth`, `health`, `tool_count`, and up to 3 `relevant_tools` with a one-line `input` signature, plus `other_matching_tools`, `next_offset` and a `how_to_use` line. A 5-result query that returned ~80 KB raw returns ~10 KB this way. `detail: "full"` returns the engine's raw response; engines with another response shape are always passed through unchanged.

### 2. `mcp_server`
* **Purpose**: Generic JSON-RPC passthrough to any external MCP server — list tools/resources/prompts, call tools, fetch content, and manage long-running tasks by supplying the protocol `method` + `params`. The server's raw response is returned.
* **Parameters**:
  * `target` (string, required): External http(s) URL of the MCP server.
  * `method` (string, required): MCP JSON-RPC method, e.g. `tools/list`, `tools/call`, `resources/list`, `resources/read`, `prompts/list`, `prompts/get`, `tasks/get`, `tasks/update`, `tasks/cancel`. Any app-level method is forwarded; protocol plumbing (`initialize`, `ping`, `notifications/*`) is blocked — the connector manages the connection.
  * `params` (record, optional): JSON-RPC params object — e.g. `{ name, arguments }` for `tools/call`, `{ uri }` for `resources/read`, `{ name, arguments }` for `prompts/get`, `{ taskId, status }` for `tasks/update`.
* **Behavior notes**:
  * `tools/list` responses with more than 6 tools are summarized transparently (each tool shows a `param_hint` listing its parameters) to save context; smaller listings return full `inputSchema`s.
  * Long-running `tools/call` responses may carry `_meta.task_id` — poll it with `tasks/get`.
  * Elicitation (`resultType: "input_required"`) is supported: retry `tools/call` with `params { requestState, inputResponses }`.
  * Unknown methods are forwarded raw; errors are classified into structured error types (`auth_required`, `resource_not_found`, `header_mismatch`, etc.) and say what to do next. For `tools/call`, the connector checks the server's tool list to tell an unknown tool (`tool_not_found` + `available_tools`) from rejected arguments (`invalid_arguments` + `expected_input`); `auth_required` names the exact `manage_auth` call with the server's URL; unreachable hosts get a plain cause. The upstream text is kept in `upstream_message`.
  * A tool result with `isError: true` makes the whole `mcp_server` result an error, and carries the tool's `expected_input` when the failure looks like an argument problem.
* **Returns**: The server's response envelope (with trust-level and prompt-injection warning). Transport bookkeeping (`_meta` server identity, `ttlMs`, `cacheScope`) is dropped.

### 3. `manage_auth`
* **Purpose**: Manage authentication — OAuth 2.1 login against the Toolrator cloud (or any MCP server that fronts an OAuth 2.1 authorization server), plus status/logout for the API-key machine credential.
* **Parameters**:
  * `action` (required): `"status"`, `"start_oauth"`, `"complete_oauth"`, `"oauth_status"`, `"oauth_logout"`, or `"logout"` (always all six — the schema is static so cached client schemas never go stale).
  * `target` (string, optional): For `start_oauth` — the MCP server URL to authenticate against (default: the configured upstream's `/mcp` endpoint; `https://toolrator.org/mcp` by default).
  * `scopes` (string[], optional): For `start_oauth` — OAuth scopes to request (defaults cover search-engine configuration).
  * `redirect_url` (string, optional): Required for `complete_oauth` — the full post-approval redirect URL to paste back.
* **Returns**: Login instructions (device code or paste-back URL), unified login state (authenticated = API key **or** OAuth), or stored-connection status (tokens masked).
* **Auto-apply**: after a successful OAuth login the connector re-pulls the remote search-engine configuration with the new access token and applies it immediately — changes made at toolrator.org/mcp reach the connector without a restart.

### Stale-tool-list compensation

The connector advertises `tools.listChanged` and sends `notifications/tools/list_changed` whenever its tool schemas change (e.g. on login). Clients are expected to re-fetch `tools/list`, but many harnesses currently ignore that notification and keep serving the session-start list. To stay usable with them, the connector detects when the client's list is stale and compensates **in-band**: failed calls get an explanation of the likely cause plus the tool's current JSON schema (so the model can retry correctly on its next call), and successful calls of an affected tool get a one-time notice. Fresh clients see none of this.

---

## 🔐 Authentication

Interactive login is **OAuth 2.1 only**. The legacy Toolrator-specific API-key device flow has been removed, along with the two `manage_auth` actions that drove it.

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

    TC->>AS: POST /api/oauth/token (grant_type=device_code) — background polling
    AS-->>TC: access_token + refresh_token
    TC-->>Agent: Auth complete! Tokens stored; remote config re-pulled and applied.
```

Upstreams without a device endpoint fall back to **authorization-code + PKCE with paste-back** (see below). `CONNECTOR_API_KEY` (env) and a previously saved `credentials.json` remain valid **machine credentials**: they authenticate the same session, and `logout` clears both domains.

---

The connector uses `POST /api/auth/verify-key` (with retry/backoff) to validate stored credentials and `GET /api/connector/config/auto` to fetch the authoritative search-engine list — self-hosted upstreams must implement both; both endpoints accept an OAuth access token as the bearer in place of an API key. A stored credential that keeps failing verification (401 on all retries) logs the user out and clears stored credentials.

## 🔏 OAuth 2.1

The connector speaks full OAuth 2.1 — see [`OAUTH.md`](./OAUTH.md) for the grant-type explainer and what a remote/CLI client can and cannot do:

- **`manage_auth action: "start_oauth"`** — discovers the authorization server via Protected Resource Metadata (RFC 9728), then runs the **device grant** (RFC 8628) when advertised (Toolrator cloud: open the URL, approve, done — the connector polls in the background) or **authorization-code + PKCE with paste-back** otherwise (the browser lands on a dead loopback page; the user copies the full redirect URL back). CSRF `state` is checked constant-time, `iss` (RFC 9207) is validated, and PKCE S256 is always enforced.
- **Tokens live in `<configDir>/oauth-tokens.json`** (0600, atomic writes), keyed by authorization-server issuer with the target recorded; the pending PKCE verifier is stored the same way in `oauth-pending.json`. No token material is ever logged or returned by tools (status output is masked).
- **Automatic attachment**: `mcp_server` calls to a server with stored OAuth tokens get the bearer injected by the transport (and refreshed on 401) — no headers needed. Explicit `headers` still win and remain the last-resort escape hatch.
- **Config auto-apply**: the access token doubles as the upstream credential for `verify-key` / `config/auto`, so a login at toolrator.org/mcp applies the remote engine configuration immediately.
- The legacy API-key device flow has been **removed** — OAuth 2.1 is the only interactive login. The API key itself remains valid as a machine credential: set `CONNECTOR_API_KEY`, or drop a `credentials.json` into the config dir. Nothing in the connector *writes* `credentials.json` any more (the removed flow was its only writer), and `logout` deletes it.

## ⚠️ Structured Error Architecture

When a tool execution against an upstream MCP server fails, `mcp_server` with `method: "tools/call"` returns a structured JSON payload rather than a plain string:

```json
{
  "error_code": "auth_required",
  "reason": "upstream_auth",
  "required_step": "Call manage_auth with action: 'start_oauth' (OAuth 2.1 login)"
}
```

Standard error codes:
* `auth_required` (401 — upstream server requires authentication)
* `server_not_found` (404 — lookup error)
* `tool_not_found` (-32601, or -32602 from `tools/call` when the tool is missing — carries `available_tools`)
* `resource_not_found` (-32602 — unknown resource)
* `invalid_arguments` (-32602 from `tools/call` for a tool that exists — carries `expected_input`)
* `unsupported_protocol_version` (-32022 — MCP version mismatch)
* `header_mismatch` (-32020 — HTTP header validation failure)
* `execution_failed` (catch-all for upstream errors)

---

## ⚡ Quick Start & Configuration

Since `toolconnector` is a standard stdio MCP server, it can be added to any compliant host.

### ⚙️ Environment Configuration

You can configure `toolconnector` via plain environment variables. There is no `.env` loader — set the variables in your MCP client config (most clients support an `env` block per server, e.g. the `env` object next to `command`/`args` in Claude Desktop's `mcpServers` entry) or export them in the shell that launches the connector. `.env.example` documents every knob as a reference.

Available environment variables:

- `CONNECTOR_API_KEY`: Pre-configured API key (machine credential; skips interactive OAuth login).
- `CONNECTOR_CONFIG_DIR`: Directory for local state (`search-engines.json`, `oauth-tokens.json`, `schemas/`). A `credentials.json` placed here by hand is also read at boot. Defaults to an OS-specific path (see [Config directory](#config-directory)).
- `CONNECTOR_UPSTREAM_URL`: Base URL for authentication endpoints (default: `https://toolrator.org`). Used as the neutral fallback so non-technical / remotely-hosted users without toolpanel still get the `auto` flow; override to point at your own upstream.
- `CONNECTOR_DEFAULT_UPSTREAM_URL`: Default base URL fallback when `CONNECTOR_UPSTREAM_URL` is unset (default: `https://toolrator.org`).
- `CONNECTOR_PRODUCT_NAME`: Product name driving product-derived identifiers — the config-dir subfolder, the implicit-default search-engine id (`<productName>-default`), and any user-facing string that mentions the product. The auth-management tool name itself (`manage_auth`) is fixed and NOT interpolated. Default: `toolconnector`.
- `TOOLPANEL_URL`: Base URL of a self-hostable **toolpanel** instance (default: `http://127.0.0.1:7800`). When set and active, the connector prefers toolpanel over `CONNECTOR_UPSTREAM_URL` for the authoritative search-engine config. See [`toolpanel`](../toolpanel).
- `TOOLPANEL_DISCOVERY`: `auto` (default) or `off`. When `auto`, the connector probes `TOOLPANEL_URL` at boot (and on each re-resolve) to decide if toolpanel is alive before preferring it. When `off`, the probe is skipped in `auto` mode — the connector goes straight to `CONNECTOR_UPSTREAM_URL`. Note: with `CONNECTOR_SEARCH_CONFIG_MODE=toolpanel`, the liveness probe always runs regardless of this setting.
- `TOOLPANEL_PROBE_PATH`: Path appended to `TOOLPANEL_URL` for the liveness probe (default: `/.well-known/toolpanel-alive`).
- `TOOLPANEL_PROBE_TIMEOUT_MS`: Probe timeout in milliseconds (default: `1500`).
- `CONNECTOR_LOG_LEVEL`: Log level: `debug`, `info`, `warn`, or `error` (default: `info`).
- `CONNECTOR_SEARCH_CONFIG`: Absolute path to a custom search-engines JSON file. Overrides the config-dir file (see [Pluggable Search Engines](#-pluggable-search-engines)).
- `CONNECTOR_SEARCH_CONFIG_MODE`: `auto` (default), `toolpanel`, or `file`. Controls how search engines are resolved.
  - `auto` — authenticated: prefer toolpanel (when `TOOLPANEL_URL` is set and reachable), fall back to `CONNECTOR_UPSTREAM_URL`, then to the local file. Unauthenticated: local file → implicit-default engine.
  - `toolpanel` — authenticated: only use toolpanel (`TOOLPANEL_URL` must be set and reachable). If toolpanel is unreachable, fall back to the local `search-engines.json` file; `CONNECTOR_UPSTREAM_URL` is never contacted.
  - `file` — always use the local `search-engines.json` (or `CONNECTOR_SEARCH_CONFIG`) and never pull from any server.
- `TOOLCONNECTOR_VERSION`: Connector version reported to MCP clients (default: derived from `package.json`).

### 💬 Claude Desktop Configuration
Add the following configuration to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "toolconnector": {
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

This directory holds `search-engines.json`, `oauth-tokens.json`, `oauth-pending.json` (an in-flight grant, if any), and a `schemas/` subdirectory (a per-engine cache of schemas fetched from each engine's `schemaUrl`). A `credentials.json` placed here by hand is read at boot as an API-key credential; the connector no longer writes one.

---

## 🔍 Pluggable Search Engines

By default, `search_mcp_ecosystem` queries the implicit-default engine (id `${CONNECTOR_PRODUCT_NAME}-default`, default `toolconnector-default`) pointing at the resolved upstream's `/api/search`. You can add custom search backends (private, self-hosted, or third-party indexes) that show up as selectable `engine` values on that tool.

### Where to configure

Engines are defined as a **JSON array** in a file named `search-engines.json`. It is resolved in this order:

1. `CONNECTOR_SEARCH_CONFIG` — absolute path to a JSON file, if set.
2. `<config-dir>/search-engines.json` — see [Config directory](#config-directory) (e.g. `%APPDATA%\toolconnector\search-engines.json` on Windows).
3. Implicit default — a single `${CONNECTOR_PRODUCT_NAME}-default` engine pointing at `${CONNECTOR_UPSTREAM_URL}/api/search`.

A ready-to-copy template is provided in [`search-engines.example.json`](./search-engines.example.json).

### Resolution mode (`CONNECTOR_SEARCH_CONFIG_MODE`)

- **`auto`** (default): When authenticated, the connector pulls the authoritative engine list **preferentially from your toolpanel instance** (if `TOOLPANEL_URL` is set and reachable), otherwise from your configured upstream (`CONNECTOR_UPSTREAM_URL`), and **overwrites the local `search-engines.json`** as a cache. Your local edits are only used when unauthenticated, toolpanel is unreachable, and `CONNECTOR_UPSTREAM_URL` is unreachable or returns a non-200. Manage engines from your toolpanel or upstream account UI.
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

- [MCP SDK](https://github.com/modelcontextprotocol/sdk) — `@modelcontextprotocol/client` and `@modelcontextprotocol/server` v2
- [Hono](https://hono.dev/) — HTTP test harness framework
- [Zod](https://zod.dev/) — Schema validation

---

## 📄 License

Apache License 2.0 © Toolrator
