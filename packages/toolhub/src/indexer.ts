// ---------------------------------------------------------------------------
// toolhub — Document Indexer
// ---------------------------------------------------------------------------
// Handles validation and normalization of incoming documents before they
// are passed to the search adapter. This is the ingestion boundary — all
// data entering the search index goes through here.
//
// Indexing pipeline (D1/D2):
//   1. normalize every document (caps, url sanitation, tags)
//   2. build server-overview semantic texts (no tool dumps — tools live in
//      the dedicated tool index, see tool-indexer.ts)
//   3. embed ALL texts in one batched embedMany() call (chunking, pooling,
//      retries, rate limits handled by the embedder)
//   4. documents whose embedding ultimately fails are still indexed with a
//      warning — they remain lexically searchable without a vector
// ---------------------------------------------------------------------------

import { sanitizeCheckedCall } from "./checked-call.js";
import { createHash } from "node:crypto";
import { LRUCache } from "lru-cache";
import type { SearchAdapter, SearchDocument, StoredEmbedding, ToolDocument, UrlVariable } from "./adapters/types.js";
import { planWrite, type WritePlan } from "./write-plan.js";
import type { EmbeddingProvider } from "./embedder.js";
import {
  buildToolDocuments,
  buildToolDocumentsForServer,
  pickEmbeddedDocs,
  type ToolBuildOptions,
} from "./tool-indexer.js";
import { generateCompactSchema } from "./compact-schema.js";
import {
  carryOverLabels,
  mergePrevious,
  previousFromServerDocs,
  previousFromToolDocs,
  type PreviousLabels,
  type ToolLabeler,
} from "./labeling/index.js";
import { sanitizeDecided } from "./labeling/types.js";
import { cleanPublisherText, cleanPublisherTextDeep } from "./text-clean.js";

/** OAuth client types a listing's login can announce (SearchDocument.oauth_clients). */
export const OAUTH_CLIENTS = ["client_id_metadata", "dynamic_registration"] as const;

/** Allowed characters in mcp_name: lowercase alphanumeric, hyphens, underscores, dots, and slashes. */

const MCP_NAME_REGEXP = /^[a-z0-9][a-z0-9._\/-]{0,127}$/;

/** Maximum number of tags per document. */
const MAX_TAGS = 20;

/** Maximum length for text fields. */
const MAX_DISPLAY_NAME_LENGTH = 256;

/**
 * MeiliSearch rejects a document holding more than 65,535 fields, and it
 * counts every nested key — so `capabilities.tools[].inputSchema` is charged
 * field by field. Two things are true about the limit
 * (meilisearch/meilisearch#3833): it is checked per document, and the field-ID
 * map behind it is per-INDEX — every distinct JSON path ever seen (e.g.
 * `capabilities.tools.37.inputSchema.properties.x`) permanently consumes one
 * of the 65,535 u16 field IDs shared by all documents. A handful of registry
 * servers blow through both with only a few dozen tools (measured: 80 tools →
 * 133,528 fields), and because MeiliSearch rejects the whole *batch*, one such
 * server silently dropped every other document it travelled with (prod,
 * 2026-10-10) — and months of raw schemas eventually exhausted the index's
 * field-ID map outright, failing every push that introduced a new path (prod,
 * 2026-10-17; recovery required a fresh-index swap).
 *
 * The budget and tool-count cap below bound what is stored in the SERVER
 * document only. The tool index keeps the complete tool list: one document per
 * tool with a fixed field set, so it burns almost no field IDs.
 */
const MEILI_MAX_DOCUMENT_FIELDS = 65_535;

/** Headroom under MeiliSearch's limit for the server document's own fields. */
const SERVER_DOCUMENT_FIELD_BUDGET = 50_000;

/**
 * Hard cap on tools stored in a SERVER document (both schema modes). Each
 * stored tool burns one field ID per `capabilities.tools.{i}.{key}` path —
 * even fully projected, an unbounded tool list re-saturates the index's
 * 65,535-ID map (meilisearch#3833). The tool index carries every tool; this
 * bounds only the server document's advertising copy.
 */
const SERVER_DOCUMENT_MAX_TOOLS = 2_000;

/** Recursively count the fields an object would contribute to a MeiliSearch document. */
function countFields(value: unknown): number {
  if (value === null || typeof value !== "object") return 1;
  if (Array.isArray(value)) {
    return value.reduce((sum: number, item) => sum + countFields(item), 1);
  }
  const record = value as Record<string, unknown>;
  return Object.keys(record).reduce(
    (sum, key) => sum + 1 + countFields(record[key]),
    0,
  );
}

/**
 * Uniform server-copy tool shape for `TOOLHUB_SERVER_TOOL_SCHEMAS=off`.
 *
 * A whitelist projection, not a blacklist: every arbitrary-keyed subtree
 * (inputSchema, outputSchema, execution, _meta, vendor extensions) is
 * dropped, because MeiliSearch charges one field per nested key AND per
 * array entry against the 65,535-field per-document hard cap. Dropping
 * `inputSchema` alone is NOT enough — measured on the live registry
 * (2026-10-16): one server reached 67,621 fields through `outputSchema`
 * `enum` trees and vendor metadata, and its presence rejected every batch
 * it travelled in. Under this projection the worst live payload counts
 * 9,002 fields.
 *
 * The searchable schema survives as the one-field `compact_schema` string,
 * and the tool index keeps the complete tool entry. Per-tool cost is bounded,
 * but tool COUNT is not: withBoundedCapabilities() enforces the server
 * document's field budget on the projected list too — an aggregator server
 * listing thousands of tools exceeded the cap through the projection alone
 * (prod, 2026-10-17).
 */
const SERVER_TOOL_STRING_KEYS = {
  name: 200,
  title: 200,
  description: 600,
  summary: 600,
  version: 60,
  protocol: 60,
} as const;
const SERVER_TOOL_HINT_KEYS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
] as const;
const SERVER_TOOL_TAGS = 20;
const SERVER_TOOL_COMPACT_SCHEMA_CHARS = 1200;

