// ---------------------------------------------------------------------------
// Regression tests for self-contained Toolhub reliability fixes:
//   - idempotent close, schema migration, stats semantics, rename defaults
//   - check evidence in search docs + Meilisearch settings/retrieval
//   - SiteChecker busy guard, lastToolsCheckAt, changed tracking
//   - discovery invalid/error/busy HTTP mapping, admin input validation
// ---------------------------------------------------------------------------

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { loadConfig } from "../src/config.js";
import { MemorySearchAdapter } from "../src/adapters/memory.js";
import { SearchService } from "../src/search-service.js";
import { createApp } from "../src/server.js";
import { createToolhubRuntime } from "../src/runtime.js";
import { CatalogStore } from "../src/catalog/store.js";
import { CatalogSyncer, siteToSearchDocument } from "../src/catalog/sync-to-index.js";
import { RegistryCrawler } from "../src/crawl/registry-crawler.js";
import { SiteChecker } from "../src/crawl/site-checker.js";
import { toolListFingerprint } from "../src/crawl/lifecycle.js";
import { findVanished, isImporterOwnedName } from "../src/crawl/registry-rules.js";
import { computeContentHash } from "../src/indexer.js";
import { MeiliSearchAdapter, serverSettings } from "../src/adapters/meilisearch.js";

const ADMIN_TOKEN = "test-admin-token-regressions";
const serversToClose: ReturnType<typeof createServer>[] = [];
const quietLogger = { info: () => {}, warn: () => {}, error: () => {} };

after(async () => {
  await Promise.all(
    serversToClose.map(
      (s) => new Promise<void>((resolve) => s.close(() => resolve())),
    ),
  );
});

type MockHandler = (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>;

async function startMockHttp(handler: MockHandler): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      Promise.resolve(handler(req, res, Buffer.concat(chunks).toString("utf8"))).catch((err) => {
        if (!res.headersSent) res.statusCode = 500;
        res.end(String(err));
      });
    });
  });
  serversToClose.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const { port } = srv.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

type Rpc = { id?: string | number; method?: string; params?: Record<string, unknown> };

function parseRpc(body: string): Rpc {
  try {
    return JSON.parse(body || "{}") as Rpc;
  } catch {
    return {};
  }
}

function makeTestService(env: Record<string, string> = {}) {
  const config = loadConfig({
    SEARCH_BACKEND: "memory",
    SEARCH_ADMIN_TOKEN: ADMIN_TOKEN,
    TOOLHUB_STATE_DB: ":memory:",
    TOOLHUB_REGISTRY_CRAWL: "false",
    TOOLHUB_HEALTH_CHECKS: "false",
    TOOLHUB_DISCOVERY_ENABLED: "true",
    TOOLHUB_DISCOVERY_AUTO_SEED: "false",
    ...env,
  });
  const adapter = new MemorySearchAdapter({ toolIndexEnabled: true });
  const noopEmbedder = {
    name: "noop",
    dimensions: 0,
    embed: async () => undefined,
    embedMany: async (texts: string[]) => texts.map(() => undefined),
  };
  const service = new SearchService(adapter, config, quietLogger, noopEmbedder);
  return { config, adapter, service };
}

const readOnlyTool = {
  name: "get_weather",
  description: "Read weather",
  inputSchema: { type: "object", properties: {} },
  annotations: { readOnlyHint: true },
};

async function startMcpToolsServer(tools: unknown[]) {
  return startMockHttp((req, res, body) => {
    if (req.method !== "POST") {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    const rpc = parseRpc(body);
    res.setHeader("Content-Type", "application/json");
    if (rpc.method === "tools/list") {
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools } }));
      return;
    }
    if (rpc.method === "tools/call") {
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "ok" }] } }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
}

