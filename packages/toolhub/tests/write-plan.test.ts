import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { MeiliSearchAdapter } from "../src/adapters/meilisearch.js";
import { MemorySearchAdapter } from "../src/adapters/memory.js";
import type { DocumentPatch, SearchDocument, StoredEmbedding, ToolDocument } from "../src/adapters/types.js";
import { loadConfig } from "../src/config.js";
import type { EmbeddingProvider } from "../src/embedder.js";
import { Indexer } from "../src/indexer.js";
import { SearchService } from "../src/search-service.js";
import { createApp } from "../src/server.js";
import { planWrite } from "../src/write-plan.js";

// Writing a vector costs the search backend up to a minute per task, however
// few documents it carries. A push must write vectors only where a text
// changed, and leave everything else as a small write or no write at all.

const quiet = { info() {}, warn() {}, error() {} };

const embedder: EmbeddingProvider = {
  provider: "local",
  model: "fake-model",
  dimensions: 2,
  maxInputChars: 2048,
  async embedDocument(text) { return [text.length, 1]; },
  async embedQuery(text) { return [text.length, 1]; },
  async embedMany(texts) { return texts.map((t) => [t.length, 1]); },
};

/** A memory index that reads and patches stored documents like the MeiliSearch adapter, and logs every write. */
class PatchingAdapter extends MemorySearchAdapter {
  writes: string[] = [];
  failPatches = false;

  private static split(doc: object): StoredEmbedding {
    const { _vectors, ...fields } = structuredClone(doc) as Record<string, unknown> & { _vectors?: { default?: number[] } };
    return { semantic_hash: fields.semantic_hash as string, semantic_text: fields.semantic_text as string, vector: _vectors?.default ?? null, fields };
  }
  override async readServerEmbeddings(names: string[]) {
    const out = new Map<string, StoredEmbedding>();
    for (const name of names) {
      const doc = await this.getByName(name);
      if (doc) out.set(name, PatchingAdapter.split(doc));
    }
    return out;
  }
  override async readToolEmbeddings(names: string[]) {
    const out = new Map<string, StoredEmbedding>();
    for (const doc of await this.getAllToolDocuments()) if (names.includes(doc.server_mcp_name)) out.set(doc.id, PatchingAdapter.split(doc));
    return out;
  }
  async patchDocuments(kind: "servers" | "tools", patches: DocumentPatch[]) {
    if (this.failPatches) throw new Error("simulated patch failure");
    this.writes.push(`patch ${kind} ${patches.length}: ${[...new Set(patches.flatMap((p) => Object.keys(p.fields)))].sort().join(",")}`);
    for (const { ref, fields } of patches) {
      const doc = kind === "servers" ? await this.getByName(ref) : (await this.getAllToolDocuments()).find((t) => t.id === ref);
      assert.ok(doc, `patched ${kind} document exists: ${ref}`);
      Object.assign(doc, structuredClone(fields));
    }
  }
  override async index(docs: SearchDocument[]) { this.writes.push(`write servers ${docs.length}`); await super.index(docs); }
  override async indexTools(docs: ToolDocument[]) { this.writes.push(`write tools ${docs.length}`); await super.indexTools(docs); }
  override async deleteTools(ids: string[]) { this.writes.push(`delete tools ${ids.length}`); await super.deleteTools(ids); }
  async vectors() {
    return [...(await this.getAllDocuments()), ...(await this.getAllToolDocuments())].map((d) => JSON.stringify(d._vectors));
  }
}

function server(name = "weather", overrides: Record<string, unknown> = {}) {
  return {
    mcp_name: name,
    display_name: name,
    description: "Forecasts for any city.",
    tags: ["weather"],
    health_status: "healthy",
    updated_at: "2026-12-01T00:00:00.000Z",
    capabilities: { tools: [
      { name: "forecast", description: "Forecast for a city", inputSchema: { type: "object", properties: { city: { type: "string" } } } },
      { name: "alerts", description: "Weather alerts" },
    ] },
    ...overrides,
  };
}

async function setup(...names: string[]) {
  const adapter = new PatchingAdapter();
  const push = (docs: unknown[], options = {}, indexer = new Indexer(adapter, embedder, quiet)) => indexer.indexBatch(docs, true, options);
  await push(names.map((n) => server(n)));
  adapter.writes = [];
  return { adapter, push };
}

