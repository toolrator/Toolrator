import { test } from "node:test";
import assert from "node:assert/strict";
import { MemorySearchAdapter } from "../src/adapters/memory.js";
import { Indexer } from "../src/indexer.js";
import type { EmbeddingProvider } from "../src/embedder.js";

// 1.4: facts on a search document change without embedding it again.

function countingEmbedder(dimensions = 384) {
  const embedded: string[] = [];
  const embedder: EmbeddingProvider = {
    provider: "local",
    model: "fake-model",
    dimensions,
    maxInputChars: 2048,
    async embedDocument(text) { embedded.push(text); return [text.length]; },
    async embedQuery(text) { return [text.length]; },
    async embedMany(texts) { embedded.push(...texts); return texts.map((t) => [t.length, 1]); },
  };
  return { embedder, embedded };
}

const quiet = { info() {}, warn() {}, error() {} };

function server(overrides: Record<string, unknown> = {}) {
  return {
    mcp_name: "weather",
    display_name: "Weather",
    description: "Forecasts for any city.",
    provider: "Acme",
    tags: ["weather"],
    health_status: "healthy",
    capabilities: { tools: [
      { name: "forecast", description: "Forecast for a city", inputSchema: { type: "object", properties: { city: { type: "string" } } } },
      { name: "alerts", description: "Weather alerts" },
    ] },
    ...overrides,
  };
}

test("a fact-only change (health, login, popularity) embeds nothing and keeps the stored vectors", async () => {
  const adapter = new MemorySearchAdapter();
  const { embedder, embedded } = countingEmbedder();
  // A new Indexer per pass: its in-process vector cache must not hide what is embedded.
  const indexer = { indexBatch: (docs: unknown[]) => new Indexer(adapter, embedder, quiet).indexBatch(docs) };

  const first = await indexer.indexBatch([server()]);
  assert.equal(embedded.length, 3, "server + two tools embedded the first time");
  assert.equal(first.vectorsReused, 0);
  const before = await adapter.readVectors("tools", (await adapter.listToolIdsByServers(["weather"])));

  embedded.length = 0;
  const second = await indexer.indexBatch([server({ health_status: "unhealthy", auth_status: "required", popularity: 7 })]);
  assert.equal(embedded.length, 0, "nothing embedded again");
  assert.equal(second.vectorsReused, 3);
  const doc = await adapter.getByName("weather");
  assert.equal(doc?.health_status, "unhealthy", "the new fact is stored");
  assert.equal(doc?.auth_status, "required");
  assert.ok(doc?.has_vector);
  const after = await adapter.readVectors("tools", (await adapter.listToolIdsByServers(["weather"])));
  assert.deepEqual([...after.values()], [...before.values()], "tool vectors unchanged");
  // Tool documents carry the new server facts too.
  const tools = await adapter.getAllToolDocuments();
  assert.ok(tools.every((t) => t.health_status === "unhealthy"));
});

test("only the text that changed is embedded again", async () => {
  const adapter = new MemorySearchAdapter();
  const { embedder, embedded } = countingEmbedder();
  // A new Indexer per pass: its in-process vector cache must not hide what is embedded.
  const indexer = { indexBatch: (docs: unknown[]) => new Indexer(adapter, embedder, quiet).indexBatch(docs) };
  await indexer.indexBatch([server()]);

  // New server description: the server text changes, the tool texts do not.
  embedded.length = 0;
  let result = await indexer.indexBatch([server({ description: "Forecasts and alerts for any city." })]);
  assert.equal(embedded.length, 1);
  assert.match(embedded[0], /Forecasts and alerts/);
  assert.equal(result.vectorsReused, 2);

  // One tool description changes: that tool only.
  embedded.length = 0;
  const tools = server().capabilities.tools.map((t) => ({ ...t }));
  tools[1].description = "Severe weather alerts";
  result = await indexer.indexBatch([server({ description: "Forecasts and alerts for any city.", capabilities: { tools } })]);
  assert.equal(embedded.length, 1);
  assert.match(embedded[0], /Severe weather alerts/);
  assert.equal(result.vectorsReused, 2);

  // A new tool is embedded, and the server text (it lists tool names); the other tools are kept.
  embedded.length = 0;
  result = await indexer.indexBatch([server({ description: "Forecasts and alerts for any city.", capabilities: { tools: [...tools, { name: "radar", description: "Rain radar" }] } })]);
  assert.equal(embedded.length, 2);
  assert.ok(embedded.some((t) => /^radar/.test(t)));
  assert.equal(result.vectorsReused, 2);
});

test("a different embedding model never reuses a vector", async () => {
  const adapter = new MemorySearchAdapter();
  const a = countingEmbedder();
  await new Indexer(adapter, a.embedder, quiet).indexBatch([server()]);
  const b = countingEmbedder();
  const other: EmbeddingProvider = { ...b.embedder, model: "other-model" };
  const result = await new Indexer(adapter, other, quiet).indexBatch([server({ health_status: "unhealthy" })]);
  assert.equal(b.embedded.length, 3);
  assert.equal(result.vectorsReused, 0);
});

test("documents stored before the hash existed are reused when text and dimensions match", async () => {
  const adapter = new MemorySearchAdapter();
  const { embedder, embedded } = countingEmbedder(2);
  // A new Indexer per pass: its in-process vector cache must not hide what is embedded.
  const indexer = { indexBatch: (docs: unknown[]) => new Indexer(adapter, embedder, quiet).indexBatch(docs) };
  await indexer.indexBatch([server()]);
  // Simulate an old index: drop the stored hashes.
  for (const doc of await adapter.getAllDocuments()) delete doc.semantic_hash;
  for (const doc of await adapter.getAllToolDocuments()) delete doc.semantic_hash;
  embedded.length = 0;
  const result = await indexer.indexBatch([server({ health_status: "unhealthy" })]);
  assert.equal(embedded.length, 0);
  assert.equal(result.vectorsReused, 3);
  // And the hash is written now.
  assert.ok((await adapter.getByName("weather"))?.semantic_hash);
});

test("when the stored state cannot be read, everything is embedded as before", async () => {
  const adapter = new MemorySearchAdapter();
  const { embedder, embedded } = countingEmbedder();
  await new Indexer(adapter, embedder, quiet).indexBatch([server()]);
  adapter.readServerEmbeddings = async () => { throw new Error("backend busy"); };
  adapter.readToolEmbeddings = async () => { throw new Error("backend busy"); };
  embedded.length = 0;
  // A fresh process (no in-memory vector cache), like a restarted search service.
  const result = await new Indexer(adapter, embedder, quiet).indexBatch([server({ health_status: "unhealthy" })]);
  assert.equal(embedded.length, 3);
  assert.equal(result.vectorsReused, 0);
  assert.ok((await adapter.getByName("weather"))?.has_vector);
});

test("the content hash ignores the semantic hash (no churn for search memos)", async () => {
  const adapter = new MemorySearchAdapter();
  const { embedder } = countingEmbedder();
  // A new Indexer per pass: its in-process vector cache must not hide what is embedded.
  const indexer = { indexBatch: (docs: unknown[]) => new Indexer(adapter, embedder, quiet).indexBatch(docs) };
  await indexer.indexBatch([server()]);
  const h1 = (await adapter.getByName("weather"))?.content_hash;
  await new Indexer(adapter, { ...embedder, model: "m2" }, quiet).indexBatch([server()]);
  assert.equal((await adapter.getByName("weather"))?.content_hash, h1);
});
