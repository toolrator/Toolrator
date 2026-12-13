<div align="center">
  <a href="https://toolrator.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/hero_banner_dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./.github/assets/hero_banner_light.svg" />
      <img src="./.github/assets/hero_banner_light.svg" alt="Toolrator — Find and call any MCP server directly." width="100%" />
    </picture>
  </a>

  <br />

  <p>
    <a href="https://www.npmjs.com/package/@toolrator/toolconnector"><img src="https://img.shields.io/npm/v/@toolrator/toolconnector?style=flat-square&logo=npm&label=toolconnector&color=235bc2" alt="npm toolconnector" /></a>
    <a href="https://modelcontextprotocol.io/specification/2026-07-28"><img src="https://img.shields.io/badge/MCP-2026--07--28-171c24?style=flat-square" alt="MCP 2026-07-28" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-171c24?style=flat-square" alt="Apache-2.0 License" /></a>
    <a href="https://github.com/toolrator/Toolrator/actions"><img src="https://img.shields.io/github/actions/workflow/status/toolrator/Toolrator/.github/workflows/toolconnector-ci.yml?style=flat-square&label=CI" alt="CI status" /></a>
    <a href="https://github.com/toolrator/Toolrator/discussions"><img src="https://img.shields.io/github/discussions/toolrator/Toolrator?style=flat-square&label=Discussions&color=171c24" alt="GitHub Discussions" /></a>
  </p>

  <p>
    <a href="#install">Install</a> &nbsp;&middot;&nbsp;
    <a href="#how-it-works">How it works</a> &nbsp;&middot;&nbsp;
    <a href="#packages">Packages</a> &nbsp;&middot;&nbsp;
    <a href="#self-hosting">Self-hosting</a> &nbsp;&middot;&nbsp;
    <a href="https://toolrator.org/web">MCP Web Tracker</a> &nbsp;&middot;&nbsp;
    <a href="https://github.com/toolrator/Toolrator/discussions">Discussions</a>
  </p>
</div>

---

AI agents should not need a new config entry for every service on the web, or hundreds of unused tool schemas stuffed into their context window.

**Toolrator** gives any MCP client **3 tools** through one local connector (`@toolrator/toolconnector`). Your agent searches for the server it needs — or addresses a website directly by domain — and calls the remote MCP server **straight from your machine**. No proxy, no gateway, and no account required to search or call open servers.

---

## Install