describe("CatalogStore regressions", () => {
  it("close() is idempotent and old DBs gain last_tools_check_at via ensureColumns", () => {
    const store = new CatalogStore(":memory:");
    store.close();
    store.close();

    // Simulate an older DB file whose sites table predates the column.
    const migrated = new CatalogStore(":memory:");
    try {
      const internals = migrated as unknown as { db: DatabaseSync; ensureColumns: () => void };
      internals.db.exec("ALTER TABLE sites DROP COLUMN last_tools_check_at");
      const before = (internals.db.prepare("PRAGMA table_info(sites)").all() as { name: string }[]).map((c) => c.name);
      assert.equal(before.includes("last_tools_check_at"), false);

      internals.ensureColumns();
      const after = (internals.db.prepare("PRAGMA table_info(sites)").all() as { name: string }[]).map((c) => c.name);
      assert.ok(after.includes("last_tools_check_at"));
      internals.ensureColumns(); // idempotent on an already migrated table

      const t1 = "2026-12-01T00:00:00.000Z";
      migrated.upsertSite(
        { name: "mig-site", displayName: "Mig", baseUrl: "https://mig.example/mcp", source: "manual" },
        t1,
      );
      const patched = migrated.patchSite("mig-site", { lastToolsCheckAt: t1 }, t1);
      assert.equal(patched?.lastToolsCheckAt, t1);
    } finally {
      migrated.close();
      migrated.close();
    }
  });

  it("renameSite preserves managed and lastToolsCheckAt when not overridden", () => {
    const store = new CatalogStore(":memory:");
    try {
      const t1 = "2026-12-01T00:00:00.000Z";
      store.upsertSite(
        {
          name: "managed-site",
          displayName: "Managed",
          baseUrl: "https://managed.example/mcp",
          source: "manual",
          managed: true,
          protocolVersion: "2026-07-28",
        },
        t1,
      );
      store.patchSite("managed-site", { lastToolsCheckAt: t1, toolsCrawlStatus: "ok" }, t1);
      store.upsertToolCheck({
        siteName: "managed-site",
        toolName: "lookup",
        fingerprint: "fp",
        probeOutcome: "ok",
        probedAt: t1,
      });

      const kept = store.renameSite("managed-site", "managed-renamed", {}, t1);
      assert.ok(kept);
      assert.equal(kept.managed, true);
      assert.equal(kept.lastToolsCheckAt, t1);
      assert.equal(kept.toolsCrawlStatus, "ok");
      assert.equal(store.getToolChecks("managed-renamed").length, 1);

      store.upsertSite(
        {
          name: "auto-site",
          displayName: "Auto",
          baseUrl: "https://auto.example/mcp",
          source: "registry",
          managed: false,
        },
        t1,
      );
      const autoKept = store.renameSite("auto-site", "auto-renamed", {}, t1);
      assert.ok(autoKept);
      assert.equal(autoKept.managed, false);
      const autoManaged = store.renameSite("auto-renamed", "auto-managed", { managed: true }, t1);
      assert.ok(autoManaged);
      assert.equal(autoManaged.managed, true);
    } finally {
      store.close();
    }
  });

  it("getStats follows the 30d search cutoff, health buckets, due/dirty, and source counts", () => {
    const store = new CatalogStore(":memory:");
    try {
      const now = new Date("2026-12-10T00:00:00.000Z");
      const nowIso = now.toISOString();
      const day = 24 * 60 * 60 * 1000;
      const upsert = (name: string, source: "manual" | "registry" | "discovery" | "external", status: "active" | "inactive" = "active") => {
        store.upsertSite(
          { name, displayName: name, baseUrl: `https://${name}.example/mcp`, status, source, managed: source === "manual" },
          nowIso,
        );
      };
      upsert("active-ok", "manual");
      upsert("unusable-10d", "registry");
      upsert("unusable-31d", "registry");
      upsert("empty-site", "discovery");
      upsert("needs-address", "external");
      upsert("inactive-site", "manual", "inactive");

      store.patchSite("unusable-10d", {
        healthStatus: "unhealthy",
        unusableSince: new Date(now.getTime() - 10 * day).toISOString(),
        unusableReason: "unreachable",
      }, nowIso);
      store.patchSite("unusable-31d", {
        healthStatus: "unhealthy",
        unusableSince: new Date(now.getTime() - 31 * day).toISOString(),
        unusableReason: "unreachable",
      }, nowIso);
      store.patchSite("empty-site", { healthStatus: "empty" }, nowIso);
      store.patchSite("needs-address", {
        healthStatus: "needs_address",
        nextCheckAt: new Date(now.getTime() + day).toISOString(),
      }, nowIso);
      store.patchSite("inactive-site", { popularity: 1 }, nowIso);

      const retiredSite = store.upsertSite(
        { name: "retired-site", displayName: "Retired", baseUrl: "https://retired.example/mcp", source: "registry" },
        nowIso,
      );
      store.retireSite(retiredSite, "unreachable", nowIso);

      store.markIndexed(
        ["active-ok", "unusable-10d", "unusable-31d", "empty-site", "needs-address", "inactive-site"],
        nowIso,
      );
      // One dirty change after indexing; future timestamp so updated_at > indexed_at.
      store.patchSite("empty-site", { popularity: 5 }, new Date(now.getTime() + 1000).toISOString());

      const stats = store.getStats(now);
      assert.equal(stats.totalSites, 6);
      assert.equal(stats.activeSites, 5);
      assert.equal(stats.searchableSites, 4);
      assert.equal(stats.unhealthySites, 2);
      assert.equal(stats.emptySites, 1);
      assert.equal(stats.needsAddressSites, 1);
      // active + due: active-ok, unusable-10d, unusable-31d, empty-site
      assert.equal(stats.dueChecks, 4);
      assert.equal(stats.dirtySites, 1);
      assert.equal(stats.retiredSites, 1);
      assert.deepEqual(stats.bySource, { manual: 2, registry: 2, discovery: 1, external: 1 });
    } finally {
      store.close();
    }
  });
});

