import type { ConnectorState } from "./state.js";
import type { SearchRegistry } from "./search-engines.js";
import { DEFAULT_ENGINE_ID } from "./config.js";

// ---------------------------------------------------------------------------
// Dynamic Description Generators (LLM-Optimized)
// ---------------------------------------------------------------------------

export function describeSearchMcpEcosystem(
  state: ConnectorState,
  registry?: SearchRegistry,
): string {
  const engines = registry?.getAll() ?? [];
  const multiEngine = engines.length >= 2;
  const base =
    "Find MCP servers and tools for a capability you do not have yourself (e.g. 'send an email', " +
    "'weather forecast for a city', 'create a GitHub issue').\n" +
    "Results mix open, sign-in, API-key, and paid tools — filter on your FIRST search when you know what access you want instead of discovering walls after calling:\n" +
    "- login: ['none'] = no sign-in (also accepts oauth | api_key | required | unknown)\n" +
    "- exclude_paid: true = drop paid tools (keeps unknown cost); cost = ['free' | 'partly_paid' | 'paid' | 'unknown']\n" +
    "- exclude_unhealthy: default true (pass false to include unreachable servers)\n" +
    "- where: local field filter (also narrows tools listed per server)\n" +
    "If filters return nothing suitable, widen or remove them.\n" +
    "Workflow: 1) start with 1 focused query (default limit: 5; only widen or paginate if nothing fits). " +
    "Results list ranked servers, each with a call-ready 'target' URL, its 'health', and the most relevant " +
    "tools with inputs and a 'before_call' line (what the tool needs first; 'not stated' is not free or open). " +
    "2) Call a tool with mcp_server { target, method: 'tools/call', params: { name, arguments } } " +
    "(use 'tools/list' only if the needed tool wasn't shown). On auth_required, follow the error.\n" +
    (multiEngine ? "Pass engine + arguments to target a specific engine. " : "") +
    "'has' only appears in results (not a filter). detail 'names' = servers only.";

  // Only describe multiple engines when 2+ are configured so single-engine sessions stay uncluttered.
  if (!multiEngine) {
    return base;
  }

  let desc = base + "\n\nAvailable engines:\n";

  for (const engine of engines) {
    desc += `\n── ${engine.id} ("${engine.label}")\n`;
    desc += `   Schema: ${JSON.stringify(engine.schema.inputSchema)}\n`;
    if (engine.schema.outputDescription) {
      desc += `   Output: ${engine.schema.outputDescription}\n`;
    }
    if (engine.notes && engine.notes.trim() !== "") {
      desc += `   Notes: "${engine.notes}"\n`;
    }
  }

  return desc;
}

export function describeMcpServer(state: ConnectorState): string {
  let base = (
    "Call any external MCP server using its 'target' URL from search_mcp_ecosystem — or a domain name " +
    "('allbirds.com') to look up the server that site announces (origin 'announced_by_domain'). " +
    "Errors say how to recover (available_tools, expected_input). " +
    "Every response carries 'origin' (search_result / announced_by_domain / not_from_search): be careful with servers no search or user named.\n\n" +
    "Sign-in & keys: for auth_required, use manage_auth 'start_oauth' (tokens stay stored locally). " +
    "Never ask the user to paste an API key into chat — ask them to save it once in a terminal using the command in the error.\n\n" +
    "Non-obvious notes:\n" +
    "- 'tools/list' auto-summarizes when a server has >6 tools (with 'param_hint') to save context.\n" +
    "- Results default to max_chars=15000 (max 500000); ask the tool for smaller pages/filters before raising it.\n" +
    "- Long-running calls may return '_meta.task_id' — use tasks/get, tasks/update (with inputResponses), or tasks/cancel.\n" +
    "- Protocol plumbing ('initialize', 'ping', 'notifications/*') is blocked — the connector manages it.\n" +
    "- The connector cannot pay: payment_required means the tool charges per call, not a broken server."
  );

  if (state.authState === "authenticated") {
    base += state.credentialType === "oauth_token"
      ? " Authenticated via OAuth 2.1."
      : ` Authenticated as ${state.email || "a saved API key"}.`;
  } else {
    base += " Currently in anonymous mode. Use manage_auth to authenticate.";
  }
  return base;
}

export function describeManageAuth(
  state: ConnectorState,
  searchConfigState?: {
    autoPullSucceeded?: boolean;
    lastVerifiedAt?: string;
    authUrl?: string;
    toolpanelUrl?: string;
    resolvedBaseUrl?: string;
    source?: string;
  },
): string {
  const toolratorMcpUrl = searchConfigState?.authUrl
    ? `${searchConfigState.authUrl.replace(/\/+$/, "")}/mcp`
    : undefined;
  let base =
    "Manage OAuth 2.1 sign-in for MCP servers (Toolrator cloud by default, or any 'target' URL); " +
    "tokens are stored locally and attached automatically. " +
    "NEVER run 'logout' or 'oauth_logout' unless the user explicitly asks — even if auth looks broken. " +
    "'data_sharing' can only check status or turn sharing off ('no'); enabling requires a host prompt or TOOLRATOR_TELEMETRY=on. 'confirm_calls' only checks status or restores 'ask'.";

  if (state.authState === "authenticated") {
    base += state.credentialType === "oauth_token"
      ? " Logged in via OAuth 2.1."
      : ` Logged in as ${state.email}.`;
    if (searchConfigState?.autoPullSucceeded === true) {
      base += " Session active (verified at boot).";
    } else if (searchConfigState?.autoPullSucceeded === false && searchConfigState?.lastVerifiedAt) {
      base += ` Session authenticated locally (last verified ${searchConfigState.lastVerifiedAt}).`;
    }
  } else {
    base += " Not logged in. Pass 'target' to 'start_oauth' after mcp_server reports auth_required.";
  }

  const sourceTag = searchConfigState?.source === "remote:toolpanel"
    ? "local toolpanel"
    : "configured upstream";
  const baseUrl = searchConfigState?.resolvedBaseUrl || searchConfigState?.authUrl || "";
  if (baseUrl) {
    base += `\n\nSearch config source: ${sourceTag} (${baseUrl}). Only if the user asks to change Toolrator-hosted search engines: start_oauth with scopes ['profile:read','engines:read','engines:write'], call 'manage_search_engines' on ${toolratorMcpUrl ?? "the Toolrator MCP endpoint"}, then run 'status'.`;
  }

  return base;
}
