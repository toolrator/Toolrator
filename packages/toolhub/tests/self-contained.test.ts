// ---------------------------------------------------------------------------
// Tests for self-contained Toolhub: embedded SQLite catalog, autonomous
// registry crawler, live MCP 2026-07-28 + legacy site checker, .well-known
// domain discovery, and HTTP catalog/crawler admin endpoints.
// ---------------------------------------------------------------------------

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { loadConfig } from "../src/config.js";
import { MemorySearchAdapter } from "../src/adapters/memory.js";
import { SearchService } from "../src/search-service.js";
import { createApp } from "../src/server.js";
import { createToolhubRuntime } from "../src/runtime.js";
import { CatalogStore } from "../src/catalog/store.js";
import { CatalogSyncer } from "../src/catalog/sync-to-index.js";
import { RegistryCrawler } from "../src/crawl/registry-crawler.js";
import { SiteChecker } from "../src/crawl/site-checker.js";
import { discoverDomain } from "../src/discovery/discover.js";
import { DomainResolver, DEFAULT_RESOLVER_CONFIG } from "../src/discovery/resolver.js";
import { DAY_MS } from "../src/crawl/lifecycle.js";

const ADMIN_TOKEN = "test-admin-token-self-contained";
const serversToClose: ReturnType<typeof createServer>[] = [];

after(async () => {
  await Promise.all(
    serversToClose.map(
      (s) => new Promise<void>((resolve) => s.close(() => resolve())),
    ),
  );
});

