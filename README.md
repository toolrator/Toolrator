<div align="center">
  <a href="https://toolrator.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/hero_banner_dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./.github/assets/hero_banner_light.svg" />
      <img src="./.github/assets/hero_banner_light.svg" alt="Toolrator — Find and call any MCP server directly." width="100%" />
    </picture>
  </a>

  <p>
    <a href="https://www.npmjs.com/package/@toolrator/toolconnector"><img src="https://img.shields.io/npm/v/@toolrator/toolconnector?style=flat-square&logo=npm&label=npm&color=235bc2" alt="npm version" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-171c24?style=flat-square" alt="Apache-2.0 License" /></a>
    <a href="https://github.com/toolrator/Toolrator/actions"><img src="https://img.shields.io/github/actions/workflow/status/toolrator/Toolrator/.github/workflows/toolconnector-ci.yml?style=flat-square&label=CI" alt="CI status" /></a>
    <a href="https://toolrator.org/research/mcp-web?domain=toolrator.org"><img src="https://toolrator.org/api/badge/toolrator.org.svg" alt="agent web: ready" /></a>
  </p>

  <p>
    <strong>English</strong> &middot;
    <a href="./README.zh-CN.md">简体中文</a> &middot;
    <a href="./README.ja.md">日本語</a> &middot;
    <a href="./README.ko.md">한국어</a> &middot;
    <a href="./README.de.md">Deutsch</a>
  </p>
</div>

## Skip the browser. Call the site directly.

**Toolrator is an open-source search engine for the agent web.** Give your AI agent one local connector to find 76,000+ live remote MCP sites and call them straight from your machine: no cloud proxy, no lock-in, no per-site setup.

---

<div align="center">
  <a href="https://toolrator.org/research/browser-vs-direct">
    <img src="./.github/assets/browser-vs-direct-15s.gif" alt="Side-by-side comparison: browser agent takes 5:22 to check London Marriott hotel prices, while Toolconnector finishes in 0:35 via direct MCP calls." width="100%" />
  </a>
  <p><strong>Browser: 5:22</strong> &nbsp;&middot;&nbsp; <strong>Direct (Toolconnector): 0:35</strong> &nbsp;&middot;&nbsp; <a href="https://toolrator.org/research/browser-vs-direct">Full benchmark</a></p>
</div>

---

## Install

