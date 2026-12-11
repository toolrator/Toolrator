<div align="center">
  <img src="./.github/assets/hero_banner.png" alt="Toolrator" width="100%" style="border-radius: 12px;" />

  <br/><br/>

  <h1>🛰️ Toolrator Open Source</h1>
  <p>
    <b>Lightweight, Local &bull; Open Infrastructure for the Model Context Protocol (MCP)</b>
  </p>

  <br/>

  <!-- Top Badges Row -->
  <p>
    <a href="https://github.com/toolrator/Toolrator"><img src="https://img.shields.io/github/stars/toolrator/Toolrator?style=for-the-badge&logo=github&label=Stars&color=2da44e" alt="GitHub Stars" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue?style=for-the-badge" alt="License" /></a>
    <a href="https://modelcontextprotocol.io/specification/2026-07-28"><img src="https://img.shields.io/badge/Protocol-MCP%202026--07--28-7c3aed?style=for-the-badge&logo=protocol" alt="Protocol" /></a>
    <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D%2020-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Node" /></a>
  </p>

  <!-- Package Badges -->
  <p>
    <a href="https://www.npmjs.com/package/@toolrator/toolconnector"><img src="https://img.shields.io/npm/v/@toolrator/toolconnector?style=flat-square&logo=npm&label=toolconnector" alt="npm toolconnector" /></a>
    <a href="https://www.npmjs.com/package/@toolrator/toolpanel"><img src="https://img.shields.io/npm/v/@toolrator/toolpanel?style=flat-square&logo=npm&label=toolpanel" alt="npm toolpanel" /></a>
    <a href="https://glama.ai/mcp/servers/toolrator/Toolrator"><img src="https://glama.ai/mcp/servers/toolrator/Toolrator/badges/score.svg" alt="Toolrator MCP server on Glama" height="20" /></a>
  </p>

  <!-- CI Badges -->
  <p>
    <img src="https://img.shields.io/github/actions/workflow/status/toolrator/Toolrator/.github/workflows/toolconnector-ci.yml?style=flat-square&label=toolconnector%20CI" alt="toolconnector CI" />
    <img src="https://img.shields.io/github/actions/workflow/status/toolrator/Toolrator/.github/workflows/toolhub-ci.yml?style=flat-square&label=toolhub%20CI" alt="toolhub CI" />
    <img src="https://img.shields.io/github/actions/workflow/status/toolrator/Toolrator/.github/workflows/toolpanel-ci.yml?style=flat-square&label=toolpanel%20CI" alt="toolpanel CI" />
  </p>
</div>

<br/>

<!-- ==================== QUOTE ==================== -->

> **The local-first discovery layer for AI agents.**  
> `@toolrator/toolconnector` runs on your machine and bridges a stdio MCP client to search backends and external servers. Requests go to the endpoints you choose.

> **Current interface:** The npm latest releases provide three connector tools, OAuth login, and local panel configuration.

<br/>

---

<div align="center">
  <a href="#overview">📋 Overview</a> &nbsp;•&nbsp;
  <a href="#packages">📦 Packages</a> &nbsp;•&nbsp;
  <a href="#architecture">🏗️ Architecture</a> &nbsp;•&nbsp;
  <a href="#quick-start">⚡ Quick Start</a> &nbsp;•&nbsp;
  <a href="#protocol-compliance">✅ Compliance</a> &nbsp;•&nbsp;
  <a href="#faq">❓ FAQ</a> &nbsp;•&nbsp;
  <a href="#contributing">🤝 Contributing</a> &nbsp;•&nbsp;
  <a href="#license">📄 License</a>
</div>

---

<!-- ==================== HIGHLIGHTS ==================== -->

## 🚀 Highlights

<br/>

