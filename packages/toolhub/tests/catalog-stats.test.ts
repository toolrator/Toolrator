import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CatalogStore } from "../src/catalog/store.js";
import { computeSiteToolStats } from "../src/catalog/tool-stats.js";
import { StatsRebuilder } from "../src/catalog/stats-rebuild.js";
import type { LabelStore, LabelToolDoc, SearchDocument } from "../src/adapters/types.js";

function makeDoc(
  name: string,
  tools: Array<Record<string, unknown>>,
  extra: Partial<SearchDocument> = {},
): SearchDocument {
  return {
    id: name,
    mcp_name: name,
    display_name: name,
    description: extra.description ?? "Example server",
    tags: [],
    health_status: "healthy",
    auth_status: extra.auth_status ?? "open",
    capabilities: { tools },
    ...extra,
  };
}

describe("catalog tool stats rollup", () => {
  it("computes hints, cost/login labels, sources, and backlog accurately", () => {
    const doc = makeDoc(
      "com.example/tools",
      [
        {
          name: "search_docs",
          description: "Free to use. No login required.",
          annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
        },
        {
          name: "delete_record",
          description: "Deletes a database record.",
          annotations: { readOnlyHint: false, destructiveHint: true },
          inputSchema: {
            type: "object",
            properties: { api_key: { type: "string" } },
            required: ["api_key"],
          },
        },
        {
          name: "mystery_tool",
          description: "Does a thing.",
        },
        {
          name: "model_labeled",
          description: "Fetch invoice data.",
          decided: {
            h: "3fa9c01b2d4e",
            cost: "paid",
            cost_p: 95,
            login: "oauth",
            login_p: 92,
          },
        },
        {
          name: "empty_tool",
        },
      ],
      { auth_status: "partial", description: "" },
    );

    const stats = computeSiteToolStats(doc);
    assert.equal(stats.toolsTotal, 5);
    assert.equal(stats.hintReadOnly, 1);
    assert.equal(stats.hintWrite, 1);
    assert.equal(stats.hintDestructive, 1);
    assert.equal(stats.hintIdempotent, 1);
    assert.equal(stats.hintOpenWorld, 1);
    assert.equal(stats.hintUnannotated, 3);

    assert.equal(stats.costFree, 1);
    assert.equal(stats.costPaid, 1);
    assert.equal(stats.costUnknown, 3);
    assert.equal(stats.costSrcDesc, 1);
    assert.equal(stats.costSrcModel, 1);

    assert.equal(stats.loginNone, 1);
    assert.equal(stats.loginApiKey, 1);
    assert.equal(stats.loginOauth, 1);
    assert.equal(stats.loginUnknown, 2);
    assert.equal(stats.loginSrcDesc, 1);
    assert.equal(stats.loginSrcSchema, 1);
    assert.equal(stats.loginSrcModel, 1);

    assert.equal(stats.decidedByModel, 1);
    assert.equal(stats.openForModel, 2);
    assert.equal(stats.unreadableForModel, 1);
    assert.equal(stats.unlabeledAny, 3);
    assert.equal(stats.unlabeledBoth, 2);
  });

  it("persists incrementally, transfers on rename, removes on delete, and reads internal stats", () => {
    const store = new CatalogStore(":memory:");
    try {
      store.upsertSite({
        name: "com.example/alpha",
        displayName: "Alpha",
        baseUrl: "https://alpha.example/mcp",
        status: "active",
        popularity: 17,
      });
      store.patchSite("com.example/alpha", {
        healthStatus: "healthy",
        authDetectedLevel: "none",
        toolsCrawlStatus: "ok",
      });
      store.upsertSite({
        name: "com.example/beta",
        displayName: "Beta",
        baseUrl: "https://beta.example/mcp",
        status: "active",
        popularity: 0,
      });
      store.patchSite("com.example/beta", {
        healthStatus: "unhealthy",
        authDetectedLevel: "required",
        toolsCrawlStatus: "auth_required",
      });

      const docA = makeDoc("com.example/alpha", [
        { name: "list_items", description: "Free to use.", annotations: { readOnlyHint: true } },
      ]);
      store.upsertToolStatsBatch([computeSiteToolStats(docA)]);

      store.recordUsageOutcomes("inst-1", [
        {
          mcpName: "com.example/alpha",
          url: "https://alpha.example/mcp",
          tool: "list_items",
          query: "items",
          rank: 1,
          outcome: "ok",
          credentialed: false,
        },
      ]);

      const first = store.getCatalogStats();
      assert.equal(first.ecosystem.servers.active, 2);
      assert.equal(first.ecosystem.servers.healthy, 1);
      assert.equal(first.ecosystem.servers.unhealthy, 1);
      assert.equal(first.ecosystem.servers.authOpen, 1);
      assert.equal(first.ecosystem.servers.authRequired, 1);
      assert.equal(first.ecosystem.tools.indexedSites, 1);
      assert.equal(first.ecosystem.tools.total, 1);
      assert.equal(first.ecosystem.tools.coveragePct, 50);
      assert.equal(first.ecosystem.tools.hints.readOnly, 1);
      assert.equal(first.ecosystem.tools.cost.free, 1);
      assert.equal(first.internal.feedback.last30d.installs, 1);
      assert.equal(first.internal.feedback.last30d.details.anonOk, 1);
      assert.equal(first.internal.popularity.sitesWithPopularity, 1);
      assert.equal(first.internal.popularity.totalScore, 17);
      assert.equal(first.internal.popularity.topSites[0].name, "com.example/alpha");

      store.renameSite("com.example/alpha", "com.example/alpha-renamed");
      const renamed = store.getCatalogStats();
      assert.equal(renamed.ecosystem.tools.indexedSites, 1);
      assert.equal(renamed.ecosystem.tools.total, 1);

      store.deleteSite("com.example/alpha-renamed");
      const afterDel = store.getCatalogStats();
      assert.equal(afterDel.ecosystem.tools.indexedSites, 0);
      assert.equal(afterDel.ecosystem.tools.total, 0);
    } finally {
      store.close();
    }
  });

  it("rebuilds in pages and merges authoritative tool docs (incl. tools trimmed from card)", async () => {
    const store = new CatalogStore(":memory:");
    try {
      store.upsertSite({
        name: "com.example/big",
        displayName: "Big",
        baseUrl: "https://big.example/mcp",
        status: "active",
        healthStatus: "healthy",
      });

      const serverDoc = makeDoc("com.example/big", [
        { name: "tool_a", description: "short", annotations: { readOnlyHint: true } },
      ]);
      const toolDocs: LabelToolDoc[] = [
        {
          id: "big__tool_a",
          server_mcp_name: "com.example/big",
          tool_name: "tool_a",
          tool_description: "Free to use.",
          compact_schema: "",
          decided: { h: "deadbeef0123", cost: "free", cost_p: 96, login: "none", login_p: 94 },
        },
        {
          id: "big__tool_b",
          server_mcp_name: "com.example/big",
          tool_name: "tool_b",
          tool_description: "Costs $0.05 per call via x402.",
          compact_schema: "",
        },
      ];

      const fakeLabelStore: LabelStore = {
        readBackfillLease: async () => null,
        writeBackfillLease: async () => {},
        clearBackfillLease: async () => {},
        labelServerCount: async () => 1,
        listServersForLabeling: async () => [serverDoc],
        listToolDocsForLabeling: async () => toolDocs,
        patchServerCapabilities: async () => ({ written: 0, skipped: 0, failed: 0 }),
        patchToolDecided: async () => ({ written: 0, failed: 0 }),
        readVectors: async () => new Map(),
      };

      store.upsertToolCheck({
        siteName: "com.example/big",
        toolName: "tool_b",
        fingerprint: "fp-b",
        probeOutcome: "auth_required",
        probedAt: new Date().toISOString(),
      });

      const rebuilder = new StatsRebuilder(
        store,
        fakeLabelStore,
        { info: () => {}, warn: () => {}, error: () => {} },
        10,
      );
      const status = await rebuilder.start();
      assert.equal(status.running, false);
      assert.equal(status.processed, 1);
      assert.equal(status.error, null);

      const stats = store.getCatalogStats({ bypassCache: true });
      assert.equal(stats.ecosystem.tools.total, 2);
      assert.equal(stats.ecosystem.tools.cost.free, 1);
      assert.equal(stats.ecosystem.tools.cost.paid, 1);
      assert.equal(stats.ecosystem.tools.login.required, 1);
      assert.equal(stats.ecosystem.tools.loginSources.checkedCall, 1);
      assert.equal(stats.ecosystem.tools.hints.readOnly, 1);
    } finally {
      store.close();
    }
  });
});