describe("Check evidence & registry naming", () => {
  it("emits checks evidence on search docs, normalizes it, and keeps it out of the content hash", async () => {
    const { service } = makeTestService();
    const store = new CatalogStore(":memory:");
    const syncer = new CatalogSyncer(store, service, quietLogger);
    const tNow = new Date("2026-12-01T00:00:00.000Z");
    const t1 = tNow.toISOString();
    const tHealth = "2026-11-29T10:00:00.000Z";
    const tTools = "2026-11-29T10:01:00.000Z";
    const tAuth = "2026-11-29T10:02:00.000Z";
    const tSince = "2026-11-28T00:00:00.000Z";
    const tOk = "2026-11-20T00:00:00.000Z";
    const tProbe = "2026-11-29T11:00:00.000Z";
    try {
      store.upsertSite(
        {
          name: "checks-site",
          displayName: "Checks Site",
          baseUrl: "https://checks.example/mcp",
          source: "manual",
          managed: true,
        },
        t1,
      );
      store.patchSite(
        "checks-site",
        {
          healthStatus: "unhealthy",
          lastHealthCheckAt: tHealth,
          lastToolsCheckAt: tTools,
          authCheckedAt: tAuth,
          toolsCrawlStatus: "failed",
          unusableSince: tSince,
          unusableReason: "unreachable",
          lastOkCheckAt: tOk,
          capabilities: { tools: [{ name: "lookup", description: "Look up things" }] },
        },
        t1,
      );
      store.upsertToolCheck({
        siteName: "checks-site",
        toolName: "lookup",
        fingerprint: "fp",
        probeOutcome: "ok",
        probedAt: tProbe,
      });

      const site = store.getSite("checks-site")!;
      const rawDoc = siteToSearchDocument(site, store.getToolChecks("checks-site"));
      assert.deepEqual(rawDoc.checks, {
        health_checked_at: tHealth,
        tools_listed: "failed",
        tools_listed_at: tTools,
        auth_checked_at: tAuth,
        unusable_since: tSince,
        unusable_reason: "unreachable",
        last_ok_at: tOk,
      });
      const rawTools = (rawDoc.capabilities as { tools: Array<{ checked_call?: { outcome: string; at: string } }> }).tools;
      assert.deepEqual(rawTools[0].checked_call, { outcome: "ok", at: tProbe });

      // checks are excluded from the content hash (evidence changes must not re-embed).
      const differentChecks = {
        ...rawDoc,
        checks: { ...rawDoc.checks, health_checked_at: "2020-01-01T00:00:00.000Z" },
      };
      assert.equal(computeContentHash(rawDoc), computeContentHash(differentChecks));

      // syncOne puts the evidence into the live search document.
      await syncer.syncOne("checks-site", tNow);
      const indexed = await service.getByName("checks-site");
      assert.ok(indexed);
      assert.deepEqual(indexed.checks, rawDoc.checks);
      const indexedTools = (indexed.capabilities as { tools: Array<{ checked_call?: { outcome: string } }> }).tools;
      assert.equal(indexedTools[0].checked_call?.outcome, "ok");

      // Document without checks stays without a checks field.
      await service.indexer.indexBatch(
        [{ mcp_name: "no-checks", display_name: "No Checks" } as never],
        true,
      );
      const noChecks = await service.getByName("no-checks");
      assert.equal(noChecks?.checks, undefined);

      // Validation: bad dates become null, tools_listed lowercased, unknown keys dropped.
      await service.indexer.indexBatch(
        [
          {
            mcp_name: "norm-checks",
            display_name: "Norm Checks",
            checks: {
              health_checked_at: "not-a-date",
              tools_listed: " OK ",
              tools_listed_at: 42,
              auth_checked_at: "2026-12-01T12:00:00+02:00",
              last_ok_at: null,
              unusable_since: "bad",
              unusable_reason: "broken",
              extra: "drop",
            },
          } as never,
        ],
        true,
      );
      const normalized = await service.getByName("norm-checks");
      assert.deepEqual(normalized?.checks, {
        health_checked_at: null,
        tools_listed: "ok",
        tools_listed_at: null,
        auth_checked_at: "2026-12-01T10:00:00.000Z",
        last_ok_at: null,
      });
    } finally {
      store.close();
    }
  });

  it("Meilisearch server settings and result attributes include checks", async () => {
    const settings = serverSettings(16);
    assert.ok((settings.displayedAttributes as string[]).includes("checks"));

    const adapter = new MeiliSearchAdapter({
      url: "http://localhost:7700",
      searchKey: "",
      adminKey: "",
      indexName: "mcp_servers",
    });
    let captured: Record<string, unknown> | undefined;
    Object.assign(adapter, {
      searchClient: {
        index: () => ({
          search: async (_q: string, params: Record<string, unknown>) => {
            captured = params;
            return { hits: [], estimatedTotalHits: 0 };
          },
        }),
      },
    });
    await adapter.search("weather");
    assert.ok(Array.isArray(captured?.attributesToRetrieve));
    assert.ok((captured!.attributesToRetrieve as string[]).includes("checks"));
  });

  it("only non-empty toolrator-registry/ names count as importer-owned", () => {
    assert.equal(isImporterOwnedName("toolrator-registry/com.acme/weather"), true);
    assert.equal(isImporterOwnedName("toolrator-registry/"), false);
    assert.equal(isImporterOwnedName("toolrator-registry"), false);
    assert.equal(isImporterOwnedName("community/foo"), false);

    const rows = [
      { name: "toolrator-registry/" },
      { name: "toolrator-registry/seen" },
      { name: "toolrator-registry/gone" },
      { name: "my/local" },
    ];
    const vanished = findVanished(rows, new Set(["toolrator-registry/seen"]));
    assert.deepEqual(vanished.map((r) => r.name), ["toolrator-registry/gone"]);
  });

  it("RegistryCrawler rejects invalid registry URLs and resets its running flag", async () => {
    const store = new CatalogStore(":memory:");
    try {
      const crawler = new RegistryCrawler(store, null, [], quietLogger);
      await assert.rejects(() => crawler.crawl({ registryUrl: "ftp://registry.example" }), /http\(s\)|Invalid registry URL/i);
      assert.equal(crawler.isRunning(), false);
      await assert.rejects(() => crawler.crawl({ registryUrl: "https://user:pass@registry.example" }), /http\(s\)|Invalid registry URL/i);
      assert.equal(crawler.isRunning(), false);
    } finally {
      store.close();
    }
  });
});

