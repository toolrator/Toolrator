// ---------------------------------------------------------------------------
// toolhub — In-Memory Search Adapter
// ---------------------------------------------------------------------------
// A lightweight adapter for development and testing. It stores documents in
// a plain Map and performs brute-force text matching over the indexed
// documents. No external dependencies required.
//
// NOT suitable for production — use the MeiliSearch adapter instead.
// ---------------------------------------------------------------------------

import type {
  EmbeddingMeta,
  IndexListEntry,
  LabelStore,
  BackfillLease,
  LabelToolDoc,
  SearchAdapter,
  SearchDocument,
  SearchHit,
  SearchOptions,
  SearchResult,
  StoredEmbedding,
  ToolDocument,
  ToolDocumentHit,
  ToolSearchOptions,
  ToolSearchResult,
} from "./types.js";

export interface MemorySearchAdapterOptions {
  toolIndexEnabled?: boolean;
}

export class MemorySearchAdapter implements SearchAdapter, LabelStore {
  readonly toolIndexEnabled: boolean;
  readonly vectorSearchEnabled = false;
  private documents = new Map<string, SearchDocument>();
  private toolDocuments = new Map<string, ToolDocument>();
  private embeddingMeta: EmbeddingMeta | null = null;

  constructor(options: MemorySearchAdapterOptions = {}) {
    this.toolIndexEnabled = options.toolIndexEnabled ?? true;
  }

  async health(): Promise<boolean> {
    return true;
  }

  // Label backfill (LabelStore): partial updates that leave every other field (vectors included) alone.
  private backfillLease: BackfillLease | null = null;
  async readBackfillLease(): Promise<BackfillLease | null> { return this.backfillLease ? { ...this.backfillLease } : null; }
  async writeBackfillLease(lease: BackfillLease): Promise<void> { this.backfillLease = { ...lease }; }
  async clearBackfillLease(): Promise<void> { this.backfillLease = null; }
  async labelServerCount(): Promise<number> { return this.documents.size; }
  async listServersForLabeling(offset: number, limit: number): Promise<SearchDocument[]> {
    return [...this.documents.values()].slice(offset, offset + limit).map((d) => structuredClone(d));
  }
  async listToolDocsForLabeling(mcpNames: string[]): Promise<LabelToolDoc[]> {
    const want = new Set(mcpNames.map((n) => n.toLowerCase()));
    return [...this.toolDocuments.values()]
      .filter((t) => want.has(t.server_mcp_name.toLowerCase()))
      .map((t) => ({ id: t.id, server_mcp_name: t.server_mcp_name, tool_name: t.tool_name, tool_description: t.tool_description, compact_schema: t.compact_schema, decided: structuredClone((t as { decided?: unknown }).decided) }));
  }
  async patchServerCapabilities(items: Array<{ mcp_name: string; capabilities: Record<string, unknown>; expectHash?: string }>): Promise<{ written: number; skipped: number; failed: number }> {
    let written = 0, skipped = 0;
    for (const item of items) {
      const doc = this.documents.get(item.mcp_name.toLowerCase()) ?? this.documents.get(item.mcp_name);
      if (!doc) { skipped++; continue; }
      if (item.expectHash !== undefined && doc.content_hash !== item.expectHash) { skipped++; continue; }
      doc.capabilities = structuredClone(item.capabilities);
      written++;
    }
    return { written, skipped, failed: 0 };
  }
  async patchToolDecided(items: Array<{ id: string; decided: object | null }>): Promise<{ written: number; failed: number }> {
    let written = 0;
    for (const item of items) {
      const doc = this.toolDocuments.get(item.id);
      if (!doc) continue; // never creates a document
      if (item.decided === null) delete doc.decided; else doc.decided = structuredClone(item.decided) as unknown as NonNullable<ToolDocument["decided"]>;
      written++;
    }
    return { written, failed: 0 };
  }
  async readVectors(kind: "servers" | "tools", ids: string[]): Promise<Map<string, number[] | null>> {
    const out = new Map<string, number[] | null>();
    for (const id of ids) {
      const doc = kind === "tools" ? this.toolDocuments.get(id) : [...this.documents.values()].find((d) => d.mcp_name === id);
      out.set(id, (doc as { _vectors?: { default?: number[] } } | undefined)?._vectors?.default ?? null);
    }
    return out;
  }