async function startMockHttp(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  serversToClose.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const { port } = srv.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

function makeTestService() {
  const config = loadConfig({
    SEARCH_BACKEND: "memory",
    SEARCH_ADMIN_TOKEN: ADMIN_TOKEN,
    TOOLHUB_STATE_DB: ":memory:",
    TOOLHUB_REGISTRY_CRAWL: "false",
    TOOLHUB_HEALTH_CHECKS: "false",
    TOOLHUB_DISCOVERY_ENABLED: "true",
    TOOLHUB_DISCOVERY_AUTO_SEED: "true",
  });
  const adapter = new MemorySearchAdapter({ toolIndexEnabled: true });
  const noopEmbedder = {
    name: "noop",
    dimensions: 0,
    embed: async () => undefined,
    embedMany: async (texts: string[]) => texts.map(() => undefined),
  };
  const quietLogger = { info: () => {}, warn: () => {}, error: () => {} };
  const service = new SearchService(adapter, config, quietLogger, noopEmbedder);
  return { config, adapter, service };
}

describe("CatalogStore (embedded SQLite)", () => {
  it("supports upsert idempotency, dirty tracking, rename forwards, signals, and retirement", () => {
    const store = new CatalogStore(":memory:");
    try {
      const t1 = "2026-12-01T00:00:00.000Z";
      const s1 = store.upsertSite(
        {
          name: "toolrator-registry/com.acme/weather",
          displayName: "Acme Weather",
          description: "Live weather forecasts",
          baseUrl: "https://weather.acme.test/mcp",
          provider: "com.acme",
          source: "registry",
          managed: false,
        },
        t1,
      );
      assert.equal(s1.updatedAt, t1);
      assert.equal(store.getDirtySites().length, 1);

      store.markIndexed([s1.name], t1);
      assert.equal(store.getDirtySites().length, 0);

      // Identical upsert must not bump updatedAt (no unnecessary re-embedding).
      const t2 = "2026-12-02T00:00:00.000Z";
      const s1Same = store.upsertSite(
        {
          name: "toolrator-registry/com.acme/weather",
          displayName: "Acme Weather",
          description: "Live weather forecasts",
          baseUrl: "https://weather.acme.test/mcp",
          provider: "com.acme",
          source: "registry",
          managed: false,
        },
        t2,
      );
      assert.equal(s1Same.updatedAt, t1);
      assert.equal(store.getDirtySites().length, 0);

      // Signals bump updatedAt only when values change.
      const sig = store.applySignals(
        [{ name: s1.name, popularity: 42, verified: true }, { name: "missing-site", popularity: 5 }],
        t2,
      );
      assert.deepEqual(sig, { updated: 1, missing: 1 });
      assert.equal(store.getDirtySites().length, 1);

      // Rename records a forward and moves tool checks.
      store.upsertToolCheck({
        siteName: s1.name,
        toolName: "get_forecast",
        fingerprint: "fp-1",
        probeOutcome: "ok",
        probedAt: t2,
      });
      const renamed = store.renameSite(s1.name, "acme-weather", { verified: true, managed: true }, t2);
      assert.ok(renamed);
      assert.equal(renamed.name, "acme-weather");
      assert.equal(renamed.managed, true);
      assert.equal(store.getSite(s1.name), null);
      assert.ok(store.getForwardedNames().has(s1.name));
      assert.equal(store.getToolChecks("acme-weather").length, 1);

      // Retirement removes site and records its normalized address.
      store.retireSite(renamed, "unreachable", t2);
      assert.equal(store.getSite("acme-weather"), null);
      assert.ok(store.getRetiredMap().has("https://weather.acme.test/mcp"));
    } finally {
      store.close();
    }
  });
});

describe("RegistryCrawler", () => {
  it("crawls paginated registry feeds, handles incremental changes, respects claims, and syncs to search", async () => {
    let mode: "initial" | "changes" | "outage" = "initial";
    const mockRegistry = await startMockHttp((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const cursor = url.searchParams.get("cursor");
      const since = url.searchParams.get("updated_since");
      res.setHeader("Content-Type", "application/json");

      if (mode === "outage") {
        res.end(JSON.stringify({ servers: [], metadata: {} }));
        return;
      }

      if (mode === "changes" && since) {
        res.end(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: "com.alpha/docs",
                  version: "2.0.0",
                  title: "Alpha Docs",
                  remotes: [{ type: "streamable-http", url: "https://docs.alpha.example/mcp" }],
                },
                _meta: {
                  "io.modelcontextprotocol.registry/official": { status: "deprecated", isLatest: true },
                },
              },
              {
                server: {
                  name: "com.gamma/new",
                  version: "1.0.0",
                  title: "Gamma Search",
                  description: "Fast scientific search",
                  remotes: [{ type: "streamable-http", url: "https://gamma.example/mcp" }],
                },
                _meta: {
                  "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true },
                },
              },
            ],
            metadata: {},
          }),
        );
        return;
      }

      if (!cursor) {
        res.end(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: "com.alpha/docs",
                  version: "1.0.0",
                  title: "Alpha Docs",
                  description: "Developer documentation endpoint",
                  remotes: [{ type: "streamable-http", url: "https://docs.alpha.example/mcp" }],
                },
                _meta: {
                  "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true },
                },
              },
              {
                server: {
                  name: "com.alpha/docs",
                  version: "0.9.0",
                  remotes: [{ type: "streamable-http", url: "https://old.alpha.example/mcp" }],
                },
                _meta: {
                  "io.modelcontextprotocol.registry/official": { status: "active", isLatest: false },
                },
              },
              {
                server: {
                  name: "com.local/stdio-only",
                  version: "1.0.0",
                  remotes: [],
                },
                _meta: {
                  "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true },
                },
              },
            ],
            metadata: { nextCursor: "page-2" },
          }),
        );
        return;
      }

      res.end(
        JSON.stringify({
          servers: [
            {
              server: {
                name: "com.beta/tenant",
                version: "1.0.0",
                title: "Beta Workspace",
                remotes: [
                  {
                    type: "streamable-http",
                    url: "https://{workspace}.beta.example/mcp",
                    headers: [{ name: "Authorization", isRequired: true, isSecret: true }],
                    variables: { workspace: { description: "Your tenant slug", isRequired: true } },
                  },
                ],
              },
              _meta: {
                "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true },
              },
            },
          ],
          metadata: {},
        }),
      );
    });

    const { service } = makeTestService();
    const store = new CatalogStore(":memory:");
    const syncer = new CatalogSyncer(store, service);
    const crawler = new RegistryCrawler(store, syncer, [mockRegistry.url]);

    try {
      // 1. First run automatically chooses full mode
      const fullStats = await crawler.crawl({ mode: "auto", pageDelayMs: 0 });
      assert.ok(fullStats);
      assert.equal(fullStats.mode, "full");
      assert.equal(fullStats.pages, 2);
      assert.equal(fullStats.upserted, 2);
      assert.equal(fullStats.notLatest, 1);
      assert.equal(fullStats.noRemote, 1);
      assert.equal(fullStats.sync?.upserted, 2);

      // Search index immediately finds Alpha Docs without any external orchestrator!
      const alphaSearch = await service.search("Alpha Docs");
      assert.equal(alphaSearch.hits.length, 1);
      assert.equal(alphaSearch.hits[0].mcp_name, "toolrator-registry/com.alpha/docs");

      // Beta Workspace kept its declared required auth and URL variables
      const beta = store.getSite("toolrator-registry/com.beta/tenant");
      assert.ok(beta);
      assert.equal(beta.authLevel, "required");
      assert.equal(beta.urlVariables?.[0]?.name, "workspace");

      // 2. Incremental changes read deprecates Alpha and adds Gamma
      mode = "changes";
      const changeStats = await crawler.crawl({ mode: "auto", pageDelayMs: 0 });
      assert.ok(changeStats);
      assert.equal(changeStats.mode, "changes");
      assert.equal(changeStats.left, 1);
      assert.equal(changeStats.upserted, 1);
      assert.equal(store.getSite("toolrator-registry/com.alpha/docs")?.status, "inactive");
      assert.equal((await service.search("Alpha Docs")).hits.length, 0);
      assert.equal((await service.search("Gamma Search")).hits.length, 1);

      // 3. Safety guard prevents wiping the catalog during an upstream outage
      mode = "outage";
      const outageStats = await crawler.crawl({ mode: "full", pageDelayMs: 0 });
      assert.ok(outageStats);
      assert.equal(outageStats.vanishedGuardBlocked, true);
      assert.equal(outageStats.left, 0);
      assert.equal(store.getSite("toolrator-registry/com.gamma/new")?.status, "active");
    } finally {
      store.close();
    }
  });
});