Pick your app at **[toolrator.org/install](https://toolrator.org/install)**, or use one of the direct methods below.

### Desktop & IDE

| Client | Install |
| :--- | :--- |
| **Claude Desktop** *(no Node.js required)* | Download [**`toolrator.mcpb`**](https://toolrator.org/install/toolrator.mcpb) &rarr; open **Settings &rarr; Desktop app &rarr; Extensions &rarr; Manage** and drag the file in |
| **Cursor** | [**Install in Cursor**](https://cursor.com/install-mcp?name=toolrator&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkB0b29scmF0b3IvdG9vbGNvbm5lY3RvckBsYXRlc3QiXX0%3D) |
| **VS Code** | [**Install in VS Code**](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D) &nbsp;&middot;&nbsp; [**VS Code Insiders**](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D&quality=insiders) |
| **Kiro** | [**Install in Kiro**](https://kiro.dev/launch/mcp/add?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D) |

### CLI & Plugin Catalogs

This repository is a native plugin catalog for agents that support plugin marketplaces:

| Client | Command |
| :--- | :--- |
| **Claude Code** | `/plugin marketplace add toolrator/Toolrator` then `/plugin install toolrator@toolrator` |
| **Codex** *(CLI & Desktop)* | `codex plugin marketplace add toolrator/Toolrator` then install from `/plugins` |
| **GitHub Copilot CLI** | `copilot plugin marketplace add toolrator/Toolrator` then `copilot plugin install toolrator@toolrator` |
| **Gemini CLI** | `gemini extensions install https://github.com/toolrator/Toolrator` |

### Any stdio MCP client (Node.js &ge; 20)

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

Restart your client and ask your agent to find and use any remote MCP server. Search and open servers work immediately with no login. Pin a specific version instead of `@latest` when reproducibility matters.

---

## How it works

```mermaid
graph LR
    Agent["AI Agent / IDE"] <-->|stdio MCP| TC["@toolrator/toolconnector<br/>(runs locally)"]
    TC -->|1. search / domain lookup| Search["Search Engine<br/>(toolrator.org or self-hosted)"]
    TC <==>|2. direct MCP calls| S1["Remote MCP Server A"]
    TC <==>|2. direct MCP calls| S2["Remote MCP Server B"]
```

Toolconnector exposes **3 tools** instead of loading dozens of server schemas up front:

| Tool | What it does |
| :--- | :--- |
| **`search_mcp_ecosystem`** | Finds remote MCP servers and tools using hybrid keyword + semantic search. Returns call-ready summaries with observed reachability, login requirements, cost labels, and safety signals. |
| **`mcp_server`** | Speaks MCP directly to any remote server URL — or a bare domain like `example.com` resolved via its published MCP server card (`tools/list`, `tools/call`, resources, prompts, MRTR, tasks). |
| **`manage_auth`** | Handles OAuth 2.1 login, token status, logout, and data-sharing preferences — only needed when a target server asks for authentication. |

### Why direct instead of a hosted gateway?

- **Your calls never pass through our servers.** Once your agent knows a server's address, every tool argument, credential, and response travels straight between your machine and that remote server.
- **3 tools in context, not 300.** Keep your context window clean and pull schemas on demand only for the server your agent actually uses.
- **Confirmation before acting.** When a tool is not marked read-only and uses your saved key or login, the connector asks you to confirm before sending the call.
- **No hand-picking or lock-in.** Automatic rules apply equally to every listing. Swap in your own search backend or self-host the entire stack at any time.

---

## Make your website discoverable by agents

We track how much of the web speaks MCP every week at **[toolrator.org/web](https://toolrator.org/web)**.

- **Check any site or endpoint:** [toolrator.org/mcp-web](https://toolrator.org/mcp-web)
- **Expose MCP on your domain** (`.well-known/mcp/server-card.json` + official registry): [toolrator.org/docs/enable-mcp](https://toolrator.org/docs/enable-mcp)

---

## Packages

This monorepo contains three open-source TypeScript packages:

| Package | Registry | Purpose |
| :--- | :--- | :--- |
| [**`packages/toolconnector`**](./packages/toolconnector/README.md) | [`@toolrator/toolconnector`](https://www.npmjs.com/package/@toolrator/toolconnector) | Local stdio MCP bridge exposing `search_mcp_ecosystem`, `mcp_server`, and `manage_auth`. |
| [**`packages/toolhub`**](./packages/toolhub/README.md) | Source / Docker | Typo-tolerant + hybrid vector search engine (Meilisearch or in-memory), auto-tuned to available host RAM & CPUs with automatic index maintenance. |
| [**`packages/toolpanel`**](./packages/toolpanel/README.md) | [`@toolrator/toolpanel`](https://www.npmjs.com/package/@toolrator/toolpanel) | Local web UI for configuring search engines and managing a self-hosted Toolhub index (bind to loopback only). |

---

## Self-hosting

Run your own discovery engine locally or on your own server. Toolhub detects available memory and CPU limits (including Linux/Docker cgroups) to size its caches, concurrency, and embedding settings automatically, and runs cleanly on small boxes or large servers.

```bash
# 1. Start Toolhub (in-memory for quick local testing; use Meilisearch v1.60+ for production)
cd packages/toolhub && npm install && SEARCH_BACKEND=memory npm run dev
# -> http://127.0.0.1:7600

# 2. Start Toolpanel in a second terminal (Node.js >= 22.9)
npx -y @toolrator/toolpanel@latest
# -> http://127.0.0.1:7800
```

Point Toolconnector at your local panel in your MCP client config:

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

See [**`packages/toolhub/README.md`**](./packages/toolhub/README.md) for Meilisearch, embedding providers (`local` ONNX or any OpenAI-compatible API), auto-compaction, and Docker deployment.

---

## Privacy & Data Sharing

**Call-outcome sharing is off by default.** On first use with `toolrator.org`, Toolconnector asks once whether you want to share anonymous call outcomes so search can rank working servers higher.

- **If you say no (or never answer):** nothing is sent.
- **If you opt in:** only the server URL from search, tool name, outcome class (`ok`, `auth_required`, `unreachable`, etc.), rank, locally scrubbed search words, and a rotating random install ID are sent.
- **Never sent:** tool arguments, tool outputs, headers, tokens, credentials, your identity, or any manually entered/private server URL.
- **Override anytime:** set `TOOLRATOR_TELEMETRY=off` in your MCP client `env`, or run `manage_auth { action: "data_sharing", answer: "no" }`.

Full details: [packages/toolconnector/README.md](./packages/toolconnector/README.md#-sharing-call-outcomes-opt-in-asked-once) &middot; [toolrator.org/privacy](https://toolrator.org/privacy)

---

## Protocol Compliance

Built on **[MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28)** with automatic fallback for legacy `2025-11-25` servers.

<details>
<summary><b>Compliance summary</b> (click to expand)</summary>

| Feature | SEP | Status | Notes |
| :--- | :--- | :---: | :--- |
| Stateless protocol (no `initialize`) | SEP-2575 | Supported | Per-request `_meta` carries `protocolVersion` and `clientCapabilities` |
| `server/discover` RPC | SEP-2575 | Supported | Auto-probed with fallback to `2025-11-25` |
| Streamable HTTP transport | SEP-2243 | Supported | Primary transport; legacy SSE fallback |
| Multi Round-Trip Requests (MRTR) | SEP-2322 | Supported | `input_required` / `inputResponses` / `requestState` |
| Tasks extension | SEP-2663 | Supported | `tasks/get`, `tasks/update`, `tasks/cancel` |
| `CacheableResult` (`ttlMs` / `cacheScope`) | SEP-2549 | Supported | Client-side caching on list endpoints |
| JSON Schema 2020-12 | SEP-2106 | Supported | Default dialect with `outputSchema` support |
| Structured protocol errors (`-32020`..`-32022`) | — | Supported | Mapped in `classifyUpstreamError()` |
| x402 payments | SEP-2009 | Deferred | Surfaced clearly as `payment_required` (connector does not pay) |

Full 13-area compliance matrix with test references: [**`packages/toolconnector/MCP-FEATURES.md`**](./packages/toolconnector/MCP-FEATURES.md).

</details>

---

## FAQ

<details>
<summary><b>Why isn't Toolrator in the Claude or ChatGPT plugin directory?</b></summary>
<br />
Those directories only list integrations that connect to servers owned by the publisher or pre-approved by the store. Toolrator's purpose is the opposite: letting your agent discover and connect directly to servers operated by anyone on the web. Install it from <a href="https://toolrator.org/install">toolrator.org/install</a>, npm, or this repository's plugin catalog.
</details>

<details>
<summary><b>Can I add my own search backends or run completely self-hosted?</b></summary>
<br />
Yes. Add custom engines in <code>search-engines.json</code> or through Toolpanel's UI (supports HTTP, MCP-HTTP, MCP-SSE, and MCP-stdio). Toolhub + Toolpanel can run fully on your own infrastructure; only calling external remote MCP servers needs outbound network access.
</details>

<details>
<summary><b>Where does Toolconnector store local config?</b></summary>
<br />

- **Windows:** `%APPDATA%\toolconnector\`
- **macOS:** `~/Library/Application Support/toolconnector/`
- **Linux:** `$XDG_CONFIG_HOME/toolconnector/` or `~/.config/toolconnector/`

Override with `CONNECTOR_CONFIG_DIR`. See [packages/toolconnector/README.md](./packages/toolconnector/README.md) for all environment variables.
</details>

---

## Contributing & Community

Contributions from humans and AI agents are welcome.

- **Questions, ideas & showcase:** [GitHub Discussions](https://github.com/toolrator/Toolrator/discussions)
- **Bug reports & PRs:** [GitHub Issues](https://github.com/toolrator/Toolrator/issues) &middot; [`CONTRIBUTING.md`](./CONTRIBUTING.md) &middot; [`AGENTS.md`](./AGENTS.md)
- **Security disclosures:** `security@toolrator.org` (never open a public issue)

```bash
cd packages/<package>
npm install
npm run typecheck && npm test
```

## License

[Apache-2.0](./LICENSE) — open infrastructure, no lock-in.
