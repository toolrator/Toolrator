# Toolpanel

A small, open-source, self-hostable **control panel** for [toolconnector](https://github.com/toolrator/Toolrator/tree/main/packages/toolconnector) and [Toolhub](https://github.com/toolrator/Toolrator/tree/main/packages/toolhub). Part of [**Toolrator**](https://github.com/toolrator/Toolrator) ([toolrator.org](https://toolrator.org)). Point your toolconnector's `TOOLPANEL_URL` at Toolpanel, and your local AI agent reads its discovery configuration from here instead of a remote service.

Toolpanel is intentionally **lightweight**: a single Node process, Hono HTTP server, server-rendered HTML with vanilla client islands, zero database, and zero frontend bundler besides `tsc`. It mirrors the communication surface toolconnector consumes (`verify-key`, `config/auto`, the canonical search schema, and the search proxy) plus a search & index admin UI for Toolhub.

> **⚠️ Local-only by design.** Toolpanel ships with **no authentication**. The HTTP server binds to `127.0.0.1` by default. Do **not** bind it to a public interface (`HOST=0.0.0.0`). Add a reverse proxy + authentication if you ever expose it beyond loopback.

---

## Quick start

### Option 1: Run with npx
```bash
npx -y @toolrator/toolpanel@latest
# → http://127.0.0.1:7800
```

### Option 2: Run from source
```bash
cd packages/toolpanel
npm install
npm start
# → http://127.0.0.1:7800
```

Start a local [Toolhub](https://github.com/toolrator/Toolrator/tree/main/packages/toolhub) in a second terminal:

```bash
cd packages/toolhub
SEARCH_BACKEND=memory npm run dev   # → http://127.0.0.1:7600
```

Then configure your MCP client for `toolconnector` (Toolpanel's Overview page also gives you a copyable JSON snippet):

```json
{
  "mcpServers": {
    "toolconnector": {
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

Make sure `SEARCH_ENGINE_BASE_URL` and `SEARCH_ADMIN_TOKEN` in Toolpanel's `.env` match your Toolhub's `PORT` and `SEARCH_ADMIN_TOKEN`.

---

## What it provides

### Overview `/`
Live Toolhub and Toolconnector status, quick navigation to configuration and catalog management, and a copyable MCP client JSON snippet (switchable between `toolpanel` strict mode and `auto` fallback mode).

### Toolconnector `/panel/toolconnector`
CRUD editor for `search-engines.json` matching toolconnector's `SearchEngineConfigSchema` (including `mcp-stdio` `args`, `auth.headerName`, full-URL `schemaUrl`, and duplicate-ID checks):

| Field | Type | Notes |
|---|---|---|
| `id` | string | `^[a-z0-9-]+$`, ≤64, unique |
| `label` | string | ≤80 chars |
| `transport` | `http` \| `mcp-http` \| `mcp-sse` \| `mcp-stdio` | |
| `endpoint` | string | `http(s)` URL (or executable for `mcp-stdio`) |
| `args` | string[] | Required for `mcp-stdio`, comma-separated in the UI |
| `schemaUrl` | string | Optional full `http(s)` URL (hidden for `mcp-stdio`) |
| `auth` | `{ type, tokenEnv, headerName }?` | `type`: `bearer` \| `basic` \| `header`. `headerName` required when `type=header` |
| `notes` | string | ≤500 (shown to the AI agent) |
| `timeoutMs` | number | default `10000`, max `60000` |
| `enabled` | boolean | default `true` |

Includes quick presets, drag-and-drop and keyboard reordering, live per-engine connection testing (`POST /api/connector/test-engine`), revert-to-default (`DELETE /api/connector/config`), connector check-in telemetry, and the canonical search schema reference.

### Toolhub Search `/panel/search`
Interactive search against Toolhub (`POST /api/search`) with agent-parity filters (`no_login`, `exclude_paid`, `exclude_unhealthy`, `tags`, `provider`, `limit`), clickable facets (`/api/facets`), pagination, and a slide-over Site Inspector (`/api/mcp/:name` + `/api/explain/:name`).

### Index Admin `/panel/search/admin`
List, filter, sort, inspect, add, edit, delete, and reindex sites in Toolhub (`/admin/dump`, `/admin/index`, `/admin/reindex`). Includes a live **Probe MCP** helper (`POST /api/search/admin/probe`) that queries MCP `2026-07-28` (`server/discover` + `tools/list`, with `2025-11-25` fallback) to populate `protocol_version`, `display_name`, `auth_status`, and `capabilities.tools`.

---

## Connector contract (`toolconnector` ↔ `toolpanel`)

Toolpanel implements no OAuth authorization server. In local open mode it accepts any non-empty bearer token on the endpoints toolconnector calls at boot:

```
GET  /.well-known/toolpanel-alive   → 204 No Content (liveness probe)
POST /api/auth/verify-key           → { valid: true, user: { ... } }
GET  /api/connector/config/auto     → { searchEngines: [...] } + Last-Modified (or 304)
GET  /api/search/schema             → canonical search schema (with CORS)
GET  /api/search?...                → proxies query + filters to Toolhub /search
```

Until `search-engines.json` is saved, `config/auto` serves Toolpanel's own search as the implicit default engine (`${CONNECTOR_PRODUCT_NAME}-default`), so a fresh panel searches out of the box. A saved list (even empty) is served as saved.

---

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `7800` | HTTP server port |
| `HOST` | `127.0.0.1` | Bind address. **Do not** set `0.0.0.0` (no auth). |
| `TOOLPANEL_PUBLIC_URL` | `http://127.0.0.1:$PORT` | Public URL advertised by the panel. |
| `TOOLPANEL_CONFIG_DIR` | `./toolpanel-config` | Where `search-engines.json` and `whoami.json` are stored. |
| `SEARCH_ENGINE_BASE_URL` | `http://127.0.0.1:7600` | Upstream Toolhub URL. |
| `SEARCH_ADMIN_TOKEN` | `dev-admin-token` | Bearer token for upstream `/admin/*` calls. Must match Toolhub's `SEARCH_ADMIN_TOKEN`. |
| `CONNECTOR_API_KEY` | _(unset)_ | Optional API key shown in Toolpanel's copyable MCP client snippet. |
| `CONNECTOR_PRODUCT_NAME` | `toolconnector` | Prefix for the implicit default engine ID (`<name>-default`). |

---

## Scripts

```bash
npm install          # install dependencies
npm run dev          # tsx dev server
npm run typecheck    # tsc --noEmit
npm run build        # tsc → dist/
npm start            # build + run dist/server.js
npm test             # node --test suite
```

A `.env` file in the current working directory is loaded automatically by `npm run dev` and `npm start` (Node's `--env-file-if-exists`).

---

## License

Apache License 2.0. © Toolrator.