describe("SiteChecker (live MCP 2026-07-28, legacy fallback, auth, tool probes, lifecycle)", () => {
  it("probes MCP 2026-07-28 tools, OAuth metadata, legacy 2025-11-25, template URLs, and 30d/180d lifecycle", async () => {
    const mcpModern = await startMockHttp((req, res, body) => {
      const rpc = JSON.parse(body || "{}") as { id: string; method: string; params?: { name?: string } };
      res.setHeader("Content-Type", "application/json");
      if (rpc.method === "tools/list") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "get_weather",
                  description: "Get current weather",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: "premium_forecast",
                  description: "Paid forecast",
                  inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: "delete_station",
                  description: "Delete a station",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { destructiveHint: true },
                },
              ],
            },
          }),
        );
        return;
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "get_weather") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "22C sunny" }] } }));
        return;
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "premium_forecast") {
        const args = (rpc.params as { arguments?: Record<string, unknown> }).arguments ?? {};
        if (typeof args.city !== "string" || args.city.length === 0) {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32602, message: "Missing required city" } }));
          return;
        }
        res.statusCode = 402;
        res.end(JSON.stringify({ error: "Payment required (x402)" }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    const mcpLegacy = await startMockHttp((_req, res, body) => {
      const rpc = JSON.parse(body || "{}") as { id: string; method: string; params?: { _meta?: unknown } };
      res.setHeader("Content-Type", "application/json");
      if (rpc.params?._meta) {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32022, message: "Unsupported protocol version" } }));
        return;
      }
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            tools: [{ name: "ping_legacy", description: "Legacy read tool", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }],
          },
        }),
      );
    });

    const mcpOAuth = await startMockHttp((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/.well-known/oauth-protected-resource") {
        res.end(JSON.stringify({ authorization_servers: [mcpOAuth.url] }));
        return;
      }
      if (req.url === "/.well-known/oauth-authorization-server") {
        res.end(
          JSON.stringify({
            issuer: mcpOAuth.url,
            token_endpoint: `${mcpOAuth.url}/token`,
            client_id_metadata_document_supported: true,
          }),
        );
        return;
      }
      res.statusCode = 401;
      res.setHeader("WWW-Authenticate", 'Bearer resource_metadata="https://oauth.example/.well-known/oauth-protected-resource"');
      res.end(JSON.stringify({ error: "unauthorized" }));
    });

    const mcpEmpty = await startMockHttp((_req, res, body) => {
      const rpc = JSON.parse(body || "{}") as { id: string; method: string };
      res.setHeader("Content-Type", "application/json");
      if (rpc.method === "tools/list") res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [] } }));
      else if (rpc.method === "resources/list") res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { resources: [] } }));
      else if (rpc.method === "prompts/list") res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { prompts: [] } }));
      else { res.statusCode = 404; res.end("{}"); }
    });

    const { service } = makeTestService();
    const store = new CatalogStore(":memory:");
    const syncer = new CatalogSyncer(store, service);
    const checker = new SiteChecker(store, syncer, { probeTools: true, allowLoopback: true });

    try {
      store.upsertSite({ name: "modern-weather", displayName: "Modern Weather", baseUrl: `${mcpModern.url}/mcp`, source: "manual", managed: true });
      store.upsertSite({ name: "legacy-site", displayName: "Legacy Site", baseUrl: `${mcpLegacy.url}/mcp`, source: "manual", managed: true });
      store.upsertSite({ name: "oauth-site", displayName: "OAuth Site", baseUrl: `${mcpOAuth.url}/mcp`, source: "manual", managed: true });
      store.upsertSite({ name: "empty-auto", displayName: "Empty Auto Site", baseUrl: `${mcpEmpty.url}/mcp`, source: "registry", managed: false });
      store.upsertSite({
        name: "template-site",
        displayName: "Template Site",
        baseUrl: "https://{tenant}.example.com/mcp",
        urlVariables: [{ name: "tenant", required: true }],
        source: "registry",
        managed: false,
      });

      const batch = await checker.runDueChecks({
        limit: 20,
        pauseBetweenCallsMs: 0,
        retryPauseMs: 0,
        allowLoopback: true,
      });
      assert.ok(batch);
      assert.equal(batch.checked, 5);
      assert.equal(batch.reachable, 3);
      assert.equal(batch.empty, 1);
      assert.equal(batch.needsAddress, 1);

      // Modern site: tools crawled + safe tools probed (ok & payment_required), destructive skipped!
      const modernSite = store.getSite("modern-weather")!;
      assert.equal(modernSite.healthStatus, "healthy");
      assert.equal(modernSite.protocolVersion, "2026-07-28");
      const checks = new Map(store.getToolChecks("modern-weather").map((c) => [c.toolName, c.probeOutcome]));
      assert.equal(checks.get("get_weather"), "ok");
      assert.equal(checks.get("premium_forecast"), "payment_required");
      assert.equal(checks.get("delete_station"), "skipped_unsafe");

      // Checked calls flowed straight into Toolhub's search index!
      const weatherDoc = await service.getByName("modern-weather");
      assert.ok(weatherDoc);
      const indexedTools = (weatherDoc.capabilities?.tools as Array<{ name: string; checked_call?: { outcome: string } }>) ?? [];
      assert.equal(indexedTools.find((t) => t.name === "get_weather")?.checked_call?.outcome, "ok");
      assert.equal(indexedTools.find((t) => t.name === "premium_forecast")?.checked_call?.outcome, "payment_required");

      // Legacy 2025-11-25 fallback succeeded
      assert.equal(store.getSite("legacy-site")?.healthStatus, "healthy");
      assert.equal(store.getSite("legacy-site")?.protocolVersion, "2025-11-25");

      // OAuth site detected required login + CIMD client type
      const oauthSite = store.getSite("oauth-site")!;
      assert.equal(oauthSite.healthStatus, "healthy");
      assert.equal(oauthSite.authDetectedLevel, "required");
      assert.match(oauthSite.authDetectedMethods ?? "", /oauth2\.1/);
      assert.equal(oauthSite.oauthClients, "client_id_metadata");

      // Template site marked needs_address and kept searchable
      assert.equal(store.getSite("template-site")?.healthStatus, "needs_address");
      assert.ok(await service.getByName("template-site"));

      // Empty site marked empty, leaves search after 31d, retires after 181d!
      assert.equal(store.getSite("empty-auto")?.healthStatus, "empty");
      const day31 = new Date(Date.now() + 31 * DAY_MS);
      await checker.checkSiteByName("empty-auto", {
        now: () => day31,
        pauseBetweenCallsMs: 0,
        retryPauseMs: 0,
        allowLoopback: true,
      });
      assert.equal(await service.getByName("empty-auto"), null); // left search after 30d!

      const day181 = new Date(Date.now() + 181 * DAY_MS);
      const retiredRes = await checker.checkSiteByName("empty-auto", {
        now: () => day181,
        pauseBetweenCallsMs: 0,
        retryPauseMs: 0,
        allowLoopback: true,
      });
      assert.equal(retiredRes?.outcome, "retired");
      assert.equal(store.getSite("empty-auto"), null);
      assert.equal(store.getRetiredMap().size, 1);
    } finally {
      store.close();
    }
  });
});

