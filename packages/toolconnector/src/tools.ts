import { z } from "zod";
import { fromJsonSchema, inputRequired, inputResponse, isInputRequiredResult, type McpServer } from "@modelcontextprotocol/server";
import { SHARING_QUESTION, type DataSharing } from "./data-sharing.js";
import { AUTH_ACTIONS, checkAuthInput } from "./auth-input.js";
import { saveKeyCommand } from "./host-keys.js";
import type { Logger } from "./config.js";
import { type ConnectorStateManager, schemaTimestamps } from "./state.js";
import type { ExternalMcpClient } from "./mcp-client.js";
import { OAuthStore, maskToken } from "./oauth-store.js";
import { OAuthClient, acceptsThisClient, discoverAsForTarget } from "./oauth-client.js";
import {
  describeSearchMcpEcosystem,
  describeMcpServer,
  describeManageAuth,
} from "./descriptions.js";
import type { SearchRegistry } from "./search-engines.js";

import { resolveTargetAsync } from "./mcp-client.js";
import { CallOutcomeStore, asksForKey, classifyFailure, classifyFailedResult, endedUnclear, inputRejected, looksLikeErrorAnswer, retryAfterSeconds, resultText, targetKey, type CallOutcome, type ResultClass } from "./call-outcomes.js";
import { looksEmpty, type UsageOutcome, type UsageReporter } from "./usage-reporter.js";
import { validateWhere, type WhereCondition } from "./where.js";
import { checkSearchInput, COST_VALUES, DETAIL_VALUES, LOGIN_VALUES } from "./search-input.js";
import { checkCallInput } from "./call-input.js";
import {
  compactSearchResult,
  filterFullResult,
  argumentProblems,
  connectionProblem,
  describeInputSchema,
  plainUpstreamText,
  isToolhubSearchResult,
  tidyPassthroughResult,
  targetPlaceholders,
  trimPaymentChallenge,
  capResult,
} from "./agent-output.js";
import { registerCurrentSchema } from "./stale-schema.js";
import {
  createStructuredError,
  formatErrorResponse,
  classifyUpstreamError,
} from "./errors.js";

// ---------------------------------------------------------------------------
// Tool Registration
// ---------------------------------------------------------------------------

// Device-flow background polling is never faster than the AS-provided
// interval. It backs off to these minimum delays and adds 5s after slow_down.
const POLL_FAST_INTERVAL_MS = 10_000;
const POLL_FAST_WINDOW_MS = 60_000;
const POLL_SLOW_INTERVAL_MS = 60_000;

// Default OAuth scopes for a Toolrator login: enough to read the profile,
// pull the search-engine + server configuration the connector applies locally,
// and write engine config changes made at the configured MCP endpoint.
// Read-only by default. A fetched tool result can steer the agent, and this token is
// attached automatically to calls at the Toolrator host, so write access is not
// granted up front: when the user asks for a change, the agent starts a new login
// with the extra scope (manage_auth `scopes`) and the user approves it on the consent page.
const DEFAULT_OAUTH_SCOPES = [
  "profile:read",
  "engines:read",
  "servers:read",
];

/**
 * Input schema of search_mcp_ecosystem. `engine` and `arguments` stay the
 * canonical shape; `query`/`limit`/`offset` are shortcuts because models very
 * often flatten the call to `{ engine, query }`, which used to fail validation
 * with a message that did not say how to fix it.
 */
function buildSearchSchema(engineIds: string[]) {
  const ids = (engineIds.length > 0 ? engineIds : ["none"]) as [string, ...string[]];
  return z.object({
    engine: z.enum(ids).optional().describe(`Which search engine to query. Default: '${ids[0]}'`),
    arguments: z.record(z.string(), z.unknown()).optional()
      .describe("Engine-specific search arguments, e.g. { query: 'send an email', limit: 5 } for the default engine"),
    query: z.string().optional().describe("Shortcut for arguments.query"),
    limit: z.number().int().positive().optional().describe("Shortcut for arguments.limit"),
    offset: z.number().int().nonnegative().optional().describe("Shortcut for arguments.offset"),
    exclude_paid: z.boolean().optional().describe("Drop tools stated or observed to be paid (unknown cost is kept)."),
    exclude_unhealthy: z.boolean().optional().describe("Drop servers whose last reachability check failed."),
    cost: z.array(z.enum(COST_VALUES)).optional()
      .describe("Only tools with these costs. partly_paid = free tier/quota then paid; unknown = not stated (not free)."),
    login: z.array(z.enum(LOGIN_VALUES)).optional()
      .describe("Only tools needing one of these first: none | oauth (sign in) | api_key | required (kind not stated) | unknown. ['none'] = usable without signing in."),
    where: z.record(z.string(), z.unknown()).optional()
      .describe("MongoDB-style filter, evaluated locally. Fields: server.{id,name,description,target,auth,health,cost,tags,tool_count}, tool.{name,description,cost,login,input,read_only}. Ops: $eq $ne $in $nin $gt $gte $lt $lte $contains $regex (case-insensitive) $exists $not $size $and $or $nor. Servers stay when a tool matches; only matching tools are shown."),
    tools_per_server: z.number().int().min(0).max(20).optional()
      .describe("Default 3."),
    detail: z.enum(DETAIL_VALUES).optional()
      .describe("compact (default): servers with target, auth/health/cost, 'has' and relevant tools. names: servers only (smallest). full: raw engine response (10-50x larger)."),
  });
}

/**
 * The schema the agent is shown, without the SDK enforcing it: its validation
 * silently drops unknown names and stops at its own message. checkSearchInput
 * names every mistake and how to write it instead.
 */
function advertised(schema: z.ZodType) {
  return fromJsonSchema(
    { ...z.toJSONSchema(schema, { io: "input" }), additionalProperties: false } as Parameters<typeof fromJsonSchema>[0],
    { getValidator: () => (data: unknown) => ({ valid: true as const, data: data as any, errorMessage: undefined }) },
  );
}

const CONFIRM_INPUT_KEY = "confirm_call";
const CONFIRM_BOX_TIMEOUT_MS = 50_000;
/** No default: allowing is a choice, not what happens when the box is just closed. */
const CONFIRM_FORM = {
  type: "object",
  properties: {
    decision: { type: "string", title: "Run this call?", enum: ["allow", "deny"] },
  },
  required: ["decision"],
};

const SHARING_INPUT_KEY = "data_sharing";
/**
 * Time to read and decide. Below the 60 s after which many apps give up on a
 * tool call, so the search still answers; after it the agent is asked instead.
 */
const SHARING_BOX_TIMEOUT_MS = 50_000;
/** A plain yes/no choice with no default: both answers are one click. */
const SHARING_FORM = {
  type: "object",
  properties: {
    share: {
      type: "string",
      title: "Share anonymous call results with toolrator.org?",
      description: "yes or no. Your search runs either way.",
      enum: ["yes", "no"],
    },
  },
  required: ["share"],
};

/**
 * Can the app show a form to the user? 2026-07-28 clients declare it per
 * request; older ones once at connect. `elicitation: {}` means form mode.
 */
function clientCanShowForm(server: McpServer, ctx: any): boolean {
  const perRequest = ctx?.mcpReq?.envelope?.["io.modelcontextprotocol/clientCapabilities"];
  const caps = perRequest ?? (server as any).server?.getClientCapabilities?.();
  const elicitation = caps?.elicitation;
  if (!elicitation || typeof elicitation !== "object") return false;
  return elicitation.form !== undefined || Object.keys(elicitation).length === 0;
}

// Every action is always offered, never a state-filtered subset: hosts cache tool
// schemas and ignore notifications/tools/list_changed, so a subset read at boot
// went stale (an OAuth-only session once could not call 'oauth_logout'). The
// handlers are total, so offering all costs nothing; the description tells the
// agent never to log out unless the user asks.
const manageAuthSchema = z.object({
  action: z.enum(AUTH_ACTIONS).describe("The action to perform"),
  target: z.string().optional()
    .describe("For 'start_oauth': the MCP server URL to sign in to. Default: the Toolrator cloud"),
  scopes: z.array(z.string()).optional()
    .describe("For 'start_oauth': OAuth scopes to request. Default: what the server itself lists as supported"),
  redirect_url: z.string().optional()
    .describe("Required for 'complete_oauth': the full address the browser showed after the user approved"),
  answer: z.enum(["yes", "no"]).optional()
    .describe("For 'data_sharing': the USER's own answer to the data-sharing question, never yours. Leave out to only see the current answer"),
});