  async search(query: string, options?: SearchOptions): Promise<SearchResult> {
    const t0 = performance.now();
    const limit = options?.limit ?? 20;
    const offset = options?.offset ?? 0;

    let items = [...this.documents.values()];

    // Apply filters
    items = applyFilters(items, options);
    if (options?.identityOnly) items = items.filter((doc) => doc.display_name.toLowerCase().includes(query.toLowerCase().trim()));

    // Score and rank
    const normalizedQuery = query.trim().toLowerCase().replace(/\s+/g, " ");
    let scored: Array<{ doc: SearchDocument; score: number }>;

    if (!normalizedQuery) {
      scored = items.map((doc) => ({ doc, score: 1 }));
    } else {
      scored = items
        .map((doc) => ({ doc, score: scoreDocument(doc, normalizedQuery) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => {
          if (a.score !== b.score) return b.score - a.score;
          return a.doc.mcp_name.localeCompare(b.doc.mcp_name);
        });
    }

    const total = scored.length;
    const paginated = scored.slice(offset, offset + limit);
    const hits: SearchHit[] = paginated.map((entry) => ({
      ...entry.doc,
      _score: entry.score,
      _rankingScore: Math.min(1, entry.score / 300),
    }));

    // Compute facets from the full (filtered but unpaginated) result set
    const facets = computeFacets(scored.map((s) => s.doc));

    const processingTimeMs = performance.now() - t0;

    const accessFiltered = !!(options?.excludeUnhealthy || options?.noLogin || options?.auth?.length);
    return { hits, total, offset, limit, processingTimeMs, facets, ...(accessFiltered ? { accessFiltered } : {}) };
  }

  async getByName(mcpName: string): Promise<SearchDocument | null> {
    return this.documents.get(mcpName.toLowerCase()) ?? null;
  }

  async index(documents: SearchDocument[]): Promise<void> {
    for (const doc of documents) {
      const key = doc.mcp_name.toLowerCase();
      this.documents.set(key, { ...doc, mcp_name: key });
    }
  }

  async remove(mcpName: string): Promise<void> {
    this.documents.delete(mcpName.toLowerCase());
  }

  async getFacets(): Promise<Record<string, Record<string, number>>> {
    return computeFacets([...this.documents.values()]);
  }

  async getDocumentCount(): Promise<number> {
    return this.documents.size;
  }

  async clear(): Promise<void> {
    this.documents.clear();
  }

  async replaceAll(servers: SearchDocument[], tools: ToolDocument[]): Promise<void> {
    this.documents = new Map(servers.map((doc) => [doc.mcp_name.toLowerCase(), doc]));
    this.toolDocuments = new Map(tools.map((doc) => [doc.id, doc]));
  }

  async getAllDocuments(): Promise<SearchDocument[]> {
    return [...this.documents.values()];
  }

  async readServerEmbeddings(mcpNames: string[]): Promise<Map<string, StoredEmbedding>> {
    const out = new Map<string, StoredEmbedding>();
    for (const name of mcpNames) {
      const doc = this.documents.get(name.toLowerCase());
      if (doc) out.set(name, storedEmbedding(doc));
    }
    return out;
  }

  async readToolEmbeddings(serverNames: string[]): Promise<Map<string, StoredEmbedding>> {
    const keys = new Set(serverNames.map((name) => name.toLowerCase()));
    const out = new Map<string, StoredEmbedding>();
    for (const doc of this.toolDocuments.values()) {
      if (keys.has(doc.server_mcp_name.toLowerCase())) out.set(doc.id, storedEmbedding(doc));
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Tool index
  // -------------------------------------------------------------------------

  async initializeTools(): Promise<void> {
    // Nothing to initialize for the in-memory adapter.
  }

  async indexTools(documents: ToolDocument[]): Promise<void> {
    for (const doc of documents) {
      this.toolDocuments.set(doc.id, doc);
    }
  }

  async removeToolsByServer(mcpName: string): Promise<void> {
    const key = mcpName.toLowerCase();
    for (const [id, doc] of this.toolDocuments) {
      if (doc.server_mcp_name.toLowerCase() === key) {
        this.toolDocuments.delete(id);
      }
    }
  }

  async removeToolsByServers(mcpNames: string[]): Promise<void> {
    const keys = new Set(mcpNames.map((name) => name.toLowerCase()));
    for (const [id, doc] of this.toolDocuments) {
      if (keys.has(doc.server_mcp_name.toLowerCase())) {
        this.toolDocuments.delete(id);
      }
    }
  }

  async deleteTools(ids: string[]): Promise<void> {
    for (const id of ids) this.toolDocuments.delete(id);
  }

  async listToolIdsByServers(mcpNames: string[]): Promise<string[]> {
    const keys = new Set(mcpNames.map((name) => name.toLowerCase()));
    return [...this.toolDocuments.values()]
      .filter((doc) => keys.has(doc.server_mcp_name.toLowerCase()))
      .map((doc) => doc.id);
  }

  async searchTools(query: string, options?: ToolSearchOptions): Promise<ToolSearchResult> {
    const t0 = performance.now();
    const limit = options?.limit ?? 20;
    const offset = options?.offset ?? 0;

    let items = [...this.toolDocuments.values()];

    if (options?.serverMcpName) {
      const key = options.serverMcpName.toLowerCase();
      items = items.filter((doc) => doc.server_mcp_name.toLowerCase() === key);
    }
    if (options?.provider) {
      const p = options.provider!.toLowerCase();
      items = items.filter((doc) => (doc.provider ?? "").toLowerCase() === p);
    }
    if (options?.tags && options.tags.length > 0) {
      const requiredTags = options.tags.map((t) => t.toLowerCase());
      items = items.filter((doc) => requiredTags.every((tag) => doc.tags.includes(tag)));
    }

    const normalizedQuery = query.trim().toLowerCase().replace(/\s+/g, " ");
    let scored: Array<{ doc: ToolDocument; score: number }>;
    if (!normalizedQuery) {
      scored = items.map((doc) => ({ doc, score: 1 }));
    } else {
      scored = items
        .map((doc) => ({ doc, score: scoreToolDocument(doc, normalizedQuery) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score);
    }

    const total = scored.length;
    const paginated = scored.slice(offset, offset + limit);
    const hits: ToolDocumentHit[] = paginated.map((entry, idx) => ({
      ...entry.doc,
      _rankingScore: Math.min(1, entry.score / 300),
      _rank: offset + idx + 1,
    }));

    return { hits, total, offset, limit, processingTimeMs: performance.now() - t0, lexicalTotal: total };
  }

  async getToolDocumentCount(): Promise<number> {
    return this.toolDocuments.size;
  }

  async clearTools(): Promise<void> {
    this.toolDocuments.clear();
  }

  async getAllToolDocuments(): Promise<ToolDocument[]> {
    return [...this.toolDocuments.values()];
  }

  async listEndpoints(): Promise<Array<{ mcp_name: string; base_url?: string }>> {
    return [...this.documents.values()].map((doc) => ({ mcp_name: doc.mcp_name, base_url: doc.base_url }));
  }

  async getIndexList(): Promise<IndexListEntry[]> {
    return [...this.documents.values()].map((doc) => ({
      id: doc.mcp_name,
      updated_at: doc.updated_at,
      content_hash: doc.content_hash,
      has_vector: doc.has_vector ?? !!doc._vectors,
    }));
  }

  async getToolIndexList(): Promise<IndexListEntry[]> {
    return [...this.toolDocuments.values()].map((doc) => ({
      id: doc.id,
      updated_at: doc.updated_at,
      content_hash: doc.content_hash,
      has_vector: doc.has_vector ?? !!doc._vectors,
    }));
  }

  // -------------------------------------------------------------------------
  // Embedding metadata (fingerprint)
  // -------------------------------------------------------------------------

  async readEmbeddingMeta(): Promise<EmbeddingMeta | null> {
    return this.embeddingMeta;
  }

  async writeEmbeddingMeta(meta: EmbeddingMeta): Promise<void> {
    this.embeddingMeta = meta;
  }
}

function scoreToolDocument(doc: ToolDocument, query: string): number {
  const tokens = query.split(" ").filter(Boolean);
  const searchable = [
    doc.tool_name,
    doc.tool_description,
    doc.compact_schema,
    doc.server_display_name,
    doc.tags.join(" "),
    doc.provider ?? "",
  ]
    .join(" ")
    .toLowerCase();

  for (const token of tokens) {
    if (!searchable.includes(token)) return 0;
  }

  let score = 0;
  if (doc.tool_name === query) score += 500;
  if (doc.tool_name.startsWith(query)) score += 250;
  if (doc.tool_name.includes(query)) score += 120;
  if (doc.tool_description.toLowerCase().includes(query)) score += 60;
  for (const token of tokens) {
    if (doc.tool_name.includes(token)) score += 40;
    if (doc.tool_description.toLowerCase().includes(token)) score += 15;
  }
  return score > 0 ? score : 1;
}

// ---------------------------------------------------------------------------
// Scoring — weights tuned so dev/test ranking behavior closely matches the
// production search backend.
// ---------------------------------------------------------------------------

function scoreDocument(doc: SearchDocument, query: string): number {
  const tokens = query.split(" ").filter(Boolean);
  if (tokens.length === 0) return 1;

  let toolsStr = "";
  if (doc.capabilities && typeof doc.capabilities === "object") {
    const tools = (doc.capabilities as any).tools;
    if (Array.isArray(tools)) {
      toolsStr = tools
        .map((t) => (t && typeof t === "object" ? `${t.name ?? ""} ${t.description ?? ""}` : ""))
        .join(" ");
    }
  }

  // Build searchable text blob
  const searchable = [
    doc.mcp_name,
    doc.display_name,
    doc.description ?? "",
    doc.tags.join(" "),
    doc.provider ?? "",
    toolsStr,
  ]
    .join(" ")
    .toLowerCase();

  // AND matching: every token must appear somewhere
  for (const token of tokens) {
    if (!searchable.includes(token)) {
      return 0;
    }
  }

  let score = 0;

  // Exact name match
  if (doc.mcp_name === query) score += 200;
  // Prefix match
  if (doc.mcp_name.startsWith(query)) score += 120;
  // Display name contains full query
  if (doc.display_name.toLowerCase().includes(query)) score += 60;
  // Description contains full query
  if ((doc.description ?? "").toLowerCase().includes(query)) score += 28;

  // Per-token scoring
  for (const token of tokens) {
    if (doc.mcp_name.includes(token)) score += 20;
    if (doc.display_name.toLowerCase().includes(token)) score += 10;
    if ((doc.provider ?? "").toLowerCase().includes(token)) score += 8;
    if (doc.tags.join(" ").includes(token)) score += 12;
  }

  return score > 0 ? score : 1;
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

function applyFilters(
  items: SearchDocument[],
  options?: SearchOptions,
): SearchDocument[] {
  let result = items;


  if (options?.excludeUnhealthy) result = result.filter((doc) => doc.health_status !== "unhealthy" && doc.health_status !== "empty");
  if (options?.noLogin) result = result.filter((doc) => doc.auth_status === "open");
  if (options?.auth && options.auth.length > 0) {
    const allowed = new Set(options.auth);
    result = result.filter((doc) => allowed.has(doc.auth_status ?? "unknown"));
  }

  if (options?.provider) {
    const p = options.provider.toLowerCase();
    result = result.filter(
      (doc) => (doc.provider ?? "").toLowerCase() === p,
    );
  }

  if (options?.tags && options.tags.length > 0) {
    const requiredTags = options.tags.map((t) => t.toLowerCase());
    result = result.filter((doc) => {
      const docTags = new Set(doc.tags.map((t) => t.toLowerCase()));
      return requiredTags.every((tag) => docTags.has(tag));
    });
  }

  return result;
}

// ---------------------------------------------------------------------------
// Facet computation
// ---------------------------------------------------------------------------

function computeFacets(
  docs: SearchDocument[],
): Record<string, Record<string, number>> {
  const tagCounts: Record<string, number> = {};
  const providerCounts: Record<string, number> = {};

  for (const doc of docs) {
    // Tags
    for (const tag of doc.tags) {
      tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
    }
    // Provider
    if (doc.provider) {
      providerCounts[doc.provider] =
        (providerCounts[doc.provider] ?? 0) + 1;
    }
  }

  return {
    tags: tagCounts,
    provider: providerCounts,
  };
}

function storedEmbedding(doc: { semantic_hash?: string; semantic_text?: string; _vectors?: Record<string, number[]> }): StoredEmbedding {
  const vector = doc._vectors?.default;
  return {
    semantic_hash: doc.semantic_hash,
    semantic_text: doc.semantic_text,
    vector: Array.isArray(vector) && vector.length > 0 ? [...vector] : null,
  };
}
