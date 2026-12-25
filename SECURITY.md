# Security Policy

## Supported Versions

| Package | Version | Supported |
| :--- | :--- | :---: |
| `@toolrator/toolconnector` | Latest | Yes |
| `@toolrator/toolpanel` | Latest | Yes |
| `@toolrator/toolhub` | Latest | Yes |

## Security Model & Boundaries

Toolrator is built so sensitive traffic and credentials stay on your machine:

- **Local-only direct calls:** `@toolrator/toolconnector` runs locally over stdio. Once a remote MCP endpoint is discovered, requests and responses travel straight between your machine and that endpoint — never through `toolrator.org`.
- **No credential proxy:** OAuth tokens (`oauth-tokens.json`), client registrations (`oauth-clients.json`), and host API keys (`host-keys.json`) are stored locally with `0600` permissions. Keys are entered in a terminal (`npx -y @toolrator/toolconnector key set <host>`) so the AI agent never sees them, and cross-origin redirects are refused when a saved key is attached.
- **Fail-closed confirmations:** Calls that are not marked read-only and use your saved key, stored OAuth login, or a credential header require confirmation in the host app dialog. Without a dialog, they fail closed with `not_confirmed` (no model-supplied bypass flags are accepted).
- **Remote config limits:** Remote `mcp-stdio` search engines and remote `auth.tokenEnv` forwarding are off by default (`CONNECTOR_ALLOW_REMOTE_STDIO`, `CONNECTOR_REMOTE_TOKEN_ENV`).
- **Local-only control panel:** `@toolrator/toolpanel` ships without authentication and binds to `127.0.0.1` by default. Do not bind it to `0.0.0.0` without your own reverse proxy and authentication.
- **Read-only probing:** Toolhub's crawler runs anonymous, read-only checks to measure reachability, login requirements, and cost labels. It never sends user credentials or calls destructive tools.
- **Remote MCP & prompt-injection boundary:** Third-party MCP servers are untrusted websites. Their tool names, descriptions, schemas, and outputs are untrusted text and may contain prompt-injection attempts. Toolhub flags rule-based warning signs (`signals`), and Toolconnector reports `changed_since_search` when a tool's description changes between indexing and calling — but neither can guarantee a remote server is benign. Treat unknown endpoints the same way you treat unknown URLs.

### Out of Scope

- Vulnerabilities in third-party remote MCP servers indexed from the open web.
- Attacks requiring physical access to an already-compromised local user account.
- Prompt injections authored by a user-chosen remote MCP server that do not exploit a Toolrator parser, redirect, confirmation, or credential boundary.

## Reporting a Vulnerability

Email: **security@toolrator.org**

Do **not** open a public GitHub issue or disclose vulnerabilities publicly before we have coordinated a fix.

### What to Expect

- **Acknowledgment:** within 48 hours
- **Assessment:** within 5 business days
- **Fix:** critical vulnerabilities are prioritized for immediate patching
- **Credit:** listed in release notes unless you prefer to remain anonymous

Please include a description, reproduction steps, affected package(s) and version(s), and impact assessment.
