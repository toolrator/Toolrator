import { test } from "node:test";
import assert from "node:assert/strict";
import { MeiliSearchAdapter } from "../src/adapters/meilisearch.js";
import type { SearchDocument, ToolDocument } from "../src/adapters/types.js";

function mockAdapter(failAction?: string) {
  const adapter = new MeiliSearchAdapter({
    url: "http://localhost:7700",
    searchKey: "",
    adminKey: "",
    indexName: "mcp_servers",
  });
  const actions: string[] = [];
  const tasks = new Map<number, string>();
  let nextTask = 1;
  const task = (action: string) => {
    actions.push(action);
    const taskUid = nextTask++;
    tasks.set(taskUid, action);
    return { taskUid };
  };
  const adminClient = {
    createIndex: (name: string) => task(`create:${name}`),
    deleteIndex: (name: string) => task(`delete:${name}`),
    swapIndexes: () => task("swap"),
    tasks: {
      waitForTask: async (uid: number) => ({
        status: tasks.get(uid)?.startsWith(failAction ?? "\u0000") ? "failed" : "succeeded",
        error: { message: "simulated task failure" },
      }),
    },
    index: (name: string) => ({
      updateSettings: () => task(`settings:${name}`),
      addDocuments: () => task(`documents:${name}`),
      deleteDocuments: () => task(`deleteDocuments:${name}`),
    }),
  };
  Object.assign(adapter, { adminClient });
  return { adapter, actions };
}

const document = {
  id: "placeholder",
  mcp_name: "example/server",
  display_name: "Example",
  description: "Example server",
} as SearchDocument;

test("failed staged indexing leaves live Meilisearch indexes untouched", async () => {
  const { adapter, actions } = mockAdapter("documents:");
  await assert.rejects(() => adapter.replaceAll([document], []), /simulated task failure/);
  assert.equal(actions.includes("swap"), false);
  assert.equal(actions.some((action) => action === "delete:mcp_servers" || action === "delete:mcp_tools"), false);
  assert.equal(actions.filter((action) => action.startsWith("delete:")).length, 2);
});

test("successful staged indexing swaps both indexes before cleanup", async () => {
  const { adapter, actions } = mockAdapter();
  await adapter.replaceAll([document], []);
  const swapAt = actions.indexOf("swap");
  assert.ok(swapAt > 0);
  assert.ok(actions.slice(0, swapAt).some((action) => action.startsWith("documents:")));
  assert.ok(actions.slice(swapAt + 1).every((action) => action.startsWith("delete:")));
});

test("failed delete task is surfaced instead of treated as unsupported filter", async () => {
  const { adapter, actions } = mockAdapter("deleteDocuments:");
  await assert.rejects(() => adapter.removeToolsByServer("example/server"), /simulated task failure/);
  assert.equal(actions.length, 1);
});

function mockSearchAdapter(search: (call: number) => Promise<unknown>) {
  const adapter = new MeiliSearchAdapter({
    url: "http://localhost:7700",
    searchKey: "",
    adminKey: "",
    indexName: "mcp_servers",
  });
  let calls = 0;
  const fakeIndex = {
    search: async () => {
      calls += 1;
      return search(calls);
    },
  };
  Object.assign(adapter, { searchClient: { index: () => fakeIndex } });
  return { adapter, calls: () => calls };
}

test("transient Meilisearch timeouts are retried before failing a search", async () => {
  const { adapter, calls } = mockSearchAdapter((call) => {
    if (call < 3) {
      throw Object.assign(new Error("408: Request Timeout"), { httpStatus: 408 });
    }
    return Promise.resolve({ hits: [], estimatedTotalHits: 0 });
  });
  const result = await adapter.search("query");
  assert.equal(calls(), 3);
  assert.equal(result.total, 0);
});

test("non-transient search errors are not retried", async () => {
  const { adapter, calls } = mockSearchAdapter(() => {
    throw Object.assign(new Error("invalid filter"), { httpStatus: 400 });
  });
  await assert.rejects(() => adapter.search("query"), /invalid filter/);
  assert.equal(calls(), 1);
});

// ---------------------------------------------------------------------------
// Listings (getIndexList / getAllDocuments) — pagination, retry, coalescing
// ---------------------------------------------------------------------------