test("planWrite: unchanged, patch and replace", () => {
  const stored = { id: "x", mcp_name: "a", tags: ["b"], updated_at: "1", content_hash: "h", health_status: "healthy", capabilities: { tools: [{ name: "t", z: 1 }] } };
  const next = { mcp_name: "a", tags: ["b"], updated_at: "1", content_hash: "h", health_status: "healthy", description: undefined, capabilities: { tools: [{ z: 1, name: "t" }] }, _vectors: { default: [1] } };
  assert.deepEqual(planWrite(next, stored, true), { kind: "unchanged" }, "key order, undefined fields and the vector do not count");
  assert.deepEqual(planWrite({ ...next, updated_at: "2" }, stored, true), { kind: "patch", fields: { updated_at: "2" }, stampsOnly: true });
  assert.deepEqual(planWrite({ ...next, updated_at: "2", health_status: "unhealthy" }, stored, true), { kind: "patch", fields: { updated_at: "2", health_status: "unhealthy" }, stampsOnly: false });
  assert.equal(planWrite({ ...next, tags: ["b", "c"] }, stored, true).kind, "patch");
  assert.equal(planWrite(next, stored, false).kind, "replace", "the stored vector is not the right one");
  assert.equal(planWrite(next, undefined, true).kind, "replace", "nothing stored");
  assert.equal(planWrite(next, { ...stored, auth_status: "open" }, true).kind, "replace", "a field to take away needs a whole write");
  assert.equal(planWrite(next, { ...stored, decided: null }, true).kind, "unchanged", "a stored null is no field");
});

test("a fact-only change writes no vector, and only the fields that changed", async () => {
  const { adapter, push } = await setup("weather");
  const before = await adapter.vectors();
  await push([server("weather", { popularity: 7, updated_at: "2026-12-02T00:00:00.000Z" })]);
  assert.deepEqual(adapter.writes, [
    "patch tools 2: content_hash,server_health_last_checked,server_popularity,updated_at",
    "patch servers 1: content_hash,popularity,updated_at",
  ]);
  assert.deepEqual(await adapter.vectors(), before, "vectors stay");
  assert.equal((await adapter.getByName("weather"))?.popularity, 7);
});

test("a listing that only got a new date writes one stamp, and none of its tools", async () => {
  const { adapter, push } = await setup("weather");
  const result = await push([server("weather", { updated_at: "2026-12-02T00:00:00.000Z" })]);
  assert.deepEqual(adapter.writes, ["patch servers 1: updated_at"]);
  assert.equal((await adapter.getByName("weather"))?.updated_at, "2026-12-02T00:00:00.000Z", "the next diff sees it as current");
  assert.deepEqual([result.indexed, result.toolsIndexed, result.vectorsReused], [1, 2, 3]);
});

test("one checked tool rewrites that tool, not its neighbours", async () => {
  const { adapter, push } = await setup("weather");
  const doc = server("weather", { updated_at: "2026-12-02T00:00:00.000Z" });
  (doc.capabilities.tools[0] as Record<string, unknown>).checked_call = { outcome: "ok", at: "2026-12-02T00:00:00.000Z" };
  await push([doc]);
  assert.deepEqual(adapter.writes, [
    "patch tools 1: checked_call,content_hash,server_health_last_checked,updated_at",
    "patch servers 1: capabilities,content_hash,updated_at",
  ]);
});

test("new text is written whole, with its vector", async () => {
  const { adapter, push } = await setup("weather");
  const doc = server("weather");
  doc.capabilities.tools[1].description = "Severe weather alerts";
  await push([doc]);
  assert.deepEqual(adapter.writes, ["write tools 1", "patch servers 1: capabilities,content_hash"]);
});

test("a patch that fails falls back to whole writes", async () => {
  const { adapter, push } = await setup("weather");
  adapter.failPatches = true;
  await push([server("weather", { popularity: 7 })]);
  assert.deepEqual(adapter.writes, ["write tools 2", "write servers 1"]);
  assert.ok((await adapter.getByName("weather"))?.has_vector);
});

test("the server document is written last: a failed tool write leaves the old date, so the server is sent again", async () => {
  const { adapter, push } = await setup("weather");
  adapter.indexTools = async () => { throw new Error("simulated failure"); };
  const doc = server("weather", { updated_at: "2026-12-02T00:00:00.000Z" });
  doc.capabilities.tools[1].description = "Severe weather alerts";
  await assert.rejects(() => push([doc]), /simulated failure/);
  assert.equal((await adapter.getByName("weather"))?.updated_at, "2026-12-01T00:00:00.000Z");
});