function serverToolShape(tool: unknown): unknown {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return tool;
  const src = tool as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, max] of Object.entries(SERVER_TOOL_STRING_KEYS)) {
    const value = truncate(nonEmptyString(src[key]), max);
    if (value) out[key] = value;
  }
  if (Array.isArray(src.tags)) {
    const tags = src.tags
      .filter((tag): tag is string => typeof tag === "string")
      .slice(0, SERVER_TOOL_TAGS);
    if (tags.length > 0) out.tags = tags;
  }
  for (const key of SERVER_TOOL_HINT_KEYS) {
    if (typeof src[key] === "boolean") out[key] = src[key];
  }
  if (isRecord(src.annotations)) {
    const hints: Record<string, unknown> = {};
    for (const key of SERVER_TOOL_HINT_KEYS) {
      if (typeof src.annotations[key] === "boolean") hints[key] = src.annotations[key];
    }
    if (Object.keys(hints).length > 0) out.annotations = hints;
  }
  const compact = generateCompactSchema(src.inputSchema, SERVER_TOOL_COMPACT_SCHEMA_CHARS);
  if (compact) out.compact_schema = compact;
  // The decision model's pick is small (at most five fields) and is what
  // search reads from a server card.
  const decided = sanitizeDecided(src.decided);
  if (decided) out.decided = decided;
  // What a real call returned (checked-call.ts): an observation sent with the document.
  const checked = sanitizeCheckedCall(src.checked_call);
  if (checked) out.checked_call = checked;
  return out;
}

export interface IndexBatchResult {
  /** Documents successfully indexed (with or without a vector). */
  indexed: number;
  /** Indexed documents whose embedding failed (lexically searchable only). */
  indexedWithoutVector: number;
  /** Invalid documents skipped during validation. */
  skipped: number;
  /** Tool documents created/updated for the upserted servers. */
  toolsIndexed: number;
  /**
   * Vectors kept from the stored documents because the text they were made
   * from did not change (servers + tools). Only the rest was embedded.
   */
  vectorsReused?: number;
  /**
   * Servers of this push that are prepared but not written yet, because more
   * requests follow (IndexBatchOptions.more). The push's last request writes them.
   */
  pending?: number;
}

export interface IndexBatchOptions {
  /**
   * More requests of the same push follow. Servers that need the vector index
   * reworked (a new or changed text, a removed tool) are then held in memory
   * and written together by the first request without `more`: that rework
   * costs the backend about the same for one server as for hundreds
   * (write-plan.ts). All others are written right away. Held servers are not
   * lost for good when this process ends first: their updated_at in the index
   * is still the old one, so the next diff sends them again.
   */
  more?: boolean;
}

/** Documents held for the end of a push before they are written early (bounds memory). */
const MAX_HELD_DOCUMENTS = 2_000;

/** One server's share of a write: its own document, its tools, and the tools it no longer has. */
interface PreparedServer {
  doc: SearchDocument;
  plan: WritePlan;
  tools: Array<{ doc: ToolDocument; plan: WritePlan }>;
  staleTools: string[];
  /** Writing it makes the backend rework its vector index. */
  needsVectors: boolean;
}

export interface IndexerOptions {
  /** Cap for the stored/displayed/searchable description. */
  maxDescriptionChars?: number;
  /** Cap for the semantic text used for embedding (cost/latency bound). */
  maxSemanticChars?: number;
  toolBuildOptions?: ToolBuildOptions;
  /** Field budget for the tool list stored in a server document. */
  serverDocumentFieldBudget?: number;
  /**
   * Decides cost and login of the tools being indexed (see labeling/).
   * Without one, answers already stored in the index are carried over and
   * nothing is sent anywhere.
   */
  labeler?: ToolLabeler | null;
  /** Hardware-scaled byte cap for the in-memory vector deduplication LRU. */
  vectorCacheBytes?: number;
  /** Hardware-scaled entry cap for the in-memory vector deduplication LRU. */
  vectorCacheEntries?: number;
}

function envPositiveInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : fallback;
}

export interface IndexerStatsSink {
  onSitesIndexed?: (docs: SearchDocument[]) => void;
  onSiteRemoved?: (mcpName: string) => void;
}

export class Indexer {
  readonly adapter: SearchAdapter;
  private readonly vectorCache: LRUCache<string, number[]>;
  /** Servers of a running push that wait for its last request, by mcp_name (IndexBatchOptions.more). */
  private readonly held = new Map<string, PreparedServer>();
  private statsSink: IndexerStatsSink | null = null;

  setStatsSink(sink: IndexerStatsSink | null): void {
    this.statsSink = sink;
  }

  constructor(
    adapter: SearchAdapter,
    private readonly embedder: EmbeddingProvider,
    private readonly logger: Pick<Console, "info" | "warn" | "error"> = console,
    private readonly options: IndexerOptions = {},
  ) {
    this.adapter = adapter;
    this.vectorCache = new LRUCache<string, number[]>({
      max: options.vectorCacheEntries ?? 2000,
      maxSize: options.vectorCacheBytes ?? 32 * 1024 * 1024,
      sizeCalculation: (vector) => vector.length * 8,
    });
  }

  private get maxDescriptionChars(): number {
    return this.options.maxDescriptionChars ?? envPositiveInt("TOOLHUB_MAX_DESCRIPTION_CHARS", 4096);
  }

  private get maxSemanticChars(): number {
    return this.options.maxSemanticChars ?? envPositiveInt("TOOLHUB_MAX_SEMANTIC_CHARS", 16000);
  }

  /**
   * Field budget for the tool list stored in a server document. Overridable
   * so the trimming logic can be exercised with small fixtures instead of
   * megabyte schemas.
   */
  private get serverDocumentFieldBudget(): number {
    return this.options.serverDocumentFieldBudget
      ?? envPositiveInt("TOOLHUB_SERVER_FIELD_BUDGET", SERVER_DOCUMENT_FIELD_BUDGET);
  }