function mockListingAdapter(
  pages: Array<Array<Record<string, unknown>>> | ((call: number) => Array<Record<string, unknown>>),
) {
  const adapter = new MeiliSearchAdapter({
    url: "http://localhost:7700",
    searchKey: "",
    adminKey: "",
    indexName: "mcp_servers",
  });
  const calls: Array<Record<string, unknown>> = [];
  const fakeIndex = {
    getDocuments: (params: Record<string, unknown>) => {
      calls.push(params);
      const page = typeof pages === "function" ? pages(calls.length) : (pages[calls.length - 1] ?? []);
      return Promise.resolve({ results: page });
    },
  };
  Object.assign(adapter, { adminClient: { index: () => fakeIndex } });
  return { adapter, calls: () => calls };
}

test("getIndexList pages until exhausted and projects only listing fields", async () => {
  const { adapter, calls } = mockListingAdapter([
    [
      { id: "a", mcp_name: "mock/a", updated_at: "t1", content_hash: "h1", has_vector: true },
      { id: "b", mcp_name: "mock/b", updated_at: "t2", content_hash: "h2" },
    ],
    [{ id: "c", mcp_name: "mock/c", updated_at: "t3", content_hash: "h3", _vectors: {} }],
    [],
  ]);
  const list = await adapter.getIndexList();
  assert.equal(calls().length, 3);
  assert.equal(calls()[0].limit, 5000);
  assert.deepEqual(calls()[0].fields, ["id", "mcp_name", "updated_at", "content_hash", "has_vector"]);
  assert.deepEqual(list, [
    { id: "mock/a", updated_at: "t1", content_hash: "h1", has_vector: true },
    { id: "mock/b", updated_at: "t2", content_hash: "h2", has_vector: false },
    { id: "mock/c", updated_at: "t3", content_hash: "h3", has_vector: true },
  ]);
});

test("transient listing failures are retried before failing getIndexList", async () => {
  const { adapter, calls } = mockListingAdapter((call) => {
    if (call === 1) throw Object.assign(new Error("408: Request Timeout"), { httpStatus: 408 });
    if (call === 2) return [{ id: "a", mcp_name: "mock/a", updated_at: "t1", content_hash: "h1" }];
    return [];
  });
  const list = await adapter.getIndexList();
  assert.equal(calls().length, 3);
  assert.equal(list.length, 1);
});

test("non-transient listing errors are not retried", async () => {
  const { adapter, calls } = mockListingAdapter(() => {
    throw Object.assign(new Error("invalid request"), { httpStatus: 400 });
  });
  await assert.rejects(() => adapter.getIndexList(), /invalid request/);
  assert.equal(calls().length, 1);
});

test("concurrent getIndexList calls share one backend scan", async () => {
  const entry = { id: "a", mcp_name: "mock/a", updated_at: "t1", content_hash: "h1" };
  const { adapter, calls } = mockListingAdapter((call) => {
    if (call === 1 || call === 3) return [entry];
    return [];
  });
  const [first, second] = await Promise.all([adapter.getIndexList(), adapter.getIndexList()]);
  assert.equal(calls().length, 2); // one scan (page + empty terminator), not two
  assert.deepEqual(first, second);
  await adapter.getIndexList();
  assert.equal(calls().length, 4); // a later call re-scans
});

test("getAllDocuments exports in memory-bounded pages without projection", async () => {
  const { adapter, calls } = mockListingAdapter([[{ id: "a", mcp_name: "mock/a" }], []]);
  const docs = await adapter.getAllDocuments();
  assert.equal(calls()[0].limit, 1000);
  assert.equal(calls()[0].fields, undefined);
  assert.equal(docs.length, 1);
});

// ---------------------------------------------------------------------------
// userProvided embedder opt-out — Meilisearch rejects the WHOLE batch with
// `vector_embedding_error` if any document lacks a usable `_vectors.default`.
// Every document write path must therefore send `_vectors.default: null` for
// documents without vectors (prod incident 2026-10-18: incremental sync
// wiped server tool docs because their unembedded tail poisoned the batch).
// ---------------------------------------------------------------------------

