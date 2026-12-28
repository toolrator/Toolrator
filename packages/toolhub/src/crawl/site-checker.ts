// ---------------------------------------------------------------------------
// toolhub — Autonomous site health, tool-list & auth checker
// ---------------------------------------------------------------------------
// Runs light daily checks across catalog sites:
//   - MCP 2026-07-28 stateless `tools/list` (+ legacy 2025-11-25 fallback)
//   - `resources/list` & `prompts/list` counts when tools list is empty
//   - Auth gating & OAuth client registration metadata discovery
//   - Optional safe per-tool anonymous probes (`tools/call` with schema-valid
//     dummy inputs strictly on `readOnlyHint: true` tools without write verbs,
//     max 25/site/day, re-probed every 30d)
//   - Automatic 30d leave-search & 180d retirement lifecycle (never deletes
//     managed/manual sites; auto-recovers immediately on first OK check)
// ---------------------------------------------------------------------------

import type { CatalogSite, CatalogStore } from "../catalog/store.js";
import type { CatalogSyncer } from "../catalog/sync-to-index.js";
import { checkableAddress } from "./address-template.js";
import {
  discoverClientTypes,
  methodFromChallenge,
  oauthClientsStep,
  storeClientTypes,
  wellKnownExists,
  type FetcherFn,
} from "./auth-gating.js";
import {
  AUTH_METADATA_RECHECK_MS,
  DAY_MS,
  NEEDS_ADDRESS,
  TOOL_REPROBE_MS,
  classifyListResponse,
  classifyProbeResponse,
  dueForDeletion,
  emptyListMeansLogin,
  isSafeToProbe,
  lifecycleAfterCheck,
  needsLegacySession,
  rejectsModernProtocol,
  toolFingerprint,
  toolListFingerprint,
  type CheckObservation,
  type ListOutcome,
} from "./lifecycle.js";
import { CRAWLER_META, executeMcpRequest, initializeLegacySession, MCP_PROTOCOL_VERSION } from "./mcp-probe.js";
import { synthesizeProbeArgs } from "./probe-args.js";

const LIST_TIMEOUT_MS = 6_000;
const CALL_TIMEOUT_MS = 8_000;
const DEFAULT_TOOLS_PER_SITE = Math.max(
  1,
  Math.min(100, Number.parseInt(process.env.TOOLHUB_TOOLS_PER_SITE || "25", 10) || 25),
);
const DEFAULT_PAUSE_BETWEEN_CALLS_MS = 250;
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_RETRY_PAUSE_MS = 2_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitterMs = () => Math.floor(Math.random() * 60 * 60 * 1000);

export interface CheckBatchStats {
  checked: number;
  reachable: number;
  failed: number;
  toolListsChanged: number;
  toolsProbed: number;
  empty: number;
  needsAddress: number;
  retired: number;
  sync?: { upserted: number; removed: number };
}

export interface SiteCheckOptions {
  limit?: number;
  concurrency?: number;
  probeTools?: boolean;
  toolsPerSite?: number;
  pauseBetweenCallsMs?: number;
  retryPauseMs?: number;
  allowLoopback?: boolean;
  fetcher?: FetcherFn;
  syncAfter?: boolean;
  now?: () => Date;
}

export interface SingleSiteCheckResult {
  site: CatalogSite | null;
  outcome:
    | "reachable"
    | "login_required"
    | "payment_required"
    | "empty"
    | "needs_address"
    | "failed"
    | "throttled"
    | "retired"
    | "busy";
  toolCount?: number;
  toolsProbed: number;
  error?: string;
}

export class SiteChecker {
  private running = false;

  constructor(
    private readonly store: CatalogStore,
    private readonly syncer: CatalogSyncer | null,
    private readonly defaults: { probeTools?: boolean; allowLoopback?: boolean } = {},
    private readonly logger: Pick<Console, "info" | "warn" | "error"> = console,
  ) {}

  isRunning(): boolean {
    return this.running;
  }

