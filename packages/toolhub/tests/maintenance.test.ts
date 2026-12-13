import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { IndexMaintenance } from "../src/maintenance.js";
import type { IndexStorageStats, SearchAdapter } from "../src/adapters/types.js";

const MiB = 1024 * 1024;
const quietLogger = { info: () => {}, warn: () => {}, error: () => {} };

function makeFakeAdapter(overrides: Partial<SearchAdapter> = {}): SearchAdapter {
  return {
    vectorSearchEnabled: true,
    toolIndexEnabled: true,
    health: async () => true,
    search: async () => ({ hits: [], total: 0, offset: 0, limit: 20, processingTimeMs: 0 }),
    getByName: async () => null,
    index: async () => {},
    remove: async () => {},
    getFacets: async () => ({}),
    getDocumentCount: async () => 0,
    clear: async () => {},
    replaceAll: async () => {},
    getAllDocuments: async () => [],
    initializeTools: async () => {},
    indexTools: async () => {},
    removeToolsByServer: async () => {},
    removeToolsByServers: async () => {},
    deleteTools: async () => {},
    listToolIdsByServers: async () => [],
    searchTools: async () => ({ hits: [], total: 0, offset: 0, limit: 20, processingTimeMs: 0 }),
    getToolDocumentCount: async () => 0,
    clearTools: async () => {},
    getAllToolDocuments: async () => [],
    getIndexList: async () => [],
    getToolIndexList: async () => [],
    readEmbeddingMeta: async () => null,
    writeEmbeddingMeta: async () => {},
    ...overrides,
  };
}

describe("self-healing index maintenance", () => {
  test("compacts fragmented indexes, cleans stale staging indexes, and prunes tasks", async () => {
    let compactedCallCount = 0;
    const statsBefore: IndexStorageStats[] = [
      { uid: "mcp_servers", numberOfDocuments: 60000, isIndexing: false, indexSize: 1200 * MiB, usedIndexSize: 1050 * MiB },
      { uid: "mcp_tools", numberOfDocuments: 480000, isIndexing: false, indexSize: 4000 * MiB, usedIndexSize: 2200 * MiB },
    ];
    const statsAfter: IndexStorageStats[] = [
      { uid: "mcp_servers", numberOfDocuments: 60000, isIndexing: false, indexSize: 1200 * MiB, usedIndexSize: 1050 * MiB },
      { uid: "mcp_tools", numberOfDocuments: 480000, isIndexing: false, indexSize: 2400 * MiB, usedIndexSize: 2200 * MiB },
    ];
    const compactedUids: string[] = [];
    const adapter = makeFakeAdapter({
      cleanupStaleStagingIndexes: async () => ["mcp_servers_stage_old123"],
      pruneFinishedTasks: async () => true,
      hasActiveTasks: async () => false,
      getStorageStats: async () => (compactedCallCount > 0 ? statsAfter : statsBefore),
      compactIndex: async (uid) => {
        compactedCallCount++;
        compactedUids.push(uid);
        return "compacted";
      },
    });

    const maintenance = new IndexMaintenance(
      adapter,
      {
        intervalMinutes: 360,
        compactMinWasteRatio: 0.30,
        compactMinWasteBytes: 256 * MiB,
        taskRetentionHours: 24,
        staleStagingMaxAgeHours: 24,
      },
      quietLogger,
    );

    const report = await maintenance.runOnce();
    assert.deepEqual(report.staleStagingRemoved, ["mcp_servers_stage_old123"]);
    assert.equal(report.tasksPruned, true);
    assert.equal(report.compactionSupported, true);
    assert.deepEqual(compactedUids, ["mcp_tools"], "only the fragmented index over threshold is compacted");
    assert.equal(report.compacted.length, 1);
    assert.equal(report.compacted[0].reclaimedBytes, 1600 * MiB);
    assert.equal(report.errors.length, 0);
  });

  test("skips automatic run when service is busy, but runs on manual ignoreBusy", async () => {
    let calls = 0;
    const adapter = makeFakeAdapter({
      pruneFinishedTasks: async () => { calls++; return true; },
    });
    const maintenance = new IndexMaintenance(
      adapter,
      {
        intervalMinutes: 360,
        compactMinWasteRatio: 0.30,
        compactMinWasteBytes: 256 * MiB,
        taskRetentionHours: 24,
        staleStagingMaxAgeHours: 24,
        isBusy: () => true,
      },
      quietLogger,
    );

    const skipped = await maintenance.runOnce();
    assert.equal(skipped.skippedReason, "service_busy");
    assert.equal(calls, 0);

    const manual = await maintenance.runOnce({ ignoreBusy: true });
    assert.equal(manual.skippedReason, undefined);
    assert.equal(calls, 1);
  });

  test("degrades gracefully on older Meilisearch versions without compaction", async () => {
    const adapter = makeFakeAdapter({
      getStorageStats: async () => [
        { uid: "mcp_servers", numberOfDocuments: 100, isIndexing: false },
      ],
      compactIndex: async () => "unsupported",
    });
    const maintenance = new IndexMaintenance(
      adapter,
      {
        intervalMinutes: 360,
        compactMinWasteRatio: 0.30,
        compactMinWasteBytes: 256 * MiB,
        taskRetentionHours: 24,
        staleStagingMaxAgeHours: 24,
      },
      quietLogger,
    );

    const report = await maintenance.runOnce({ forceCompact: true });
    assert.equal(report.compactionSupported, false);
    assert.equal(report.compacted.length, 0);
    assert.equal(report.errors.length, 0);
  });
});