  /**
   * How tool input schemas are stored in the SERVER document:
   *  - "bounded" (default): full tools while they fit the field budget.
   *  - "off": every tool is kept as a uniform whitelist projection (see
   *    serverToolShape) — a small, bounded field footprint that can never
   *    approach the per-document cap. Tool-level search is unaffected: the
   *    tool index stores the complete tool entry, and the server copy keeps
   *    the searchable schema as the `compact_schema` string.
   */
  private get serverToolSchemaMode(): "bounded" | "off" {
    return (process.env.TOOLHUB_SERVER_TOOL_SCHEMAS ?? "bounded").trim().toLowerCase() === "off"
      ? "off"
      : "bounded";
  }

  /**
   * Validate, normalize, and index a batch of documents.
   * Invalid documents are skipped with a warning. Semantic texts are built,
   * embedded in one batched call, and — when the tool index is enabled —
   * each upserted server's tool documents are rebuilt from its capabilities.
   * Only what differs from the stored copies is written (write-plan.ts).
   */
  async indexBatch(rawDocuments: unknown[], rebuildTools = true, options: IndexBatchOptions = {}): Promise<IndexBatchResult> {
    const { valid, skipped } = this.validateAll(rawDocuments);
    if (valid.length === 0 && (options.more || this.held.size === 0)) {
      this.logger.warn("[indexer] No valid documents in batch, skipping");
      return { indexed: 0, indexedWithoutVector: 0, skipped, toolsIndexed: 0 };
    }

    const { servers, indexedWithoutVector, vectorsReused } = await this.prepare(valid, rebuildTools);

    // A newer version of a held server replaces it.
    for (const server of servers) this.held.delete(server.doc.mcp_name);
    const hold = options.more === true && !!this.adapter.patchDocuments;
    let now = servers;
    if (hold) {
      now = servers.filter((server) => !server.needsVectors);
      for (const server of servers) if (server.needsVectors) this.held.set(server.doc.mcp_name, server);
    }
    if (!hold || this.heldDocuments() > MAX_HELD_DOCUMENTS) {
      now = [...now, ...this.held.values()];
      this.held.clear();
    }
    await this.write(now);

    const tools = now.flatMap((server) => server.tools);
    const unchanged = tools.filter((tool) => tool.plan.kind === "unchanged").length;
    this.logger.info(
      `[indexer] Indexed ${now.length} documents (${skipped} skipped, ${indexedWithoutVector} without vector, ` +
        `${tools.length} tools of which ${unchanged} unchanged, ${vectorsReused} vectors kept, ${this.held.size} servers held back)`
    );
    return { indexed: now.length, indexedWithoutVector, skipped, toolsIndexed: tools.length, vectorsReused, pending: this.held.size };
  }

  private heldDocuments(): number {
    let count = 0;
    for (const server of this.held.values()) count += 1 + server.tools.length;
    return count;
  }

  /** Label, embed and compare: everything a write needs, without writing. */
  private async prepare(
    valid: SearchDocument[],
    rebuildTools: boolean,
  ): Promise<{ servers: PreparedServer[]; indexedWithoutVector: number; vectorsReused: number }> {
    if (valid.length === 0) return { servers: [], indexedWithoutVector: 0, vectorsReused: 0 };
    await this.labelDocuments(valid, false);

    // Facts (health, login, labels, popularity) change far more often than
    // the text a vector is made from: keep the stored vector of every
    // document whose embedding input is unchanged and embed only the rest.
    const { reused: reusedServers, stored } = await this.reuseStoredVectors(
      valid.map((doc) => ({ key: doc.mcp_name, doc })),
      (names) => this.adapter.readServerEmbeddings?.(names),
      valid.map((doc) => doc.mcp_name),
    );

    // Embed everything else in one batched call
    const vectors = await this.embedTexts(
      valid.map((doc) => (reusedServers.has(doc) ? "" : doc.semantic_text ?? "")),
      "document",
    );

    let indexedWithoutVector = 0;
    for (let i = 0; i < valid.length; i++) {
      const doc = valid[i];
      doc.content_hash = computeContentHash(doc);
      const vector = reusedServers.get(doc) ?? vectors[i];
      if (vector) {
        doc._vectors = { default: vector };
        doc.has_vector = true;
      } else {
        indexedWithoutVector++;
        if (this.embedder.provider !== "null" && this.embedder.dimensions > 0) {
          this.logger.warn(`[indexer] No vector for "${doc.mcp_name}" — indexed lexically only`);
        }
      }
    }

    const servers = valid.map((doc): PreparedServer => {
      const bounded = this.withBoundedCapabilities(doc);
      const planned = this.planDocument(bounded, stored.get(doc.mcp_name), reusedServers.has(doc));
      return { doc: bounded, ...planned, tools: [], staleTools: [] };
    });
    let vectorsReused = reusedServers.size;
    if (rebuildTools && this.adapter.toolIndexEnabled) {
      // Tool documents are built from the FULL capabilities, so trimming the
      // server copy above never costs a server any of its searchable tools.
      vectorsReused += await this.prepareTools(valid, servers);
    }
    return { servers, indexedWithoutVector, vectorsReused };
  }

  /** What to write for one document, and whether that touches the vector index. */
  private planDocument(
    doc: SearchDocument | ToolDocument,
    stored: StoredEmbedding | undefined,
    vectorReused: boolean,
  ): { plan: WritePlan; needsVectors: boolean } {
    if (!this.adapter.patchDocuments) return { plan: { kind: "replace" }, needsVectors: true };
    const vectorCurrent = vectorReused || (!doc._vectors && !!stored && !stored.vector);
    const plan = planWrite(doc, stored?.fields, vectorCurrent);
    return { plan, needsVectors: plan.kind === "replace" && (!!doc._vectors || !!stored?.vector) };
  }