test("a push over several requests writes its vectors once, at the end", async () => {
  const { adapter, push } = await setup("a", "b", "c");
  const indexer = new Indexer(adapter, embedder, quiet);
  const changed = (name: string, text: string) => server(name, { description: text, updated_at: "2026-12-02T00:00:00.000Z" });

  let result = await push([changed("a", "New text A"), server("b", { popularity: 3 })], { more: true }, indexer);
  assert.deepEqual([result.indexed, result.pending], [1, 1]);
  assert.ok(adapter.writes.every((w) => w.startsWith("patch")), "only the fact-only server is written");
  assert.equal((await adapter.getByName("a"))?.updated_at, "2026-12-01T00:00:00.000Z", "a held server still counts as outdated");

  result = await push([changed("c", "New text C"), changed("a", "Newer text A")], { more: true }, indexer);
  assert.deepEqual([result.indexed, result.pending], [0, 2]);

  adapter.writes = [];
  result = await push([], { more: false }, indexer);
  assert.deepEqual([result.indexed, result.pending], [2, 0]);
  assert.deepEqual(adapter.writes, ["write servers 2"], "one write for both (their tools did not change)");
  assert.equal((await adapter.getByName("a"))?.description, "Newer text A", "the latest version wins");
  assert.equal((await push([], {}, indexer)).indexed, 0, "nothing is left");
});

test("a held server that is removed meanwhile is not written back", async () => {
  const { adapter, push } = await setup("a");
  const indexer = new Indexer(adapter, embedder, quiet);
  await push([server("a", { description: "New text" })], { more: true }, indexer);
  await indexer.remove("a");
  await push([], {}, indexer);
  assert.equal(await adapter.getByName("a"), null);
});

test("a removed tool is held and deleted with its server, not early", async () => {
  const { adapter, push } = await setup("a", "b");
  const indexer = new Indexer(adapter, embedder, quiet);
  const fewer = server("a");
  fewer.capabilities.tools.pop();
  await push([fewer, server("b", { popularity: 3 })], { more: true }, indexer);
  assert.equal((await adapter.listToolIdsByServers(["a"])).length, 2);
  await push([], {}, indexer);
  assert.equal((await adapter.listToolIdsByServers(["a"])).length, 1);
  assert.equal((await adapter.listToolIdsByServers(["b"])).length, 2);
});

test("a huge push does not pile up in memory", async () => {
  const { adapter, push } = await setup("a");
  const indexer = new Indexer(adapter, embedder, quiet);
  const tools = Array.from({ length: 2_100 }, (_, i) => ({ name: `t${i}`, description: `Tool ${i}` }));
  const result = await push([server("big", { capabilities: { tools } })], { more: true }, indexer);
  assert.deepEqual([result.indexed, result.pending], [1, 0]);
  assert.equal(await adapter.getToolDocumentCount(), 2_102);
});