function mockCaptureAdapter() {
  const adapter = new MeiliSearchAdapter({
    url: "http://localhost:7700",
    searchKey: "",
    adminKey: "",
    indexName: "mcp_servers",
    toolIndexName: "mcp_tools",
    toolIndexEnabled: true,
  });
  const tasks = new Map<number, string>();
  let nextTask = 1;
  const task = (action: string) => {
    const taskUid = nextTask++;
    tasks.set(taskUid, action);
    return { taskUid };
  };
  const captured: Array<{ index: string; documents: Array<Record<string, unknown>> }> = [];
  const adminClient = {
    createIndex: (name: string) => task(`create:${name}`),
    deleteIndex: (name: string) => task(`delete:${name}`),
    swapIndexes: () => task("swap"),
    tasks: {
      waitForTask: async (uid: number) => ({ status: tasks.has(uid) ? "succeeded" : "failed", error: null }),
    },
    index: (name: string) => ({
      updateSettings: () => task(`settings:${name}`),
      addDocuments: (documents: Array<Record<string, unknown>>) => {
        captured.push({ index: name, documents });
        return task(`documents:${name}`);
      },
      deleteDocuments: () => task(`deleteDocuments:${name}`),
    }),
  };
  Object.assign(adapter, { adminClient });
  return { adapter, captured };
}

function toolDoc(id: string, vectors?: number[]): ToolDocument {
  return {
    id,
    server_mcp_name: "example/server",
    server_display_name: "Example",
    tool_name: id,
    tool_description: `Tool ${id}`,
    compact_schema: "{}",
    tags: [],
    ...(vectors ? { _vectors: { default: vectors } } : {}),
  };
}

test("indexTools opts documents without vectors out of the userProvided embedder", async () => {
  const { adapter, captured } = mockCaptureAdapter();
  await adapter.indexTools([toolDoc("t1", [0.1, 0.2, 0.3]), toolDoc("t2")]);
  assert.equal(captured.length, 1);
  const [withVector, withoutVector] = captured[0].documents as Array<{ _vectors: Record<string, unknown> }>;
  assert.deepEqual(withVector._vectors, { default: [0.1, 0.2, 0.3] });
  assert.equal(withoutVector._vectors.default, null);
});

test("the vector opt-out preserves other embedder keys", async () => {
  const { adapter, captured } = mockCaptureAdapter();
  const doc: ToolDocument = { ...toolDoc("t3"), _vectors: { mini: [1, 2] } };
  await adapter.indexTools([doc]);
  const [sent] = captured[0].documents as Array<{ _vectors: Record<string, unknown> }>;
  assert.deepEqual(sent._vectors, { mini: [1, 2], default: null });
});

test("server writes carry the same vector opt-out", async () => {
  const { adapter, captured } = mockCaptureAdapter();
  const doc = { id: "placeholder", mcp_name: "example/server", display_name: "Example" } as SearchDocument;
  await adapter.index([doc]);
  assert.equal(captured.length, 1);
  const [sent] = captured[0].documents as Array<{ _vectors: Record<string, unknown> }>;
  assert.equal(sent._vectors.default, null);
});

test("staged replaceAll writes carry the vector opt-out", async () => {
  const { adapter, captured } = mockCaptureAdapter();
  await adapter.replaceAll(
    [{ id: "placeholder", mcp_name: "example/server", display_name: "Example" } as SearchDocument],
    [toolDoc("t1"), toolDoc("t2", [0.1])],
  );
  const staged = captured.filter((entry) => entry.index.includes("_stage_"));
  assert.equal(staged.length, 2);
  const serverDocs = staged.find((entry) => entry.index.startsWith("mcp_servers_stage"))!.documents as Array<{ _vectors: Record<string, unknown> }>;
  const toolDocs = staged.find((entry) => entry.index.startsWith("mcp_tools_stage"))!.documents as Array<{ _vectors: Record<string, unknown> }>;
  assert.equal(serverDocs[0]._vectors.default, null);
  assert.equal(toolDocs[0]._vectors.default, null);
  assert.deepEqual(toolDocs[1]._vectors.default, [0.1]);
});

test("custom catalogs keep tool indexes and embedding metadata isolated", async () => {
  const { loadConfig } = await import("../src/config.js");
  assert.equal(loadConfig({ MEILI_INDEX_NAME: "catalog_a" }).toolIndexName, "catalog_a_tools");
  assert.equal(loadConfig({ MEILI_INDEX_NAME: "catalog_b" }).toolIndexName, "catalog_b_tools");
  assert.equal(loadConfig({}).toolIndexName, "mcp_tools");
  const seen: string[] = [];
  for (const name of ["catalog_a", "catalog_b", "mcp_servers"]) {
    const adapter = new MeiliSearchAdapter({ url: "http://localhost:7700", searchKey: "", adminKey: "", indexName: name });
    Object.assign(adapter, { adminClient: { index: (indexName: string) => { seen.push(indexName); return { getDocument: async () => null }; } } });
    await adapter.readEmbeddingMeta();
  }
  assert.deepEqual(seen, ["catalog_a_meta", "catalog_b_meta", "toolhub_meta"]);
});