  /**
   * Write prepared servers: the tools first, the server document last. Its
   * updated_at is what the next diff compares, so a write that fails half-way
   * leaves the old one and the server is sent again.
   */
  private async write(servers: PreparedServer[]): Promise<void> {
    await this.writeDocuments("tools", servers.flatMap((server) => server.tools));
    // Upsert first, then delete only the tools that are gone. Tool ids are
    // deterministic (server + tool name), so the upsert overwrites the
    // current tools in place. Deleting first left a server with no tools in
    // the index whenever the upsert failed (and between the two tasks).
    const stale = servers.flatMap((server) => server.staleTools);
    if (stale.length > 0) await this.adapter.deleteTools(stale);
    await this.writeDocuments("servers", servers);
    if (this.statsSink?.onSitesIndexed && servers.length > 0) {
      try {
        this.statsSink.onSitesIndexed(servers.map((server) => server.doc));
      } catch (err) {
        this.logger.warn(`[indexer] Stats update failed: ${(err as Error)?.message ?? err}`);
      }
    }
  }

  private async writeDocuments(kind: "servers" | "tools", items: Array<{ doc: SearchDocument | ToolDocument; plan: WritePlan }>): Promise<void> {
    const whole = items.filter((item) => item.plan.kind === "replace").map((item) => item.doc);
    const patched: typeof whole = [];
    const patches: Array<{ ref: string; fields: Record<string, unknown> }> = [];
    for (const { doc, plan } of items) {
      if (plan.kind !== "patch") continue;
      patches.push({ ref: kind === "servers" ? (doc as SearchDocument).mcp_name : (doc as ToolDocument).id, fields: plan.fields });
      patched.push(doc);
    }
    if (patches.length > 0) {
      try {
        await this.adapter.patchDocuments!(kind, patches);
      } catch (err) {
        // For example a document that disappeared meanwhile: whole writes do not depend on a stored copy.
        this.logger.warn(`[indexer] Could not change ${patches.length} ${kind} in place, writing them whole: ${(err as Error)?.message ?? err}`);
        whole.push(...patched);
      }
    }
    if (whole.length === 0) return;
    if (kind === "servers") await this.adapter.index(whole as SearchDocument[]);
    else await this.adapter.indexTools(whole as ToolDocument[]);
  }

  /**
   * Hash of the embedding model and the text a vector is made from. A stored
   * document with the same hash already carries the vector this text would get.
   */
  semanticHash(text: string): string {
    return createHash("sha256")
      .update(`${this.embedder.provider}|${this.embedder.model}|${this.embedder.dimensions}\n${text}`)
      .digest("hex")
      .slice(0, 24);
  }

  /** The stored vector, if it was made from exactly this text with this model. */
  private reusableVector(stored: StoredEmbedding | undefined, text: string, hash: string): number[] | null {
    if (!stored?.vector || !text) return null;
    if (stored.semantic_hash) return stored.semantic_hash === hash ? stored.vector : null;
    // Documents written before semantic_hash existed: same text and the
    // current dimensions. (A model change is caught by the embedding
    // fingerprint, which rebuilds every vector through reindex().)
    const dims = this.embedder.dimensions;
    return stored.semantic_text === text && (dims <= 0 || stored.vector.length === dims) ? stored.vector : null;
  }

  /**
   * Sets semantic_hash on every item and returns the items whose stored
   * vector can be kept, along with the stored copies. Never throws: when the
   * stored state cannot be read, everything is embedded as before.
   */
  private async reuseStoredVectors<T extends SearchDocument | ToolDocument>(
    items: Array<{ key: string; doc: T }>,
    read: (refs: string[]) => Promise<Map<string, StoredEmbedding>> | undefined,
    refs: string[],
  ): Promise<{ reused: Map<T, number[]>; stored: Map<string, StoredEmbedding> }> {
    const none = new Map<string, StoredEmbedding>();
    const reused = new Map<T, number[]>();
    for (const { doc } of items) doc.semantic_hash = this.semanticHash(doc.semantic_text ?? "");
    if (items.length === 0 || this.embedder.provider === "null") return { reused, stored: none };
    let stored: Map<string, StoredEmbedding> | undefined;
    try {
      stored = await read(refs);
    } catch (err) {
      this.logger.warn(`[indexer] Could not read stored vectors, embedding again: ${(err as Error)?.message ?? err}`);
      return { reused, stored: none };
    }
    if (!stored) return { reused, stored: none };
    for (const { key, doc } of items) {
      const vector = this.reusableVector(stored.get(key), doc.semantic_text ?? "", doc.semantic_hash!);
      if (vector) reused.set(doc, vector);
    }
    return { reused, stored };
  }

  /**
   * Index a single document. Throws if the document is invalid.
   * Automatically builds the semantic text and computes the vector.
   */
  async indexOne(raw: unknown): Promise<SearchDocument> {
    const doc = this.normalizeDocument(raw, 0);
    if (!doc) {
      throw new Error("Invalid document: failed validation");
    }

    doc.semantic_text = this.buildSemanticText(doc);
    const { servers } = await this.prepare([doc], true);
    this.held.delete(doc.mcp_name);
    await this.write(servers);
    return doc;
  }

  /**
   * Remove a document by mcp_name (cascades to its tool documents).
   */
  async remove(mcpName: string): Promise<void> {
    const normalized = mcpName.trim().toLowerCase();
    if (!MCP_NAME_REGEXP.test(normalized)) {
      throw new Error(`Invalid mcp_name: "${mcpName}"`);
    }
    this.held.delete(normalized);
    if (this.adapter.toolIndexEnabled) {
      await this.adapter.removeToolsByServer(normalized);
    }
    await this.adapter.remove(normalized);
    if (this.statsSink?.onSiteRemoved) {
      try {
        this.statsSink.onSiteRemoved(normalized);
      } catch (err) {
        this.logger.warn(`[indexer] Stats removal failed: ${(err as Error)?.message ?? err}`);
      }
    }
    this.logger.info(`[indexer] Removed document: ${normalized}`);
  }