test("POST /admin/sync: `more` holds vector work back, an empty last request writes it", async () => {
  const adapter = new PatchingAdapter();
  const config = loadConfig({ SEARCH_BACKEND: "memory", PORT: "7600", SEARCH_ADMIN_TOKEN: "test-token" });
  const app = createApp(new SearchService(adapter, config, quiet, embedder), config);
  const sync = async (body: unknown) => {
    const res = await app.request("/admin/sync", { method: "POST", headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const first = await sync({ upsert: [server("weather")], more: true });
  assert.deepEqual([first.status, first.body.indexed, first.body.pending], [200, 0, 1]);
  assert.equal(await adapter.getByName("weather"), null);
  const last = await sync({ upsert: [], delete: [], more: false });
  assert.deepEqual([last.status, last.body.indexed, last.body.pending], [200, 1, 0]);
  assert.ok(await adapter.getByName("weather"));
  assert.equal((await sync({ upsert: [], delete: [] })).status, 400, "an empty request without `more` is still a mistake");
});

test("POST /admin/sync: a slow last request answers in time and goes on writing", async () => {
  const adapter = new PatchingAdapter();
  let finish!: () => void;
  const slow = new Promise<void>((resolve) => { finish = resolve; });
  const index = adapter.index.bind(adapter);
  adapter.index = async (docs) => { await slow; await index(docs); };
  const config = loadConfig({ SEARCH_BACKEND: "memory", PORT: "7600", SEARCH_ADMIN_TOKEN: "test-token", TOOLHUB_SYNC_ANSWER_MS: "50" });
  const app = createApp(new SearchService(adapter, config, quiet, embedder), config);
  const sync = (body: unknown) =>
    app.request("/admin/sync", { method: "POST", headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" }, body: JSON.stringify(body) });

  const answer = await sync({ upsert: [server("weather")], more: false });
  assert.equal(answer.status, 202);
  assert.deepEqual(await answer.json(), { success: true, unfinished: true, indexed: 0, skipped: 0 });
  assert.equal(await adapter.getByName("weather"), null, "not written yet");
  assert.equal((await sync({ upsert: [server("other")] })).status, 503, "no second writer meanwhile");

  finish();
  for (let i = 0; i < 100 && !(await adapter.getByName("weather")); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(await adapter.getByName("weather"), "written after the answer");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await sync({ upsert: [server("other")] })).status, 200, "free again");
});

test("POST /admin/sync: a failure after the answer frees the index for the next push", async () => {
  const adapter = new PatchingAdapter();
  const index = adapter.index.bind(adapter);
  let failing = true;
  adapter.index = async (docs) => {
    if (!failing) return index(docs);
    await new Promise((r) => setTimeout(r, 60));
    throw new Error("simulated failure");
  };
  const config = loadConfig({ SEARCH_BACKEND: "memory", PORT: "7600", SEARCH_ADMIN_TOKEN: "test-token", TOOLHUB_SYNC_ANSWER_MS: "20" });
  const app = createApp(new SearchService(adapter, config, quiet, embedder), config);
  const sync = (body: unknown) =>
    app.request("/admin/sync", { method: "POST", headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await sync({ upsert: [server("weather")], more: false })).status, 202);
  await new Promise((r) => setTimeout(r, 120));
  failing = false;
  assert.equal((await sync({ upsert: [server("weather")] })).status, 200);
  assert.ok(await adapter.getByName("weather"));
});

test("MeiliSearch: a patch is a partial update without any vector; stored fields come with the vector", async () => {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const http = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const path = req.url!.split("?")[0];
      calls.push({ method: req.method!, path, body: raw ? JSON.parse(raw) : undefined });
      const doc = { id: "t1", server_mcp_name: "weather", tool_name: "forecast", semantic_hash: "h", _vectors: { default: { embeddings: [[1, 2]], regenerate: false } } };
      const answer = path.startsWith("/tasks/") ? { uid: 1, status: "succeeded", error: null, enqueuedAt: "2026-12-01T00:00:00Z", startedAt: "2026-12-01T00:00:00Z", finishedAt: "2026-12-01T00:00:00Z", details: {} }
        : path.endsWith("/fetch") ? { results: [doc], offset: 0, limit: 500, total: 1 }
        : req.method === "GET" ? { ...doc, mcp_name: "weather" }
        : { taskUid: 1, indexUid: "x", status: "enqueued", type: "documentAdditionOrUpdate", enqueuedAt: "2026-12-01T00:00:00Z" };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  try {
    const adapter = new MeiliSearchAdapter({ url: `http://127.0.0.1:${(http.address() as { port: number }).port}`, searchKey: "", adminKey: "", indexName: "mcp_servers" });
    await adapter.patchDocuments("servers", [{ ref: "Weather", fields: { updated_at: "2" } }]);
    await adapter.patchDocuments("tools", [{ ref: "t1", fields: { health_status: "unhealthy" } }]);
    const [serverWrite, toolWrite] = calls.filter((c) => c.path.endsWith("/documents"));
    assert.deepEqual([serverWrite.method, serverWrite.path], ["PUT", "/indexes/mcp_servers/documents"], "PUT merges, POST would replace");
    assert.match(serverWrite.body[0].id, /^s_[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(serverWrite.body[0]).sort(), ["id", "updated_at"], "no _vectors key: null would delete the stored vector");
    assert.deepEqual([toolWrite.method, toolWrite.path, toolWrite.body], ["PUT", "/indexes/mcp_tools/documents", [{ health_status: "unhealthy", id: "t1" }]]);

    const stored = (await adapter.readServerEmbeddings(["weather"])).get("weather")!;
    assert.deepEqual(stored.vector, [1, 2]);
    assert.deepEqual(stored.fields, { id: "t1", mcp_name: "weather", server_mcp_name: "weather", tool_name: "forecast", semantic_hash: "h" });
    assert.equal((await adapter.readToolEmbeddings(["weather"])).get("t1")?.fields?.tool_name, "forecast");
  } finally {
    http.close();
  }
});