Full guide for every app at **[toolrator.org/install](https://toolrator.org/install)**. Search and open sites work right away with no account.

| Client | Install |
| :--- | :--- |
| **Claude Code** | `/plugin marketplace add toolrator/Toolrator` then `/plugin install toolrator@toolrator` |
| **Cursor** | [**Install in Cursor**](https://cursor.com/install-mcp?name=toolrator&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkB0b29scmF0b3IvdG9vbGNvbm5lY3RvckBsYXRlc3QiXX0%3D) |
| **Gemini CLI** | `gemini extensions install https://github.com/toolrator/Toolrator` |
| **Codex** *(CLI & Desktop)* | `codex plugin marketplace add toolrator/Toolrator` then install from `/plugins` |
| **GitHub Copilot CLI** | `copilot plugin marketplace add toolrator/Toolrator` then `copilot plugin install toolrator@toolrator` |
| **VS Code** | [**Install in VS Code**](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D) &nbsp;&middot;&nbsp; [**Insiders**](https://insiders.vscode.dev/redirect/mcp/install?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D&quality=insiders) |
| **Claude Desktop** *(no Node needed)* | Download [**`toolrator.mcpb`**](https://toolrator.org/install/toolrator.mcpb) &rarr; **Settings &rarr; Desktop app &rarr; Extensions &rarr; Manage** and drag it in |
| **Kiro** | [**Install in Kiro**](https://kiro.dev/launch/mcp/add?name=toolrator&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40toolrator%2Ftoolconnector%40latest%22%5D%7D) |
| **OpenCode** | `opencode mcp add toolrator --global -- npx -y @toolrator/toolconnector@latest` |

**Any stdio MCP client (Node.js &ge; 20):**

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

<details>
<summary><b>OpenCode manual config (<code>opencode.json</code>)</b></summary>
<br />

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "toolrator": {
        "type": "local",
        "command": ["npx", "-y", "@toolrator/toolconnector@latest"]
      }
    }
  }
}
```

</details>

**Agent skills (CLI, no MCP setup):** `npx skills add toolrator/Toolrator` (adds `mcp-search`, `remote-mcp`, `api-discovery`, and `domain-check`).

### Try this right after installing

Paste this prompt into your agent:

```text
Find a free, no-login MCP site for live Earth events and tell me the top 3 notable events happening right now (storms, earthquakes, or volcanoes).
```

It finds [**EarthBrowser**](https://earthbrowser.com/mcp) (free, no login, read-only tools) and calls it straight from your machine — zero configuration.

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/demo_flow_dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/demo_flow_light.svg" />
    <img src="./.github/assets/demo_flow_light.svg" alt="Example flow: ask for live Earth events, Toolrator finds earthbrowser.com/mcp, calls it directly from your machine, and returns 3 active events." width="100%" />
  </picture>
</div>

### Built to stay out of the way

- **Direct calls:** Requests travel straight from your machine to the remote MCP site. `toolrator.org` never sits in the call path.
- **Keys stay local:** OAuth tokens and API keys stay in local files on your machine (`0600`). API keys are entered in a terminal so the agent never sees them, and calls that use your credentials and aren't marked read-only ask before running (failing closed without a host dialog).
- **Open source (Apache-2.0):** Swap search backends or self-host the entire stack anytime.
- **Downloadable index:** Export the index at [**toolrator.org/docs/search/search-index-dump**](https://toolrator.org/docs/search/search-index-dump) (free account required).

---

## How it works

```mermaid
graph LR
    Agent["AI Agent / IDE"] <-->|stdio MCP| TC["@toolrator/toolconnector<br/>(runs locally)"]
    TC -->|1. search / domain resolve| Search["Toolhub Search Engine<br/>(toolrator.org or self-hosted)"]
    TC <==>|2. direct MCP calls| S1["Remote MCP Site A"]
    TC <==>|2. direct MCP calls| S2["Remote MCP Site B"]
```

Your agent gets **3 tools** instead of hundreds of unused schemas: `search_mcp_ecosystem`, `mcp_server`, and `manage_auth`.

| Package | Registry | What it does |
| :--- | :--- | :--- |
| [**`packages/toolconnector`**](./packages/toolconnector/README.md) | [`@toolrator/toolconnector`](https://www.npmjs.com/package/@toolrator/toolconnector) | Local stdio MCP client that searches the agent web, resolves domains, and calls remote endpoints directly (`0.6.0+` also supports one-shot CLI commands). |
| [**`packages/toolhub`**](./packages/toolhub/README.md) | Source / Docker | Self-contained search engine and crawler with embedded SQLite catalog, `.well-known` discovery, and health/auth probing. |
| [**`packages/toolpanel`**](./packages/toolpanel/README.md) | [`@toolrator/toolpanel`](https://www.npmjs.com/package/@toolrator/toolpanel) | Local web UI for managing search backends and administering a self-hosted Toolhub index (loopback only). |

---

## Agent Web README Badge

Show that your website is discoverable by AI agents. The badge turns green (`ready`) only when a domain publishes **all three**: `/.well-known/ai-catalog.json`, an MCP Server Card, and an active entry in the Official MCP Registry.

[![agent web](https://toolrator.org/api/badge/toolrator.org.svg)](https://toolrator.org/research/mcp-web?domain=toolrator.org)

Replace `example.com` with your domain:

```markdown
[![agent web](https://toolrator.org/api/badge/example.com.svg)](https://toolrator.org/research/mcp-web?domain=example.com)
```

Check any domain at **[toolrator.org/research/mcp-web](https://toolrator.org/research/mcp-web)** &middot; Setup guide: **[toolrator.org/docs/enable-mcp](https://toolrator.org/docs/enable-mcp)**

---

## Research & Open Data

Live measurements at **[toolrator.org/research](https://toolrator.org/research)** (updated 28 December 2026):

- **[Public tool probe](https://toolrator.org/research/report)** — Health, login wall, paywall, and error rates across 336,553 called read-only tools on 76,361 active servers.
- **[Remote MCP search comparison](https://toolrator.org/research/remote-mcp-search)** — 16 remote MCP search engines compared side by side. Toolrator ranked highest at 7.5/10 (returned unrelated results on the fake-search test on 24 December 2026; fixed for zero-word-match queries on 28 December 2026).
- **[Browser vs. direct](https://toolrator.org/research/browser-vs-direct)** — **11.6× fewer tokens** (30.7M vs. 2.65M) and **3.9× faster** across 11 live tasks.
- **[MCP on the web](https://toolrator.org/research/mcp-web)** — Weekly tracker: **20 of 1,467** (1.36%) top reachable websites speak MCP.
- **[Tool labels & protocols](https://toolrator.org/research/catalog)** — 633,867 indexed tools across 76,361 active sites (cost, login, and protocol breakdown).
- **[Search index export](https://toolrator.org/docs/search/search-index-dump)** — Downloadable ZIP archive containing `servers.json` (free account required).

---

## Self-hosting

Run the full search and control plane locally or on your own server:

```bash
# 1. Start Toolhub (in-memory for quick local testing; Meilisearch for production)
cd packages/toolhub && npm install && SEARCH_BACKEND=memory npm run dev
# -> http://127.0.0.1:7600

# 2. Start Toolpanel in a second terminal (Node.js >= 22.9)
npx -y @toolrator/toolpanel@latest
# -> http://127.0.0.1:7800
```

Set `TOOLPANEL_URL=http://127.0.0.1:7800`, `CONNECTOR_SEARCH_CONFIG_MODE=toolpanel`, and `CONNECTOR_API_KEY=toolpanel-local` in your MCP client config. See [**`packages/toolhub/README.md`**](./packages/toolhub/README.md) for Meilisearch, embeddings, and Docker deployment.

---

## Privacy & Data Sharing

**Call-outcome sharing is off by default.** On first use with `toolrator.org`, Toolconnector asks once whether to share anonymous call outcomes (server URL from search, tool name, outcome class, rank, locally scrubbed search words, and a rotating 30-day random ID). Tool arguments, outputs, headers, tokens, credentials, and manually entered/private URLs are never sent.

Turn it off anytime with `TOOLRATOR_TELEMETRY=off` or `manage_auth { action: "data_sharing", answer: "no" }`. Details: [toolrator.org/privacy](https://toolrator.org/privacy).

---

## FAQ

<details>
<summary><b>Why isn't Toolrator in the Claude or ChatGPT plugin directory?</b></summary>
<br />
Those directories only admit integrations connecting to servers owned by the publisher or pre-approved by the store. Toolrator searches the open agent web and connects directly to endpoints operated by anyone. Install it from <a href="https://toolrator.org/install">toolrator.org/install</a>, npm, or this repository.
</details>

<details>
<summary><b>Where does Toolconnector store local config?</b></summary>
<br />

- **Windows:** `%APPDATA%\toolconnector\`
- **macOS:** `~/Library/Application Support/toolconnector/`
- **Linux:** `$XDG_CONFIG_HOME/toolconnector/` or `~/.config/toolconnector/`

Override with `CONNECTOR_CONFIG_DIR`. Full reference: [packages/toolconnector/README.md](./packages/toolconnector/README.md).
</details>

<details>
<summary><b>Which MCP protocol revision does it support?</b></summary>
<br />
Built on <a href="https://modelcontextprotocol.io/specification/2026-07-28">MCP 2026-07-28</a> (stateless, <code>server/discover</code>, Streamable HTTP, MRTR, Tasks, CacheableResult) with automatic fallback for legacy <code>2025-11-25</code> servers. Full compliance matrix: <a href="./packages/toolconnector/MCP-FEATURES.md">packages/toolconnector/MCP-FEATURES.md</a>.
</details>

---

## Contributing & Security

- **Issues & PRs:** [GitHub Issues](https://github.com/toolrator/Toolrator/issues) &middot; [`CONTRIBUTING.md`](./CONTRIBUTING.md) &middot; [`AGENTS.md`](./AGENTS.md)
- **Discussions:** [GitHub Discussions](https://github.com/toolrator/Toolrator/discussions)
- **Security disclosures:** `security@toolrator.org` — see [`SECURITY.md`](./SECURITY.md) (never open a public issue)

## License

[Apache-2.0](./LICENSE) — open infrastructure, no lock-in.