  private async listTools(
    baseUrl: string,
    opts: SiteCheckOptions,
  ): Promise<{ outcome: ListOutcome; protocolVersion: string | null; sessionId?: string | null }> {
    const reqOpts = {
      timeoutMs: LIST_TIMEOUT_MS,
      allowLoopback: opts.allowLoopback ?? this.defaults.allowLoopback,
      fetcher: opts.fetcher,
    };
    const modernRes = await executeMcpRequest(
      baseUrl,
      { jsonrpc: "2.0", id: `check-list-${Date.now()}`, method: "tools/list", params: { _meta: CRAWLER_META } },
      reqOpts,
    );
    const modern = classifyListResponse(modernRes);
    if (modern.kind !== "failed") {
      return { outcome: modern, protocolVersion: MCP_PROTOCOL_VERSION };
    }
    let legacySessionId: string | null = null;
    if (needsLegacySession(modernRes)) {
      legacySessionId = await initializeLegacySession(baseUrl, reqOpts);
    }
    const legacyRes = await executeMcpRequest(
      baseUrl,
      { jsonrpc: "2.0", id: `check-list-legacy-${Date.now()}`, method: "tools/list", params: {} },
      legacySessionId ? { ...reqOpts, sessionId: legacySessionId } : reqOpts,
    );
    const legacy = classifyListResponse(legacyRes);
    if (legacy.kind !== "failed") {
      return { outcome: legacy, protocolVersion: "2025-11-25", sessionId: legacySessionId };
    }
    if (!legacySessionId && needsLegacySession(legacyRes)) {
      legacySessionId = await initializeLegacySession(baseUrl, reqOpts);
      if (legacySessionId) {
        const withSessionRes = await executeMcpRequest(
          baseUrl,
          { jsonrpc: "2.0", id: `check-list-legacy-sess-${Date.now()}`, method: "tools/list", params: {} },
          { ...reqOpts, sessionId: legacySessionId },
        );
        const withSession = classifyListResponse(withSessionRes);
        if (withSession.kind !== "failed") {
          return { outcome: withSession, protocolVersion: "2025-11-25", sessionId: legacySessionId };
        }
      }
    }
    return { outcome: modern, protocolVersion: null };
  }

  private async countListed(
    baseUrl: string,
    method: "resources/list" | "prompts/list",
    opts: SiteCheckOptions,
  ): Promise<number | null> {
    const field = method === "resources/list" ? "resources" : "prompts";
    const reqOpts = {
      timeoutMs: LIST_TIMEOUT_MS,
      allowLoopback: opts.allowLoopback ?? this.defaults.allowLoopback,
      fetcher: opts.fetcher,
    };
    const read = (res: Awaited<ReturnType<typeof executeMcpRequest>>) => {
      const list = (res.data?.result as Record<string, unknown> | undefined)?.[field];
      return res.success && Array.isArray(list) ? list.length : null;
    };
    const modern = await executeMcpRequest(
      baseUrl,
      { jsonrpc: "2.0", id: `check-${field}-${Date.now()}`, method, params: { _meta: CRAWLER_META } },
      reqOpts,
    );
    const n = read(modern);
    if (n !== null || !rejectsModernProtocol(modern)) return n;
    const legacy = await executeMcpRequest(
      baseUrl,
      { jsonrpc: "2.0", id: `check-${field}-legacy-${Date.now()}`, method, params: {} },
      reqOpts,
    );
    return read(legacy);
  }