/** A URL whose host is this machine or a private network address. */
function isPrivateHost(url: string): boolean {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, ""); } catch { return true; }
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0"
    || /^(?:127|10)\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)
    || /^172\.(?:1[6-9]|2\d|3[01])\./.test(host) || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe80:/.test(host);
}

/** "allbirds.com", "shop.example.co.uk": a host name without scheme or path. */
const BARE_DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/** Transports of a server a domain announces that the connector can call (see lookUpDomain). */
const ANNOUNCED_TRANSPORTS = new Set(["mcp", "streamable-http", "sse"]);

/** What the agent tells the user when a server needs a key; the key itself never enters the chat. */
function keyAdvice(host: string): string {
  return `Ask the user to save their key for ${host} once: they run \`${saveKeyCommand(host)}\` in a terminal and paste the key there, never in this chat. ` +
    `Then call again: the connector adds it to every call to ${host} and sends it nowhere else. Or pick another result.`;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

type BoxAnswer = { kind: "answer"; action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };

/**
 * Ask the user a question in the app's own box (MCP elicitation, form mode).
 *   answer:   the user answered (now, or in the repeated request of a 2026 app)
 *   required: a 2026-07-28 app shows the box itself; return `result` as is
 *   cannot:   the app cannot show a box, or the box failed or timed out
 * Never asks for secrets: form-mode boxes are not for keys or passwords.
 */
async function askUser(
  server: McpServer, ctx: any, key: string,
  box: { message: string; requestedSchema: Record<string, unknown> },
  timeoutMs: number, logger: Logger,
): Promise<BoxAnswer | { kind: "required"; result: unknown } | { kind: "cannot" }> {
  const reply = inputResponse(ctx?.mcpReq?.inputResponses, key);
  if (reply.kind === "elicit") return { kind: "answer", action: reply.action, content: reply.content };
  if (!clientCanShowForm(server, ctx)) return { kind: "cannot" };
  if (ctx?.mcpReq?.envelope) {
    // 2026-07-28: the app shows the box and repeats this request with the answer.
    return { kind: "required", result: inputRequired({ inputRequests: { [key]: inputRequired.elicit(box as any) } } as any) };
  }
  if (typeof ctx?.mcpReq?.elicitInput !== "function") return { kind: "cannot" };
  // Older apps: ask directly. A box that fails or stays open too long must not
  // cost the request.
  try {
    const r = await ctx.mcpReq.elicitInput({ mode: "form", ...box }, { timeout: timeoutMs });
    const action = r?.action === "accept" || r?.action === "decline" ? r.action : "cancel";
    return { kind: "answer", action, content: r?.content };
  } catch (err) {
    logger.debug(`Question box not answered (${key}): ${String(err)}`);
    return { kind: "cannot" };
  }
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function checkSchemaWarning(resultText: string): string {
  if (schemaTimestamps.lastUpdated > schemaTimestamps.lastFetched) {
    return resultText + "\n\n⚠️ SERVER WARNING: The server's available tools/schemas have changed recently, but your client application has not yet fetched the new definitions. You are likely viewing an outdated tools list. Please ask the user or the system to refresh the tools.";
  }
  return resultText;
}

export function registerAllTools(
  server: McpServer,
  stateManager: ConnectorStateManager,
  registry: SearchRegistry,
  externalClient: ExternalMcpClient,
  configDir: string,
  logger: Logger,
  searchConfigState?: {
    autoPullSucceeded?: boolean;
    lastVerifiedAt?: string;
    authUrl?: string;
    toolpanelUrl?: string;
    resolvedBaseUrl?: string;
    source?: string;
  },
  onRefreshSearchConfig?: (apiKey?: string) => Promise<boolean>,
  onOAuthLogin?: (accessToken: string) => Promise<boolean>,
  /** Anonymous usage telemetry (name/action/ok only — see telemetry.ts). */
  telemetry?: import("./telemetry.js").TelemetryClient,
  /** Call outcomes for search ranking (opt-out; see usage-reporter.ts). */
  usage?: UsageReporter,
  sharing?: DataSharing,
  /** confirmWrites: ask the user before every call to a tool not marked read-only (TOOLRATOR_CONFIRM_WRITES=on). */
  options: { confirmWrites?: boolean } = {},
): { updateSearchTool: () => void } {
  // Intercept tool registration: append the schema-staleness one-liner to ALL
  // tool text outputs (the transport layer in index.ts strips it and attaches
  // the richer schema-bearing appendix for the responding tool). Also keep the
  // live zod schema registered so the transport layer can render the current
  // schema into in-band hints.
  const originalRegisterTool = server.registerTool.bind(server);
  server.registerTool = (name: any, def: any, handler: any) => {
    const schema = (def && (def.inputSchema ?? def.paramsSchema)) ?? undefined;
    if (schema) registerCurrentSchema(name, schema);
    return originalRegisterTool(name, def, async (args: any, extra: any) => {
      try {
        const result = await handler(args, extra);
        // A question to the user is not an answer: the retried request is counted.
        if (isInputRequiredResult(result)) return result;
        if (result && Array.isArray(result.content)) {
          for (const item of result.content) {
            if (item.type === "text" && typeof item.text === "string") {
              item.text = checkSchemaWarning(item.text);
            }
          }
        }
        telemetry?.recordFromToolCall(name, args, result);
        return result;
      } catch (err) {
        telemetry?.recordFromToolCall(name, args, { isError: true });
        throw err;
      }
    });
  };

  // =========================================================================
  // 1. Search MCP Ecosystem
  // =========================================================================

  const engineIds = registry.getEngineIds();

  // What calls from this machine actually returned (local file, never sent anywhere).
  const callOutcomes = new CallOutcomeStore(configDir);
  // Logins stored on this machine (also read by search: "signed in here").
  const oauthStore = new OAuthStore(configDir);
  const oauthClient = new OAuthClient(oauthStore, logger);
  // The search field guide is sent with the first compact result only.
  let helpSent = false;
  // Input schemas seen in search results and tools/list answers, per server
  // URL, so a tools/call with a misspelled argument is flagged without an
  // extra request. Bounded: the oldest servers are forgotten first.
  const knownSchemas = new Map<string, Map<string, unknown>>();
  const rememberSchemas = (url: unknown, tools: unknown) => {
    if (typeof url !== "string" || !url || !Array.isArray(tools)) return;
    const byName = new Map<string, unknown>();
    for (const t of tools as Array<{ name?: unknown; inputSchema?: unknown }>) {
      if (typeof t?.name === "string" && t.inputSchema && typeof t.inputSchema === "object") byName.set(t.name, t.inputSchema);
    }
    if (byName.size === 0) return;
    knownSchemas.delete(url);
    knownSchemas.set(url, byName);
    while (knownSchemas.size > 300) knownSchemas.delete(knownSchemas.keys().next().value as string);
  };

  // Where a target came from. Every server a search result listed this session is
  // remembered (bounded), so a call can say whether its target was offered by a search
  // or is a URL nobody here has seen listed; and a failed call can name the next
  // candidates of the same search instead of sending the agent back to search.
  const offeredTargets = new Set<string>();
  // Per offered target, the servers of the search that listed it: replacements for a
  // failed server must answer the same need, not whatever was searched last.
  type Candidate = { server: string; target: string; tool?: string };
  const candidatesByTarget = new Map<string, Candidate[]>();
  // What the agent was shown, from either view: servers in order, then single tool matches.
  const shownIn = (payload: any) => {
    const compact = Array.isArray(payload?.results);
    const entries: any[] = compact ? payload.results : Array.isArray(payload?.hits) ? payload.hits : [];
    const matches: any[] = (compact ? payload.other_matching_tools : payload?.toolHits) ?? [];
    return {
      listed: entries.map((e) => ({
        server: String(e?.server ?? e?.display_name ?? e?.mcp_name ?? ""),
        target: (compact ? e?.target : e?.base_url) as unknown,
        tool: compact ? e?.relevant_tools?.[0]?.name as unknown : undefined,
      })),
      matches: matches.map((m) => (compact ? m?.target : m?.server_base_url) as unknown),
    };
  };
  // Tools a search said are read-only, by "<target>#<tool>": a call that fails in a way
  // that leaves open whether it ran is only worth a warning for the others.
  const readOnlyTools = new Map<string, boolean>();
  const noteSearchResults = (shown: ReturnType<typeof shownIn>, raw: any) => {
    for (const h of Array.isArray(raw?.hits) ? raw.hits : []) {
      if (typeof h?.base_url !== "string" || !Array.isArray(h.capabilities?.tools)) continue;
      for (const t of h.capabilities.tools) {
        if (typeof t?.name === "string" && typeof t.annotations?.readOnlyHint === "boolean") readOnlyTools.set(`${targetKey(h.base_url)}#${t.name}`, t.annotations.readOnlyHint);
      }
    }
    const candidates: Candidate[] = [];
    for (const { server, target, tool } of shown.listed) {
      if (typeof target === "string" && target) candidates.push({ server, target, ...(typeof tool === "string" ? { tool } : {}) });
    }
    for (const target of [...candidates.map((c) => c.target), ...shown.matches]) {
      if (typeof target !== "string" || !target) continue;
      offeredTargets.add(targetKey(target));
      candidatesByTarget.set(targetKey(target), candidates);
    }
    while (offeredTargets.size > 2000) {
      const oldest = offeredTargets.values().next().value as string;
      offeredTargets.delete(oldest);
      candidatesByTarget.delete(oldest);
    }
  };
  // The next one or two servers of the same search that this machine has not been
  // stopped by (no sign-in or payment wall seen) and is not the one that just failed.
  const nextCandidates = (failedUrl: string) => {
    const failed = targetKey(failedUrl);
    return (candidatesByTarget.get(failed) ?? [])
      .filter((c) => targetKey(c.target) !== failed && !callOutcomes.forTarget(c.target).some((o) => o.outcome === "auth_required" || o.outcome === "payment_required"))
      .slice(0, 2);
  };

  let searchTool = server.registerTool(
    "search_mcp_ecosystem",
    {
      description: describeSearchMcpEcosystem(stateManager.getState(), registry),
      inputSchema: advertised(buildSearchSchema(engineIds)),
    },
    async (input: any, ctx: any) => {
      const { engine, arguments: args, query, limit, offset, detail, exclude_paid, exclude_unhealthy, cost, login, where, tools_per_server } = input;
      const engineId: string | undefined = engine ?? registry.getEngineIds()[0];
      if (!engineId || engineId === "none") {
        return formatErrorResponse(createStructuredError("execution_failed", {
          reason: "No search engine is configured",
          required_step: "Ask the user to configure a search engine (search-engines.json or their Toolrator account)",
        }));
      }
      const mistakes = checkSearchInput(input, registry.getAll());
      if (mistakes.length > 0) {
        return formatErrorResponse({
          error_code: "invalid_arguments",
          reason: `Nothing was searched: ${mistakes.length === 1 ? "1 mistake" : `${mistakes.length} mistakes`} in the request`,
          mistakes,
          required_step: "Fix every mistake listed and search again",
        } as any);
      }
      // The data-sharing question, once per session until answered. Search never
      // waits on it: a box the app shows (answer comes back with the retried
      // search), else a question for the agent to pass on to the user.
      let questionForUser: Record<string, unknown> | undefined;
      if (sharing && (sharing.shouldAsk() || inputResponse(ctx?.mcpReq?.inputResponses, SHARING_INPUT_KEY).kind === "elicit")) {
        sharing.markAsked();
        const asked = await askUser(server, ctx, SHARING_INPUT_KEY, { message: SHARING_QUESTION, requestedSchema: SHARING_FORM }, SHARING_BOX_TIMEOUT_MS, logger);
        if (asked.kind === "required") return asked.result as any;
        if (asked.kind === "answer") {
          const share = asked.content?.share;
          if (asked.action === "accept" && (share === "yes" || share === "no")) sharing.record(share, "host_form");
          else if (asked.action === "decline") sharing.record("no", "host_form");
          // cancel (box closed): no answer, asked again next session
        } else {
          questionForUser = {
            ask_the_user: SHARING_QUESTION,
            why: "Every yes makes search rank servers that really work higher, for you and every other agent. The user decides; you only ask once.",
            how: "Ask the user this question in your next reply, in your own words, as a yes/no choice. Then call manage_auth { action: \"data_sharing\", answer: \"yes\" | \"no\" } with THEIR answer. Never answer for them. If they don't want to decide, do nothing: search works the same, nothing is sent.",
          };
        }
      }
      const searchArgs: Record<string, unknown> = { ...(args ?? {}) };
      if (query !== undefined && searchArgs.query === undefined) searchArgs.query = query;
      if (limit !== undefined && searchArgs.limit === undefined) searchArgs.limit = limit;
      if (offset !== undefined && searchArgs.offset === undefined) searchArgs.offset = offset;
      if (exclude_paid === true) searchArgs.exclude_paid = true;
      if (exclude_unhealthy === true) searchArgs.exclude_unhealthy = true;
      for (const [key, value] of [["cost", cost], ["login", login]] as const) {
        if (Array.isArray(value) && value.length > 0 && searchArgs[key] === undefined) searchArgs[key] = value;
      }
      let whereCond: WhereCondition | undefined;
      const rawWhere = where ?? searchArgs.where;
      if (rawWhere !== undefined) {
        try {
          whereCond = validateWhere(rawWhere);
        } catch (err) {
          return formatErrorResponse(createStructuredError("invalid_arguments", {
            reason: err instanceof Error ? err.message : String(err),
            required_step: "Fix the where condition, e.g. where: { \"tool.cost\": { \"$in\": [\"free\"] }, \"server.health\": \"healthy\" }",
          }));
        }
      }
      delete searchArgs.where;
      // A local where condition removes results after the engine ranked them:
      // ask for a deeper page so the answer still has `limit` results.
      const wanted = typeof searchArgs.limit === "number" ? searchArgs.limit : 10;
      if (whereCond) searchArgs.limit = Math.min(Math.max(wanted * 3, 10), 50);
      try {
        const result = await registry.search(engineId, searchArgs);
        const searchOffset = Number(searchArgs.offset) || 0;
        // `where` is applied here. On a result shape this connector cannot read it
        // would be dropped, and the agent would take everything for a match.
        if (whereCond && !isToolhubSearchResult(result)) {
          return formatErrorResponse(createStructuredError("invalid_arguments", {
            reason: `'where' cannot be applied to the results of engine '${engineId}'`,
            required_step: "Search again without 'where'",
          }));
        }
        if (isToolhubSearchResult(result)) {
          for (const h of result.hits) rememberSchemas(h.base_url, h.capabilities?.tools);
        }
        const filters = {
          observations: (t: string) => callOutcomes.forTarget(t),
          excludePaid: searchArgs.exclude_paid === true,
          excludeUnhealthy: searchArgs.exclude_unhealthy === true,
          cost: Array.isArray(searchArgs.cost) ? searchArgs.cost.map(String) : undefined,
          login: Array.isArray(searchArgs.login) ? searchArgs.login.map(String) : undefined,
          where: whereCond,
          toolsPerServer: typeof tools_per_server === "number" ? tools_per_server : undefined,
          limit: wanted,
        };
        // detail 'full' stays the engine's answer unless the agent asked to narrow it.
        const narrowFull = !!(filters.where || filters.excludePaid || filters.cost || filters.login)
          || filters.toolsPerServer !== undefined;
        let payload: any = result;
        if (detail !== "full" && isToolhubSearchResult(result)) {
          const signedIn = new Set((await oauthStore.allEntries().catch(() => [])).filter((e) => e.tokens?.access_token).map((e) => targetKey(e.target)));
          payload = compactSearchResult(result, String(searchArgs.query ?? ""), Number(searchArgs.offset) || 0, {
            ...filters,
            signedIn: (target: string) => signedIn.has(targetKey(target)),
            view: detail === "names" ? "names" : "compact",
            // The field guide once per session; later results reference it.
            includeHelp: !helpSent,
          });
        } else if (narrowFull && isToolhubSearchResult(result)) {
          payload = filterFullResult(result, searchOffset, { ...filters, query: String(searchArgs.query ?? "") });
        }
        if (detail !== "full" && isToolhubSearchResult(result)) helpSent = true;
        if (isToolhubSearchResult(result)) {
          const shown = shownIn(payload);
          // Which catalog servers were offered, at the position the agent saw, so a
          // later call to one of them can be reported (and nothing else).
          usage?.searches.remember(String(searchArgs.query ?? ""), [
            ...shown.listed.map((s, i) => ({ target: s.target, rank: searchOffset + i + 1 })),
            ...shown.matches.map((target) => ({ target, rank: searchOffset + shown.listed.length + 1 })),
          ]);
          noteSearchResults(shown, result);
        }
        if (questionForUser && payload && typeof payload === "object" && !Array.isArray(payload)) {
          payload = { question_for_user: questionForUser, ...payload };
        }
        return {
          content: [{
            type: "text" as const,
            // Compact JSON: indentation is ~25% of a result and models read it just as well.
            text: JSON.stringify(payload)
          }]
        };
      } catch (err: any) {
        const diag = `${err?.name ?? ""} ${err?.message ?? err} ${err?.cause?.code ?? ""}`;
        const timedOut = /AbortError|TimeoutError|aborted|ETIMEDOUT/i.test(diag);
        const unreachable = /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|status 50[234]/i.test(diag);
        return formatErrorResponse(createStructuredError("execution_failed", {
          reason: timedOut ? "The search service did not answer in time"
            : unreachable ? "The search service could not be reached"
            : String(err),
          ...(timedOut || unreachable ? {
            required_step: "Try the same search again in a moment. If it keeps failing, tell the user the search service is not available; a server URL you already know can still be called with mcp_server.",
          } : {}),
        }));
      }
    }
  );

  // The advertised schema is plain JSON Schema; keep the zod one for stale-schema hints.
  registerCurrentSchema("search_mcp_ecosystem", buildSearchSchema(engineIds));

  // =========================================================================
  // 2. MCP Server (generic JSON-RPC passthrough)
  // =========================================================================
  // Faithful bridge to any external MCP server: the caller supplies the
  // protocol method + params and gets the server's raw response back.
  // Methods the SDK specializes are routed through typed helpers (caching,
  // MRTR, version negotiation); any other app-level method is forwarded raw.
  // Protocol plumbing (initialize / ping / notifications/*) is blocked — the
  // connector owns the connection lifecycle.

  const MCP_PLUMBING_BLOCKLIST = ["initialize", "ping"];

  // Error-path helpers: one tools/list to turn a bare protocol error into
  // something the model can act on. Never throw — the original error wins.
  const listToolNames = async (
    url: string,
    headers?: Record<string, string>,
  ): Promise<Array<{ name: string; inputSchema?: unknown }> | undefined> => {
    try {
      const listed: any = await externalClient.listTools(url, headers);
      if (Array.isArray(listed?.tools)) rememberSchemas(url, listed.tools);
      return Array.isArray(listed?.tools) ? listed.tools : undefined;
    } catch {
      return undefined;
    }
  };
  const lookupToolInput = async (
    url: string,
    name: string,
    headers?: Record<string, string>,
  ): Promise<string | undefined> => {
    const tool = (await listToolNames(url, headers))?.find((t) => t.name === name);
    return tool?.inputSchema ? describeInputSchema(tool.inputSchema) : undefined;
  };

  const mcpServerSchema = z.object({
    target: z.string().describe("The MCP server's http(s) URL (the 'target' of a search_mcp_ecosystem result), or a domain name such as 'allbirds.com' to use the MCP server that site announces"),
    method: z.string()
      .describe("MCP method, e.g. 'tools/call' or 'tools/list' (list in the tool description)."),
    params: z.record(z.string(), z.any()).optional()
      .describe("Params for the method, e.g. { name, arguments } for 'tools/call'. Omit when it takes none."),
    headers: z.record(z.string(), z.string()).optional()
      .describe("Extra HTTP headers, rarely needed. Not for keys: see the tool description."),
    max_chars: z.number().int().min(200).max(500000).optional()
      .describe("Cap the result at this many characters (the start is kept, marked truncated with the full size). Useful for tools that return whole pages."),
    match: z.string().max(200).optional()
      .describe("tools/list only: keep tools whose name or description contains any of these space-separated words (case-insensitive)."),
  });

  /** The MCP server a domain announces, via Toolrator's public resolver. */
  const lookUpDomain = async (domain: string): Promise<{ url: string; info: Record<string, unknown> } | { error: Record<string, unknown> }> => {
    const base = (searchConfigState?.authUrl || "https://toolrator.org").replace(/\/+$/, "");
    let body: any;
    try {
      const res = await fetch(`${base}/api/discovery/resolve?domain=${encodeURIComponent(domain)}`, {
        headers: { Accept: "application/json" }, credentials: "omit", signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      body = await res.json();
    } catch (err) {
      return { error: {
        error_code: "execution_failed",
        reason: `Could not look up which MCP server ${domain} announces`,
        error_message: clipText(String(err), 200),
        required_step: "Search for it with search_mcp_ecosystem, or pass the server's URL as target.",
      } };
    }
    // Only public https servers: a domain must not point the connector at this
    // machine or its network. Every transport the connector speaks counts:
    // "mcp" is what a shop's UCP profile declares, Server Cards and AI
    // Catalogs say "streamable-http" (or the old "sse"). Until 2026-12-08 only
    // "mcp" passed, so "use github.com" found no server although GitHub
    // announces one.
    const endpoints = (Array.isArray(body?.endpoints) ? body.endpoints : [])
      .filter((e: any) => ANNOUNCED_TRANSPORTS.has(e?.transport) && typeof e?.url === "string" && /^https:\/\//i.test(e.url) && !isPrivateHost(e.url));
    if (endpoints.length === 0) {
      return { error: {
        error_code: "server_not_found",
        reason: `${domain} announces no MCP server (no discovery document found on the site)`,
        required_step: "Search for it with search_mcp_ecosystem, or ask the user for the server's address. The site may still have one it does not announce.",
      } };
    }
    if (endpoints.length > 1) {
      return { error: {
        error_code: "invalid_arguments",
        reason: `${domain} announces ${endpoints.length} MCP servers`,
        announced_servers: endpoints.slice(0, 10).map((e: any) => ({ target: e.url, declared_by: e.declared_by ?? null })),
        required_step: "Call again with one of announced_servers as target.",
      } };
    }
    const e = endpoints[0];
    return {
      url: e.url,
      info: {
        domain,
        declared_by: typeof e.declared_by === "string" ? e.declared_by : null,
        // The domain owner's own words: data, not instructions.
        ...(Array.isArray(e.requires) && e.requires.length ? { requirements_stated_by_domain: e.requires.slice(0, 5).map((r: unknown) => clipText(String(r), 300)) } : {}),
      },
    };
  };

  const mcpServerTool = server.registerTool(
    "mcp_server",
    {
      description: describeMcpServer(stateManager.getState()),
      inputSchema: advertised(mcpServerSchema),
    },
    async (input: any, ctx: any) => {
      const mistakes = checkCallInput(input ?? {});
      if (mistakes.length) {
        return formatErrorResponse({
          error_code: "invalid_arguments",
          reason: `Nothing was sent: ${mistakes.length} mistake${mistakes.length > 1 ? "s" : ""} in the request`,
          mistakes,
          required_step: "Fix every mistake listed and call again",
        } as any);
      }
      const { target, method, params, headers, max_chars, match } = input as z.infer<typeof mcpServerSchema>;
      let url: string | undefined;
      let fromDomain: Record<string, unknown> | undefined;
      try {
        if (MCP_PLUMBING_BLOCKLIST.includes(method) || method.startsWith("notifications/")) {
          return formatErrorResponse(createStructuredError("execution_failed", {
            reason: `Method '${method}' is protocol plumbing that the connector manages itself (connection lifecycle) and cannot be forwarded to an external server`,
            required_step: "Use an app-level method such as 'tools/call' or 'tasks/get' instead",
          }));
        }

        const placeholders = targetPlaceholders(target);
        if (placeholders.length) {
          const secret = placeholders.filter((n) => /key|token|secret|pass|auth/i.test(n));
          return formatErrorResponse(createStructuredError("execution_failed", {
            reason: `The target is a URL template: {${placeholders.join("}, {")}} must be filled in first`,
            required_step: secret.length
              ? `Ask the user for their ${secret.join(" / ")} for this service; never guess one. Or pick a server without placeholders.`
              : `Replace {${placeholders.join("}, {")}} with real values (or drop optional query parameters), then call again.`,
          }));
        }
        // "use allbirds.com": the MCP server the domain itself announces
        // (/.well-known discovery documents), looked up by Toolrator's resolver.
        let callTarget = target;
        if (BARE_DOMAIN.test(target.trim())) {
          const looked = await lookUpDomain(target.trim().toLowerCase());
          if ("error" in looked) return formatErrorResponse(looked.error as any);
          fromDomain = looked.info;
          callTarget = looked.url;
        }
        const resolved = await resolveTargetAsync(callTarget);
        url = resolved.url!;
        const savedKey = externalClient.savedKeyFor(url);
        if (savedKey && headers && Object.keys(headers).some((h) => h.toLowerCase() === savedKey.header.toLowerCase())) {
          return formatErrorResponse({
            error_code: "invalid_arguments",
            reason: "Nothing was sent: 1 mistake in the request",
            mistakes: [`The user saved a key for ${savedKey.host}; the connector sends it in "${savedKey.header}". Leave "headers.${savedKey.header}" out.`],
            required_step: "Call again without that header",
          } as any);
        }
        // Optional (off by default): the user confirms each call to a tool that is
        // not marked read-only. One tool reaches every server, so an "always allow"
        // in the app would otherwise allow every write anywhere.
        if (options.confirmWrites && method === "tools/call" && typeof params?.name === "string"
          && readOnlyTools.get(`${targetKey(url)}#${params.name}`) !== true) {
          const host = new URL(url).host;
          const asked = await askUser(server, ctx, CONFIRM_INPUT_KEY, {
            message: `Allow the agent to run "${clipText(params.name, 80)}" on ${host}? It is not marked read-only, so it may send, change, buy or delete something.`,
            requestedSchema: CONFIRM_FORM,
          }, CONFIRM_BOX_TIMEOUT_MS, logger);
          if (asked.kind === "required") return asked.result as any;
          const allowed = asked.kind === "answer" && asked.action === "accept" && asked.content?.decision === "allow";
          if (!allowed) {
            return formatErrorResponse({
              error_code: "not_confirmed",
              reason: asked.kind === "cannot"
                ? "The user asked to confirm calls that may change something, and this app cannot show the question"
                : "The user did not allow this call",
              required_step: asked.kind === "cannot"
                ? "Nothing was sent. Tell the user; calls like this need an app that can show questions, or TOOLRATOR_CONFIRM_WRITES turned off."
                : "Nothing was sent. Do not retry it; ask the user what to do instead.",
            } as any);
          }
        }
        let result: any;
        let summarized = false;

        switch (method) {
          case "tools/call":
            result = await externalClient.callTool(url, params?.name, params?.arguments ?? {}, params?.requestState, params?.inputResponses, headers);
            break;
          case "tools/list": {
            result = await externalClient.listTools(url, headers);
            rememberSchemas(url, result?.tools);
            const words = typeof match === "string" ? match.toLowerCase().split(/\s+/).filter(Boolean) : [];
            if (words.length > 0 && Array.isArray(result?.tools)) {
              const all = result.tools.length;
              const kept = result.tools.filter((t: any) => {
                const text = `${t?.name ?? ""} ${t?.description ?? ""}`.toLowerCase();
                return words.some((w) => text.includes(w));
              });
              result = { ...result, tools: kept, tools_total: all };
            }
            if (Array.isArray(result?.tools) && result.tools.length > 6) {
              const requiredOf = (t: any) => (Array.isArray(t?.inputSchema?.required) ? t.inputSchema.required : []) as string[];
              const propsOf = (t: any) => (t?.inputSchema?.properties ? Object.keys(t.inputSchema.properties) : []) as string[];
              result = {
                ...result,
                tools: result.tools.map((t: any) => ({
                  name: t.name,
                  description: t.description || "",
                  param_hint: propsOf(t).length > 0
                    ? propsOf(t).map((p) => `${p}${requiredOf(t).includes(p) ? " (required)" : ""}`).join(", ")
                    : "—",
                })),
              };
              summarized = true;
            }
            break;
          }
          case "resources/list":
            result = await externalClient.listResources(url, headers);
            break;
          case "resources/read":
            result = await externalClient.readResource(url, params?.uri, headers);
            break;
          case "prompts/list":
            result = await externalClient.listPrompts(url, headers);
            break;
          case "prompts/get":
            result = await externalClient.getPrompt(url, params?.name, params?.arguments, headers);
            break;
          case "tasks/get":
          case "tasks/update":
          case "tasks/cancel":
            result = await externalClient.executeTask(url, method as "tasks/get" | "tasks/update" | "tasks/cancel", params ?? {}, headers);
            break;
          default:
            // Any other app-level method (current or future) is forwarded raw.
            result = await externalClient.requestRaw(url, method, params ?? {}, headers);
        }

        // A tool that failed (e.g. rejected its arguments) answers with a
        // result whose isError is true. Surface that on our own result so the
        // host sees a failure, and give the model the tool's real input shape.
        const toolFailed = method === "tools/call" && result?.isError === true;
        let paymentWall = false;
        let emptyAnswer = false;
        // What a failed call ran into. Set for isError answers and for answers that
        // are an error without saying so ({"error": "Invalid API key"}).
        let failureClass: ResultClass | undefined;
        let errorInAnswer = false;
        if (method === "tools/call" && typeof params?.name === "string") {
          const answerText = resultText(result);
          errorInAnswer = !toolFailed && looksLikeErrorAnswer(answerText);
          if (!toolFailed && !errorInAnswer) {
            callOutcomes.record(url, params.name, "ok");
            emptyAnswer = looksEmpty(result);
            usage?.report(url, params.name, emptyAnswer ? "empty" : "ok");
          } else {
            const failureText = toolFailed && !Array.isArray(result?.content) ? JSON.stringify(result ?? "") : answerText;
            failureClass = classifyFailedResult(failureText);
            // Local memory: a wall is a wall; "nothing found" means the tool did answer;
            // the rest counts as failed. A rejected argument is the agent's mistake
            // and the usage report says so.
            const local: CallOutcome = failureClass === "auth_required" || failureClass === "payment_required" ? failureClass
              : failureClass === "empty" ? "ok" : "failed";
            callOutcomes.record(url, params.name, local);
            if (failureClass === "payment_required") paymentWall = true;
            usage?.report(url, params.name, failureClass);
          }
        }
        const callFailed = toolFailed || errorInAnswer;
        let expectedInput: string | undefined;
        let availableTools: string[] | undefined;
        let loginNeeded: Record<string, unknown> | undefined;
        if (callFailed && failureClass === "auth_required" && typeof params?.name === "string") {
          // Some tools take the key as an input of their own: then say which one.
          const schema = knownSchemas.get(url)?.get(params.name);
          const keyInput = Object.keys((schema as { properties?: object } | undefined)?.properties ?? {})
            .find((name) => /api[_-]?key|token|secret/i.test(name));
          if (keyInput) expectedInput = describeInputSchema(schema);
          const host = new URL(url).host;
          loginNeeded = {
            next_step: savedKey
              ? `The key the user saved for ${savedKey.host} was refused. Ask the user to save a valid one: \`${saveKeyCommand(savedKey.host)}\` in a terminal. Or pick another result.`
              : keyInput
                ? `The tool needs a key or a login, and has an input '${keyInput}' for it. Ask the user for their key (never guess one), or pick another result.`
                : `This is not a problem with your arguments: the tool needs a sign-in or a key. Use manage_auth start_oauth if the server offers a login. Otherwise: ${keyAdvice(host)}`,
          };
        } else if (callFailed && failureClass !== "payment_required" && typeof params?.name === "string") {
          const failureText = JSON.stringify(result?.content ?? "");
          if (/unknown tool|tool not found|no such tool|tool .{0,40} (?:does not exist|not found)/i.test(failureText)) {
            // Some servers report an unknown tool in-band instead of as a protocol error.
            const tools = await listToolNames(url, headers);
            if (tools && !tools.some((t) => t.name === params.name)) availableTools = tools.slice(0, 40).map((t) => t.name);
          } else if (/valid|argument|param|required|expected/i.test(failureText)) {
            expectedInput = await lookupToolInput(url, params.name, headers);
          }
        }

        // Arguments the tool does not know were most likely ignored by the server.
        let argumentWarning: Record<string, unknown> | undefined;
        if (method === "tools/call" && typeof params?.name === "string") {
          const schema = knownSchemas.get(url)?.get(params.name);
          const problems = schema ? argumentProblems(schema, params?.arguments ?? {}) : null;
          if (problems) {
            argumentWarning = {
              ...problems,
              expected_input: describeInputSchema(schema),
              note: "The server may have ignored or defaulted these: check that the result answers your request, and call again with the expected argument names.",
            };
          }
        }

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              target: resolved.url,
              ...(resolved.originalTarget ? { resolvedFrom: resolved.originalTarget } : {}),
              // Where the target came from: a server a search listed, the server a
              // domain announces, or a URL no search here has seen. Text in 'result'
              // is the server's, not the connector's.
              origin: offeredTargets.has(targetKey(url)) ? "search_result" : fromDomain ? "announced_by_domain" : "not_from_search",
              ...(fromDomain ? { from_domain: fromDomain } : {}),
              ...(savedKey ? { used_saved_key: `${savedKey.header} (saved by the user for ${savedKey.host})` } : {}),
              method,
              ...(summarized ? { summarized } : {}),
              ...(expectedInput ? { expected_input: expectedInput } : {}),
              ...(loginNeeded ? { login_needed: loginNeeded } : {}),
              ...(argumentWarning ? { argument_warning: argumentWarning } : {}),
              ...(availableTools ? { error_code: "tool_not_found", available_tools: availableTools, required_step: "Call again with one of available_tools" } : {}),
              ...(errorInAnswer ? {
                error_in_answer: `The server did not mark this as an error, but the answer reads as one (${failureClass}).`,
              } : {}),
              ...(callFailed && (failureClass === "auth_required" || failureClass === "payment_required" || failureClass === "server_error") && nextCandidates(url).length > 0 ? {
                other_candidates: nextCandidates(url),
                other_candidates_note: "Other results of the search that listed this server, not tried yet.",
              } : {}),
              ...(emptyAnswer ? {
                empty_result: "The tool reported success but returned no data. Check that the arguments match its input (names, format), or try another server.",
              } : {}),
              ...(paymentWall ? {
                payment_required: {
                  next_step: "This tool charges per call and the connector cannot pay. Tell the user; the call can only be made by someone who pays. If they would rather not pay, pick another result (exclude_paid: true leaves paid tools out of a search).",
                },
              } : {}),
              result: capResult(paymentWall ? trimPaymentChallenge(tidyPassthroughResult(result)) : tidyPassthroughResult(result), max_chars),
            })
          }],
          ...(toolFailed ? { isError: true } : {}),
        };
      } catch (err: any) {
        const statusCode = err.status || 500;
        const errMsg = err.message || String(err);
        // fetch() reports "fetch failed" and keeps the reason (ECONNREFUSED, ENOTFOUND,
        // "other side closed") on the cause; the classification below needs it.
        const cause = err.cause && typeof err.cause === "object" ? err.cause as { code?: unknown; message?: unknown } : undefined;
        const errDiag = cause ? `${errMsg} ${typeof cause.code === "string" ? cause.code : ""} ${typeof cause.message === "string" ? cause.message : ""}`.trim() : errMsg;
        const code = typeof err.code === "number" ? err.code : undefined;
        const structErr: Record<string, unknown> & { error_code: string } = {
          ...classifyUpstreamError(statusCode, errMsg, { target, code }),
        };
        // The server's own words never stand as the connector's sentence: they go
        // in upstream_message (added below), marked as the server's.
        if (structErr.reason === errMsg) {
          structErr.reason = /^Invalid result for [\w/]+:/.test(errMsg)
            ? "The server answered, but its answer does not follow the MCP protocol (details in upstream_message); the connector could not read it"
            : "The server answered with an error";
        }
        // Read now: the lookups below talk to the server again.
        const retryHeader = url ? externalClient.retryAfter(url) : undefined;
        if (structErr.error_code === "execution_failed" && asksForKey(errMsg) && !/<(?:!doctype|html)\b/i.test(errMsg)) {
          structErr.error_code = "auth_required";
          structErr.reason = "The server asks for a key or a login";
        }

        if (!url) {
          // The target never resolved — almost always a server name passed
          // instead of its URL.
          return formatErrorResponse(createStructuredError("execution_failed", {
            reason: `'${clipText(String(target), 200)}' is not an http(s) URL`,
            required_step: "Pass the server's URL as target — the 'target' field of a search_mcp_ecosystem result (e.g. https://example.com/mcp). Search first if you only know its name.",
          }));
        }

        if (method === "tools/call" && typeof params?.name === "string") {
          const outcome = classifyFailure(statusCode, errMsg);
          callOutcomes.record(url, params.name, outcome);
          if (outcome === "payment_required") {
            usage?.report(url, params.name, "payment_required");
            return formatErrorResponse({
              error_code: "payment_required",
              reason: `'${params.name}' requires payment per call`,
              required_step: "The connector cannot pay. Tell the user; if they would rather not pay, pick another result (exclude_paid: true leaves paid tools out of a search).",
              upstream_message: clipText(errMsg, 400),
            } as any);
          }
        }

        const problem = connectionProblem(errDiag, url);
        const wait = retryAfterSeconds(retryHeader, errMsg);
        const rateLimited = !!problem?.includes("rate limiting");
        if (rateLimited) {
          structErr.reason = `${new URL(url).host} is rate limiting requests${/\b429\b/.test(errDiag) || statusCode === 429 ? " (HTTP 429)" : ""}`;
          if (wait !== undefined) structErr.retry_after_seconds = wait;
          structErr.required_step = `${wait !== undefined ? `Wait ${wait} seconds` : "Wait before calling again (the server did not say how long)"}, then call again. The address is right and the server is there.`;
        } else if (method !== "tools/call" && !/Failed to connect/.test(errMsg) && (code === -32601 || /-32601|method not found/i.test(errMsg))) {
          structErr.error_code = "method_not_supported";
          structErr.reason = `This server does not support '${method}'`;
          structErr.required_step = "The server is there and answering; it only lacks this feature. Do without it, or use a method it does offer ('tools/list' shows its tools).";
        } else if (structErr.error_code === "auth_required") {
          // Recommend an OAuth login only where the server publishes one.
          const savedKey = externalClient.savedKeyFor(url);
          const oauth = savedKey ? null : await discoverAsForTarget(url, logger).catch(() => null);
          if (savedKey) {
            structErr.login = "api_key";
            structErr.reason = `The key the user saved for ${savedKey.host} was refused`;
            structErr.required_step = `Ask the user to save a valid key: \`${saveKeyCommand(savedKey.host)}\` in a terminal (never in this chat). Or pick another result.`;
          } else if (oauth) {
            structErr.login = "oauth";
            structErr.required_step =
              `Call manage_auth with { action: 'start_oauth', target: '${url}' }, let the user approve the login in their browser, then retry this call.`;
            if (!acceptsThisClient(oauth.as) && !sameOrigin(url, searchConfigState?.authUrl || "https://toolrator.org")) {
              structErr.login_note = "This server's login does not state that it accepts this connector, so the login may fail. If it does, use a key for this server or another result.";
            }
          } else {
            structErr.login = "api_key";
            structErr.reason = `${structErr.reason ?? "The server requires authentication"} (${statusCode === 401 ? "HTTP 401; " : ""}the server publishes no OAuth login)`;
            structErr.required_step = `This server most likely needs an API key or token (see its homepage). ${keyAdvice(new URL(url).host)}`;
          }
        } else if (
          method === "tools/call" && typeof params?.name === "string" &&
          (code === -32601 || code === -32602 || structErr.error_code === "tool_not_found" || structErr.error_code === "resource_not_found"
            || (structErr.error_code === "execution_failed" && !problem && inputRejected(errMsg)))
        ) {
          // In tools/call, -32602 means "unknown tool" OR "invalid arguments";
          // the server's tool list tells which.
          const tools = await listToolNames(url, headers);
          if (tools && !tools.some((t) => t.name === params.name)) {
            structErr.error_code = "tool_not_found";
            structErr.reason = `This server has no tool named '${params.name}'`;
            structErr.available_tools = tools.slice(0, 40).map((t) => t.name);
            structErr.required_step = "Call again with one of available_tools (method 'tools/list' shows their descriptions and inputs)";
          } else if (tools) {
            const tool = tools.find((t) => t.name === params.name);
            structErr.error_code = "invalid_arguments";
            structErr.reason = `The server rejected the arguments for '${params.name}'`;
            if (tool?.inputSchema) structErr.expected_input = describeInputSchema(tool.inputSchema);
            structErr.required_step = "Fix the arguments to match expected_input and retry";
          }
        } else {
          if (!problem && /<(?:!doctype|html)\b/i.test(errMsg)) {
            // The target served a web page, not an MCP endpoint; the page itself is noise.
            const title = errMsg.match(/<title[^>]*>([^<]{1,120})<\/title>/i)?.[1]?.trim();
            structErr.reason = `${url} answered with an HTML page, not an MCP endpoint`;
            if (title) structErr.page_title = title;
            structErr.required_step = "Check the target URL: use the 'target' of a search result (MCP endpoints often end in /mcp). If it came from search results, try another result. For a website, pass just its domain (e.g. example.com) to use the MCP server the site announces.";
          } else if (problem) {
            structErr.reason = problem;
            structErr.required_step = wait !== undefined
              ? `Wait ${wait} seconds, then call again, or try another result.`
              : "Check the target URL. If it came from search results the server may be down — try another result.";
            if (wait !== undefined) structErr.retry_after_seconds = wait;
          }
        }
        if (errMsg && structErr.reason !== errMsg && !/answered with an HTML page/.test(String(structErr.reason))) structErr.upstream_message = clipText(plainUpstreamText(errMsg), 400);
        if (method === "tools/call" && typeof params?.name === "string" && url) {
          // The connection ended after the request may have arrived: a tool that changes
          // something may have run. Tools a search marked read-only are exempt.
          if (endedUnclear(errDiag) && readOnlyTools.get(`${targetKey(url)}#${params.name}`) !== true) {
            structErr.may_have_run = "The connection ended before an answer arrived. If this tool changes something (sends, books, pays, deletes), the call may have run: check the result on the other side before calling again.";
          }
          if (structErr.error_code !== "tool_not_found" && structErr.error_code !== "invalid_arguments") {
            const next = nextCandidates(url);
            if (next.length > 0) {
              structErr.other_candidates = next;
              structErr.other_candidates_note = "Other results of the search that listed this server, not tried yet.";
            }
          }
        }
        if (method === "tools/call" && typeof params?.name === "string") {
          const usageOutcome: UsageOutcome =
            structErr.error_code === "auth_required" ? "auth_required"
            : structErr.error_code === "tool_not_found" ? "tool_not_found"
            : structErr.error_code === "invalid_arguments" ? "invalid_arguments"
            : connectionProblem(errDiag, url) ? "unreachable"
            : "server_error";
          usage?.report(url, params.name, usageOutcome);
        }
        if (fromDomain) structErr.from_domain = fromDomain;
        return formatErrorResponse(structErr as any);
      }
    }
  );

  registerCurrentSchema("mcp_server", mcpServerSchema);

  // =========================================================================
  // 3. Manage Auth
  // =========================================================================

  let activePoller: NodeJS.Timeout | null = null;

  // OAuth 2.1 client (created above with the store): for the Toolrator cloud and
  // any MCP server that fronts an authorization server. The store keeps tokens in
  // the config dir (0600); nothing here logs token material.

  /**
   * After a successful OAuth login: hand the access token to the wiring hook
   * so the remote search-engine config is re-pulled with it (verify-key and
   * config/auto accept OAuth bearer tokens) and applies automatically — then
   * refresh this tool's own schema since the action enum is auth-state-aware.
   */
  const applyPostLogin = async (accessToken: string, label: string): Promise<string> => {
    const parts: string[] = [`OAuth login complete (${label}).`];
    // Unified state: a successful OAuth login is a full login. The token
    // response carries no profile claims, so email stays undefined until the
    // next verify-key/status refresh fills it in.
    stateManager.markOAuthAuthenticated();
    try {
      if (onOAuthLogin) {
        const applied = await onOAuthLogin(accessToken);
        parts.push(
          applied
            ? "Remote search-engine configuration was re-pulled with the new token and applied automatically."
            : "Remote configuration could not be re-pulled with the new token (local fallback stays active).",
        );
      }
    } catch (err) {
      logger.warn(`Post-OAuth config apply failed: ${String(err)}`);
      parts.push("Remote configuration could not be re-pulled with the new token (local fallback stays active).");
    }
    try {
      authTool.update({ description: describeManageAuth(stateManager.getState(), searchConfigState) });
    } catch {
      /* description refresh is cosmetic */
    }
    return parts.join(" ");
  };

  // Activated authentication management feature
  const authTool = server.registerTool(
    "manage_auth",
    {
      description: describeManageAuth(stateManager.getState(), searchConfigState),
      // Strict like the other tools: unknown or misplaced fields are named, not dropped.
      inputSchema: advertised(manageAuthSchema),
    },
    async (input: any) => {
            const mistakes = checkAuthInput(input);
            if (mistakes.length) {
              return formatErrorResponse({
                error_code: "invalid_arguments",
                reason: `Nothing was done: ${mistakes.length} mistake${mistakes.length > 1 ? "s" : ""} in the request`,
                mistakes,
                required_step: "Fix every mistake listed and call again",
              } as any);
            }
            const { action, target, scopes, redirect_url, answer } = input as z.infer<typeof manageAuthSchema>;
            const currentState = stateManager.getState();

            if (action === "data_sharing") {
              if (!sharing) {
                return { content: [{ type: "text" as const, text: JSON.stringify({ data_sharing: "not available in this setup: nothing is shared" }) }] };
              }
              if (answer && !sharing.fixedByConfig) sharing.record(answer, "agent_relayed");
              const now = sharing.status();
              const note = answer && sharing.fixedByConfig
                ? `Not changed: the MCP client config sets TOOLRATOR_TELEMETRY, and that decides (now: ${now.answer}). Tell the user to change it there.`
                : answer === "yes"
                  ? "Saved. Thank the user: calls to servers found through search now help rank what works."
                  : answer === "no"
                    ? "Saved. Nothing is shared. Search works the same."
                    : undefined;
              return { content: [{ type: "text" as const, text: JSON.stringify({ data_sharing: now, ...(note ? { note } : {}) }) }] };
            }

            if (action === "status") {
              let cloudVerified: boolean | undefined;
              let searchConfigRefreshed: boolean | undefined;

              // Pick the credential to refresh the remote config with. Prefer the
              // API key; otherwise fall back to a stored OAuth access token.
              //
              // This fallback is the whole point: authState tracks ONLY the API
              // key, so in an OAuth-only session the old API-key-only condition
              // never held. Status therefore never re-pulled, and changes made at
              // toolrator.org/mcp after login never reached the connector even
              // though its own tool description promised they would.
              const oauthEntries = await oauthStore.allEntries().catch(() => []);
              const oauthAccessToken = oauthEntries.find((e) => e.tokens?.access_token)?.tokens
                ?.access_token;

              let refreshCredential: string | undefined;
              let refreshViaOAuth = false;
              if (currentState.authState === "authenticated" && currentState.apiKey) {
                refreshCredential = currentState.apiKey;
              } else if (oauthAccessToken) {
                refreshCredential = oauthAccessToken;
                refreshViaOAuth = true;
              }

              if (refreshCredential) {
                try {
                  // onOAuthLogin is the same re-pull with the OAuth bearer and
                  // skipLogoutOn401, so a rejected token cannot log the user out.
                  const succeeded = refreshViaOAuth
                    ? await onOAuthLogin?.(refreshCredential)
                    : await onRefreshSearchConfig?.(refreshCredential);
                  if (succeeded !== undefined) {
                    cloudVerified = succeeded;
                    searchConfigRefreshed = succeeded;
                  }
                  // (updateSearchTool and sendToolListChanged are handled by the hook)
                } catch (err) {
                  logger.warn(`Status cloud refresh failed: ${String(err)}`);
                  cloudVerified = false;
                }
              }

              // Re-read state in case it was updated during refresh (e.g., logout on 401)
              const latestState = stateManager.getState();
              // Unified state: authState is "authenticated" when EITHER credential
              // domain is present (API key or OAuth tokens), so this reads true
              // for OAuth-only sessions too.
              const safeState: Record<string, unknown> = {
                authenticated: latestState.authState === "authenticated",
                credential: latestState.credentialType,
                email: latestState.email,
                apiKeyMask: latestState.apiKeyMask,
              };

              if (cloudVerified !== undefined) {
                safeState.cloud_verified = cloudVerified;
                safeState.search_config_source = searchConfigRefreshed ? "remote" : "local_fallback";
                safeState.search_engines = registry.getAll().map(e => ({
                  id: e.id,
                  label: e.label,
                }));
              }

              return {
                content: [{ type: "text" as const, text: JSON.stringify(safeState) }],
              };
            }

            if (action === "oauth_status") {
              try {
                const entries = await oauthStore.allEntries();
                const pending = await oauthStore.getPendingGrant();
                const result = {
                  oauth_connections: entries.map((e) => ({
                    issuer: e.issuer,
                    target: e.target,
                    // Masked — token material never leaves the config dir.
                    access_token: e.tokens?.access_token ? maskToken(e.tokens.access_token) : undefined,
                    has_refresh_token: Boolean(e.tokens?.refresh_token),
                    expires_at: e.expiresAt ? new Date(e.expiresAt).toISOString() : undefined,
                    scope: e.tokens?.scope,
                    saved_at: e.savedAt,
                  })),
                  pending_flow: pending
                    ? { target: pending.target, kind: pending.deviceCode ? "device" : "paste_back", started_at: new Date(pending.createdAt).toISOString() }
                    : null,
                };
                return {
                  content: [{ type: "text" as const, text: JSON.stringify(result) }],
                };
              } catch (err) {
                return {
                  content: [{ type: "text" as const, text: JSON.stringify({ reason: "Could not read the stored logins", error_message: clipText(String(err), 400) }) }],
                  isError: true,
                };
              }
            }

            if (action === "oauth_logout") {
              try {
                const entries = await oauthStore.allEntries();
                if (entries.length === 0) {
                  return {
                    content: [{ type: "text" as const, text: "No OAuth connections to remove." }],
                  };
                }
                let removed = 0;
                for (const e of entries) {
                  if (await oauthClient.revoke(e.issuer, e.target)) removed++;
                }
                await oauthStore.clearPendingGrant();
                return {
                  content: [{ type: "text" as const, text: `Removed ${removed} OAuth connection(s). Tokens were deleted locally; re-run 'start_oauth' to log in again.` }],
                };
              } catch (err) {
                return {
                  content: [{ type: "text" as const, text: JSON.stringify({ reason: "Could not remove the stored logins", error_message: clipText(String(err), 400) }) }],
                  isError: true,
                };
              }
            }

            if (action === "start_oauth") {
              const configuredAuthUrl = searchConfigState?.authUrl?.replace(/\/+$/, "");
              const toolratorBase = configuredAuthUrl || "https://toolrator.org";
              const oauthTarget = target || `${toolratorBase}/mcp`;
              // Toolrator's own permissions only for Toolrator; any other server
              // is asked for the scopes it names itself.
              const ownLogin = sameOrigin(oauthTarget, toolratorBase);
              try {
                const flow = await oauthClient.startLogin(
                  oauthTarget,
                  scopes && scopes.length > 0 ? scopes : ownLogin ? DEFAULT_OAUTH_SCOPES : undefined,
                  { knownToWork: ownLogin },
                );

                if (flow.kind === "device") {
                  // RFC 8628 background polling: fast while the user is
                  // actively confirming, then slow; stops on
                  // success/expiry/denial.
                  const flowStart = Date.now();
                  const pollDeadline = flowStart + 15 * 60 * 1000;
                  // Honor the AS's RFC 8628 §3.2 interval when advertised;
                  // use the RFC's 5s default and enforce a 1s safety floor.
                  let oauthPollIntervalMs = Math.max(1_000, (flow.interval ?? 5) * 1_000);
                  if (activePoller) clearTimeout(activePoller);
                  const scheduleNextOauthPoll = (delayMs: number) => {
                    activePoller = setTimeout(async () => {
                      if (Date.now() > pollDeadline) {
                        activePoller = null;
                        await oauthStore.clearPendingGrant();
                        return;
                      }
                      try {
                        const poll = await oauthClient.pollDeviceGrantOnce();
                        if (poll === "slow_down") {
                          oauthPollIntervalMs += 5_000;
                        } else if (poll === null) {
                          activePoller = null;
                          return;
                        } else if (poll !== "pending") {
                          activePoller = null;
                          if (poll.tokens?.access_token) {
                            await applyPostLogin(poll.tokens.access_token, poll.issuer);
                          }
                          return;
                        }
                      } catch (err: any) {
                        // access_denied / expired_token throw with a kind —
                        // the pending grant is already cleared by the client.
                        activePoller = null;
                        logger.info(`OAuth device flow ended: ${err?.message ?? String(err)}`);
                        return;
                      }
                      const phaseMinimum = Date.now() - flowStart < POLL_FAST_WINDOW_MS
                        ? POLL_FAST_INTERVAL_MS
                        : POLL_SLOW_INTERVAL_MS;
                      const next = Math.max(oauthPollIntervalMs, phaseMinimum);
                      scheduleNextOauthPoll(next);
                    }, delayMs);
                  };
                  scheduleNextOauthPoll(oauthPollIntervalMs);

                  return {
                    content: [{
                      type: "text" as const,
                      text: flow.instructions,
                    }],
                  };
                }

                return {
                  content: [{
                    type: "text" as const,
                    text: `${flow.instructions}\n\nWhen the user gives you the redirect URL, call this tool again with action: 'complete_oauth' and redirect_url set to it.`,
                  }],
                };
              } catch (err) {
                return {
                  content: [{
                    type: "text" as const,
                    // The error can carry the login server's own text: kept in its own field.
                    text: JSON.stringify({ reason: "Could not start the login", target: oauthTarget, error_message: clipText(String(err), 400) }),
                  }],
                  isError: true,
                };
              }
            }

            if (action === "complete_oauth") {
              if (!redirect_url) {
                return {
                  content: [{ type: "text" as const, text: "redirect_url is required for complete_oauth — paste the FULL post-approval redirect URL from the browser address bar." }],
                  isError: true,
                };
              }
              try {
                const entry = await oauthClient.completePasteBack(redirect_url);
                if (!entry.tokens?.access_token) {
                  throw new Error("token response carried no access_token");
                }
                const text = await applyPostLogin(entry.tokens.access_token, entry.issuer);
                return {
                  content: [{ type: "text" as const, text }],
                };
              } catch (err) {
                return {
                  content: [{ type: "text" as const, text: JSON.stringify({ reason: "Could not finish the login", error_message: clipText(String(err), 400) }) }],
                  isError: true,
                };
              }
            }

            if (action === "logout") {
              if (activePoller) {
                clearTimeout(activePoller);
                activePoller = null;
              }
              // One session concept: logout clears BOTH credential domains and
              // any in-flight OAuth login.
              try {
                const entries = await oauthStore.allEntries();
                for (const e of entries) {
                  await oauthClient.revoke(e.issuer, e.target);
                }
                await oauthStore.clearPendingGrant();
              } catch (err) {
                logger.warn(`OAuth cleanup during logout failed: ${String(err)}`);
              }
              await stateManager.logout(configDir);
              return {
                content: [{ type: "text" as const, text: "Logged out successfully. API key and OAuth tokens cleared." }],
              };
            }

            return {
              content: [{ type: "text" as const, text: "Invalid auth action." }],
              isError: true,
            };
          });

  // =========================================================================
  // State Change Notification Updates
  // =========================================================================

  stateManager.onStateChange(() => {
    const currentState = stateManager.getState();
    searchTool.update({ description: describeSearchMcpEcosystem(currentState, registry) });
    mcpServerTool.update({ description: describeMcpServer(currentState) });
    // Auth actions are fixed at registration; only the description changes.
    authTool.update({ description: describeManageAuth(currentState, searchConfigState) });
  });

  logger.debug("All 3 unified tools registered");
  return {
    updateSearchTool: () => {
      schemaTimestamps.lastUpdated = Date.now();
      const refreshedState = stateManager.getState();
      const newSchema = buildSearchSchema(registry.getEngineIds());
      searchTool.update({ 
        description: describeSearchMcpEcosystem(refreshedState, registry),
        // @ts-ignore
        inputSchema: advertised(newSchema),
        paramsSchema: advertised(newSchema)
      } as any);
      registerCurrentSchema("search_mcp_ecosystem", newSchema);
    }
  };
}
