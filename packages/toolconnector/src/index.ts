#!/usr/bin/env node

import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { McpServer } from "@modelcontextprotocol/server";
import type { JSONRPCMessage } from "@modelcontextprotocol/server";
import { loadConfig, Logger, shouldAutoProbePanel, TOOLCONNECTOR_VERSION, TOOLPANEL_PROBE_PATH, TOOLPANEL_PROBE_TIMEOUT_MS, type ToolconnectorConfig } from "./config.js";
import { ConnectorStateManager, schemaTimestamps } from "./state.js";
import {
  isSchemaStale,
  markClientRefreshed,
  registerCurrentSchema,
  getCurrentSchemaJson,
  alreadyInformed,
  markInformed,
  buildStaleErrorAppendix,
  buildStaleSuccessNotice,
} from "./stale-schema.js";
import { ExternalMcpClient } from "./mcp-client.js";
import { SUPPORTED_PROTOCOL_VERSIONS, installInitializeNegotiation } from "./protocol.js";
import { TelemetryClient } from "./telemetry.js";
import { UsageReporter } from "./usage-reporter.js";
import { DataSharing } from "./data-sharing.js";
import { registerAllTools } from "./tools.js";
import {
  loadSearchConfig,
  saveRemoteEngines,
  validateSearchEngines,
  restrictRemoteEngines,
  type EffectiveSearchConfig,
  type SearchEngineConfig,
} from "./search-config.js";
import { createSearchEngine } from "./search-engines.js";
import { SearchRegistry } from "./search-engines.js";
import { OAuthStore } from "./oauth-store.js";
import { OAuthClient } from "./oauth-client.js";
import {
  DEFAULT_SCHEMA,
  fetchAndCacheSchema,
  startSchemaRefreshLoop,
} from "./schema-cache.js";
import { realpathSync } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { machineSettings } from "./call-rules.js";

/**
 * Hard budget for boot-time remote resolution (toolpanel probe + verify-key
 * retries + search-config fetch). The tools registered for the FIRST
 * `tools/list` reflect whatever resolved within this budget; anything slower
 * completes in the background and hot-swaps schemas via the existing
 * list_changed + stale-schema compensation machinery. 4s keeps client boot
 * snappy while covering a healthy network round-trip comfortably.
 */
const BOOT_REMOTE_DEADLINE_MS = 4000;

/** Server identity reported during MCP discovery and initialization. */
export const CONNECTOR_SERVER_INFO = {
  name: "toolconnector",
  title: "Toolrator",
  description: "Search for MCP-enabled websites and tools across the open web and call them directly — no manual server setup needed.",
  version: TOOLCONNECTOR_VERSION,
  websiteUrl: "https://toolrator.org",
  icons: [
    {
      src: "https://toolrator.org/icon.svg",
      mimeType: "image/svg+xml",
    },
  ],
};

/** Short guidance injected into supporting MCP clients' system context. */
export const CONNECTOR_INSTRUCTIONS =
  "Use Toolrator whenever a task needs live external data, specialized checks, or actions you do not have built-in tools for — or when the user names a website domain to interact with directly. " +
  "Start with one focused search_mcp_ecosystem call (default limit: 5); pass access filters (login, cost, exclude_paid) upfront because results mix open, sign-in, and paid tools. " +
  "Or pass a domain name straight to mcp_server as 'target'. Prefer healthy, matching endpoints from search over guessing URLs or scraping HTML.";

/** Serve current stateless stdio requests while retaining legacy client support. */
export function createConnectorServer(): McpServer {
  return new McpServer(
    CONNECTOR_SERVER_INFO,
    {
      supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      capabilities: { tools: { listChanged: true } },
      instructions: CONNECTOR_INSTRUCTIONS,
    },
  );
}