test("server access filters become engine filter expressions", async () => {
  const { serverAccessFilters } = await import("../src/adapters/meilisearch.js");
  assert.deepEqual(serverAccessFilters(undefined), []);
  assert.deepEqual(serverAccessFilters({ excludeUnhealthy: true, noLogin: true }), [`health_status NOT IN ["unhealthy", "empty"]`, `auth_status = "open"`]);
  assert.deepEqual(serverAccessFilters({ auth: ["open", "partial"] }), [`auth_status IN ["open", "partial"]`]);
  assert.deepEqual(serverAccessFilters({ auth: ["unknown"] }), [`(auth_status NOT EXISTS OR auth_status = "unknown")`]);
  assert.deepEqual(serverAccessFilters({ auth: ["open", "bad\" OR 1"] }), [`auth_status IN ["open"]`], "only label-shaped values reach the filter");
});

test("an index whose settings predate auth_status filtering still answers, filtered after retrieval", async () => {
  const params: Array<Record<string, unknown>> = [];
  const adapter = new MeiliSearchAdapter({ url: "http://localhost:7700", searchKey: "", adminKey: "", indexName: "mcp_servers" });
  const fakeIndex = {
    search: async (_q: unknown, p: Record<string, unknown>) => {
      params.push(JSON.parse(JSON.stringify(p)));
      if (params.length === 1) {
        throw Object.assign(new Error("Attribute `auth_status` is not filterable. Available filterable attributes are: `health_status, provider, tags`."), { code: "invalid_search_filter" });
      }
      return { hits: [{ id: "a", mcp_name: "a", display_name: "A" }], estimatedTotalHits: 1 };
    },
  };
  Object.assign(adapter, { searchClient: { index: () => fakeIndex } });
  const result = await adapter.search("weather", { noLogin: true, provider: "acme" });
  assert.equal(result.hits.length, 1);
  assert.equal(result.accessFiltered, undefined, "the service must not trust the engine count");
  assert.deepEqual(params[0].filter, [`provider = "acme"`, `auth_status = "open"`]);
  assert.deepEqual(params[1].filter, [`provider = "acme"`]);
});

test("backfill lease: only a missing document reads as free; other errors are not 'nobody is running'", async () => {
  const adapter = new MeiliSearchAdapter({ url: "http://localhost:7700", searchKey: "", adminKey: "", indexName: "mcp_servers" });
  let failure: unknown;
  let seen = "";
  (adapter as unknown as { adminClient: unknown }).adminClient = {
    index: (name: string) => ({ getDocument: async (id: string) => { seen = `${name}/${id}`; if (failure) throw failure; return { id, owner: "o", startedAt: "s", seenAt: "t", done: 1, total: 2 }; } }),
  };
  assert.deepStrictEqual(await adapter.readBackfillLease(), { owner: "o", startedAt: "s", seenAt: "t", done: 1, total: 2 });
  assert.strictEqual(seen, "toolhub_meta/label_backfill");
  failure = Object.assign(new Error("Document `label_backfill` not found."), { cause: { code: "document_not_found" } });
  assert.strictEqual(await adapter.readBackfillLease(), null);
  failure = Object.assign(new Error("Index `toolhub_meta` not found."), { cause: { code: "index_not_found" } });
  assert.strictEqual(await adapter.readBackfillLease(), null);
  failure = new Error("fetch failed");
  await assert.rejects(adapter.readBackfillLease(), /fetch failed/);
});