describe("SiteChecker regressions", () => {
  it("stamps lastToolsCheckAt on ok, failed, and login_required paths", async () => {
    const okServer = await startMcpToolsServer([readOnlyTool]);
    const failServer = await startMockHttp((_req, res) => {
      res.statusCode = 500;
      res.setHeader("Content-Type", "text/plain");
      res.end("down");
    });
    const loginServer = await startMockHttp((req, res) => {
      if (req.method !== "POST") {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.statusCode = 401;
      res.setHeader("WWW-Authenticate", "Bearer");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "unauthorized" }));
    });

    const { service } = makeTestService();
    const store = new CatalogStore(":memory:");
    const syncer = new CatalogSyncer(store, service, quietLogger);
    const checker = new SiteChecker(store, syncer, { probeTools: false, allowLoopback: true }, quietLogger);
    const nowIso = "2026-12-05T12:00:00.000Z";
    try {
      store.upsertSite({ name: "ok-site", displayName: "OK", baseUrl: `${okServer.url}/mcp`, managed: true, source: "manual" });
      store.upsertSite({ name: "fail-site", displayName: "Fail", baseUrl: `${failServer.url}/mcp`, managed: true, source: "manual" });
      store.upsertSite({ name: "login-site", displayName: "Login", baseUrl: `${loginServer.url}/mcp`, managed: true, source: "manual" });

      const ok = await checker.checkSiteByName("ok-site", {
        now: () => new Date(nowIso),
        probeTools: false,
        pauseBetweenCallsMs: 0,
        retryPauseMs: 0,
        allowLoopback: true,
      });
      assert.equal(ok?.outcome, "reachable");
      assert.equal(ok?.site?.lastToolsCheckAt, nowIso);
      assert.equal(ok?.site?.toolsCrawlStatus, "ok");

      const failed = await checker.checkSiteByName("fail-site", {
        now: () => new Date(nowIso),
        probeTools: false,
        pauseBetweenCallsMs: 0,
        retryPauseMs: 0,
        allowLoopback: true,
      });
      assert.equal(failed?.outcome, "failed");
      assert.equal(failed?.site?.lastToolsCheckAt, nowIso);
      assert.equal(failed?.site?.toolsCrawlStatus, "failed");
      assert.ok(failed?.site?.toolsCrawlError);
      assert.equal(failed?.site?.healthStatus, "unhealthy");
      assert.ok(failed?.site?.unusableSince);

      const login = await checker.checkSiteByName("login-site", {
        now: () => new Date(nowIso),
        probeTools: false,
        pauseBetweenCallsMs: 0,
        retryPauseMs: 0,
        allowLoopback: true,
      });
      assert.equal(login?.outcome, "login_required");
      assert.equal(login?.site?.lastToolsCheckAt, nowIso);
      assert.equal(login?.site?.toolsCrawlStatus, "auth_required");
      assert.equal(login?.site?.authDetectedLevel, "required");
    } finally {
      store.close();
    }
  });

  it("re-checks with unchanged evidence do not touch updatedAt; count/protocol changes do", async () => {
    const toolsServer = await startMcpToolsServer([readOnlyTool]);
    const countsServer = await startMockHttp((req, res, body) => {
      if (req.method !== "POST") {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const rpc = parseRpc(body);
      res.setHeader("Content-Type", "application/json");
      if (rpc.method === "tools/list") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [] } }));
        return;
      }
      if (rpc.method === "resources/list") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { resources: [{ uri: "res://one" }] } }));
        return;
      }
      if (rpc.method === "prompts/list") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { prompts: [] } }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    const { service } = makeTestService();
    const store = new CatalogStore(":memory:");
    const syncer = new CatalogSyncer(store, service, quietLogger);
    const checker = new SiteChecker(store, syncer, { probeTools: false, allowLoopback: true }, quietLogger);
    try {
      const t1 = "2026-12-05T10:00:00.000Z";
      store.upsertSite(
        { name: "stable-site", displayName: "Stable", baseUrl: `${toolsServer.url}/mcp`, managed: true, source: "manual" },
        t1,
      );
      const first = await checker.checkSiteByName("stable-site", {
        now: () => new Date(t1),
        probeTools: false,
        retryPauseMs: 0,
        allowLoopback: true,
      });
      assert.equal(first?.outcome, "reachable");
      assert.equal(first?.site?.updatedAt, t1);
      assert.equal(first?.site?.lastToolsCheckAt, t1);
      assert.equal(first?.site?.protocolVersion, "2026-07-28");

      const t2 = "2026-12-05T11:00:00.000Z";
      const second = await checker.checkSiteByName("stable-site", {
        now: () => new Date(t2),
        probeTools: false,
        retryPauseMs: 0,
        allowLoopback: true,
      });
      assert.equal(second?.outcome, "reachable");
      assert.equal(second?.site?.updatedAt, t1);
      assert.equal(second?.site?.lastToolsCheckAt, t2);

      // A protocol change is a real change even with the same tool list.
      store.patchSite("stable-site", { protocolVersion: "2025-11-25" }, t1);
      const t3 = "2026-12-05T12:00:00.000Z";
      const third = await checker.checkSiteByName("stable-site", {
        now: () => new Date(t3),
        probeTools: false,
        retryPauseMs: 0,
        allowLoopback: true,
      });
      assert.equal(third?.outcome, "reachable");
      assert.equal(third?.site?.protocolVersion, "2026-07-28");
      assert.equal(third?.site?.updatedAt, t3);

      // Resource/prompt counts are tracked too (even when the empty tool list did not change).
      const emptyFp = toolListFingerprint([]);
      store.upsertSite(
        {
          name: "counts-site",
          displayName: "Counts",
          baseUrl: `${countsServer.url}/mcp`,
          managed: false,
          source: "registry",
          capabilities: { tools: [] },
          protocolVersion: "2026-07-28",
        },
        t1,
      );
      store.patchSite(
        "counts-site",
        {
          authDetectedLevel: "none",
          authDetectedMethods: null,
          authCheckedAt: t1,
          toolsCrawlStatus: "ok",
          toolsFingerprint: emptyFp,
          resourcesCount: 0,
          promptsCount: 0,
          healthStatus: "healthy",
          lastHealthCheckAt: t1,
          lastToolsCheckAt: t1,
        },
        t1,
      );
      const t4 = "2026-12-05T13:00:00.000Z";
      const counted = await checker.checkSiteByName("counts-site", {
        now: () => new Date(t4),
        probeTools: false,
        retryPauseMs: 0,
        allowLoopback: true,
      });
      assert.equal(counted?.outcome, "reachable");
      assert.equal(counted?.site?.resourcesCount, 1);
      assert.equal(counted?.site?.promptsCount, 0);
      assert.equal(counted?.site?.healthStatus, "healthy");
      assert.equal(counted?.site?.updatedAt, t4);
      assert.equal(counted?.site?.lastToolsCheckAt, t4);
    } finally {
      store.close();
    }
  });

  it("runtime scheduler start/stop is idempotent and runtime close is safe twice", () => {
    const { config, service } = makeTestService();
    const runtime = createToolhubRuntime(service, config, { dbPath: ":memory:", logger: quietLogger });
    assert.equal(runtime.scheduler.getStatus().started, false);
    runtime.scheduler.start();
    assert.equal(runtime.scheduler.getStatus().started, true);
    runtime.scheduler.start();
    assert.equal(runtime.scheduler.getStatus().started, true);
    runtime.scheduler.stop();
    assert.equal(runtime.scheduler.getStatus().started, false);
    runtime.close();
    runtime.close();
    assert.equal(runtime.scheduler.getStatus().started, false);
  });
});