  /**
   * Full reindex: prepare every document, then replace both indexes.
   *
   * Unlike the incremental path (indexBatch, which compares with the stored
   * documents because the tool index is shared), a full
   * reindex builds a fresh tool index, so all tool documents are
   * built from the fresh batch in ONE batched embed + ONE bulk add. This is
   * what makes reindexing a real catalog (hundreds of servers, thousands of
   * tools) feasible — the per-server loop would otherwise serialize hundreds
   * of MeiliSearch task round-trips and embed calls.
   */
  async reindex(rawDocuments: unknown[]): Promise<IndexBatchResult> {
    const { valid, skipped } = this.validateAll(rawDocuments);
    if (valid.length === 0) {
      throw new Error("Reindex contains no valid documents; existing indexes were kept");
    }

    await this.labelDocuments(valid, true);
    for (const doc of valid) doc.semantic_hash = this.semanticHash(doc.semantic_text ?? "");

    // Embed + index server documents (one batched call).
    let indexedWithoutVector = 0;
    const vectors = await this.embedTexts(
      valid.map((doc) => doc.semantic_text ?? ""),
      "document",
    );
    for (let i = 0; i < valid.length; i++) {
      const doc = valid[i];
      doc.content_hash = computeContentHash(doc);
      const vector = vectors[i];
      if (vector) {
        doc._vectors = { default: vector };
        doc.has_vector = true;
      } else {
        indexedWithoutVector++;
        if (this.embedder.provider !== "null" && this.embedder.dimensions > 0) {
          this.logger.warn(`[indexer] No vector for "${doc.mcp_name}" — indexed lexically only`);
        }
      }
    }
    // Prepare the complete replacement before touching either live index.
    let toolsIndexed = 0;
    let docs: ReturnType<typeof buildToolDocuments> = [];
    if (this.adapter.toolIndexEnabled) {
      docs = buildToolDocuments(valid, this.toolBuildOptions);
      for (const doc of docs) doc.semantic_hash = this.semanticHash(doc.semantic_text ?? "");
      if (docs.length > 0) {
        // Every tool is stored as a document; only the deterministic per-server
        // subset is embedded (maxToolsEmbedded bounds embedding cost). The
        // remainder stay lexically searchable with has_vector: false.
        const embedTargets = pickEmbeddedDocs(docs, this.toolBuildOptions.maxToolsEmbedded);
        const toolVectors = await this.embedTexts(
          embedTargets.map((doc) => doc.semantic_text ?? ""),
          "document",
        );
        for (let i = 0; i < embedTargets.length; i++) {
          const vector = toolVectors[i];
          if (vector) {
            embedTargets[i]._vectors = { default: vector };
            embedTargets[i].has_vector = true;
          } else if (this.embedder.provider !== "null" && this.embedder.dimensions > 0) {
            this.logger.warn(`[indexer] No vector for tool "${embedTargets[i].tool_name}" of "${embedTargets[i].server_mcp_name}"`);
          }
        }
        toolsIndexed = docs.length;
      }
    }

    this.held.clear();
    await this.adapter.replaceAll(valid.map((doc) => this.withBoundedCapabilities(doc)), docs);
    if (this.statsSink?.onSitesIndexed && valid.length > 0) {
      try {
        this.statsSink.onSitesIndexed(valid);
      } catch (err) {
        this.logger.warn(`[indexer] Stats update after reindex failed: ${(err as Error)?.message ?? err}`);
      }
    }

    this.logger.info(
      `[indexer] Indexed ${valid.length} documents (${skipped} skipped, ${indexedWithoutVector} without vector, ${toolsIndexed} tools)`
    );
    return { indexed: valid.length, indexedWithoutVector, skipped, toolsIndexed };
  }

  /**
   * Put the decision model's picks on the tools of these documents. The
   * previous picks come from the live index: the state lives there, so a
   * re-index of an unchanged tool costs no request. Never throws: indexing
   * must not depend on a third-party API.
   */
  private async labelDocuments(docs: SearchDocument[], full: boolean): Promise<void> {
    try {
      if (!docs.some((d) => Array.isArray((d.capabilities as { tools?: unknown } | undefined)?.tools))) return;
      const previous = await this.loadPreviousLabels(docs, full);
      if (this.options.labeler) await this.options.labeler.labelServers(docs, previous);
      else carryOverLabels(docs, previous);
    } catch (err) {
      this.logger.warn(`[indexer] Labeling skipped: ${(err as Error)?.message ?? err}`);
      // A document must never go in carrying a pick that is not ours.
      carryOverLabels(docs);
    }
  }

  private async loadPreviousLabels(docs: SearchDocument[], full: boolean): Promise<PreviousLabels> {
    try {
      if (full) {
        // The tool documents are the complete list (a server copy may be trimmed).
        return this.adapter.toolIndexEnabled
          ? previousFromToolDocs(await this.adapter.getAllToolDocuments())
          : previousFromServerDocs(await this.adapter.getAllDocuments());
      }
      const previous: PreviousLabels = new Map();
      const names = docs.map((d) => d.mcp_name);
      for (let i = 0; i < names.length; i += 8) {
        const found = await Promise.all(names.slice(i, i + 8).map((name) => this.adapter.getByName(name).catch(() => null)));
        mergePrevious(previous, previousFromServerDocs(found));
      }
      return previous;
    } catch (err) {
      this.logger.warn(`[indexer] Could not read stored labels, tools are asked again: ${(err as Error)?.message ?? err}`);
      return new Map();
    }
  }

  /**
   * Validate + normalize a batch and build semantic texts. Shared by the
   * incremental and full-reindex paths.
   */
  private validateAll(rawDocuments: unknown[]): { valid: SearchDocument[]; skipped: number } {
    // One document per mcp_name: the same name twice in a batch stored one
    // document but reported two. The later copy wins, like an upsert would.
    const byName = new Map<string, SearchDocument>();
    for (let i = 0; i < rawDocuments.length; i++) {
      const raw = rawDocuments[i];
      const doc = this.normalizeDocument(raw, i);
      if (doc) {
        doc.semantic_text = this.buildSemanticText(doc);
        byName.delete(doc.mcp_name);
        byName.set(doc.mcp_name, doc);
      }
    }
    const valid = [...byName.values()];
    return { valid, skipped: rawDocuments.length - valid.length };
  }

