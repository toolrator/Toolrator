// ---------------------------------------------------------------------------
// toolhub — HTTP Server
// ---------------------------------------------------------------------------
// Hono-based HTTP API that exposes public search endpoints and admin
// ingestion endpoints. This is the entry point for the package.
// ---------------------------------------------------------------------------

import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { serve } from "@hono/node-server";
import { timingSafeEqual, createHash } from "node:crypto";

import { loadConfig, type SearchEngineConfig } from "./config.js";
import { formatHardwareSummary } from "./hardware.js";
import { IndexMaintenance } from "./maintenance.js";
import { searchesRunning } from "./search-first.js";
import { SearchService, SearchBusyError } from "./search-service.js";
import { explainServer } from "./explain.js";
import { MemorySearchAdapter } from "./adapters/memory.js";
import { MeiliSearchAdapter } from "./adapters/meilisearch.js";
import { embeddingDimensions } from "./embedder.js";
import { ToolLabeler } from "./labeling/index.js";
import type { LabelStore, SearchAdapter, SearchOptions } from "./adapters/types.js";
import { dailyLabelPlanFromEnv, scheduleDailyLabels } from "./label-schedule.js";
import { computeSiteToolStats } from "./catalog/tool-stats.js";
import { createToolhubRuntime, type ToolhubRuntime } from "./runtime.js";
import { SITE_NAME_REGEXP } from "./crawl/registry-rules.js";
import { normalizeDomain } from "./discovery/domain.js";
import {
  INSTALL_ID,
  MAX_EVENTS_PER_BATCH,
  UsageLimiter,
  hashInstall,
  resolveUsageHashSecret,
  serializeUsageEvidence,
  validateEvent,
} from "./usage.js";

// ---------------------------------------------------------------------------
// Adapter factory
// ---------------------------------------------------------------------------

async function createAdapter(config: SearchEngineConfig): Promise<SearchAdapter & LabelStore> {
  if (config.searchBackend === "meilisearch") {
    const adapter = new MeiliSearchAdapter({
      url: config.meiliUrl,
      searchKey: config.meiliSearchKey,
      adminKey: config.meiliAdminKey,
      indexName: config.meiliIndexName,
      // Keep MeiliSearch vector settings in sync with the selected
      // embedding provider (e.g. 1024 dims for bge-m3 / qwen3).
      dimensions: embeddingDimensions(),
      toolIndexEnabled: config.toolIndexEnabled,
      toolIndexName: config.toolIndexName,
      binaryQuantized: config.binaryQuantized,
    });
    await adapter.initialize();
    return adapter;
  }

  // Default: in-memory adapter for development
  console.log("[search] Using in-memory search adapter (dev mode)");
  return new MemorySearchAdapter({ toolIndexEnabled: config.toolIndexEnabled });
}

// ---------------------------------------------------------------------------
// Auth middleware for admin endpoints
// ---------------------------------------------------------------------------