| | |
|---|---|
| **🧠 MCP 2026-07-28 (official)** | Built on the stateless protocol revision — SEP-2575, MRTR, Tasks extension, Streamable HTTP |
| **🔌 Local MCP Bridge** | Connect a stdio MCP client to remote servers and configured search engines |
| **🔍 Typo-Tolerant Search** | MeiliSearch + ONNX hybrid vector search for finding MCP servers and tools |
| **🏠 Self-Hostable** | Run Toolpanel + Toolhub locally; remote servers still need network access |
| **📋 3-Tool Surface** | Search, inspect/execute, and authentication |
| **🔄 Auto-Fallback** | Works with both `2026-07-28` and legacy `2025-11-25` servers |

<br/>

---

<!-- ==================== OVERVIEW ==================== -->

## 📋 Overview

This repository publishes the open-source client and discovery infrastructure for the Model Context Protocol. Three packages, one ecosystem:

> 🔐 **Authentication**: The default upstream is `https://toolrator.org`, with OAuth login and search configuration. Local Toolpanel provides configuration and accepts a non-empty machine credential; it does not implement an OAuth authorization server. Bind it only to loopback.

<br/>

<div align="center">

| Package | Type | Run | Description |
| :--- | :--- | :--- | :--- |
| **🔌 `toolconnector`** | NPM CLI & Library | `npx -y @toolrator/toolconnector@latest` | Local stdio MCP bridge — connects AI agents to search backends and external MCP servers |
| **🛠️ `toolpanel`** | NPM CLI & Package | `npx -y @toolrator/toolpanel@latest` | Local control panel — search-engine config and admin UI; no authentication |
| **🔍 `toolhub`** | Server Package | `npm run dev` | Typo-tolerant + hybrid vector search engine — MeiliSearch or in-memory backend |

</div>

<br/>

<br/>

---

<!-- ==================== PACKAGES ==================== -->

## 📦 Packages

<br/>

<div align="center">

### 🔌 `@toolrator/toolconnector`