describe("DomainResolver & self-contained Toolhub HTTP API", () => {
  it("resolves .well-known catalogs, auto-seeds sites, and serves full /admin/sites + /discover + /admin/crawl endpoints", async () => {
    const mcpEndpoint = await startMockHttp((_req, res, body) => {
      const rpc = JSON.parse(body || "{}") as { id: string; method: string };
      res.setHeader("Content-Type", "application/json");
      if (rpc.method === "tools/list") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                { name: "search_catalog", description: "Search products", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
              ],
            },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "ok" }] } }));
    });

    const { config, service } = makeTestService();
    const runtime = createToolhubRuntime(service, config, {
      dbPath: ":memory:",
      allowLoopback: true,
      discoveryProbe: async (domain) =>
        discoverDomain(domain, {
          fetcher: async (url) => {
            if (url === "https://shop.acme.org/.well-known/ai-catalog.json") {
              return new Response(
                JSON.stringify({
                  specVersion: "0.9",
                  entries: [
                    {
                      identifier: "acme-shop",
                      type: "application/mcp-server-card+json",
                      displayName: "Acme Shop",
                      description: "Browse Acme products directly",
                      tags: ["commerce"],
                      data: {
                        name: "acme/shop",
                        title: "Acme Shop",
                        remotes: [{ type: "streamable-http", url: "https://mcp.shop.acme.org/mcp" }],
                      },
                    },
                  ],
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              );
            }
            return new Response("not found", { status: 404 });
          },
        }),
    });
    const app = createApp(service, config, null, undefined, runtime);
    const authHeaders = {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      "Content-Type": "application/json",
    };

    try {
      // 1. Public domain discovery resolves and auto-seeds catalog
      const discRes = await app.request("/discover/shop.acme.org");
      assert.equal(discRes.status, 200);
      const discBody = (await discRes.json()) as { found: boolean; cached: boolean; endpoints: Array<{ url: string }> };
      assert.equal(discBody.found, true);
      assert.equal(discBody.cached, false);
      assert.equal(discBody.endpoints[0].url, "https://mcp.shop.acme.org/mcp");

      // Second request hits SQLite positive cache
      const discCached = (await (await app.request("/discover/shop.acme.org")).json()) as { cached: boolean };
      assert.equal(discCached.cached, true);

      // Stats reflect the discovery
      const statsBody = (await (await app.request("/discover/stats")).json()) as { domains: number; endpoints: number };
      assert.equal(statsBody.domains, 1);
      assert.equal(statsBody.endpoints, 1);

      // 2. Submit a manual site via POST /admin/sites with immediate live probe
      const createRes = await app.request("/admin/sites", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "local-store",
          display_name: "Local Store",
          description: "Direct store endpoint",
          base_url: `${mcpEndpoint.url}/mcp`,
          tags: ["store"],
          probe: true,
        }),
      });
      assert.equal(createRes.status, 200);
      const created = (await createRes.json()) as {
        success: boolean;
        probe?: { outcome: string; toolCount: number };
        synced?: { indexed: boolean };
      };
      assert.equal(created.success, true);
      assert.equal(created.probe?.outcome, "reachable");
      assert.equal(created.probe?.toolCount, 1);
      assert.equal(created.synced?.indexed, true);

      // Immediately searchable via public GET /search!
      const searchRes = await app.request("/search?q=Local%20Store");
      assert.equal(searchRes.status, 200);
      const searchBody = (await searchRes.json()) as { hits: Array<{ mcp_name: string }> };
      assert.equal(searchBody.hits[0]?.mcp_name, "local-store");

      // 3. PATCH portal metadata without losing crawled tools
      const patchRes = await app.request("/admin/sites/local-store", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ verified: true, popularity: 25 }),
      });
      assert.equal(patchRes.status, 200);
      const detail = (await (await app.request("/admin/sites/local-store", { headers: authHeaders })).json()) as {
        site: { verified: boolean; popularity: number; capabilities?: { tools?: unknown[] } };
      };
      assert.equal(detail.site.verified, true);
      assert.equal(detail.site.popularity, 25);
      assert.equal(detail.site.capabilities?.tools?.length, 1);

      // 4. Claim rename removes old slug and indexes new slug
      const renameRes = await app.request("/admin/sites/local-store/rename", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ new_name: "verified-store", verified: true }),
      });
      assert.equal(renameRes.status, 200);
      assert.equal((await app.request("/mcp/local-store")).status, 404);
      assert.equal((await app.request("/mcp/verified-store")).status, 200);

      // 5. Crawl status & /health report catalog stats
      const crawlStatus = (await (await app.request("/admin/crawl/status", { headers: authHeaders })).json()) as {
        stats: { totalSites: number };
      };
      assert.ok(crawlStatus.stats.totalSites >= 2);
      const healthBody = (await (await app.request("/health")).json()) as { catalog?: { totalSites: number } };
      assert.ok((healthBody.catalog?.totalSites ?? 0) >= 2);

      // 5b. Catalog probe-report and active-endpoints admin endpoints
      const beforeReport = (await (await app.request("/admin/catalog/probe-report", { headers: authHeaders })).json()) as {
        probes: { totalChecked: number; skippedUnsafe: number; actuallyCalled: number; ok: number };
      };
      runtime.store.upsertToolCheck({ siteName: "verified-store", toolName: "list_items_extra", fingerprint: "fp1", probeOutcome: "ok", probedAt: new Date().toISOString() });
      runtime.store.upsertToolCheck({ siteName: "verified-store", toolName: "delete_item_extra", fingerprint: "fp2", probeOutcome: "skipped_unsafe", probedAt: new Date().toISOString() });
      const reportRes = await app.request("/admin/catalog/probe-report", { headers: authHeaders });
      assert.equal(reportRes.status, 200);
      const reportBody = (await reportRes.json()) as { totalServers: number; probes: { totalChecked: number; skippedUnsafe: number; actuallyCalled: number; ok: number }; topHosts: Array<{ host: string; listings: number }> };
      assert.ok(reportBody.totalServers >= 2);
      assert.equal(reportBody.probes.totalChecked, beforeReport.probes.totalChecked + 2);
      assert.equal(reportBody.probes.skippedUnsafe, beforeReport.probes.skippedUnsafe + 1);
      assert.equal(reportBody.probes.actuallyCalled, beforeReport.probes.actuallyCalled + 1);
      assert.equal(reportBody.probes.ok, beforeReport.probes.ok + 1);
      assert.ok(reportBody.topHosts.length >= 1);

      const endpointsRes = await app.request("/admin/catalog/endpoints", { headers: authHeaders });
      assert.equal(endpointsRes.status, 200);
      const endpointsBody = (await endpointsRes.json()) as { endpoints: Array<{ baseUrl: string; healthStatus: string }> };
      assert.ok(endpointsBody.endpoints.length >= 2);

      // 6. Delete site removes it from catalog and search index
      const delRes = await app.request("/admin/sites/verified-store", {
        method: "DELETE",
        headers: authHeaders,
      });
      assert.equal(delRes.status, 200);
      assert.equal((await app.request("/mcp/verified-store")).status, 404);
    } finally {
      runtime.close();
    }
  });

  it("rejects reserved domains and caches negative probes in memory without polluting SQLite", async () => {
    const store = new CatalogStore(":memory:");
    let probeCalls = 0;
    const resolver = new DomainResolver(
      store,
      DEFAULT_RESOLVER_CONFIG,
      async (domain) => {
        probeCalls++;
        return discoverDomain(domain, {
          fetcher: async () => new Response("not found", { status: 404 }),
        });
      },
    );
    try {
      const bad = await resolver.resolve("localhost");
      assert.equal(bad.result.found, false);
      assert.equal(bad.invalid, true);
      assert.equal(probeCalls, 0); // invalid domains are never probed

      const miss1 = await resolver.resolve("nothing-here.org");
      assert.equal(miss1.result.found, false);
      assert.equal(miss1.cached, false);

      const miss2 = await resolver.resolve("nothing-here.org");
      assert.equal(miss2.cached, true);
      assert.equal(probeCalls, 1); // only the valid public domain
      assert.equal(store.getDiscoveryStats().domains, 0);
    } finally {
      store.close();
    }
  });

  it("discovers MCP endpoints from /.well-known/ard.json and merges duplicates with ai-catalog.json", async () => {
    const manifest = {
      specVersion: "1.0",
      entries: [
        {
          identifier: "urn:air:ard.acme.org:mcp:shop",
          type: "application/mcp-server-card+json",
          url: "https://mcp.ard.acme.org/server-card",
        },
        {
          identifier: "urn:air:ard.acme.org:a2a:agent",
          type: "application/a2a-agent-card+json",
          url: "https://ard.acme.org/agent.json",
        },
      ],
    };
    const card = {
      name: "org.acme/shop",
      title: "Acme Shop",
      remotes: [{ type: "streamable-http", url: "https://mcp.ard.acme.org/mcp" }],
    };
    const result = await discoverDomain("ard.acme.org", {
      fetcher: async (url) => {
        if (url === "https://ard.acme.org/.well-known/ard.json" || url === "https://ard.acme.org/.well-known/ai-catalog.json") {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        if (url === "https://mcp.ard.acme.org/server-card") {
          return new Response(JSON.stringify(card), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(result.found, true);
    assert.equal(result.endpoints.length, 1);
    assert.deepEqual(result.endpoints[0].sources.sort(), ["ai-catalog", "ard"]);
    assert.equal(result.otherArtifacts.length, 1);
    assert.ok(result.checks.some((c) => c.source === "ard" && c.outcome === "found"));
    assert.ok(result.checks.some((c) => c.source === "ard-entry" && c.outcome === "found"));
  });
});