  private async authFromMetadata(
    baseUrl: string,
    opts: SiteCheckOptions,
  ): Promise<{ level: "none" | "partial"; methods: string[] }> {
    let origin: string;
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      return { level: "none", methods: [] };
    }
    const fetchOpts = {
      fetcher: opts.fetcher,
      allowLoopback: opts.allowLoopback ?? this.defaults.allowLoopback,
    };
    const oauth =
      (await wellKnownExists(origin, "/.well-known/oauth-protected-resource", fetchOpts)) ||
      (await wellKnownExists(origin, "/.well-known/oauth-authorization-server", fetchOpts));
    return oauth ? { level: "partial", methods: ["oauth2.1"] } : { level: "none", methods: [] };
  }

  private async probeToolsForSite(
    site: CatalogSite,
    checkUrl: string,
    tools: Record<string, unknown>[],
    listChanged: boolean,
    opts: SiteCheckOptions,
    now: Date,
    protocolVersion: string | null = null,
    sessionId: string | null = null,
  ): Promise<number> {
    const existing = this.store.getToolChecks(site.name);
    const byTool = new Map(existing.map((r) => [r.toolName, r]));
    const nowMs = now.getTime();
    const pauseMs = opts.pauseBetweenCallsMs ?? DEFAULT_PAUSE_BETWEEN_CALLS_MS;
    const maxTools = opts.toolsPerSite ?? DEFAULT_TOOLS_PER_SITE;

    if (listChanged) {
      const listed = new Set(tools.map((t) => String(t.name ?? "")));
      for (const row of existing) {
        if (!listed.has(row.toolName)) {
          this.store.deleteToolCheck(site.name, row.toolName);
        }
      }
    }

    const due = tools
      .map((t) => ({ t, name: typeof t.name === "string" ? t.name : "", fp: toolFingerprint(t) }))
      .filter(({ name }) => name.length > 0 && name.length <= 128)
      .filter(({ name, fp }) => {
        const row = byTool.get(name);
        if (!row) return true;
        if (row.fingerprint !== fp) return true;
        if (!row.probedAt) return true;
        return nowMs - Date.parse(row.probedAt) >= TOOL_REPROBE_MS;
      })
      .slice(0, maxTools);

    let probed = 0;
    const reqOpts = {
      timeoutMs: CALL_TIMEOUT_MS,
      allowLoopback: opts.allowLoopback ?? this.defaults.allowLoopback,
      fetcher: opts.fetcher,
    };
    let useLegacy = protocolVersion === "2025-11-25";
    let legacySessionId: string | null | undefined = sessionId ?? undefined;

    const callTool = async (toolName: string, args: Record<string, unknown>) => {
      if (useLegacy) {
        let res = await executeMcpRequest(
          checkUrl,
          {
            jsonrpc: "2.0",
            id: `check-call-legacy-${Date.now()}`,
            method: "tools/call",
            params: { name: toolName, arguments: args },
          },
          legacySessionId ? { ...reqOpts, sessionId: legacySessionId } : reqOpts,
        );
        if (needsLegacySession(res) && legacySessionId === undefined) {
          legacySessionId = await initializeLegacySession(checkUrl, reqOpts);
          if (legacySessionId) {
            res = await executeMcpRequest(
              checkUrl,
              {
                jsonrpc: "2.0",
                id: `check-call-legacy-sess-${Date.now()}`,
                method: "tools/call",
                params: { name: toolName, arguments: args },
              },
              { ...reqOpts, sessionId: legacySessionId },
            );
          }
        }
        return res;
      }
      let res = await executeMcpRequest(
        checkUrl,
        {
          jsonrpc: "2.0",
          id: `check-call-${Date.now()}`,
          method: "tools/call",
          params: { name: toolName, arguments: args, _meta: CRAWLER_META },
        },
        reqOpts,
      );
      if (rejectsModernProtocol(res) || needsLegacySession(res)) {
        useLegacy = true;
        if (needsLegacySession(res) && legacySessionId === undefined) {
          legacySessionId = await initializeLegacySession(checkUrl, reqOpts);
        }
        res = await executeMcpRequest(
          checkUrl,
          {
            jsonrpc: "2.0",
            id: `check-call-legacy-${Date.now()}`,
            method: "tools/call",
            params: { name: toolName, arguments: args },
          },
          legacySessionId ? { ...reqOpts, sessionId: legacySessionId } : reqOpts,
        );
      }
      return res;
    };

    for (const { t, name, fp } of due) {
      const schema = t.inputSchema as { required?: unknown } | undefined;
      const hasRequired = Array.isArray(schema?.required) && schema!.required.length > 0;
      let outcome = "skipped_unsafe";
      if (isSafeToProbe(t)) {
        const probeArgs = synthesizeProbeArgs(t.inputSchema, now);
        const sentArgs = Object.keys(probeArgs).length > 0;
        const res = await callTool(name, probeArgs);
        // HTTP 429 means we probed too fast — never record a live tool as broken.
        if (res.status === 429) {
          if (pauseMs > 0) await sleep(pauseMs);
          continue;
        }
        ({ outcome } = classifyProbeResponse(res, hasRequired));
        // A well-formed refusal we cannot read ("product unavailable", "discount
        // code is invalid") may just be the app rejecting made-up values. When
        // arguments were sent, ask once more with none: the basic "required
        // field missing" answer is standard and readable, and shows the server
        // is answering. Keep server_error only when a call really failed, or
        // neither answer could be read (then it stays unclear).
        if (sentArgs && (outcome === "unclear" || outcome === "server_error")) {
          if (pauseMs > 0) await sleep(pauseMs);
          const secondRes = await callTool(name, {});
          if (secondRes.status === 429) {
            if (pauseMs > 0) await sleep(pauseMs);
            continue;
          }
          const second = classifyProbeResponse(secondRes, hasRequired).outcome;
          if (second !== "unclear" && second !== "server_error" && second !== "unreachable") {
            outcome = second;
          } else if (outcome === "server_error" || second === "server_error") {
            outcome = "server_error";
          } else {
            outcome = "unclear";
          }
        }
        probed++;
        if (pauseMs > 0) await sleep(pauseMs);
      }

      this.store.upsertToolCheck({
        siteName: site.name,
        toolName: name,
        fingerprint: fp,
        probeOutcome: outcome,
        probedAt: now.toISOString(),
      });
    }

    return probed;
  }

  private async checkOneSite(
    site: CatalogSite,
    opts: SiteCheckOptions,
    stats?: CheckBatchStats,
  ): Promise<SingleSiteCheckResult> {
    const now = (opts.now ?? (() => new Date()))();
    const nowIso = now.toISOString();
    const nextCheckIso = new Date(now.getTime() + DAY_MS + jitterMs()).toISOString();
    const probeTools = opts.probeTools ?? this.defaults.probeTools ?? true;

    // 1. Template address check
    const checkUrl = checkableAddress(site.baseUrl, site.urlVariables);
    if (!checkUrl) {
      const changed = site.healthStatus !== NEEDS_ADDRESS || site.unusableSince !== null;
      const updated = this.store.patchSite(
        site.name,
        {
          healthStatus: NEEDS_ADDRESS,
          unusableSince: null,
          unusableReason: null,
          lastHealthCheckAt: nowIso,
          nextCheckAt: nextCheckIso,
          touchUpdatedAt: changed,
        },
        nowIso,
      );
      if (stats) stats.needsAddress++;
      return { site: updated, outcome: "needs_address", toolsProbed: 0 };
    }

    // 2. tools/list (one retry on transient failure)
    let { outcome, protocolVersion, sessionId } = await this.listTools(checkUrl, opts);
    if (outcome.kind === "failed") {
      const pause = opts.retryPauseMs ?? DEFAULT_RETRY_PAUSE_MS;
      if (pause > 0) await sleep(pause);
      ({ outcome, protocolVersion, sessionId } = await this.listTools(checkUrl, opts));
    }

    if (outcome.kind === "throttled") {
      const retryIso = new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString();
      const updated = this.store.patchSite(
        site.name,
        { lastHealthCheckAt: nowIso, nextCheckAt: retryIso, touchUpdatedAt: false },
        nowIso,
      );
      return { site: updated, outcome: "throttled", toolsProbed: 0 };
    }

    const recordLifecycle = (
      obs: CheckObservation,
      patch: Parameters<CatalogStore["patchSite"]>[1],
      changed: boolean,
    ): CatalogSite | null => {
      const prevUnusable = site.unusableSince ? new Date(site.unusableSince) : null;
      const life = lifecycleAfterCheck({ unusableSince: prevUnusable }, obs, now);
      if (
        !obs.usable &&
        dueForDeletion({ unusableSince: life.unusableSince, managed: site.managed }, now)
      ) {
        this.store.retireSite(site, obs.reason, nowIso);
        if (stats) stats.retired++;
        return null;
      }
      const lifecycleChanged =
        life.healthStatus !== site.healthStatus ||
        (life.unusableSince === null) !== (site.unusableSince === null) ||
        life.unusableReason !== site.unusableReason;

      return this.store.patchSite(
        site.name,
        {
          ...patch,
          healthStatus: life.healthStatus,
          unusableSince: life.unusableSince ? life.unusableSince.toISOString() : null,
          unusableReason: life.unusableReason,
          ...(obs.usable ? { lastOkCheckAt: nowIso } : {}),
          lastHealthCheckAt: nowIso,
          nextCheckAt: nextCheckIso,
          touchUpdatedAt: changed || lifecycleChanged,
        },
        nowIso,
      );
    };

    // 3. Failed / unreachable
    if (outcome.kind === "failed") {
      if (stats) stats.failed++;
      const updated = recordLifecycle(
        { usable: false, reason: "unreachable" },
        { toolsCrawlStatus: "failed", toolsCrawlError: outcome.error, lastToolsCheckAt: nowIso },
        false,
      );
      return {
        site: updated,
        outcome: updated ? "failed" : "retired",
        toolsProbed: 0,
        error: outcome.error,
      };
    }

    // 4. Login wall on tools/list (reachable + auth required!)
    if (outcome.kind === "login_required") {
      const methods = new Set<string>();
      const fromChallenge = outcome.challenge ? methodFromChallenge(outcome.challenge) : null;
      if (fromChallenge) methods.add(fromChallenge);
      const metaAuth = await this.authFromMetadata(checkUrl, opts);
      for (const m of metaAuth.methods) methods.add(m);
      const methodsStr = methods.size > 0 ? [...methods].join(",") : null;

      let oauthClients = site.oauthClients;
      let oauthCheckedAt = site.oauthClientsCheckedAt;
      const ocStep = oauthClientsStep({
        methods: methodsStr,
        stored: site.oauthClients,
        checkedAt: site.oauthClientsCheckedAt ? new Date(site.oauthClientsCheckedAt) : null,
        now,
      });
      if (ocStep === "read") {
        const types = await discoverClientTypes(checkUrl, {
          fetcher: opts.fetcher,
          allowLoopback: opts.allowLoopback ?? this.defaults.allowLoopback,
        });
        if (types !== null) {
          oauthClients = storeClientTypes(types);
          oauthCheckedAt = nowIso;
        }
      } else if (ocStep === "clear") {
        oauthClients = null;
        oauthCheckedAt = null;
      }

      const changed =
        site.authDetectedLevel !== "required" ||
        site.authDetectedMethods !== methodsStr ||
        oauthClients !== site.oauthClients;
      if (stats) stats.reachable++;
      const updated = recordLifecycle(
        { usable: true },
        {
          authDetectedLevel: "required",
          authDetectedMethods: methodsStr,
          authCheckedAt: nowIso,
          oauthClients,
          oauthClientsCheckedAt: oauthCheckedAt,
          toolsCrawlStatus: "auth_required",
          toolsCrawlError: null,
          lastToolsCheckAt: nowIso,
          ...(protocolVersion ? { protocolVersion } : {}),
        },
        changed,
      );
      return { site: updated, outcome: "login_required", toolsProbed: 0 };
    }

    // 4b. Payment wall on tools/list (reachable + paid, NOT unhealthy!)
    if (outcome.kind === "payment_required") {
      if (stats) stats.reachable++;
      const updated = recordLifecycle(
        { usable: true },
        {
          toolsCrawlStatus: "payment_required",
          toolsCrawlError: null,
          lastToolsCheckAt: nowIso,
          ...(protocolVersion ? { protocolVersion } : {}),
        },
        site.toolsCrawlStatus !== "payment_required" || site.healthStatus !== "healthy",
      );
      return { site: updated, outcome: "payment_required", toolsProbed: 0 };
    }

    // 5. Listed tools successfully!
    const tools = outcome.tools;
    const fp = toolListFingerprint(tools);
    const listChanged = fp !== site.toolsFingerprint;

    // Check auth metadata periodically (or when empty list might actually mean login)
    const needMetaCheck =
      tools.length === 0 ||
      !site.authCheckedAt ||
      now.getTime() - Date.parse(site.authCheckedAt) >= AUTH_METADATA_RECHECK_MS;

    let authDetectedLevel = site.authDetectedLevel;
    let authDetectedMethods = site.authDetectedMethods;
    let authCheckedAt = site.authCheckedAt;
    if (needMetaCheck) {
      const meta = await this.authFromMetadata(checkUrl, opts);
      authDetectedLevel = meta.level;
      authDetectedMethods = meta.methods.length > 0 ? meta.methods.join(",") : null;
      authCheckedAt = nowIso;
    } else if (authDetectedLevel === "required") {
      // Previously hit a wall, now open!
      authDetectedLevel = "none";
      authCheckedAt = nowIso;
    }

    // OAuth client registration metadata
    let oauthClients = site.oauthClients;
    let oauthCheckedAt = site.oauthClientsCheckedAt;
    const ocStep = oauthClientsStep({
      methods: authDetectedMethods,
      stored: site.oauthClients,
      checkedAt: site.oauthClientsCheckedAt ? new Date(site.oauthClientsCheckedAt) : null,
      now,
    });
    if (ocStep === "read") {
      const types = await discoverClientTypes(checkUrl, {
        fetcher: opts.fetcher,
        allowLoopback: opts.allowLoopback ?? this.defaults.allowLoopback,
      });
      if (types !== null) {
        oauthClients = storeClientTypes(types);
        oauthCheckedAt = nowIso;
      }
    } else if (ocStep === "clear") {
      oauthClients = null;
      oauthCheckedAt = null;
    }

    // Empty tool list: check resources/prompts and login signals before marking "empty"
    let resourcesCount = site.resourcesCount;
    let promptsCount = site.promptsCount;
    let isEmptyUnusable = false;
    if (tools.length === 0) {
      const [resCount, promptCount] = await Promise.all([
        this.countListed(checkUrl, "resources/list", opts),
        this.countListed(checkUrl, "prompts/list", opts),
      ]);
      resourcesCount = resCount;
      promptsCount = promptCount;
      const hasContent = (resCount ?? 0) > 0 || (promptCount ?? 0) > 0;
      const loginGated = emptyListMeansLogin({
        authLevel: site.authLevel,
        oauthMetadata: authDetectedLevel === "partial",
      });
      if (!hasContent && !loginGated) {
        isEmptyUnusable = true;
      }
    }

    let toolsProbed = 0;
    if (probeTools && tools.length > 0) {
      toolsProbed = await this.probeToolsForSite(
        site,
        checkUrl,
        tools,
        listChanged,
        opts,
        now,
        protocolVersion,
        sessionId ?? null,
      );
      if (stats) stats.toolsProbed += toolsProbed;
    }

    const capabilities = { tools, fetched_at: nowIso };
    const changed =
      listChanged ||
      toolsProbed > 0 ||
      authDetectedLevel !== site.authDetectedLevel ||
      authDetectedMethods !== site.authDetectedMethods ||
      oauthClients !== site.oauthClients ||
      resourcesCount !== site.resourcesCount ||
      promptsCount !== site.promptsCount ||
      (protocolVersion !== null && protocolVersion !== site.protocolVersion);

    if (listChanged && stats) stats.toolListsChanged++;

    if (isEmptyUnusable) {
      if (stats) stats.empty++;
      const updated = recordLifecycle(
        { usable: false, reason: "empty" },
        {
          authDetectedLevel,
          authDetectedMethods,
          authCheckedAt,
          oauthClients,
          oauthClientsCheckedAt: oauthCheckedAt,
          capabilities,
          capabilitiesFetchedAt: listChanged || !site.capabilitiesFetchedAt ? nowIso : site.capabilitiesFetchedAt,
          toolsFingerprint: fp,
          resourcesCount,
          promptsCount,
          toolsCrawlStatus: "ok",
          toolsCrawlError: null,
          lastToolsCheckAt: nowIso,
          ...(protocolVersion ? { protocolVersion } : {}),
        },
        changed,
      );
      return {
        site: updated,
        outcome: updated ? "empty" : "retired",
        toolCount: 0,
        toolsProbed,
      };
    }

    if (stats) stats.reachable++;
    const updated = recordLifecycle(
      { usable: true },
      {
        authDetectedLevel,
        authDetectedMethods,
        authCheckedAt,
        oauthClients,
        oauthClientsCheckedAt: oauthCheckedAt,
        capabilities,
        capabilitiesFetchedAt: listChanged || !site.capabilitiesFetchedAt ? nowIso : site.capabilitiesFetchedAt,
        toolsFingerprint: fp,
        resourcesCount,
        promptsCount,
        toolsCrawlStatus: "ok",
        toolsCrawlError: null,
        lastToolsCheckAt: nowIso,
        ...(protocolVersion ? { protocolVersion } : {}),
      },
      changed,
    );
    return { site: updated, outcome: "reachable", toolCount: tools.length, toolsProbed };
  }

  /** Run a batch of due site checks. Returns null if already running. */
  async runDueChecks(opts: SiteCheckOptions = {}): Promise<CheckBatchStats | null> {
    if (this.running) return null;
    this.running = true;
    const now = (opts.now ?? (() => new Date()))();
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
    const concurrency = Math.max(1, Math.min(opts.concurrency ?? DEFAULT_CONCURRENCY, 16));

    const stats: CheckBatchStats = {
      checked: 0,
      reachable: 0,
      failed: 0,
      toolListsChanged: 0,
      toolsProbed: 0,
      empty: 0,
      needsAddress: 0,
      retired: 0,
    };

    try {
      const due = this.store.getDueSitesForCheck(limit, now.toISOString());
      if (due.length === 0) return stats;

      let idx = 0;
      await Promise.all(
        Array.from({ length: Math.min(concurrency, due.length) }, async () => {
          while (idx < due.length) {
            const site = due[idx++];
            try {
              await this.checkOneSite(site, opts, stats);
              stats.checked++;
            } catch (err) {
              this.logger.warn(`[site-checker] Check failed for "${site.name}":`, err);
            }
          }
        }),
      );

      if (opts.syncAfter !== false && this.syncer) {
        const syncRes = await this.syncer.sync({ now });
        stats.sync = { upserted: syncRes.upserted, removed: syncRes.removed };
      }

      return stats;
    } finally {
      this.running = false;
    }
  }

  /** Immediately check one site by name and sync it into the search index. */
  async checkSiteByName(
    name: string,
    opts: SiteCheckOptions = {},
  ): Promise<SingleSiteCheckResult | null> {
    const site = this.store.getSite(name);
    if (!site) return null;
    if (this.running) {
      return { site, outcome: "busy", toolsProbed: 0 };
    }
    this.running = true;
    try {
      const res = await this.checkOneSite(site, opts);
      if (opts.syncAfter !== false && this.syncer) {
        await this.syncer.syncOne(name, (opts.now ?? (() => new Date()))());
      }
      return res;
    } finally {
      this.running = false;
    }
  }
}