  /**
   * Builds the tool documents of the given server documents from their
   * capabilities (all tool texts embedded in one batched call) and adds to
   * each prepared server (same order) what to write and which of its stored
   * tools are gone. Returns the number of vectors kept.
   */
  private async prepareTools(servers: SearchDocument[], prepared: PreparedServer[]): Promise<number> {
    const perServer = servers.map((server, i) => ({
      server,
      prepared: prepared[i],
      docs: buildToolDocumentsForServer(server, this.toolBuildOptions),
    }));
    const allDocs = perServer.flatMap((entry) => entry.docs);
    // Every tool is stored as a document; only the deterministic per-server
    // subset is embedded (maxToolsEmbedded bounds embedding cost). The
    // remainder stay lexically searchable with has_vector: false.
    const embedTargets = pickEmbeddedDocs(allDocs, this.toolBuildOptions.maxToolsEmbedded);
    for (const doc of allDocs) doc.semantic_hash = this.semanticHash(doc.semantic_text ?? "");
    // An unchanged tool text keeps its stored vector (see indexBatch).
    const { reused, stored } = await this.reuseStoredVectors(
      embedTargets.map((doc) => ({ key: doc.id, doc })),
      (names) => this.adapter.readToolEmbeddings?.(names),
      perServer.filter((entry) => entry.docs.length > 0).map((entry) => entry.server.mcp_name),
    );
    const embedded = embedTargets.length > reused.size
      ? await this.embedTexts(embedTargets.map((doc) => (reused.has(doc) ? "" : doc.semantic_text ?? "")), "document")
      : [];
    const vectors = embedTargets.map((doc, i) => reused.get(doc) ?? embedded[i] ?? null);
    for (let i = 0; i < embedTargets.length; i++) {
      if (vectors[i]) {
        embedTargets[i]._vectors = { default: vectors[i] as number[] };
        embedTargets[i].has_vector = true;
      } else if (this.embedder.provider !== "null" && this.embedder.dimensions > 0) {
        this.logger.warn(`[indexer] No vector for tool "${embedTargets[i].tool_name}" of "${embedTargets[i].server_mcp_name}"`);
      }
    }

    // Batched for the whole set: per-server round-trips could not fit the
    // caller's request budget at registry scale (prod, 2026-10-16).
    const before = await this.adapter.listToolIdsByServers(perServer.map((entry) => entry.server.mcp_name));
    const current = new Set(allDocs.map((doc) => doc.id));
    const anyStale = before.some((id) => !current.has(id));
    for (const { prepared: server, docs } of perServer) {
      for (const doc of docs) {
        const { plan, needsVectors } = this.planDocument(doc, stored.get(doc.id), reused.has(doc));
        // A tool that says what it said before keeps the older stamps it was stored with.
        server.tools.push({ doc, plan: plan.kind === "patch" && plan.stampsOnly ? { kind: "unchanged" } : plan });
        if (needsVectors) server.needsVectors = true;
      }
      if (!anyStale) continue;
      // Rare: find out which server each gone tool belonged to.
      server.staleTools = (await this.adapter.listToolIdsByServers([server.doc.mcp_name])).filter((id) => !current.has(id));
      if (server.staleTools.length > 0) server.needsVectors = true;
    }
    return reused.size;
  }

  private async embedTexts(texts: string[], kind: "document" | "query"): Promise<Array<number[] | null>> {
    const results: Array<number[] | null> = new Array(texts.length).fill(null);
    const missing = new Map<string, number[]>();
    for (let i = 0; i < texts.length; i++) {
      if (!texts[i]) continue;
      const cached = this.vectorCache.get(this.vectorCacheKey(texts[i], kind));
      if (cached) results[i] = cached;
      else {
        const indexes = missing.get(texts[i]) ?? [];
        indexes.push(i);
        missing.set(texts[i], indexes);
      }
    }
    if (missing.size > 0) {
      const unique = [...missing.keys()];
      const vectors = await this.embedder.embedMany(unique, kind);
      for (let i = 0; i < unique.length; i++) {
        const vector = vectors[i];
        if (!vector) continue;
        this.vectorCache.set(this.vectorCacheKey(unique[i], kind), vector);
        for (const index of missing.get(unique[i]) ?? []) results[index] = vector;
      }
    }
    return results;
  }

  private vectorCacheKey(text: string, kind: string): string {
    return `${this.embedder.provider}|${this.embedder.model}|${this.embedder.dimensions}|${kind}|${text}`;
  }

  private get toolBuildOptions(): ToolBuildOptions {
    return this.options.toolBuildOptions ?? {
      maxToolsEmbedded: envPositiveInt("TOOLHUB_MAX_TOOLS_EMBEDDED", 64),
      maxToolDescChars: envPositiveInt("TOOLHUB_MAX_TOOL_DESC_CHARS", 1200),
      maxToolSchemaChars: envPositiveInt("TOOLHUB_MAX_TOOL_SCHEMA_CHARS", 1200),
      maxToolSemanticChars: envPositiveInt("TOOLHUB_MAX_TOOL_SEMANTIC_CHARS", 8000),
    };
  }

  // ---------------------------------------------------------------------------
  // Validation & Normalization
  // ---------------------------------------------------------------------------