describe("Toolhub self-contained HTTP regressions", () => {
  it("validates admin auth, preserves managed on update/rename, rejects bad base_url", async () => {
    const { config, service } = makeTestService();
    const runtime = createToolhubRuntime(service, config, { dbPath: ":memory:", allowLoopback: true, logger: quietLogger });
    const app = createApp(service, config, null, undefined, runtime);
    const authHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" };
    try {
      const unauth = await app.request("/admin/sites");
      assert.equal(unauth.status, 401);
      const wrong = await app.request("/admin/sites", { headers: { Authorization: "Bearer wrong" } });
      assert.equal(wrong.status, 401);

      const health = await app.request("/health");
      assert.equal(health.status, 200);
      const healthBody = (await health.json()) as { catalog?: { totalSites: number } };
      assert.ok(healthBody.catalog);

      // Manual site defaults to managed=true; updating from source=registry without managed preserves it.
      const created = await app.request("/admin/sites", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "portal-site",
          display_name: "Portal Site",
          base_url: "https://portal.example/mcp",
          source: "manual",
        }),
      });
      assert.equal(created.status, 200);
      const createdBody = (await created.json()) as { site: { managed: boolean } };
      assert.equal(createdBody.site.managed, true);

      const updated = await app.request("/admin/sites", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "portal-site",
          display_name: "Portal Site 2",
          base_url: "https://portal.example/mcp2",
          source: "registry",
        }),
      });
      assert.equal(updated.status, 200);
      const updatedBody = (await updated.json()) as { site: { managed: boolean; baseUrl: string } };
      assert.equal(updatedBody.site.managed, true);
      assert.equal(updatedBody.site.baseUrl, "https://portal.example/mcp2");

      // Invalid base_url on PATCH is rejected without mutating the stored site.
      for (const badUrl of ["ftp://bad.example/mcp", "not a url"]) {
        const bad = await app.request("/admin/sites/portal-site", {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({ base_url: badUrl }),
        });
        assert.equal(bad.status, 400);
        assert.equal(((await bad.json()) as { error: string }).error, "invalid_base_url");
      }
      const stillThere = (await (await app.request("/admin/sites/portal-site", { headers: authHeaders })).json()) as {
        site: { baseUrl: string };
      };
      assert.equal(stillThere.site.baseUrl, "https://portal.example/mcp2");

      const patched = await app.request("/admin/sites/portal-site", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ base_url: "https://portal.example/mcp3/", popularity: 7 }),
      });
      assert.equal(patched.status, 200);
      const patchedBody = (await patched.json()) as { site: { baseUrl: string; popularity: number } };
      assert.equal(patchedBody.site.baseUrl, "https://portal.example/mcp3");
      assert.equal(patchedBody.site.popularity, 7);

      // Rename without managed preserves it in both directions.
      const renamed = await app.request("/admin/sites/portal-site/rename", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ new_name: "portal-renamed" }),
      });
      assert.equal(renamed.status, 200);
      const renamedBody = (await renamed.json()) as { site: { name: string; managed: boolean } };
      assert.equal(renamedBody.site.name, "portal-renamed");
      assert.equal(renamedBody.site.managed, true);
      assert.equal((await app.request("/admin/sites/portal-site", { headers: authHeaders })).status, 404);

      await app.request("/admin/sites", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "unmanaged-site",
          display_name: "Unmanaged",
          base_url: "https://unmanaged.example/mcp",
          source: "registry",
        }),
      });
      const renameUnmanaged = await app.request("/admin/sites/unmanaged-site/rename", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ new_name: "unmanaged-renamed" }),
      });
      assert.equal(renameUnmanaged.status, 200);
      assert.equal(((await renameUnmanaged.json()) as { site: { managed: boolean } }).site.managed, false);

      const renameManaged = await app.request("/admin/sites/unmanaged-renamed/rename", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ new_name: "managed-override", managed: true }),
      });
      assert.equal(renameManaged.status, 200);
      assert.equal(((await renameManaged.json()) as { site: { managed: boolean } }).site.managed, true);

      const badRename = await app.request("/admin/sites/portal-renamed/rename", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ new_name: "BAD NAME" }),
      });
      assert.equal(badRename.status, 400);
      assert.equal(((await badRename.json()) as { error: string }).error, "invalid_new_name");

      // Registry crawl URL validation + upstream failure mapping.
      for (const registryUrl of ["ftp://feed.example", "https://user:pass@feed.example", "not a url"]) {
        const bad = await app.request("/admin/crawl/registry", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ registryUrl }),
        });
        assert.equal(bad.status, 400);
        assert.equal(((await bad.json()) as { error: string }).error, "invalid_registry_url");
      }
      const failingRegistry = await startMockHttp((_req, res) => {
        res.statusCode = 404;
        res.setHeader("Content-Type", "text/plain");
        res.end("not found");
      });
      const failedCrawl = await app.request("/admin/crawl/registry", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ registryUrl: failingRegistry.url }),
      });
      assert.equal(failedCrawl.status, 502);
      assert.equal(((await failedCrawl.json()) as { error: string }).error, "registry_crawl_failed");
      assert.equal(runtime.registryCrawler.isRunning(), false);
    } finally {
      runtime.close();
    }
  });

  it("maps invalid, failing, and busy discovery to honest HTTP errors", async () => {
    let probeCalls = 0;
    const { config, service } = makeTestService();
    const runtime = createToolhubRuntime(service, config, {
      dbPath: ":memory:",
      logger: quietLogger,
      discoveryProbe: async () => {
        probeCalls++;
        throw new Error("probe boom");
      },
    });
    const app = createApp(service, config, null, undefined, runtime);
    try {
      const missing = await app.request("/discover?domain=");
      assert.equal(missing.status, 400);
      assert.equal(((await missing.json()) as { error: string }).error, "missing_domain");

      for (const pathName of ["/discover/localhost", "/discover?domain=localhost"]) {
        const invalid = await app.request(pathName);
        assert.equal(invalid.status, 400);
        assert.equal(((await invalid.json()) as { error: string }).error, "invalid_domain");
      }
      assert.equal(probeCalls, 0);

      const failed = await app.request("/discover/example.org");
      assert.equal(failed.status, 502);
      assert.equal(((await failed.json()) as { error: string }).error, "discovery_failed");
      assert.equal(probeCalls, 1);

      // Force the live-probe budget to zero to exercise the 429 path.
      (runtime.resolver as unknown as { cfg: { maxLivePerMinute: number } }).cfg.maxLivePerMinute = 0;
      const busy = await app.request("/discover/other-example.org");
      assert.equal(busy.status, 429);
      assert.equal(busy.headers.get("Retry-After"), "15");
      assert.equal(((await busy.json()) as { error: string }).error, "discovery_busy");
    } finally {
      runtime.close();
    }
  });

  it("returns 409 check_busy while a check is running and never starts a second batch", async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const slowServer = await startMockHttp(async (req, res, body) => {
      if (req.method !== "POST") {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      await gate;
      const rpc = parseRpc(body);
      res.setHeader("Content-Type", "application/json");
      if (rpc.method === "tools/list") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [readOnlyTool] } }));
        return;
      }
      if (rpc.method === "tools/call") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "ok" }] } }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    const { config, service } = makeTestService();
    const runtime = createToolhubRuntime(service, config, { dbPath: ":memory:", allowLoopback: true, logger: quietLogger });
    const app = createApp(service, config, null, undefined, runtime);
    const authHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" };
    runtime.store.upsertSite(
      {
        name: "slow-site",
        displayName: "Slow Site",
        baseUrl: `${slowServer.url}/mcp`,
        source: "manual",
        managed: true,
      },
      "2026-12-01T00:00:00.000Z",
    );

    let first: Promise<Awaited<ReturnType<typeof runtime.siteChecker.checkSiteByName>>> | undefined;
    try {
      first = runtime.siteChecker.checkSiteByName("slow-site", {
        probeTools: false,
        pauseBetweenCallsMs: 0,
        retryPauseMs: 0,
        allowLoopback: true,
      });

      // While the direct check runs, a batch must not start and an HTTP check reports 409.
      const batch = await runtime.siteChecker.runDueChecks({
        limit: 5,
        probeTools: false,
        pauseBetweenCallsMs: 0,
        retryPauseMs: 0,
        allowLoopback: true,
      });
      assert.equal(batch, null);

      const busy = await app.request("/admin/sites/slow-site/check", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(busy.status, 409);
      const busyBody = (await busy.json()) as { error: string; outcome: string; site?: { name: string } };
      assert.equal(busyBody.error, "check_busy");
      assert.equal(busyBody.outcome, "busy");
      assert.equal(busyBody.site?.name, "slow-site");

      releaseGate();
      const firstResult = await first;
      assert.equal(firstResult?.outcome, "reachable");
      assert.equal(firstResult?.toolCount, 1);
      assert.ok(firstResult?.site?.lastToolsCheckAt);

      const again = await app.request("/admin/sites/slow-site/check", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(again.status, 200);
      const againBody = (await again.json()) as { success: boolean; outcome: string };
      assert.equal(againBody.success, true);
      assert.equal(againBody.outcome, "reachable");
    } finally {
      releaseGate();
      await first?.catch(() => undefined);
      runtime.close();
    }
  });
});