test("serverSettings & toolSettings drop bloated fields from lexical search while keeping them displayed", async () => {
  const { serverSettings, toolSettings, isLegacyVectorStoreVersion, managedSettingsMatch } = await import("../src/adapters/meilisearch.js");

  const srvWithTools = serverSettings(384, { toolIndexEnabled: true });
  assert.equal((srvWithTools.searchableAttributes as string[]).includes("capabilities"), false);
  assert.equal((srvWithTools.displayedAttributes as string[]).includes("capabilities"), true);
  assert.equal((srvWithTools.embedders as any).default.binaryQuantized, undefined);

  const srvWithoutTools = serverSettings(384, { toolIndexEnabled: false });
  assert.equal((srvWithoutTools.searchableAttributes as string[]).includes("capabilities"), true);

  const tools = toolSettings(384);
  assert.equal((tools.searchableAttributes as string[]).includes("compact_schema"), false);
  assert.equal((tools.displayedAttributes as string[]).includes("compact_schema"), true);

  const bqTools = toolSettings(384, { binaryQuantized: true });
  assert.equal((bqTools.embedders as any).default.binaryQuantized, true);

  assert.equal(isLegacyVectorStoreVersion("1.11.3"), true);
  assert.equal(isLegacyVectorStoreVersion("1.13.0"), false);
  assert.equal(isLegacyVectorStoreVersion("1.60.1"), false);

  // Meilisearch sorts filterable/sortable attributes alphabetically and adds extra keys.
  assert.equal(
    managedSettingsMatch(
      {
        ...srvWithTools,
        filterableAttributes: [...(srvWithTools.filterableAttributes as string[])].sort(),
        extraFieldFromNewMeili: true,
      },
      srvWithTools,
    ),
    true,
  );
  assert.equal(
    managedSettingsMatch(
      { ...srvWithTools, searchableAttributes: ["mcp_name", "capabilities"] },
      srvWithTools,
    ),
    false,
  );
});

test("cleanupStaleStagingIndexes deletes only old orphaned staging indexes", async () => {
  const adapter = new MeiliSearchAdapter({ url: "http://localhost:7700", searchKey: "", adminKey: "", indexName: "mcp_servers" });
  const deleted: string[] = [];
  const oldIso = new Date(Date.now() - 48 * 3600_000).toISOString();
  const freshIso = new Date(Date.now() - 10 * 60_000).toISOString();
  Object.assign(adapter, {
    adminClient: {
      getRawIndexes: async () => ({
        results: [
          { uid: "mcp_servers", createdAt: oldIso },
          { uid: "mcp_tools", createdAt: oldIso },
          { uid: "mcp_servers_stage_old", createdAt: oldIso },
          { uid: "mcp_tools_stage_fresh", createdAt: freshIso },
          { uid: "unrelated_stage_old", createdAt: oldIso },
        ],
      }),
      deleteIndex: async (uid: string) => {
        deleted.push(uid);
        return { taskUid: deleted.length };
      },
      tasks: {
        waitForTask: async () => ({ status: "succeeded", error: null }),
      },
    },
  });

  const removed = await adapter.cleanupStaleStagingIndexes(24 * 3600_000);
  assert.deepEqual(removed, ["mcp_servers_stage_old"]);
  assert.deepEqual(deleted, ["mcp_servers_stage_old"]);
});

test("searchTools reports lexicalTotal for hybrid and non-hybrid queries and fails open", async () => {
  const calls: Array<Record<string, unknown>> = [];
  let failLexical = false;
  const adapter = new MeiliSearchAdapter({
    url: "http://localhost:7700",
    searchKey: "",
    adminKey: "",
    indexName: "mcp_servers",
    toolIndexName: "mcp_tools",
  });
  Object.assign(adapter, {
    searchClient: {
      index: () => ({
        search: async (_q: unknown, params: Record<string, unknown>) => {
          calls.push(params);
          if (params.limit === 0) {
            if (failLexical) throw Object.assign(new Error("boom"), { httpStatus: 400 });
            return { hits: [], estimatedTotalHits: 0, processingTimeMs: 1 };
          }
          return {
            hits: [{ id: "t1", server_mcp_name: "s/a", tool_name: "foo" }],
            estimatedTotalHits: 999,
            processingTimeMs: 5,
          };
        },
      }),
    },
  });

  // Hybrid query: runs parallel/follow-up limit=0 lexical query with same filter
  const hybridRes = await adapter.searchTools("zzqxj blorpt", {
    vector: [0.1, 0.2],
    tags: ["web"],
    limit: 5,
  });
  assert.equal(hybridRes.lexicalTotal, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].limit, 0);
  assert.equal(calls[1].filter, 'tags = "web"');
  assert.equal(calls[1].hybrid, undefined);

  // Non-hybrid query: reuses estimatedTotalHits without an extra request
  calls.length = 0;
  const lexRes = await adapter.searchTools("foo", { limit: 5 });
  assert.equal(lexRes.lexicalTotal, 999);
  assert.equal(calls.length, 1);

  // Lexical count failure: leaves lexicalTotal undefined so callers fail open
  calls.length = 0;
  failLexical = true;
  const failOpenRes = await adapter.searchTools("foo", { vector: [0.1, 0.2], limit: 5 });
  assert.equal(failOpenRes.lexicalTotal, undefined);
});