  private normalizeDocument(input: unknown, index: number): SearchDocument | null {
    const raw = wellFormed(input);
    if (!isRecord(raw)) {
      this.logger.warn(`[indexer] Document at index ${index} is not an object, skipping`);
      return null;
    }

    const mcpName = nonEmptyString(raw.mcp_name)?.toLowerCase();
    if (!mcpName || !MCP_NAME_REGEXP.test(mcpName)) {
      this.logger.warn(`[indexer] Document at index ${index} has invalid mcp_name, skipping`);
      return null;
    }

    const displayName = nonEmptyString(raw.display_name);
    if (!displayName) {
      this.logger.warn(`[indexer] Document "${mcpName}" has no display_name, skipping`);
      return null;
    }

    const checks = normalizeChecks(raw.checks);
    return {
      mcp_name: mcpName,
      display_name: truncate(displayName, MAX_DISPLAY_NAME_LENGTH) as string,
      description: truncate(nonEmptyString(raw.description), this.maxDescriptionChars),
      tags: normalizeTags(raw.tags),
      provider: nonEmptyString(raw.provider),
      docs_url: sanitizeUrl(nonEmptyString(raw.docs_url)),
      homepage_url: sanitizeUrl(nonEmptyString(raw.homepage_url)),
      base_url: sanitizeUrl(nonEmptyString(raw.base_url)),
      protocol_version: nonEmptyString(raw.protocol_version),
      capabilities: isRecord(raw.capabilities) ? cleanPublisherTextDeep(raw.capabilities) : undefined,
      health_status: normalizeHealthStatus(raw.health_status),
      auth_status: normalizeAuthStatus(raw.auth_status),
      auth_source: normalizeAuthSource(raw.auth_source),
      auth_methods: truncate(nonEmptyString(raw.auth_methods)?.toLowerCase(), 120),
      ...(normalizeUrlVariables(raw.url_variables) ? { url_variables: normalizeUrlVariables(raw.url_variables) } : {}),
      ...(Array.isArray(raw.oauth_clients) ? { oauth_clients: [...new Set((raw.oauth_clients as unknown[]).filter((c): c is string => typeof c === "string" && (OAUTH_CLIENTS as readonly string[]).includes(c)))] } : {}),
      ...(checks ? { checks } : {}),
      verified: raw.verified === true,
      popularity: normalizePopularity(raw.popularity),
      updated_at: nonEmptyString(raw.updated_at) ?? new Date().toISOString(),
    };
  }

  /**
   * Keep a server document indexable by trimming its stored tool list to
   * MeiliSearch's per-document field budget and the field-map-safe tool cap.
   *
   * Only the SERVER copy is trimmed — tool documents are built from the
   * unbounded original, so no server ever loses searchable tools. A single
   * tool whose schema alone exceeds the budget is still listed, minus its
   * schema, so /mcp can keep advertising it.
   */
  private withBoundedCapabilities(doc: SearchDocument): SearchDocument {
    const capabilities = doc.capabilities as Record<string, unknown> | undefined;
    const tools = capabilities?.tools;
    if (!Array.isArray(tools) || tools.length === 0) return doc;

    // "off" mode: whitelist-project every tool first (names, descriptions,
    // hint flags, one-field `compact_schema` string). MeiliSearch's
    // 65,535-field limit is a per-DOCUMENT hard cap counting every nested key
    // and every array entry, so raw tool schemas cannot live in server
    // documents at registry scale — the tool index carries the complete tool
    // entries instead. The projection is NOT an exemption from the budget: an
    // aggregator server's projected tool list alone blew through the cap
    // (prod, 2026-10-17), so the budget below is enforced in BOTH modes.
    const projected = this.serverToolSchemaMode === "off" ? tools.map(serverToolShape) : tools;

    const kept: unknown[] = [];
    let used = 0;
    let trimmed = false;
    for (const tool of projected) {
      const cost = countFields(tool);
      if (kept.length < SERVER_DOCUMENT_MAX_TOOLS && used + cost <= this.serverDocumentFieldBudget) {
        kept.push(tool);
        used += cost;
        continue;
      }
      // A tool too large to fit still has to be advertised — list it in the
      // bounded whitelist projection rather than dropping it entirely. (A
      // narrow "drop the schema" copy kept outputSchema/_meta/vendor subtrees
      // and could still exceed the cap on its own — prod, 2026-10-16.)
      if (kept.length === 0) {
        kept.push(this.serverToolSchemaMode === "off" ? tool : serverToolShape(tool));
      }
      trimmed = true;
      break;
    }

    // Note the flag, not a length comparison: a single oversized tool is
    // replaced by its projected copy, which has the same length.
    if (!trimmed) {
      return this.serverToolSchemaMode === "off"
        ? { ...doc, capabilities: { ...capabilities, tools: projected } }
        : doc;
    }

    this.logger.warn(
      `[indexer] Document "${doc.mcp_name}" has ${tools.length} tool(s) that would exceed ` +
        `MeiliSearch's ${MEILI_MAX_DOCUMENT_FIELDS}-field document limit — storing ${kept.length} ` +
        `in the server document (the tool index keeps all ${tools.length}).`,
    );
    return { ...doc, capabilities: { ...capabilities, tools: kept } };
  }

  /**
   * Server-overview semantic text (D7): display name + provider + description
   * + tags + as many tool names as fit. Detailed tool content lives in the
   * tool index. See serverSemanticText.
   */
  private buildSemanticText(doc: SearchDocument): string {
    const text = serverSemanticText(doc, this.embedder.maxInputChars);
    if (text.length > this.maxSemanticChars) {
      this.logger.warn(
        `[indexer] Semantic text for "${doc.mcp_name}" exceeds ${this.maxSemanticChars} chars (${text.length}) — truncating`
      );
      return truncateCodePoints(text, this.maxSemanticChars);
    }
    return text;
  }
}

/** Room the embedder's passage prefix ("passage: ") takes from one piece. */
const EMBED_PREFIX_ROOM = 16;

/**
 * What a server's vector is made from (13.19): what the server says it is,
 * then tool names only while the whole text still fits ONE embedding piece.
 *
 * A text longer than one piece is cut into pieces whose vectors are averaged.
 * A server with hundreds of tools then gets the average of hundreds of
 * unrelated names: a vector in the middle of everything, close enough to
 * every question to take a top place for questions it has nothing to do
 * with. Its tools are still found one by one in the tool index. The same
 * cap holds for every server; a server with few tools keeps all its names.
 * A description longer than one piece is the publisher's own text and is
 * kept whole (bounded by TOOLHUB_MAX_SEMANTIC_CHARS).
 */