function isAuthorizedAdmin(c: Context, config: SearchEngineConfig): boolean {
  const authHeader = c.req.header("Authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  // Constant-time compare on equal-length hashes so timing does not leak token bytes or length.
  const provided = createHash("sha256").update(token).digest();
  const expected = createHash("sha256").update(config.adminToken).digest();
  return token.length > 0 && timingSafeEqual(provided, expected);
}

function adminAuth(config: SearchEngineConfig) {
  return async (c: Context, next: () => Promise<void>): Promise<Response | void> => {
    if (!isAuthorizedAdmin(c, config)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  };
}

// ---------------------------------------------------------------------------
// App factory
// ---------------------------------------------------------------------------

export function createApp(
  service: SearchService,
  config: SearchEngineConfig,
  maintenance?: IndexMaintenance | null,
  onMutationStateChange?: (active: boolean) => void,
  runtime?: ToolhubRuntime | null,
): Hono {
  const app = new Hono();
  const usageLimiter = new UsageLimiter();
  const usageHashSecret = resolveUsageHashSecret(config.adminToken);
  let lastUsageCleanup = 0;
  if (runtime) {
    service.setUsageProvider((names) => runtime.store.getUsageEvidence(names));
  }
  app.use("/search", bodyLimit({ maxSize: 64 * 1024 }));
  app.use("/usage/outcomes", bodyLimit({ maxSize: 64 * 1024 }));
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    if (error instanceof RangeError) return c.json({ error: "invalid_search", message: error.message }, 400);
    if (error instanceof SearchBusyError) {
      c.header("Retry-After", "2");
      return c.json({ error: "search_busy" }, 503);
    }
    console.error("[search] Request failed", error);
    return c.json({ error: "search_failed" }, 500);
  });

  // CORS: public routes only. The admin endpoints are bearer-token protected;
  // reflecting credentials cross-origin widens the blast radius of a leaked
  // token for no legitimate browser use case.
  const publicCors = cors();
  app.use("*", async (c, next) => {
    if (c.req.path.startsWith("/admin")) return next();
    return publicCors(c, next);
  });
  if (config.logLevel === "debug" || config.logLevel === "info") {
    app.use("*", logger());
  }

  // Request timing header
  app.use("*", async (c, next) => {
    const t0 = performance.now();
    await next();
    const duration = performance.now() - t0;
    c.res.headers.append("Server-Timing", `search;dur=${duration.toFixed(3)}`);
  });

  // ── Public Endpoints ─────────────────────────────────────────────

  /**
   * GET /health/live
   * Liveness probe — answers without touching the search backend, so a
   * busy-but-healthy server (heavy indexing, full MeiliSearch write queue)
   * never looks dead: /health waits on backend stats and can take seconds
   * under load, which made watchdogs restart a healthy service mid-rebuild
   * (prod, 2026-10-16). A truly wedged event loop fails this route too, so
   * watchdogs keep their real signal. Container healthchecks and external
   * watchdogs use this route; /health keeps the full report for monitoring.
   */
  // Which code is live: optional BUILD_COMMIT / BUILD_DATE, set when the image is built.
  const build = { commit: process.env.BUILD_COMMIT || "unknown", built_at: process.env.BUILD_DATE || "unknown" };
  app.get("/health/live", (c) => c.json({ status: "ok", service: "toolhub", ...build }));

  /**
   * GET /health
   * Health check — includes backend connectivity and document count.
   */
  app.get("/health", async (c) => {
    const health = await service.health();
    const status = health.status === "ok" ? 200 : 503;
    return c.json(
      {
        ...health,
        ...(maintenance ? { maintenance: maintenance.getStatus(config.maintenanceEnabled) } : {}),
        ...(runtime
          ? {
              catalog: runtime.store.getStats(),
              crawl: runtime.scheduler.getStatus(),
            }
          : {}),
        ...build,
      },
      status,
    );
  });

  /**
   * GET /search?q=...&tags=...&provider=...&limit=...&offset=...
   *   &exclude_paid=1&no_login=1&exclude_unhealthy=1
   *   &cost=free,partly_paid&login=none,oauth&auth=open&view=summary
   * Full-text search with optional filters and pagination. Every tool carries
   * its publisher-stated `cost` (free | paid | unknown); servers carry a
   * `cost` roll-up; identical tool sets listed twice are merged.
   */
  app.get("/search", async (c) => {
    const url = new URL(c.req.url);
    const query = url.searchParams.get("q") ?? url.searchParams.get("query") ?? "";
    const options = parseSearchParams(url.searchParams);

    const result = await service.search(query, options);
    return c.json(result);
  });

  /**
   * GET /suggest?q=...
   * Suggest endpoint. Always uses fast lexical-only search and is heavily cached.
   */
  app.get("/suggest", async (c) => {
    const url = new URL(c.req.url);
    const query = url.searchParams.get("q") ?? "";
    const options = parseSearchParams(url.searchParams);
    
    // Force lexical only for suggestions
    options.lexicalOnly = true;
    
    // Set a lower default limit for quick autocomplete list
    if (options.limit === undefined) {
      options.limit = 5;
    }

    const result = await service.search(query, options);
    return c.json(result);
  });

  /**
   * POST /search
   * Same as GET /search but accepts a JSON body for complex queries.
   */
  app.post("/search", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "search body must be an object" }, 400);
    }
    const record = body as Record<string, unknown>;
    const query = typeof record.query === "string" ? record.query : (typeof record.q === "string" ? record.q : "");
    const options: SearchOptions = {
      limit: typeof record.limit === "number" ? record.limit : undefined,
      offset: typeof record.offset === "number" ? record.offset : undefined,
      tags: Array.isArray(record.tags) ? record.tags.filter((t: unknown) => typeof t === "string") : undefined,
      provider: typeof record.provider === "string" ? record.provider : undefined,
      maxTools: typeof record.maxTools === "number" ? record.maxTools : undefined,
      excludePaid: flag(record.exclude_paid ?? record.excludePaid),
      noLogin: flag(record.no_login ?? record.noLogin),
      excludeUnhealthy: flag(record.exclude_unhealthy ?? record.excludeUnhealthy),
      cost: listBody(record.cost) as SearchOptions["cost"],
      login: listBody(record.login) as SearchOptions["login"],
      auth: listBody(record.auth),
      view: record.view === "summary" ? "summary" : undefined,
      includeFacets: flag(record.include_facets ?? record.includeFacets),
    };

    const result = await service.search(query, options);
    return c.json(result);
  });

  /**
   * GET /mcp/<name>
   * Get a single MCP server by name. Registry names contain slashes
   * ("toolrator-registry/io.github.x/y"), so the rest of the path is the
   * name; an encoded "%2F" works too.
   */
  app.get("/mcp/*", async (c) => {
    let name: string;
    try {
      name = decodeURIComponent(c.req.path.slice("/mcp/".length));
    } catch {
      return c.json({ error: "mcp server not found" }, 404);
    }
    const doc = await service.getByName(name);
    if (!doc) {
      return c.json({ error: "mcp server not found" }, 404);
    }
    return c.json({ mcp_server: doc });
  });

  /**
   * GET /explain/<name>
   * What this index knows about one server, as findings (explain.ts): fact,
   * source and date, effect on agents, where to fix it. Same slash rule as /mcp/*.
   */
  app.get("/explain/*", async (c) => {
    let name: string;
    try {
      name = decodeURIComponent(c.req.path.slice("/explain/".length));
    } catch {
      return c.json({ error: "mcp server not found" }, 404);
    }
    const doc = await service.getByName(name);
    if (!doc) {
      return c.json({ error: "mcp server not found" }, 404);
    }
    return c.json({ explanation: explainServer(doc) });
  });

  /**
   * GET /facets
   * Get available filter facets (tags, providers with counts).
   */
  app.get("/facets", async (c) => {
    const facets = await service.getFacets();
    return c.json({ facets });
  });

  /**
   * GET /discover/stats
   * Aggregate counts for `.well-known` domain discoveries stored by Toolhub.
   */
  app.get("/discover/stats", (c) => {
    if (!runtime || !config.discoveryEnabled) {
      return c.json({ error: "discovery_disabled" }, 503);
    }
    return c.json(runtime.resolver.getStats());
  });

  /**
   * POST /usage/outcomes
   * Opt-in agent call-outcome reporting from toolconnector (or proxied by a
   * frontend such as toolrator.org with Authorization: Bearer <adminToken> and
   * X-Toolrator-Client-Ip). Always responds 204 so probes learn nothing.
   */
  app.post("/usage/outcomes", async (c) => {
    const done = () => c.body(null, 204);
    if (!runtime) return done();
    try {
      const trustedProxy = isAuthorizedAdmin(c, config);
      const proxiedIp = trustedProxy ? c.req.header("x-toolrator-client-ip")?.trim() : undefined;
      const ip = proxiedIp || c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim() || "unknown";
      if (!usageLimiter.allowBatch(ip)) return done();

      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      const install = typeof body?.install === "string" ? body.install : "";
      const rawEvents = Array.isArray(body?.events) ? body.events : [];
      if (!INSTALL_ID.test(install) || rawEvents.length === 0 || rawEvents.length > MAX_EVENTS_PER_BATCH) return done();

      const installHash = hashInstall(install, usageHashSecret);
      if (!usageLimiter.allowInstall(ip, installHash)) return done();

      const events = rawEvents.map(validateEvent).filter((e): e is NonNullable<typeof e> => e !== null);
      if (events.length === 0) return done();

      const names = runtime.store.lookupActiveNamesByBaseUrls([...new Set(events.map((e) => e.target))]);
      const known = events
        .map((e) => ({ ...e, mcpName: names.get(e.target.toLowerCase()) }))
        .filter((e): e is typeof e & { mcpName: string } => typeof e.mcpName === "string");
      if (known.length > 0) {
        runtime.store.recordUsageOutcomes(installHash, known);
      }

      const toRecheck = new Set<string>();
      for (const e of known) {
        if ((e.outcome === "payment_required" || e.outcome === "auth_required") && usageLimiter.allowWallRecheck(e.mcpName)) {
          toRecheck.add(e.mcpName);
        }
      }
      for (const name of toRecheck) {
        void runtime.siteChecker.checkSiteByName(name, { syncAfter: true }).catch(() => {});
      }

      const now = Date.now();
      if (now - lastUsageCleanup > 60 * 60 * 1000) {
        lastUsageCleanup = now;
        try { runtime.store.deleteExpiredUsageOutcomes(); } catch { /* best effort */ }
      }
    } catch {
      // Never leak internals or fail the 204 response.
    }
    return done();
  });

  /**
   * GET /discover?domain=example.com  or  GET /discover/example.com
   * Live `.well-known` discovery for a domain (AI Catalog, Server Card, UCP).
   */
  const handleDiscover = async (c: Context, rawDomain: string) => {
    if (!runtime || !config.discoveryEnabled) {
      return c.json({ error: "discovery_disabled" }, 503);
    }
    const domain = rawDomain.trim();
    if (!domain) {
      return c.json({ error: "missing_domain", message: "Provide a domain name." }, 400);
    }
    if (!normalizeDomain(domain)) {
      return c.json(
        { error: "invalid_domain", message: "Provide a public domain name, e.g. example.com." },
        400,
      );
    }
    let outcome;
    try {
      outcome = await runtime.resolver.resolve(domain);
    } catch (err) {
      console.warn("[discover] live discovery failed:", err instanceof Error ? err.message : err);
      return c.json(
        { error: "discovery_failed", message: "Live domain discovery failed; try again later." },
        502,
      );
    }
    if (outcome.invalid) {
      return c.json(
        { error: "invalid_domain", message: "Provide a public domain name, e.g. example.com." },
        400,
      );
    }
    if (outcome.busy) {
      c.header("Retry-After", "15");
      return c.json(
        {
          error: "discovery_busy",
          message: "Live domain discovery rate limit reached; try again shortly.",
          ...outcome.result,
        },
        429,
      );
    }
    return c.json({
      ...outcome.result,
      cached: outcome.cached,
      ageSec: outcome.ageSec,
      stale: outcome.stale,
    });
  };

  app.get("/discover", (c) => handleDiscover(c, c.req.query("domain") ?? ""));
  app.get("/discover/:domain", (c) => handleDiscover(c, c.req.param("domain")));

  // ── Admin Endpoints (protected) ──────────────────────────────────

  const admin = new Hono();
  admin.use("*", adminAuth(config));
  let mutationActive = false;
  /** Set by a request that answered before its work was done; never rejects. */
  let unfinished: Promise<void> | null = null;
  admin.use("*", async (c, next) => {
    if (c.req.method === "GET") return next();
    // A timed-out caller does not stop ONNX/Meili work. Reject another writer
    // until the actual operation settles instead of building an unbounded queue.
    if (mutationActive) {
      c.header("Retry-After", "5");
      return c.json({ error: "index_busy" }, 503);
    }
    mutationActive = true;
    onMutationStateChange?.(true);
    try {
      await next();
    } finally {
      const rest = unfinished;
      unfinished = null;
      if (rest) void rest.then(() => { mutationActive = false; onMutationStateChange?.(false); });
      else { mutationActive = false; onMutationStateChange?.(false); }
    }
  });

  /**
   * POST /admin/index
   * Index one or more MCP server documents (upsert; rebuilds the tools of
   * the upserted servers in the tool index).
   * Body: { documents: [...] } or a single document object.
   */
  admin.post("/index", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }

    const docs = extractDocuments(body);
    if (docs.length === 0) {
      return c.json({ error: "no documents provided" }, 400);
    }

    // A batch that fails half-way may already have written: drop cached
    // results either way.
    let result: Awaited<ReturnType<typeof service.indexer.indexBatch>>;
    try {
      result = await service.indexer.indexBatch(docs, true);
    } finally {
      service.clearCache();
    }
    return c.json({
      success: true,
      ...result,
    });
  });

  /**
   * GET /admin/index
   * Minimal metadata of all indexed documents (servers + tools). Lets an
   * external orchestrator cheaply diff its own database against the index.
   *
   * `?tools=0` (or `includeTools=false`) omits the tool-doc listing for
   * callers that only diff server stamps — the tool index holds 200k+ docs at
   * registry scale and listing them on every sync round starves the loop.
   */
  admin.get("/index", async (c) => {
    try {
      const toolsParam = (c.req.query("tools") ?? c.req.query("includeTools") ?? "").toLowerCase();
      const includeTools = toolsParam !== "0" && toolsParam !== "false";
      const list = await service.getIndexList({ includeTools });
      return c.json({
        servers: list.servers,
        tools: list.tools,
        generated_at: new Date().toISOString(),
      });
    } catch (err) {
      console.error("[admin/index] Failed to list documents:", err);
      return c.json({ error: "index_list_failed" }, 500);
    }
  });

  /**
   * POST /admin/sync
   * Incremental sync: upsert changed servers and delete removed ones.
   * Body: { upsert: [documents...], delete: [mcp_name...], more?: boolean }
   *
   * A push split over several requests sends `more: true` in all but the
   * last one: servers whose vectors change are then held back (counted in
   * the answer's `pending`) and written together by the first request
   * without it, which may carry no documents (`more: false`).
   *
   * With `more: false`, work that takes longer than TOOLHUB_SYNC_ANSWER_MS
   * goes on after a 202 answer with `unfinished: true`; writes sent meanwhile
   * get 503 index_busy. The caller need not ask again: a document that did
   * not land keeps its old updated_at, so the next diff finds it.
   */
  admin.post("/sync", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }

    const record = (body ?? {}) as Record<string, unknown>;
    const upsert = Array.isArray(record.upsert) ? record.upsert : [];
    const deleteNames = Array.isArray(record.delete)
      ? record.delete.filter((n: unknown): n is string => typeof n === "string" && n.trim() !== "")
      : [];

    const more = record.more === true;
    if (upsert.length === 0 && deleteNames.length === 0 && record.more !== false) {
      return c.json({ error: "nothing to sync (provide upsert and/or delete)" }, 400);
    }

    const work = (async () => {
      try {
        const result = await service.indexer.indexBatch(upsert, true, { more });
        const deleted: string[] = [];
        for (const name of deleteNames) {
          try {
            await service.indexer.remove(name.trim());
            deleted.push(name.trim());
          } catch (err) {
            console.warn(`[admin/sync] Failed to delete "${name}":`, err);
          }
        }
        return { success: true, ...result, deleted };
      } finally {
        service.clearCache(); // also after a failure: partial writes are possible
      }
    })();
    if (record.more !== false) return c.json(await work);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), config.syncAnswerMs); });
    const answer = await Promise.race([work, late]).finally(() => clearTimeout(timer));
    if (answer) return c.json(answer);
    unfinished = work.then(
      (result) => console.log(`[admin/sync] Finished after the answer: ${result.indexed} indexed, ${result.deleted.length} deleted`),
      (err) => console.error("[admin/sync] Failed after the answer; the next sync sends these documents again:", err),
    );
    return c.json({ success: true, unfinished: true, indexed: 0, skipped: 0 }, 202);
  });

  /**
   * DELETE /admin/index/:name
   * Remove a document from the index by mcp_name.
   */
  admin.delete("/index/*", async (c) => {
    // Registry names contain slashes: the rest of the path is the name.
    let name: string;
    try {
      name = decodeURIComponent(c.req.path.replace(/^.*?\/index\//, ""));
    } catch {
      return c.json({ error: "invalid name" }, 400);
    }
    try {
      await service.indexer.remove(name);
      service.clearCache();
      return c.json({ success: true, removed: name });
    } catch (err) {
      return c.json({ error: String(err) }, 400);
    }
  });

  /**
   * POST /admin/reindex
   * Full reindex from a provided payload (builds replacement indexes, swaps
   * them into place, and records the embedding fingerprint as active).
   * Body: { documents: [...] }
   */
  admin.post("/reindex", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }

    const docs = extractDocuments(body);
    if (docs.length === 0) {
      return c.json({ error: "no documents provided" }, 400);
    }

    const result = await service.indexer.reindex(docs);
    service.clearCache();
    await service.recordEmbeddingFingerprint();
    return c.json({
      success: true,
      ...result,
    });
  });

  /**
   * POST /admin/embedding-fingerprint
   * Record the current embedding config as the one the indexes were built
   * with, WITHOUT re-indexing anything.
   *
   * Batched rebuilds (an external orchestrator pushing docs through
   * /admin/sync in chunks) must be able to declare completion once they have
   * verified every document is current — otherwise needsReindex stays true
   * forever and every cron tick re-triggers a full rebuild that can never
   * finish (registry-scale prod, 2026-10-16). Only call after verification:
   * the fingerprint is the "vectors are current" claim.
   */
  admin.post("/embedding-fingerprint", async (c) => {
    try {
      await service.recordEmbeddingFingerprint();
      return c.json({ success: true });
    } catch (err) {
      console.error("[admin/embedding-fingerprint] Failed to record fingerprint:", err);
      return c.json({ error: "fingerprint_record_failed" }, 500);
    }
  });

  /**
   * GET /admin/dump
   * Export all indexed server documents. Used by the hourly cron to generate
   * the search index dump ZIP. Returns all documents without pagination.
   */
  admin.get("/dump", async (c) => {
    try {
      const servers = await service.indexer.adapter.getAllDocuments();
      return c.json({
        servers,
        generated_at: new Date().toISOString(),
        count: servers.length,
      });
    } catch (err) {
      console.error("[admin/dump] Failed to export documents:", err);
      return c.json({ error: "dump_failed" }, 500);
    }
  });

  /**
   * GET /admin/tools
   * Export all indexed tool documents (dump v2: tools.json source).
   */
  admin.get("/tools", async (c) => {
    try {
      if (!service.indexer.adapter.toolIndexEnabled) {
        return c.json({ error: "tool_index_disabled" }, 400);
      }
      const tools = await service.indexer.adapter.getAllToolDocuments();
      return c.json({
        tools,
        generated_at: new Date().toISOString(),
        count: tools.length,
      });
    } catch (err) {
      console.error("[admin/tools] Failed to export tool documents:", err);
      return c.json({ error: "tools_export_failed" }, 500);
    }
  });

  /**
   * POST /admin/maintenance
   * Run index maintenance on demand (clean stale staging indexes, prune old
   * finished tasks, and compact fragmented indexes — pass `{ compact: true }`
   * to force compaction regardless of waste thresholds).
   */
  admin.post("/maintenance", async (c) => {
    if (!maintenance) {
      return c.json({ error: "maintenance_not_configured" }, 400);
    }
    let forceCompact = false;
    try {
      const body = (await c.req.json()) as { compact?: unknown };
      forceCompact = body?.compact === true;
    } catch {
      // Empty body is fine — run with configured waste thresholds.
    }
    const report = await maintenance.runOnce({ forceCompact, ignoreBusy: true });
    return c.json({ success: report.errors.length === 0, ...report });
  });

  // ── Self-Contained Catalog & Crawler Admin Endpoints ─────────────

  const requireRuntime = (c: Context): ToolhubRuntime | Response => {
    if (!runtime) {
      return c.json({ error: "catalog_not_configured" }, 400);
    }
    return runtime;
  };

  /**
   * GET /admin/sites
   * List sites in Toolhub's embedded catalog store (paginated, filterable).
   */
  admin.get("/sites", (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    const limitRaw = Number(c.req.query("limit") ?? 50);
    const offsetRaw = Number(c.req.query("offset") ?? 0);
    const list = rt.store.listSites({
      source: c.req.query("source") || undefined,
      status: c.req.query("status") || undefined,
      healthStatus: c.req.query("health_status") || undefined,
      q: c.req.query("q") || undefined,
      limit: Number.isFinite(limitRaw) ? limitRaw : 50,
      offset: Number.isFinite(offsetRaw) ? offsetRaw : 0,
    });
    return c.json(list);
  });

  /**
   * POST /admin/sites
   * Submit or update a site in Toolhub's catalog (e.g. from toolrator.org or toolpanel).
   * Optionally probes the endpoint immediately (`probe: true`) and syncs to search.
   */
  admin.post("/sites", async (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const name = String(body.name ?? body.mcp_name ?? "").trim().toLowerCase();
    const baseUrl = String(body.base_url ?? body.baseUrl ?? "").trim();
    const displayName = String(body.display_name ?? body.displayName ?? name).trim();
    if (!name || !SITE_NAME_REGEXP.test(name)) {
      return c.json({ error: "invalid_name", message: "Site name must match [a-z0-9][a-z0-9._/-]{0,127}." }, 400);
    }
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      return c.json({ error: "invalid_base_url", message: "Provide an http(s) base_url." }, 400);
    }

    const existingSite = rt.store.getSite(name);
    const tags = Array.isArray(body.tags)
      ? body.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
      : undefined;
    const sourceRaw = typeof body.source === "string" ? body.source : "manual";
    const source = (["registry", "manual", "discovery", "external"].includes(sourceRaw)
      ? sourceRaw
      : "manual") as "registry" | "manual" | "discovery" | "external";
    const statusRaw = typeof body.status === "string" ? body.status : "active";
    const status = (["active", "inactive", "draft"].includes(statusRaw)
      ? statusRaw
      : "active") as "active" | "inactive" | "draft";

    let site = rt.store.upsertSite({
      name,
      displayName: displayName || name,
      description: typeof body.description === "string" ? body.description : body.description === null ? null : undefined,
      baseUrl: baseUrl.replace(/\/+$/, "") || baseUrl,
      homepageUrl: typeof (body.homepage_url ?? body.homepageUrl) === "string"
        ? String(body.homepage_url ?? body.homepageUrl)
        : undefined,
      docsUrl: typeof (body.docs_url ?? body.docsUrl) === "string"
        ? String(body.docs_url ?? body.docsUrl)
        : undefined,
      provider: typeof body.provider === "string" ? body.provider : undefined,
      tags,
      status,
      source,
      managed:
        typeof body.managed === "boolean"
          ? body.managed
          : existingSite
            ? existingSite.managed
            : source === "manual",
      verified: typeof body.verified === "boolean" ? body.verified : undefined,
      popularity: typeof body.popularity === "number" && Number.isFinite(body.popularity)
        ? Math.max(0, Math.trunc(body.popularity))
        : undefined,
      authLevel: typeof (body.auth_level ?? body.authLevel) === "string"
        ? String(body.auth_level ?? body.authLevel)
        : (body.auth_level === null || body.authLevel === null ? null : undefined),
      urlVariables: Array.isArray(body.url_variables ?? body.urlVariables)
        ? ((body.url_variables ?? body.urlVariables) as import("./adapters/types.js").UrlVariable[])
        : undefined,
      protocolVersion: typeof (body.protocol_version ?? body.protocolVersion) === "string"
        ? String(body.protocol_version ?? body.protocolVersion)
        : undefined,
      capabilities: body.capabilities && typeof body.capabilities === "object" && !Array.isArray(body.capabilities)
        ? (body.capabilities as Record<string, unknown>)
        : undefined,
    });

    let probeResult: Awaited<ReturnType<typeof rt.siteChecker.checkSiteByName>> | undefined;
    if (body.probe === true) {
      probeResult = await rt.siteChecker.checkSiteByName(name, { syncAfter: false });
      if (probeResult?.site) site = probeResult.site;
    }

    let synced: { indexed: boolean; removed: boolean } | undefined;
    if (body.sync !== false) {
      synced = await rt.syncer.syncOne(name);
    }

    return c.json({
      success: true,
      site,
      ...(probeResult ? { probe: { outcome: probeResult.outcome, toolCount: probeResult.toolCount, toolsProbed: probeResult.toolsProbed, error: probeResult.error } } : {}),
      ...(synced ? { synced } : {}),
    });
  });

  /**
   * GET /admin/sites/*
   * Inspect one site's catalog record and per-tool probe checks.
   */
  admin.get("/sites/*", (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    let name: string;
    try {
      name = decodeURIComponent(c.req.path.replace(/^.*?\/sites\//, ""));
    } catch {
      return c.json({ error: "invalid_name" }, 400);
    }
    const site = rt.store.getSite(name);
    if (!site) return c.json({ error: "site_not_found" }, 404);
    return c.json({ site, toolChecks: rt.store.getToolChecks(name) });
  });

  /**
   * PATCH /admin/sites/*
   * Update portal-owned metadata (verified, popularity, auth_level, tags, etc.)
   * without overwriting Toolhub's crawled tools or health observations.
   */
  admin.patch("/sites/*", async (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    let name: string;
    try {
      name = decodeURIComponent(c.req.path.replace(/^.*?\/sites\//, ""));
    } catch {
      return c.json({ error: "invalid_name" }, 400);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const rawBaseUrl = body.base_url ?? body.baseUrl;
    if (typeof rawBaseUrl === "string" && !/^https?:\/\/\S+$/i.test(rawBaseUrl.trim())) {
      return c.json({ error: "invalid_base_url", message: "Provide an http(s) base_url." }, 400);
    }
    const updated = rt.store.patchSite(name, {
      displayName: typeof (body.display_name ?? body.displayName) === "string" ? String(body.display_name ?? body.displayName) : undefined,
      description: typeof body.description === "string" ? body.description : body.description === null ? null : undefined,
      baseUrl: typeof (body.base_url ?? body.baseUrl) === "string" ? String(body.base_url ?? body.baseUrl).replace(/\/+$/, "") : undefined,
      homepageUrl: typeof (body.homepage_url ?? body.homepageUrl) === "string" ? String(body.homepage_url ?? body.homepageUrl) : (body.homepage_url === null || body.homepageUrl === null ? null : undefined),
      docsUrl: typeof (body.docs_url ?? body.docsUrl) === "string" ? String(body.docs_url ?? body.docsUrl) : (body.docs_url === null || body.docsUrl === null ? null : undefined),
      provider: typeof body.provider === "string" ? body.provider : undefined,
      tags: Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === "string") : undefined,
      status: typeof body.status === "string" && ["active", "inactive", "draft"].includes(body.status) ? (body.status as "active" | "inactive" | "draft") : undefined,
      managed: typeof body.managed === "boolean" ? body.managed : undefined,
      verified: typeof body.verified === "boolean" ? body.verified : undefined,
      popularity: typeof body.popularity === "number" && Number.isFinite(body.popularity) ? Math.max(0, Math.trunc(body.popularity)) : undefined,
      authLevel: typeof (body.auth_level ?? body.authLevel) === "string" ? String(body.auth_level ?? body.authLevel) : (body.auth_level === null || body.authLevel === null ? null : undefined),
    });
    if (!updated) return c.json({ error: "site_not_found" }, 404);
    const synced = body.sync !== false ? await rt.syncer.syncOne(name) : undefined;
    return c.json({ success: true, site: updated, ...(synced ? { synced } : {}) });
  });

  /**
   * DELETE /admin/sites/*
   * Delete a site from Toolhub's catalog and search index.
   */
  admin.delete("/sites/*", async (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    let name: string;
    try {
      name = decodeURIComponent(c.req.path.replace(/^.*?\/sites\//, ""));
    } catch {
      return c.json({ error: "invalid_name" }, 400);
    }
    const existed = rt.store.deleteSite(name);
    try {
      await service.indexer.remove(name);
      service.clearCache();
    } catch {
      /* may not have been indexed */
    }
    return c.json({ success: true, removed: name, existed });
  });

  /**
   * POST /admin/sites/<name>/check   — live health/tool/auth check on demand
   * POST /admin/sites/<name>/rename  — record claim rename + forward old slug
   */
  admin.post("/sites/*", async (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    let tail: string;
    try {
      tail = decodeURIComponent(c.req.path.replace(/^.*?\/sites\//, ""));
    } catch {
      return c.json({ error: "invalid_path" }, 400);
    }
    if (tail.endsWith("/check")) {
      const name = tail.slice(0, -"/check".length);
      let body: Record<string, unknown> = {};
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        /* empty body allowed */
      }
      const res = await rt.siteChecker.checkSiteByName(name, {
        probeTools: typeof body.probeTools === "boolean" ? body.probeTools : undefined,
        syncAfter: body.sync !== false,
      });
      if (!res) return c.json({ error: "site_not_found" }, 404);
      if (res.outcome === "busy") {
        return c.json({ error: "check_busy", outcome: "busy", site: res.site }, 409);
      }
      return c.json({ success: true, ...res });
    }
    if (tail.endsWith("/rename")) {
      const oldName = tail.slice(0, -"/rename".length);
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ error: "invalid JSON body" }, 400);
      }
      const newName = String(body.new_name ?? body.newName ?? "").trim().toLowerCase();
      if (!newName || !SITE_NAME_REGEXP.test(newName)) {
        return c.json({ error: "invalid_new_name" }, 400);
      }
      try {
        const renamed = rt.store.renameSite(oldName, newName, {
          provider: typeof body.provider === "string" ? body.provider : undefined,
          verified: typeof body.verified === "boolean" ? body.verified : undefined,
          managed: typeof body.managed === "boolean" ? body.managed : undefined,
        });
        if (!renamed) return c.json({ error: "site_not_found" }, 404);
        await rt.syncer.syncOne(oldName);
        await rt.syncer.syncOne(newName);
        return c.json({ success: true, oldName, site: renamed });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
      }
    }
    return c.json({ error: "unsupported_site_action" }, 404);
  });

  /**
   * POST /admin/signals
   * Batch-update portal ranking signals (popularity, verified) without touching crawl state.
   */
  admin.post("/signals", async (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    let body: { signals?: unknown; sync?: boolean };
    try {
      body = (await c.req.json()) as { signals?: unknown; sync?: boolean };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    if (!Array.isArray(body.signals)) {
      return c.json({ error: "signals array required" }, 400);
    }
    const updates = body.signals
      .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
      .map((s) => ({
        name: String(s.name ?? s.mcp_name ?? "").trim(),
        popularity: typeof s.popularity === "number" && Number.isFinite(s.popularity)
          ? Math.max(0, Math.trunc(s.popularity))
          : undefined,
        verified: typeof s.verified === "boolean" ? s.verified : undefined,
      }))
      .filter((s) => s.name.length > 0);

    const applied = rt.store.applySignals(updates);
    const sync = body.sync !== false && applied.updated > 0 ? await rt.syncer.sync() : undefined;
    return c.json({ success: true, ...applied, ...(sync ? { sync } : {}) });
  });

  /**
   * GET /admin/crawl/status
   * Overview of Toolhub's autonomous catalog, crawler scheduler, and recent runs.
   */
  admin.get("/crawl/status", (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    return c.json({
      stats: rt.store.getStats(),
      scheduler: rt.scheduler.getStatus(),
      discovery: rt.resolver.getStats(),
      recentRegistryCrawls: rt.store.getRecentRegistryCrawls(10),
    });
  });

  /**
   * POST /admin/crawl/registry
   * Trigger a registry feed crawl on demand.
   */
  admin.post("/crawl/registry", async (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      /* empty body allowed */
    }
    const mode =
      body.mode === "full" || body.mode === "changes" || body.mode === "auto" ? body.mode : "auto";
    const limit = typeof body.limit === "number" && body.limit > 0 ? Math.trunc(body.limit) : undefined;
    const forceRetire = body.forceRetire === true;
    const syncAfter = body.syncAfter !== false;
    const registryUrl = typeof body.registryUrl === "string" && body.registryUrl.trim() ? body.registryUrl.trim() : undefined;
    if (registryUrl !== undefined) {
      let valid = false;
      try {
        const u = new URL(registryUrl);
        valid = (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
      } catch {
        valid = false;
      }
      if (!valid) {
        return c.json(
          { error: "invalid_registry_url", message: "registryUrl must be an http(s) URL without credentials." },
          400,
        );
      }
    }

    if (rt.registryCrawler.isRunning()) {
      return c.json({ error: "registry_crawl_running" }, 409);
    }
    try {
      const result = registryUrl
        ? await rt.registryCrawler.crawl({ registryUrl, mode, limit, forceRetire, syncAfter })
        : await rt.registryCrawler.crawlAll({ mode, limit, forceRetire, syncAfter });
      return c.json({ success: true, result });
    } catch (err) {
      return c.json(
        { error: "registry_crawl_failed", message: err instanceof Error ? err.message : String(err) },
        502,
      );
    }
  });

  /**
   * POST /admin/crawl/checks
   * Trigger a site health/tool check batch on demand.
   */
  admin.post("/crawl/checks", async (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      /* empty body allowed */
    }
    if (rt.siteChecker.isRunning()) {
      return c.json({ error: "site_checks_running" }, 409);
    }
    const stats = await rt.siteChecker.runDueChecks({
      limit: typeof body.limit === "number" && body.limit > 0 ? Math.trunc(body.limit) : undefined,
      probeTools: typeof body.probeTools === "boolean" ? body.probeTools : undefined,
      syncAfter: body.syncAfter !== false,
    });
    return c.json({ success: true, stats });
  });

  /**
   * POST /admin/crawl/sync
   * Flush dirty catalog rows into the search index (or full reindex with `{ full: true }`).
   */
  admin.post("/crawl/sync", async (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      /* empty body allowed */
    }
    const report = await rt.syncer.sync({ full: body.full === true });
    return c.json({ success: true, ...report });
  });

  /**
   * GET /admin/catalog/probe-report
   * Aggregate probe outcomes, auth breakdown, and host concentration from Toolhub's catalog.
   */
  admin.get("/catalog/probe-report", (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    return c.json(rt.store.getProbeReport());
  });

  /**
   * GET /admin/catalog/stats
   * Fast SQLite rollup of server counts, tool hints, labels, backlog, and
   * admin-only feedback/popularity counts. Zero Meilisearch scan.
   */
  admin.get("/catalog/stats", (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    const bypassCache = c.req.query("fresh") === "1" || c.req.query("fresh") === "true";
    const stats = rt.store.getCatalogStats({ bypassCache });
    return c.json({
      ...stats,
      rebuild: rt.statsRebuilder ? rt.statsRebuilder.getStatus() : null,
    });
  });

  /**
   * POST /admin/catalog/stats/rebuild
   * One-time / manual chunked rebuild of `tool_stats_by_site` from the live
   * index. Yields between pages so search stays responsive.
   */
  admin.post("/catalog/stats/rebuild", async (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    if (!rt.statsRebuilder) {
      return c.json({ error: "stats_rebuilder_unavailable" }, 503);
    }
    if (rt.statsRebuilder.isRunning()) {
      return c.json({ error: "stats_rebuild_running", rebuild: rt.statsRebuilder.getStatus() }, 409);
    }
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      /* empty body allowed */
    }
    const promise = rt.statsRebuilder.start();
    if (body.wait === true) {
      const rebuild = await promise;
      return c.json({ success: !rebuild.error, rebuild });
    }
    return c.json({ started: true, rebuild: rt.statsRebuilder.getStatus() }, 202);
  });

  /**
   * GET /admin/catalog/endpoints
   * Active endpoint URLs and health states for aggregate domain/adoption tracking.
   */
  admin.get("/catalog/endpoints", (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    return c.json({ endpoints: rt.store.listActiveEndpoints() });
  });

  /**
   * POST /admin/catalog/lookup
   * Look up catalog sites by exact name(s), hostname(s) (incl. subdomains),
   * and/or normalized base URL(s), plus forward/former-name mappings.
   */
  admin.post("/catalog/lookup", async (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const asStrings = (v: unknown): string[] | undefined =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
    const statusRaw = typeof body.status === "string" && ["active", "inactive", "draft"].includes(body.status)
      ? body.status
      : undefined;
    const limitRaw = typeof body.limit === "number" && Number.isFinite(body.limit) ? body.limit : undefined;
    const result = rt.store.lookupSites({
      names: asStrings(body.names),
      hosts: asStrings(body.hosts),
      baseUrls: asStrings(body.baseUrls ?? body.base_urls),
      includeForwards: body.includeForwards === true || body.include_forwards === true,
      status: statusRaw,
      limit: limitRaw,
    });
    return c.json(result);
  });

  /**
   * GET /admin/catalog/discovery?domains=a.example,b.example
   * Cache-only read of stored positive `.well-known` domain discovery records.
   */
  admin.get("/catalog/discovery", (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    const raw = c.req.query("domains") ?? "";
    const domains = raw.split(",").map((d) => d.trim()).filter(Boolean);
    return c.json({ discoveries: rt.store.getDomainDiscoveries(domains) });
  });

  /**
   * POST /admin/usage/summary
   * Aggregate 30-day distinct-install usage counts and observed walls for site reports.
   */
  admin.post("/usage/summary", async (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const names = Array.isArray(body.names) ? body.names.filter((x): x is string => typeof x === "string") : [];
    return c.json(serializeUsageEvidence(rt.store.getUsageEvidence(names)));
  });

  /**
   * POST /admin/usage/import
   * Idempotent one-shot import for migrating existing tool_usage_daily rows from Postgres.
   */
  admin.post("/usage/import", async (c) => {
    const rt = requireRuntime(c);
    if (rt instanceof Response) return rt;
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (rows.length > 5000) return c.json({ error: "too_many_rows" }, 400);
    const imported = rt.store.importUsageRows(rows as Parameters<typeof rt.store.importUsageRows>[0]);
    return c.json({ success: true, imported });
  });

  app.route("/admin", admin);

  // ── Error handling ───────────────────────────────────────────────

  app.notFound((c) => c.json({ error: "not found" }, 404));

  return app;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const config = loadConfig();
  console.log(`[search] Initializing Toolhub (backend: ${config.searchBackend})...`);
  console.log(formatHardwareSummary(config.hardware));

  // Admin-token guard. Binding to a network interface with no token — or the
  // well-known dev token — would expose full reindex/delete to anyone who can
  // reach the port, so refuse to start in that case. Loopback binds keep a
  // warn-only path for local development.
  const loopback = new Set(["127.0.0.1", "localhost", "::1"]);
  const weakToken =
    !config.adminToken || config.adminToken === "dev-admin-token";
  if (!loopback.has(config.host) && weakToken) {
    console.error(
      `[search] REFUSING to start: HOST is '${config.host}' (network-exposed) but ` +
        `${!config.adminToken ? "SEARCH_ADMIN_TOKEN is not set" : "SEARCH_ADMIN_TOKEN is the well-known dev token"}. ` +
        "Set a unique SEARCH_ADMIN_TOKEN (e.g. `openssl rand -hex 24`) or bind to 127.0.0.1.",
    );
    process.exit(1);
  }
  if (weakToken) {
    console.warn(
      (config.adminToken
        ? "[search] WARNING: SEARCH_ADMIN_TOKEN is the public dev default — anyone who can reach this port can write the index. "
        : "[search] WARNING: no SEARCH_ADMIN_TOKEN — admin endpoints reject every request (indexing is disabled). ") +
        "Set a unique SEARCH_ADMIN_TOKEN in production.",
    );
  }

  const adapter = await createAdapter(config);
  const serviceLogger = createServiceLogger(config.logLevel);
  // Labeling is off (and nothing leaves this process) unless TOOLHUB_DECISION_API_KEY is set.
  const labeler = ToolLabeler.fromEnv(process.env, serviceLogger);
  if (labeler) {
    console.log(`[search] Tool labels: the decision model "${labeler.config.model}" reads tool texts while indexing (TOOLHUB_DECISION_*).`);
  }
  const service = new SearchService(adapter, config, serviceLogger, undefined, labeler);
  let adminWriteActive = false;
  const maintenance = new IndexMaintenance(
    adapter,
    {
      intervalMinutes: config.maintenanceIntervalMinutes,
      compactMinWasteRatio: config.compactMinWasteRatio,
      compactMinWasteBytes: config.compactMinWasteMb * 1024 * 1024,
      taskRetentionHours: config.taskRetentionHours,
      staleStagingMaxAgeHours: config.staleStagingMaxAgeHours,
      isBusy: () => adminWriteActive || searchesRunning() > 0,
    },
    serviceLogger,
  );
  const runtime = createToolhubRuntime(service, config, {
    labelStore: adapter,
    isBusy: () => adminWriteActive || searchesRunning() > 0,
    logger: serviceLogger,
  });
  const app = createApp(service, config, maintenance, (active) => { adminWriteActive = active; }, runtime);
  runtime.scheduler.start();
  console.log(
    `[search] Autonomous catalog ready (db=${config.stateDbPath}, registryCrawl=${config.registryCrawlEnabled ? `daily ${String(config.registryCrawlHourUtc).padStart(2, "0")}:00 UTC` : "off"}, ` +
      `healthChecks=${config.healthChecksEnabled ? `every ${config.healthCheckIntervalMin}m` : "off"}, discovery=${config.discoveryEnabled ? "on" : "off"})`,
  );
  if (config.maintenanceEnabled) {
    maintenance.start();
    console.log(
      `[search] Self-healing maintenance active (every ${config.maintenanceIntervalMinutes}m, ` +
        `compact when waste >= ${Math.round(config.compactMinWasteRatio * 100)}% and >= ${config.compactMinWasteMb} MiB)`,
    );
  }
  // Once a day, label what indexing left open, within a budget (label-schedule.ts).
  const dailyLabels = dailyLabelPlanFromEnv();
  let stopDailyLabels: (() => void) | null = null;
  if (dailyLabels && labeler) {
    stopDailyLabels = scheduleDailyLabels(adapter, labeler.config, dailyLabels, serviceLogger, undefined, {
      onServersLabeled: (docs) => {
        const nowIso = new Date().toISOString();
        runtime.store.upsertToolStatsBatch(docs.map((doc) => computeSiteToolStats(doc, undefined, nowIso)));
      },
    });
    console.log(`[search] Daily label run at ${String(dailyLabels.hourUtc).padStart(2, "0")}:00 UTC, budget $${dailyLabels.usd} (TOOLHUB_LABEL_DAILY_USD).`);
  } else if (dailyLabels) {
    console.warn("[search] TOOLHUB_LABEL_DAILY_USD is set but TOOLHUB_DECISION_API_KEY is not: no daily label run.");
  }

  let shuttingDown = false;
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    stopDailyLabels?.();
    maintenance.stop();
    runtime.close();
  };

  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    console.log(`\n✅ Toolhub is ready on http://${config.host}:${info.port}`);
    console.log(`   Search:  GET http://localhost:${info.port}/search?q=...`);
    console.log(`   Health:  GET http://localhost:${info.port}/health`);
    console.log(`   Admin:   POST http://localhost:${info.port}/admin/index`);
    console.log();
    // Load the embedding model now rather than inside the first visitor's
    // search: loading blocks the event loop for seconds on a small VM.
    void service.warmUp();
  });

  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[search] ${signal} received, shutting down...`);
    const done = () => {
      cleanup();
      process.exit(0);
    };
    const force = setTimeout(done, 5000);
    force.unref?.();
    server.close(done);
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

function createServiceLogger(level: SearchEngineConfig["logLevel"]): Pick<Console, "info" | "warn" | "error"> {
  const rank = { debug: 0, info: 1, warn: 2, error: 3 }[level];
  return {
    info: (...args: unknown[]) => { if (rank <= 1) console.info(...args); },
    warn: (...args: unknown[]) => { if (rank <= 2) console.warn(...args); },
    error: (...args: unknown[]) => { if (rank <= 3) console.error(...args); },
  };
}

// Start only when this module is the entry point (dev/start scripts).
// When imported for tests (createApp), no adapter is created and no port is bound.
import { pathToFileURL } from "node:url";
const isDirectRun =
  !!process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error("[search] Fatal startup error:", err);
    process.exit(1);
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseSearchParams(params: URLSearchParams): SearchOptions {
  const limitRaw = params.get("limit");
  const offsetRaw = params.get("offset");
  const tagsRaw = params.get("tags");
  const provider = params.get("provider") ?? undefined;
  const maxToolsRaw = params.get("maxTools");

  return {
    limit: limitRaw ? Number(limitRaw) : undefined,
    offset: offsetRaw ? Number(offsetRaw) : undefined,
    tags: tagsRaw ? tagsRaw.split(",").map((t) => t.trim()).filter(Boolean) : undefined,
    provider,
    maxTools: maxToolsRaw ? Number(maxToolsRaw) : undefined,
    excludePaid: flag(params.get("exclude_paid") ?? params.get("excludePaid")),
    noLogin: flag(params.get("no_login") ?? params.get("noLogin")),
    excludeUnhealthy: flag(params.get("exclude_unhealthy") ?? params.get("excludeUnhealthy")),
    // Lists: ?cost=free,partly_paid&login=none&auth=open,partial (unknown words are ignored)
    cost: listParam(params, "cost") as SearchOptions["cost"],
    login: listParam(params, "login") as SearchOptions["login"],
    auth: listParam(params, "auth"),
    view: params.get("view") === "summary" ? "summary" : undefined,
    includeFacets: flag(params.get("include_facets") ?? params.get("includeFacets")),
  };
}

/** `?cost=free,paid` or `?cost=free&cost=paid`; validated against the vocabulary by the search service. */
function listParam(params: URLSearchParams, name: string): string[] | undefined {
  const values = params.getAll(name).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean).slice(0, 10);
  return values.length > 0 ? values : undefined;
}

/** A JSON body list: an array of strings or one comma-separated string. */
function listBody(raw: unknown): string[] | undefined {
  const values = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : typeof raw === "string" ? raw.split(",") : [];
  const out = values.map((v) => v.trim()).filter(Boolean).slice(0, 10);
  return out.length > 0 ? out : undefined;
}

/** "1" / "true" / "yes" → true; anything else (incl. absent) → undefined. */
function flag(raw: unknown): true | undefined {
  if (raw === true) return true;
  return typeof raw === "string" && /^(1|true|yes)$/i.test(raw.trim()) ? true : undefined;
}

function extractDocuments(body: unknown): unknown[] {
  if (!body || typeof body !== "object") return [];

  // Array of documents
  if (Array.isArray(body)) return body;

  const record = body as Record<string, unknown>;

  // Wrapped in { documents: [...] }
  if (Array.isArray(record.documents)) return record.documents;

  // Single document object
  if ("mcp_name" in record) return [record];

  return [];
}