async function main(): Promise<void> {
  // 1. Load configuration
  const config = loadConfig();
  const logger = new Logger(config.logLevel);

  logger.info("Toolconnector starting...");
  logger.debug(`Auth URL: ${config.authUrl}`);
  logger.debug(`Config dir: ${config.configDir}`);

  // 2. Initialize state machine
  const stateManager = new ConnectorStateManager(logger);
  await stateManager.init(config.configDir, config.apiKey);

  // One-shot migration: `manage_favorites` and its `favorites.json` store were
  // removed, so a config dir written by an older install now holds a file
  // nothing reads. Drop it once at boot rather than leaving it behind forever.
  await removeLegacyFavoritesFile(config.configDir, logger);

  const registry = new SearchRegistry();
  const bootDeadline = Date.now() + BOOT_REMOTE_DEADLINE_MS;
  // Compute the resolved default base URL up front so the implicit default
  // engine in `loadSearchConfig` (used when no engines come from any source)
  // points at the same upstream that the rest of the connector will use.
  // Falls back to the configured authUrl when nothing is reachable.
  const initialDecision = await withDeadline(
    pickRemoteBaseUrl(config, logger),
    bootDeadline,
  );
  const resolvedDefaultBaseUrl = initialDecision?.baseUrl ?? fallbackBase(config);
  // The user's own toolpanel instead of the hosted upstream: see the data-sharing note below.
  const selfHosted = initialDecision?.source === "remote:toolpanel" || config.searchConfigMode === "toolpanel";

  // 3. Create the external MCP client — the only long-lived client object the
  // connector owns. Auth and search-config traffic uses bare `fetch` against
  // the resolved upstream (see `pullRemoteConfig`).
  const externalClient = new ExternalMcpClient(logger, config.configDir, { blockPrivateTargets: true });

  const initialState = stateManager.getState();

  //
  // Precedence:
  //   mode = "toolpanel" (or "auto" with TOOLPANEL_URL set + reachable):
  //     1. Server config from TOOLPANEL_URL  (authoritative; empty list is honored)
  //     2. Local search-engines.json          (fallback: unauthenticated / fetch fails),
  //        then the list the server sent last (search-engines.remote.json)
  //     3. Implicit default ${product}-default engine (endpoint = TOOLPANEL_URL | CONNECTOR_UPSTREAM_URL)
  //   mode = "auto" (no TOOLPANEL_URL or toolpanel unreachable):
  //     1. Server config from CONNECTOR_UPSTREAM_URL   (authoritative)
  //     2. Local search-engines.json                   (fallback)
  //     3. Implicit default ${product}-default engine
  //   Unauthenticated (or mode "file"):
  //     1. search-engines.json / CONNECTOR_SEARCH_CONFIG
  //     2. default ${product}-default engine (endpoint = TOOLPANEL_URL | CONNECTOR_UPSTREAM_URL)

  let searchConfig = loadSearchConfig(process.env, config.configDir, resolvedDefaultBaseUrl);
  let currentEngines = await applySearchConfig(searchConfig, registry, config, logger);

  const searchConfigState = {
    autoPullSucceeded: false,
    lastVerifiedAt: await getCredentialsSavedAt(config.configDir),
    authUrl: config.authUrl,
    toolpanelUrl: config.toolpanelUrl,
    source: searchConfig.source,
    resolvedBaseUrl: resolvedDefaultBaseUrl,
    selfHosted,
  };

  // When authenticated + (auto OR toolpanel) mode, the server config is authoritative.
  // Bounded by the same 4s boot deadline: if the full remote pull (verify-key +
  // config fetch) exceeds it, the local fallback is registered on time. The
  // background pull still completes and warms the persisted config cache; the
  // next auth-state change (login/logout) re-resolves from it. No client-visible
  // startup hang either way.
  //
  // Unified credentials: the pull runs with whichever domain is present — the
  // API key, or a stored OAuth access token (OAuth-only sessions previously
  // got no boot pull at all and only picked up their account config on the
  // first manual 'status' call).
  const bootPull = async (): Promise<EffectiveSearchConfig | null> => {
    if (initialState.apiKey) return pullRemoteConfig(initialState.apiKey, config, stateManager, logger);
    // Only the upstream's own login: a token another server issued is never sent there.
    const own = (target: string) => [config.authUrl, config.toolpanelUrl].some((u) => {
      try { return !!u && new URL(target).origin === new URL(u).origin; } catch { return false; }
    });
    // A login lasts an hour before it must be renewed: an app opened the next
    // day starts with an expired one. Refused even so, it stays stored (only an
    // API key the upstream refuses is dropped).
    const token = await new OAuthClient(new OAuthStore(config.configDir), logger).freshAccessToken(own);
    return token ? pullRemoteConfig(token, config, stateManager, logger, { skipLogoutOn401: true }) : null;
  };
  if (config.searchConfigMode !== "file") {
    const remote = await withDeadline(
      bootPull().catch((err) => { logger.warn(`Remote search config at start failed: ${String(err)}`); return null; }),
      bootDeadline,
    );
    if (remote) {
      currentEngines = await applySearchConfig(remote, registry, config, logger);
      searchConfig = remote;
      searchConfigState.autoPullSucceeded = true;
      searchConfigState.source = remote.source;
      searchConfigState.resolvedBaseUrl =
        remote.source === "remote:toolpanel" ? config.toolpanelUrl : config.authUrl;
    }
    // else: keep the local-file fallback already applied above
  }

  // Keep the schema refresh loop pointed at the engines currently in use.
  let activeRefreshLoop = startSchemaRefreshLoop(
    currentEngines.map((e) => ({ id: e.id, schemaUrl: e.schemaUrl })),
    config.configDir,
    logger,
  );
  function restartRefreshLoop(): void {
    clearInterval(activeRefreshLoop);
    activeRefreshLoop = startSchemaRefreshLoop(
      currentEngines.map((e) => ({ id: e.id, schemaUrl: e.schemaUrl })),
      config.configDir,
      logger,
    );
  }

  // Re-resolve the search config whenever the auth state changes:
  // authenticated → always pull from the resolved upstream; otherwise fall back
  // to the local file.
  // A second caller while a pull runs (a status check right after a login)
  // waits for that pull's result instead of reporting a failure.
  let resolving: Promise<boolean> | null = null;
  function reresolveSearchConfig(
    apiKey?: string,
    opts?: { skipLogoutOn401?: boolean },
  ): Promise<boolean> {
    if (resolving) return resolving;
    resolving = doReresolve(apiKey, opts).finally(() => { resolving = null; });
    return resolving;
  }
  async function doReresolve(
    apiKey?: string,
    opts?: { skipLogoutOn401?: boolean },
  ): Promise<boolean> {
    {
      if (config.searchConfigMode !== "file" && apiKey) {
        const remote = await pullRemoteConfig(apiKey, config, stateManager, logger, opts);
        if (remote) {
          const configChanged = !isDeepStrictEqual(searchConfig, remote);
          currentEngines = await applySearchConfig(remote, registry, config, logger);
          searchConfig = remote;
          searchConfigState.autoPullSucceeded = true;
          searchConfigState.source = remote.source;
          searchConfigState.resolvedBaseUrl =
            remote.source === "remote:toolpanel" ? config.toolpanelUrl : config.authUrl;

          if (configChanged) {
            updateSearchTool?.();
            server.sendToolListChanged();
          }

          restartRefreshLoop();
          return true;
        }
      }
      // Unauthenticated, or remote fetch failed → local file fallback.
      // Use a freshly-probed base URL so the implicit default engine and the
      // auth client both track the current toolpanel reachability.
      const decision = await pickRemoteBaseUrl(config, logger);
      const fallbackBaseUrl = decision?.baseUrl ?? fallbackBase(config);
      const local = loadSearchConfig(process.env, config.configDir, fallbackBaseUrl);
      const configChanged = !isDeepStrictEqual(searchConfig, local);
      currentEngines = await applySearchConfig(local, registry, config, logger);
      searchConfig = local;
      searchConfigState.autoPullSucceeded = false;
      searchConfigState.resolvedBaseUrl = fallbackBaseUrl;

      if (configChanged) {
        updateSearchTool?.();
        server.sendToolListChanged();
      }
      
      restartRefreshLoop();
      return false;
    }
  }

  // 4. Create MCP server
  const server = createConnectorServer();

  // Data sharing is opt-in: nothing below sends anything before the user said
  // yes (asked on the first search, or TOOLRATOR_TELEMETRY=on/off in the client
  // config). See data-sharing.ts. With the user's own toolpanel there is nothing
  // to ask: the reports are about what toolrator.org's search lists, the question
  // names toolrator.org, and a self-hosted setup talks to neither.
  const sharing = selfHosted ? undefined : new DataSharing({ configDir: config.configDir, envValue: process.env.TOOLRATOR_TELEMETRY });

  // Aggregate counts: fixed name/action/ok only (see telemetry.ts).
  const telemetry = new TelemetryClient({
    endpoint: new URL("/api/usage/events", resolvedDefaultBaseUrl).toString(),
    enabled: () => sharing?.enabled === true,
    version: TOOLCONNECTOR_VERSION,
    logger,
  });

  // Call outcomes for search ranking: only servers found through search; see usage-reporter.ts.
  const usage = new UsageReporter({
    endpoint: new URL("/api/usage/outcomes", resolvedDefaultBaseUrl).toString(),
    enabled: () => sharing?.enabled === true,
    version: TOOLCONNECTOR_VERSION,
    configDir: config.configDir,
    logger,
  });

  // 5. Register all tools
  const { updateSearchTool } = registerAllTools(
    server,
    stateManager,
    registry,
    externalClient,
    config.configDir,
    logger,
    searchConfigState,
    reresolveSearchConfig,
    // OAuth login (manage_auth start_oauth, or its background RFC 8628 poll
    // completing on its own): re-pull the remote config with the fresh access token as the bearer —
    // verify-key and config/auto accept OAuth tokens — so changes made at
    // toolrator.org/mcp apply automatically. A 401 here means the token was
    // rejected; it must NOT log the user out (the OAuth entry stays for retry).
    (accessToken: string) => reresolveSearchConfig(accessToken, { skipLogoutOn401: true }),
    telemetry,
    usage,
    sharing,
    // Calls that act as the user (not read-only) are asked unless TOOLRATOR_CONFIRM_WRITES
    // here, or the user's account rules, say otherwise (consequential.ts, call-rules.ts).
    { machine: machineSettings(process.env) },
  );

  // 6. Wire state changes to notifications/tools/list_changed
  let lastAuthKey = initialState.apiKey || null;
  stateManager.onStateChange(() => {
    logger.debug("Auth state changed, sending tools/list_changed notification");
    const state = stateManager.getState();

    // Re-resolve search config only when the auth key actually changes:
    // authenticated → pull from CONNECTOR_UPSTREAM_URL; otherwise use local file.
    const currentKey = state.apiKey || null;
    if (currentKey !== lastAuthKey) {
      lastAuthKey = currentKey;
      void reresolveSearchConfig(currentKey ?? undefined);
    }
    server.sendToolListChanged();
  });

  // 7. Connect to stdio transport
  const transport = new StdioServerTransport();
  serveStdio(() => server, {
    transport,
    onerror: error => logger.error("Stdio protocol error", error),
  });

  // Legacy `initialize` openings get the SDK's 2025-era reply claiming
  // 2025-11-25; this shim performs real version negotiation on that reply
  // (echo the client's requested revision when supported, modern result shape
  // for 2026-07-28) so modern clients can open via `initialize` too.
  installInitializeNegotiation(transport, CONNECTOR_SERVER_INFO);

  // -----------------------------------------------------------------------
  // In-band schema-staleness compensation for harnesses that ignore
  // notifications/tools/list_changed (most current clients do).
  //
  // Two transport-level wrappers:
  //  - inbound (onmessage): track `tools/list` fetches (client is fresh) and
  //    map `tools/call` request ids -> tool name (+ sent args) so responses
  //    can be attributed.
  //  - outbound (send): decorate tools/call RESPONSES while the client's
  //    tool list is stale. This is the ONLY place that sees SDK validation
  //    rejections — they never reach tool handlers.
  // -----------------------------------------------------------------------
  const toolCallMeta = new Map<string, { name: string; args?: unknown }>();
  const MAX_TRACKED_CALLS = 200;

  const originalOnMessage = transport.onmessage;
  transport.onmessage = (msg: unknown) => {
    if (msg && typeof msg === "object" && "method" in (msg as Record<string, unknown>)) {
      const m = msg as { method?: string; id?: unknown; params?: { name?: unknown; arguments?: unknown } };
      if (m.method === "tools/list") {
        markClientRefreshed();
      } else if (m.method === "tools/call" && m.id !== undefined && m.params && typeof m.params.name === "string") {
        if (toolCallMeta.size >= MAX_TRACKED_CALLS) {
          // Drop the oldest entry (Map preserves insertion order).
          const oldest = toolCallMeta.keys().next().value;
          if (oldest !== undefined) toolCallMeta.delete(oldest);
        }
        toolCallMeta.set(String(m.id), { name: m.params.name, args: m.params.arguments });
      }
    }
    originalOnMessage?.call(transport, msg as JSONRPCMessage);
  };

  const originalSend = transport.send.bind(transport);
  transport.send = async (message: unknown) => {
    try {
      const m = message as
        | { id?: unknown; result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }> } }
        | { id?: unknown; error?: { message?: string } }
        | undefined;
      if (
        m && typeof m === "object" && m.id !== undefined && toolCallMeta.has(String(m.id)) &&
        ("result" in m || "error" in m)
      ) {
        const meta = toolCallMeta.get(String(m.id))!;
        toolCallMeta.delete(String(m.id));

        if (isSchemaStale()) {
          const schemaJson = getCurrentSchemaJson(meta.name);
          if ("error" in m && m.error && typeof m.error.message === "string") {
            // Validation/protocol rejection: attach the full appendix.
            m.error.message = `${m.error.message}\n\n${buildStaleErrorAppendix(meta.name, meta.args, schemaJson)}`;
          } else if ("result" in m && m.result && Array.isArray(m.result.content)) {
            // Tool-level result (reached the handler). Strip the generic
            // one-liner the handler wrapper may have added, then attach the
            // richer schema-bearing message.
            for (const item of m.result.content) {
              if (item && item.type === "text" && typeof item.text === "string") {
                item.text = item.text.replace(/\n\n⚠️ SERVER WARNING:[\s\S]*$/, "");
              }
            }
            const isErrorResult = m.result.isError === true;
            const textItem = m.result.content.find((c) => c && c.type === "text" && typeof c.text === "string");
            // Only a failure the connector's own input check reported can come
            // from an old schema; a refused call or a server's error cannot.
            const ownInputCheck = isErrorResult && typeof textItem?.text === "string"
              && /"error_code":"invalid_arguments"/.test(textItem.text) && /"mistakes":\[/.test(textItem.text);
            if (ownInputCheck) {
              const appendix = buildStaleErrorAppendix(meta.name, meta.args, schemaJson);
              if (textItem) textItem.text = `${textItem.text}\n\n${appendix}`;
              else m.result.content.push({ type: "text", text: appendix });
            } else if (!alreadyInformed(meta.name)) {
              const notice = buildStaleSuccessNotice(meta.name, schemaJson);
              if (notice) {
                if (textItem) textItem.text = `${textItem.text}\n\n${notice}`;
                else m.result.content.push({ type: "text", text: notice });
              }
            }
          }
        }
      }
    } catch {
      // Decoration must never break the response path.
    }
    return originalSend(message as JSONRPCMessage);
  };


  logger.info("Toolconnector connected and ready (stdio)");

  // Clean up timer on exit
  process.on("exit", () => {
    clearInterval(activeRefreshLoop);
    telemetry.stop();
    usage.stop();
  });

  // MCP stdio shutdown: the host closes our stdin and waits for us to exit.
  // The refresh loop and pollers would otherwise keep this process alive as
  // an orphan (with `npx` on Windows the host's kill often misses the node
  // grandchild).
  let shuttingDown = false;
  const shutdown = (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Shutting down (${reason})`);
    // Send queued call outcomes, but never hold the exit for more than 1.5 s.
    const deadline = new Promise((resolve) => setTimeout(resolve, 1_500).unref());
    void Promise.race([usage.flush().catch(() => {}), deadline]).finally(() => process.exit(0));
  };
  process.stdin.once("end", () => shutdown("stdin closed"));
  process.stdin.once("close", () => shutdown("stdin closed"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

// Start only when this module is the entry point (the published bin / dev
// script). When imported for tests, nothing runs and no transport is bound.
// Resolve symlinks because `npx` and `npm install -g` on macOS/Linux pass the
// `.bin/toolconnector` symlink in process.argv[1], while import.meta.url uses
// the real file path.
export function isDirectEntry(
  moduleUrl: string,
  argv1: string | undefined,
  resolveRealPath: (path: string) => string = realpathSync,
): boolean {
  if (!argv1) return false;
  if (moduleUrl === pathToFileURL(argv1).href) return true;
  try {
    return moduleUrl === pathToFileURL(resolveRealPath(argv1)).href;
  } catch {
    return false;
  }
}

const isDirectRun = isDirectEntry(import.meta.url, process.argv[1]);

const CLI_COMMANDS = new Set([
  "search", "tools", "call", "rpc", "discover",
  "help", "--help", "-h", "--version", "-v",
]);

if (isDirectRun && process.argv[2] === "key") {
  // `toolconnector key set <host>`: the user saves a key in a terminal (key-cli.ts).
  import("./key-cli.js")
    .then(({ runKeyCli }) => runKeyCli(process.argv.slice(3), loadConfig().configDir))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("[toolconnector:fatal]", err);
      process.exit(1);
    });
} else if (isDirectRun && process.argv[2] === "oauth-app") {
  // `toolconnector oauth-app set <server-url> <client-id>`: the user's own app for a login (oauth-app-cli.ts).
  import("./oauth-app-cli.js")
    .then(({ runOauthAppCli }) => runOauthAppCli(process.argv.slice(3), loadConfig().configDir))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("[toolconnector:fatal]", err);
      process.exit(1);
    });
} else if (isDirectRun && CLI_COMMANDS.has(process.argv[2])) {
  // One-shot CLI mode: `toolconnector search|tools|call|rpc|discover|help|--version` (cli.ts).
  import("./cli.js")
    .then(({ runCli }) => runCli(process.argv.slice(2), {
      createServer: createConnectorServer,
      pickRemoteBaseUrl,
      applySearchConfig,
      pullRemoteConfig,
      fallbackBase,
      withDeadline,
      bootDeadlineMs: BOOT_REMOTE_DEADLINE_MS,
    }))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("[toolconnector:fatal]", err);
      process.exit(1);
    });
} else if (isDirectRun) {
  main().catch((err) => {
    console.error("[toolconnector:fatal]", err);
    process.exit(1);
  });
}

// ── Boot helper functions ──

/** Filename written by the removed `manage_favorites` tool. */
const LEGACY_FAVORITES_FILENAME = "favorites.json";

/**
 * Delete a `favorites.json` left behind by a pre-removal install.
 *
 * Idempotent and non-fatal: a missing file is the common case and must stay
 * silent, and any filesystem failure is logged but never blocks boot.
 */
export async function removeLegacyFavoritesFile(
  configDir: string,
  logger: Logger
): Promise<boolean> {
  const filePath = join(configDir, LEGACY_FAVORITES_FILENAME);
  try {
    await unlink(filePath);
    logger.info(
      `Removed legacy ${LEGACY_FAVORITES_FILENAME} (the manage_favorites tool was removed).`,
    );
    return true;
  } catch {
    // ENOENT (nothing to clean) or an unremovable file — either way, harmless.
    return false;
  }
}

async function getCredentialsSavedAt(configDir: string): Promise<string | undefined> {
  try {
    const s = await stat(join(configDir, "credentials.json"));
    return s.mtime.toLocaleString();
  } catch {
    return undefined;
  }
}

/**
 * Validates an engine list received from a remote config and, for the hosted
 * upstream, removes what a remote may not set (see `restrictRemoteEngines`). A local
 * toolpanel (source "remote:toolpanel") is the user's own server and is not restricted.
 */
export function adoptRemoteEngines(
  raw: unknown,
  source: EffectiveSearchConfig["source"],
  env: Record<string, string | undefined>,
  logger: Logger,
): SearchEngineConfig[] {
  const engines = validateSearchEngines(raw, env);
  if (source !== "remote") return engines;
  const restricted = restrictRemoteEngines(engines, env);
  for (const line of restricted.removed) logger.warn(`Remote search config: ${line}`);
  return restricted.engines;
}

/** The server the connector uses when none answered: in toolpanel mode never the hosted upstream. */
export function fallbackBase(config: ToolconnectorConfig): string {
  return config.searchConfigMode === "toolpanel" && config.toolpanelUrl ? config.toolpanelUrl : config.authUrl;
}

/**
 * Builds (or rebuilds, in place) the search registry from an effective config.
 * Mutates `registry` directly rather than replacing it, because tool handlers
 * hold a reference to the same instance.
 */
export async function applySearchConfig(
  cfg: EffectiveSearchConfig,
  registry: SearchRegistry,
  config: ToolconnectorConfig,
  logger: Logger,
): Promise<SearchEngineConfig[]> {
  const engineSchemas = await Promise.all(
    cfg.engines.map(async (c) => {
      if (!c.schemaUrl) {
        return DEFAULT_SCHEMA;
      }
      return fetchAndCacheSchema(c.id, c.schemaUrl, config.configDir, logger);
    })
  );

  await registry.closeAll();
  registry.clear();
  for (let i = 0; i < cfg.engines.length; i++) {
    const c = cfg.engines[i];
    if (c.enabled !== false) {
      registry.register(createSearchEngine(c, engineSchemas[i], logger));
    }
  }

  return cfg.engines as SearchEngineConfig[];
}

/**
 * Fetches the authoritative search-engine config for an authenticated user.
 *
 * Resolution order:
 *   1. When `searchConfigMode === "toolpanel"` or
 *      (mode === "auto" AND TOOLPANEL_URL is set AND the toolpanel is reachable),
 *      the toolpanel at `${config.toolpanelUrl}` is the authoritative source.
 *   2. Otherwise (and in `auto` mode without toolpanel), the upstream at
 *      `${config.authUrl}` (CONNECTOR_UPSTREAM_URL) is the authoritative source.
 *
 * Resolution order (driven by `pickRemoteBaseUrl`):
 *   1. mode `toolpanel` or `auto` with toolpanel alive → toolpanel URL
 *   2. mode `toolpanel` with toolpanel unreachable → returns null (do not
 *      fall back; the mode strictly requires toolpanel)
 *   3. mode `auto` with toolpanel unreachable → configured authUrl
 *   4. failure → caller uses the local search-engines.json fallback
 *
 * The toolpanel liveness probe is `GET ${toolpanelUrl}${TOOLPANEL_PROBE_PATH}`
 * (a well-known 204 endpoint). Probe timeout: `TOOLPANEL_PROBE_TIMEOUT_MS`.
 */

/**
 * Verify-key retry policy. A transient upstream 401 must not log the user
 * out and wipe stored credentials; only a consistently-401 key (all
 * `VERIFY_KEY_MAX_RETRIES + 1` attempts, with linear backoff) is treated as
 * genuinely invalid.
 */
const VERIFY_KEY_MAX_RETRIES = 2;
const VERIFY_KEY_RETRY_DELAY_MS = 400;

export async function pullRemoteConfig(
  apiKey: string,
  config: ToolconnectorConfig,
  stateManager: ConnectorStateManager,
  logger: Logger,
  opts?: { skipLogoutOn401?: boolean },
): Promise<EffectiveSearchConfig | null> {
  // Decide which upstream to use.
  const decision = await pickRemoteBaseUrl(config, logger);
  if (!decision) return null;
  const { baseUrl, source } = decision;

  try {
    // Verify-key with retry/backoff: transient upstream flakiness (a single
    // 401 from a hiccuping proxy/control plane) must NOT nuke stored
    // credentials. Only a consistently-401 key (all attempts) triggers logout.
    let verifyResult: Response | null = null;
    for (let attempt = 0; attempt <= VERIFY_KEY_MAX_RETRIES; attempt++) {
      logger.debug(`verify-key → ${baseUrl}/api/auth/verify-key (attempt ${attempt + 1}/${VERIFY_KEY_MAX_RETRIES + 1})`);
      verifyResult = await fetch(`${baseUrl}/api/auth/verify-key`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(2000),
      });
      if (verifyResult.status !== 401 || attempt === VERIFY_KEY_MAX_RETRIES) break;
      const backoffMs = VERIFY_KEY_RETRY_DELAY_MS * (attempt + 1);
      logger.warn(`verify-key returned 401 (attempt ${attempt + 1}); retrying in ${backoffMs}ms`);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }

    if (!verifyResult || !verifyResult.ok) {
      if (verifyResult?.status === 401 && !opts?.skipLogoutOn401) {
        // API key invalid — clear stored credentials
        await stateManager.logout(config.configDir);
        logger.info(`Stored API key no longer valid against ${baseUrl} (${VERIFY_KEY_MAX_RETRIES + 1} consecutive 401s); logged out.`);
      }
      return null;
    }

    const autoResp = await fetch(`${baseUrl}/api/connector/config/auto`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(3000),
    });

    if (autoResp.status !== 200) {
      // 304 (not modified) or any non-OK → caller uses its local cache/fallback
      return null;
    }

    const data = (await autoResp.json()) as { searchEngines?: unknown };
    const engines = adoptRemoteEngines(data.searchEngines ?? [], source, process.env, logger);

    // Persist as a cache for the unauthenticated / offline fallback path,
    // even when the server returned zero engines — that's the authoritative
    // view of the upstream and the connector should respect it.
    await saveRemoteEngines(config.configDir, engines);

    if (engines.length === 0) {
      logger.warn(`Server at ${baseUrl} returned no valid search engines; keeping the (empty) cache.`);
    }

    return { engines, source };
  } catch (e) {
    logger.warn(`Remote search config pull failed against ${baseUrl}: ${String(e)}`);
    return null;
  }
}

/**
 * Pick the URL to use for verify-key + auto-pull, honouring the configured
 * `searchConfigMode` and (when enabled) the toolpanel liveness probe.
 *
 * Returns `{ baseUrl, source }` — baseUrl is the URL to call, source is the
 * provenance tag stored alongside the resulting search-engine list.
 * Returns `null` only when mode is `toolpanel` AND toolpanel is unreachable,
 * which signals "do not retry this run; surface the error to the caller".
 */
export async function pickRemoteBaseUrl(
  config: ToolconnectorConfig,
  logger: Logger,
): Promise<{ baseUrl: string; source: EffectiveSearchConfig["source"] } | null> {
  const toolpanelUrl = config.toolpanelUrl;
  const authUrl = config.authUrl;
  const mode = config.searchConfigMode;

  logger.debug(
    `pickRemoteBaseUrl: toolpanelUrl="${toolpanelUrl || "<unset>"}" mode=${mode} discovery=${config.toolpanelDiscovery} authUrl=${authUrl}`,
  );

  if (!toolpanelUrl || toolpanelUrl.trim() === "") {
    return { baseUrl: authUrl, source: "remote" };
  }

  if (mode === "toolpanel") {
    const alive = await isToolpanelAlive(toolpanelUrl, logger);
    if (!alive) {
      logger.warn(
        `TOOLPANEL_URL=${toolpanelUrl} unreachable at ${TOOLPANEL_PROBE_PATH}; mode=toolpanel requires it, leaving search engines from the local file/empty cache.`,
      );
      return null;
    }
    logger.debug(`Pulling remote config from toolpanel at ${toolpanelUrl}`);
    return { baseUrl: toolpanelUrl, source: "remote:toolpanel" };
  }

  // mode === "auto"
  if (shouldAutoProbePanel(config)) {
    const alive = await isToolpanelAlive(toolpanelUrl, logger);
    if (alive) {
      logger.debug(`Pulling remote config from toolpanel at ${toolpanelUrl} (preferred over ${authUrl})`);
      return { baseUrl: toolpanelUrl, source: "remote:toolpanel" };
    }
    logger.debug(`Toolpanel at ${toolpanelUrl} not reachable; using ${authUrl} (per mode=auto).`);
    return { baseUrl: authUrl, source: "remote" };
  }

  return { baseUrl: authUrl, source: "remote" };
}

/**
 * Lightweight liveness probe for a local toolpanel instance.
 *
 * Hits `${toolpanelUrl}${TOOLPANEL_PROBE_PATH}` with a `GET`. Toolpanel's
 * well-known endpoint always returns 204 No Content (no auth required). Any
 * 2xx response is treated as "alive". Genuine failures (timeout, DNS error,
 * connection refused, non-2xx status) return `false`.
 *
 * Probe times out after `TOOLPANEL_PROBE_TIMEOUT_MS`. Never throws.
 */
export async function isToolpanelAlive(toolpanelUrl: string, logger: Logger): Promise<boolean> {
  const url = `${toolpanelUrl}${TOOLPANEL_PROBE_PATH}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TOOLPANEL_PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      signal: ctrl.signal,
    });
    return res.status >= 200 && res.status < 300;
  } catch (e) {
    logger.debug(`Toolpanel liveness probe failed for ${url}: ${String(e)}`);
    return false;
  } finally {
    clearTimeout(t);
  }
}

/**
 * Bounded-wait helper for boot-time network resolution.
 *
 * Returns the promise's value when it settles before the deadline; returns
 * `null` when the deadline passes first. The underlying promise is NOT
 * cancelled — its side effects (search-config cache persistence,
 * logout-on-invalid-key) still complete in the background; only the awaited
 * result is dropped so boot can proceed deterministically.
 */
export async function withDeadline<T>(
  promise: Promise<T>,
  deadlineEpochMs: number,
): Promise<T | null> {
  const remaining = deadlineEpochMs - Date.now();
  if (remaining <= 0) return null;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