export function serverSemanticText(doc: Pick<SearchDocument, "display_name" | "provider" | "description" | "tags" | "capabilities">, onePieceChars: number): string {
  const providerStr = doc.provider ? ` by ${doc.provider}` : "";
  const tagsStr = doc.tags.length > 0 ? `. Tags: ${doc.tags.join(", ")}` : "";
  const base = `${doc.display_name}${providerStr}. ${doc.description || ""}${tagsStr}`;

  const tools = doc.capabilities ? (doc.capabilities as Record<string, unknown>).tools : undefined;
  const toolNames = Array.isArray(tools)
    ? tools.map((t: any) => (t && typeof t === "object" && typeof t.name === "string" ? t.name : "")).filter(Boolean)
    : [];
  if (toolNames.length === 0) return base;

  // No known piece size (no embedder): keep every name, as before.
  const room = onePieceChars > EMBED_PREFIX_ROOM ? onePieceChars - EMBED_PREFIX_ROOM : Infinity;
  let text = `${base}. Tools: ${toolNames[0]}`;
  if (text.length > room) return base;
  for (const name of toolNames.slice(1)) {
    if (text.length + 2 + name.length > room) break;
    text += `, ${name}`;
  }
  return text;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // Every publisher text passes here: hidden characters and HTML comments stay out of
  // the index, the embeddings and the decision model (see text-clean.ts).
  const trimmed = cleanPublisherText(value).trim();
  return trimmed || undefined;
}

function truncate(value: string | undefined, max: number): string | undefined {
  if (!value) return undefined;
  if (value.length <= max) return value;
  // Never cut between the two halves of a surrogate pair: a lone surrogate
  // serializes as "\ud83d" and MeiliSearch rejects the WHOLE batch.
  const end = isHighSurrogate(value.charCodeAt(max - 1)) ? max - 1 : max;
  return value.slice(0, end);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE = new RegExp(LONE_SURROGATE.source); // no /g: .test() must not keep lastIndex

/**
 * Replace lone surrogates (malformed UTF-16 from a crawler or an earlier bad
 * cut) with U+FFFD everywhere in a document, keys included. One malformed
 * string used to fail every document in its batch.
 */
export function wellFormed(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return HAS_LONE_SURROGATE.test(value) ? value.replace(LONE_SURROGATE, "\uFFFD") : value;
  if (depth > 64 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => wellFormed(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[wellFormed(k) as string] = wellFormed(v, depth + 1);
  return out;
}

function truncateCodePoints(value: string, max: number): string {
  if (value.length <= max) return value;
  return Array.from(value).slice(0, max).join("");
}

function normalizeTags(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out = new Set<string>();
  for (const item of input) {
    if (typeof item !== "string") continue;
    const v = item.trim().toLowerCase();
    if (!v) continue;
    out.add(v);
    if (out.size >= MAX_TAGS) break;
  }
  return [...out];
}

/** The placeholders of a template address: well-formed entries only, bounded. */
function normalizeUrlVariables(value: unknown): UrlVariable[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim().slice(0, max) : undefined);
  const out: UrlVariable[] = [];
  for (const item of value.slice(0, 12)) {
    if (!isRecord(item)) continue;
    const name = typeof item.name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(item.name) ? item.name : null;
    if (!name) continue;
    const description = text(item.description, 300);
    const fallback = text(item.default, 200);
    const choices = Array.isArray(item.choices) ? item.choices.map((c) => text(c, 100)).filter((c): c is string => !!c).slice(0, 20) : [];
    out.push({
      name,
      ...(description ? { description } : {}),
      required: item.required === true,
      ...(fallback !== undefined ? { default: fallback } : {}),
      ...(choices.length ? { choices } : {}),
    });
  }
  return out.length ? out : undefined;
}

function normalizeHealthStatus(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  if (!v) return undefined;
  return v;
}

// Auth gating is a closed vocabulary on purpose: anything else must not reach
// the index, because the UI turns these values into user-facing claims.
const AUTH_STATUSES = ["open", "partial", "required", "unknown"] as const;
const AUTH_SOURCES = ["publisher", "detected"] as const;

function normalizeAuthStatus(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  return (AUTH_STATUSES as readonly string[]).includes(v) ? v : undefined;
}

function normalizeAuthSource(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  return (AUTH_SOURCES as readonly string[]).includes(v) ? v : undefined;
}

function normalizePopularity(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

/** Check-evidence shape shared with the portal (`checks` on a search hit). */
function normalizeChecks(value: unknown): SearchDocument["checks"] | undefined {
  if (!isRecord(value)) return undefined;
  const iso = (v: unknown): string | null => {
    if (typeof v !== "string" || !v.trim()) return null;
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  };
  const listed =
    typeof value.tools_listed === "string" && value.tools_listed.trim()
      ? value.tools_listed.trim().toLowerCase().slice(0, 32)
      : null;
  const out: NonNullable<SearchDocument["checks"]> = {
    health_checked_at: iso(value.health_checked_at),
    tools_listed: listed,
    tools_listed_at: iso(value.tools_listed_at),
    auth_checked_at: iso(value.auth_checked_at),
    last_ok_at: iso(value.last_ok_at),
  };
  const since = value.unusable_since === undefined ? null : iso(value.unusable_since);
  if (since) {
    out.unusable_since = since;
    if (typeof value.unusable_reason === "string" && value.unusable_reason.trim()) {
      out.unusable_reason = value.unusable_reason.trim().slice(0, 64);
    }
  }
  return out;
}

function sanitizeUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    let url = value;
    if (url.startsWith("//")) {
      url = "https:" + url; // protocol-relative
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
      if (!/^https?:\/\//i.test(url)) return undefined; // ftp://, ws://, …: not an MCP endpoint
    } else {
      url = "http://" + url;
    }
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return url;
  } catch {
    return undefined;
  }
}

/**
 * Stable content hash over the normalized document fields (excluding
 * volatile/derived fields like vectors, semantic text and timestamps).
 * Used by incremental sync diagnostics.
 */
export function computeContentHash(doc: SearchDocument): string {
  const { semantic_text, semantic_hash, _vectors, content_hash, has_vector, id, updated_at, checks, ...rest } = doc;
  // The decision model's picks (capabilities.tools[].decided) ARE part of it:
  // search memoizes the cost/login labels per content_hash, so a document
  // whose labels changed must not keep its old hash.
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(rest)))
    .digest("hex")
    .slice(0, 16);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v === undefined) continue;
      sorted[key] = canonicalize(v);
    }
    return sorted;
  }
  return value;
}