[![npm](https://img.shields.io/npm/v/@toolrator/toolconnector?style=flat-square&logo=npm)](https://www.npmjs.com/package/@toolrator/toolconnector)
[![Tests](https://img.shields.io/github/actions/workflow/status/toolrator/Toolrator/.github/workflows/toolconnector-ci.yml?style=flat-square&label=tests)](https://github.com/toolrator/Toolrator/actions)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript)](https://www.typescriptlang.org/)

**The universal MCP adapter.** A stdio server that exposes 3 unified tools to any MCP-compatible AI client:

</div>

<br/>

| Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| `search_mcp_ecosystem` | Find servers and tools for a capability; compact, call-ready results | `query` (or `engine` + `arguments`), `detail` |
| `mcp_server` | Generic JSON-RPC passthrough to any external MCP (list, call, fetch, tasks) | `target`, `method`, `params` |
| `manage_auth` | OAuth login, status, and logout | `action`, `target`, `redirect_url` |
| — | **MRTR support**, **Tasks extension**, **Pluggable search engines** | |

<br/>

<div align="center">

### 🛠️ `@toolrator/toolpanel`

[![npm](https://img.shields.io/npm/v/@toolrator/toolpanel?style=flat-square&logo=npm)](https://www.npmjs.com/package/@toolrator/toolpanel)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript)](https://www.typescriptlang.org/)

**Local control panel for toolconnector and toolhub.** Configure search engines and manage your own index. No built-in authentication; keep it on loopback.

</div>

<br/>

| Feature | Endpoint | Description |
| :--- | :--- | :--- |
| Landing page | `/` | Status-aware cards for toolconnector & toolhub |
| Connector config | `/panel/toolconnector` | CRUD for search-engines.json |
| Public search | `/panel/search` | Queries toolhub with faceted filters |
| Search admin | `/panel/search/admin` | Index / edit / delete MCP servers |

<br/>

<div align="center">

### 🔍 `@toolrator/toolhub`

[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript)](https://www.typescriptlang.org/)

**High-performance search engine** with typo tolerance, faceted filtering, and hybrid vector search.

</div>

<br/>

- **Two backends**: MeiliSearch (production) or in-memory (dev)
- **ONNX embeddings**: `Xenova/multilingual-e5-small` — 384-dim local vector search
- **Tool-level matching**: `toolHits` extracted from `capabilities.tools`
- **LRU caching**: Search results (60s) and query embeddings (1h)

<br/>

---

<!-- ==================== ARCHITECTURE ==================== -->

## 🏗️ Architecture

<br/>

```mermaid
graph TB
    subgraph Client["💻 Client Machine"]
        Agent["🤖 AI Agent / IDE<br/>Claude · Cursor · Custom"]
        style Agent fill:#1a1a2e,stroke:#7c3aed,stroke-width:2px,color:#fff
        Agent <-->|stdio JSON-RPC| TC["🔌 @toolrator/toolconnector"]
        style TC fill:#16213e,stroke:#0f3460,stroke-width:2px,color:#fff
    end

    subgraph SelfHosted["🏠 Self-Hosted"]
        TC <-->|HTTP / Auto-Discovery| TP["🛠️ @toolrator/toolpanel"]
        style TP fill:#1a1a2e,stroke:#e94560,stroke-width:2px,color:#fff
        TP <-->|Proxy Search| SE["🔍 @toolrator/toolhub"]
        style SE fill:#16213e,stroke:#e94560,stroke-width:2px,color:#fff
        SE <-->|Vector + Lexical| Meili["📦 MeiliSearch / Memory"]
        style Meili fill:#0f3460,stroke:#533483,stroke-width:2px,color:#fff
    end

    subgraph External["🌐 External"]
        TC <-->|Streamable HTTP / SSE| M1["MCP Server A"]
        TC <-->|Streamable HTTP| M2["MCP Server B"]
        TC <-->|Streamable HTTP| M3["MCP Server C"]
    end
```

<br/>

---

<!-- ==================== QUICK START ==================== -->

## ⚡ Quick Start

<br/>

### Connect an AI client

**Pick your app on [toolrator.org/install](https://toolrator.org/install):** one file for Claude Desktop ([`toolrator.mcpb`](https://toolrator.org/install/toolrator.mcpb), no Node.js needed), one-click links for Cursor, VS Code and others, and one prompt for any agent that can edit its own settings.

One-click links for Cursor, VS Code and Kiro, and plugin installs for Claude Code, GitHub Copilot CLI, Codex and Gemini CLI, are in the [toolconnector README](packages/toolconnector/README.md#-installation). This repository is also a plugin catalog: for example `/plugin marketplace add toolrator/Toolrator` in Claude Code.

Or add this to your MCP client configuration (Node.js ≥20):

```json
{
  "mcpServers": {
    "toolrator": {
      "command": "npx",
      "args": ["-y", "@toolrator/toolconnector@latest"]
    }
  }
}
```

`@latest` follows npm's latest release tag on a subsequent launch. Restart your MCP server/client to use an update; running processes and offline caches do not update themselves. Pin a tested version when reproducibility is required.

To rank search by what actually works for agents, the connector reports the **outcome of calls to servers found through search** (server URL from the search result, tool name, outcome class, rank and the search words with e-mail addresses, URLs and numbers removed locally, plus a random install id). Arguments, results, credentials and any server not found through search are never sent. Turn it off with `TOOLRATOR_TELEMETRY=off`. Details: [toolconnector README](packages/toolconnector/README.md#-call-outcomes-for-search-ranking-on-by-default--toolrator_telemetryoff-turns-it-off).

Restart the client, then ask it to run `manage_auth` with `action: "start_oauth"` and show the verification URL. After approving login, ask it to search the configured catalog. Results depend on the servers listed by that search engine.

Server developers: see the [publication guide](https://toolrator.org/docs/publish) to list an existing reachable MCP endpoint.

### 🐳 Optional: Run the search stack locally

Requires Node.js ≥22.9 for Toolpanel and the Toolhub development scripts. Clone `https://github.com/toolrator/Toolrator.git` first; use separate terminals for the services.

<details open>
<summary><b>Step 1 — Start the search engine</b></summary>

```bash
cd packages/toolhub
npm install
SEARCH_BACKEND=memory npm run dev
# → http://127.0.0.1:7600
```

</details>

<br/>

<details open>
<summary><b>Step 2 — Start the control panel</b></summary>

```bash
npx -y @toolrator/toolpanel@latest
# → http://127.0.0.1:7800
```

</details>

<br/>

<details open>
<summary><b>Step 3 — Connect your AI agent</b></summary>

Add to your MCP client config:

```json
{
  "mcpServers": {
    "toolrator": {
      "command": "npx",
      "args": ["-y", "@toolrator/toolconnector@latest"],
      "env": {
        "TOOLPANEL_URL": "http://127.0.0.1:7800",
        "CONNECTOR_SEARCH_CONFIG_MODE": "toolpanel",
        "CONNECTOR_API_KEY": "toolpanel-local"
      }
    }
  }
}
```

</details>

<br/>

> 💡 **Local configuration**: In the MCP client's `env` block, set `TOOLPANEL_URL=http://127.0.0.1:7800`, `CONNECTOR_SEARCH_CONFIG_MODE=toolpanel`, and `CONNECTOR_API_KEY=toolpanel-local`. Toolpanel accepts any non-empty credential. An empty local index returns no servers; populate your own index through the panel. Remote MCP endpoints still require network access.

<br/>

---

<!-- ==================== COMPLIANCE ==================== -->

## ✅ Protocol Compliance

<br/>

The Toolrator OSS stack is built against **MCP 2026-07-28** — the official stable revision of the Model Context Protocol (released 2026-07-28). The matrix below tracks what is implemented and tested; deferred and not-applicable rows are marked as such.

<br/>

| Feature | SEP | Status | Detail |
| :--- | :--- | :---: | :--- |
| Stateless protocol (no `initialize`) | SEP-2575 | ✅ | Per-request `_meta` carries `protocolVersion`, `clientCapabilities` |
| `server/discover` RPC | SEP-2575 | ✅ | Auto-probed on every connection |
| Streamable HTTP transport | SEP-2243 | ✅ | Primary transport; SSE fallback for legacy |
| Multi Round-Trip Requests | SEP-2322 | ✅ | `input_required` / `inputResponses` / `requestState` |
| Tasks extension | SEP-2663 | ✅ | `tasks/get`, `tasks/update`, `tasks/cancel` |
| `CacheableResult` (`ttlMs`/`cacheScope`) | SEP-2549 | ✅ | Client-side caching on `tools/list`, `resources/list`, `prompts/list` |
| JSON Schema 2020-12 | SEP-2106 | ✅ | Default dialect; `outputSchema` on tool definitions |
| Error codes `-32020`/`-32021`/`-32022` | — | ✅ | Classified by `classifyUpstreamError()` |
| x402 payments | SEP-2009 | ⏳ | Deferred — awaiting spec stabilization |
| OpenTelemetry tracing | SEP-414 | ➖ | N/A (optional) |

<br/>

<details>
<summary><b>🔬 Full compliance matrix</b> (per-feature tracking with test references)</summary>
<br/>

See **[`packages/toolconnector/MCP-FEATURES.md`](./packages/toolconnector/MCP-FEATURES.md)** for the complete 185-line matrix covering all 13 feature areas — base protocol, transport, state management, caching, MRTR, Tasks, error codes, auth, schema, subscriptions, deprecated features, SDK migration, and payments roadmap.

</details>

<br/>

<details>
<summary><b>🔄 Legacy compatibility</b></summary>
<br/>

Servers running `2025-11-25` are handled automatically. The SDK's `versionNegotiation: { mode: 'auto' }` probes via `server/discover` first; if the server doesn't support the `2026-07-28` revision, it falls back to the `initialize` handshake transparently.

</details>

<br/>

---

<!-- =================== CONFIGURATION ==================== -->

## ⚙️ Configuration

<br/>

<details>
<summary><b>Environment Variables</b></summary>
<br/>

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `CONNECTOR_API_KEY` | — | Pre-configured machine credential |
| `CONNECTOR_CONFIG_DIR` | OS default | Credentials, search-engines |
| `CONNECTOR_UPSTREAM_URL` | `https://toolrator.org` | Auth endpoint base URL |
| `TOOLPANEL_URL` | `http://127.0.0.1:7800` | Self-hosted control panel URL |
| `TOOLPANEL_DISCOVERY` | `auto` | Probe toolpanel at boot |
| `CONNECTOR_SEARCH_CONFIG_MODE` | `auto` | Engine resolution strategy |
| `CONNECTOR_LOG_LEVEL` | `info` | Log verbosity |

</details>

<br/>

<details>
<summary><b>Config paths (by OS)</b></summary>
<br/>

| OS | Config Directory |
| :--- | :--- |
| **Windows** | `%APPDATA%\toolconnector\` |
| **macOS** | `~/Library/Application Support/toolconnector/` |
| **Linux** | `$XDG_CONFIG_HOME/toolconnector/` or `~/.config/toolconnector/` |

</details>

<br/>

---

<!-- ===================== FAQ ======================== -->

## ❓ FAQ

<br/>

<details>
<summary><b>Can I self-host everything without internet?</b></summary>
<br/>
You can self-host configuration and search with Toolpanel + Toolhub. Install dependencies and cache any embedding model first. Set `TOOLPANEL_URL=http://127.0.0.1:7800`, `CONNECTOR_SEARCH_CONFIG_MODE=toolpanel`, and a non-empty `CONNECTOR_API_KEY` in your client's environment. Accessing remote MCP servers still requires network access.
</details>

<br/>

<details>
<summary><b>Which AI clients are compatible?</b></summary>
<br/>
Any client that supports <b>stdio MCP servers</b>: Claude Desktop, Cursor, VS Code (GitHub Copilot), and custom agent frameworks.
</details>

<br/>



<details>
<summary><b>Why isn't Toolrator in the Claude or ChatGPT directory?</b></summary>
<br/>
Both directories only list software that connects to servers its publisher owns, or to servers the directory already approved. The connector's job is the opposite: your agent finds and calls servers that other people run. So Toolrator is installed from <a href="https://toolrator.org/install">toolrator.org/install</a>, npm and this repository instead.
</details>

<br/>

<details>
<summary><b>Can I add custom search backends?</b></summary>
<br/>
Yes. Add entries to <code>search-engines.json</code> or configure via Toolpanel's admin UI. Supports HTTP, MCP-HTTP, MCP-SSE, and MCP-stdio transports.
</details>

<br/>

<details>
<summary><b>What's the license?</b></summary>
<br/>
<b>Apache 2.0</b> — free to use, modify, and distribute. See <a href="LICENSE">LICENSE</a>.
</details>

<br/>

---

<!-- ==================== CONTRIBUTING ==================== -->

## 🤝 Contributing

<br/>

<div align="center">

We welcome contributions from **humans and AI agents** alike.

</div>

<br/>

<details>
<summary><b>📝 Workflow</b></summary>
<br/>

| Step | Action |
| :--- | :--- |
| 1 | Clone the repo and `cd packages/<package>` |
| 2 | `npm install` |
| 3 | Make your changes |
| 4 | Run tests: `npm test` (Node.js built-in `node --test`, no Jest/Vitest) |
| 5 | Typecheck: `npm run typecheck` |
| 6 | Open a PR against `main` |

</details>

<br/>

<details>
<summary><b>🔍 Getting Help</b></summary>
<br/>

- **Docs**: [`CONTRIBUTING.md`](./CONTRIBUTING.md) · [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)
- **Issues**: [GitHub Issues](https://github.com/toolrator/Toolrator/issues)
- **Security**: `security@toolrator.org`

</details>

<br/>

---

<!-- ==================== LICENSE ==================== -->

## 📄 License

<br/>

<div align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue?style=for-the-badge" alt="Apache 2.0" /></a>

  <br/><br/>

  <sub>Apache 2.0 · open infrastructure · no lock-in</sub>
</div>
