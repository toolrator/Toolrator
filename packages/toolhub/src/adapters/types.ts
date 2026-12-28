// ---------------------------------------------------------------------------
// toolhub — Adapter Interfaces
// ---------------------------------------------------------------------------
// These interfaces define the contract between the search service and the
// underlying search backend. To swap MeiliSearch for another engine (e.g.
// Elasticsearch, Vespa, Typesense, or a custom solution), implement these
// interfaces and update the config to select the new backend.
//
// Design principle: the interfaces are intentionally engine-agnostic. They
// expose capabilities (faceted search, typo tolerance, highlighting) without
// leaking engine-specific concepts like MeiliSearch "attributes" or
// Elasticsearch "analyzers".
// ---------------------------------------------------------------------------

/**
 * A document representing an MCP server in the search index.
 * This is the canonical schema that all adapters must support.
 */
export interface SearchDocument {
  /** Internal alphanumeric document ID for MeiliSearch database. */
  id?: string;

  /** Unique identifier and primary key. Lowercase, alphanumeric + hyphens. */
  mcp_name: string;

  /** Human-readable display name. */
  display_name: string;

  /** Free-text description of what the server does. */
  description?: string;

  /** Categorization tags (e.g. ["code", "github", "devtools"]). */
  tags: string[];

  /** Organization or individual that provides the server. */
  provider?: string;

  /** URL to documentation. */
  docs_url?: string;

  /** URL to homepage or landing page. */
  homepage_url?: string;

  /** Direct connection URL of the MCP server (clients connect here directly). */
  base_url?: string;

  /** MCP protocol version supported. */
  protocol_version?: string;

  /** Server capabilities (tools, resources, prompts, etc.). */
  capabilities?: Record<string, unknown>;

  /** Clean text summary used to generate semantic vector embeddings. */
  semantic_text?: string;

  /** Hash of the embedding model plus semantic_text: the vector is current while this is unchanged. */
  semantic_hash?: string;

  /** Pre-computed vector embeddings for hybrid/vector search. */
  _vectors?: Record<string, number[]>;

  /** Stable content hash for incremental sync diagnostics. */
  content_hash?: string;

  /** Whether this document currently carries a vector. */
  has_vector?: boolean;

  /** Health status from the last health check. */
  health_status?: string;

  /** Whether the listing is confirmed to be operated by the vendor it names. */
  verified?: boolean;

  /** Weighted engagement counter (higher = more popular). Ranking hint only. */
  popularity?: number;

  /**
   * Resolved auth gating: 'open' | 'partial' | 'required' | 'unknown'.
   * 'open' means no sign-in was needed; it is never proof of that, so callers
   * must word a non-publisher status as a finding rather than a fact.
   */
  auth_status?: string;

  /** Where auth_status came from: 'publisher' | 'detected' | null. */
  auth_source?: string | null;

  /** Auth kinds observed for this listing, e.g. 'oauth2.1,bearer'. */
  auth_methods?: string | null;

  /**
   * Which OAuth clients the listing's login accepts, from its own login
   * metadata: `client_id_metadata` (a client id metadata document),
   * `dynamic_registration` (RFC 7591). An empty list: neither announced, so
   * only a client the login server already knows can sign in. Absent: not read.
   */
  oauth_clients?: string[];

  /**
   * A template base_url ("https://{perfex_host}/api/mcp"): what to fill in for
   * each {placeholder}, from the publisher's registry entry. Absent: a plain
   * address. A listing that needs the user's own value has health_status
   * "needs_address".
   */
  url_variables?: UrlVariable[];

  /**
   * When each check signal was last established, same shape as the portal's
   * `checks` evidence: an agent can tell fresh observations from stale or
   * never-checked ones.
   */
  checks?: {
    health_checked_at: string | null;
    tools_listed: string | null;
    tools_listed_at: string | null;
    auth_checked_at: string | null;
    unusable_since?: string;
    unusable_reason?: string;
    last_ok_at?: string | null;
  };

  /** ISO 8601 timestamp of the last update. */
  updated_at?: string;
}

/** One placeholder of a template address. */
export interface UrlVariable {
  name: string;
  description?: string;
  required: boolean;
  default?: string;
  choices?: string[];
}

/**
 * A single tool of an MCP server, indexed in the dedicated tool index
 * (`mcp_tools`). One document per tool, linked to its parent server via
 * server_mcp_name. This is the parent-child indexing model: the server doc
 * holds the overview vector, tool docs hold per-tool vectors.
 */
export interface ToolDocument {
  /** Internal document ID: "{encoded_server}__{encoded_tool}". */
  id: string;

  /** Parent MCP server identifier (mcp_name). */
  server_mcp_name: string;

  /** Parent server display name (denormalized for display). */
  server_display_name: string;

  /** Tool name as exposed by tools/list. */
  tool_name: string;

  /** Tool description as exposed by tools/list. */
  tool_description: string;

  /** Compact, capped representation of the tool's input schema. */
  compact_schema: string;

  /** Parent server provider (denormalized, filterable). */
  provider?: string;

  /** Parent server tags (denormalized, filterable). */
  tags: string[];

  /** Parent server health status (denormalized, filterable). */
  health_status?: string;

  /** Parent server base URL (denormalized for display). */
  server_base_url?: string;

  /** Parent server display metadata needed to render tool cards. */
  server_provider?: string;
  server_health_last_checked?: string;

  /** Parent server trust/ranking hints (denormalized). */
  server_verified?: boolean;
  server_popularity?: number;

  /** ISO 8601 timestamp of the last update. */
  updated_at?: string;

  /** Clean text used to generate the tool's semantic vector. */
  semantic_text?: string;

  /** Hash of the embedding model plus semantic_text (see SearchDocument.semantic_hash). */
  semantic_hash?: string;

  /** Pre-computed vector embedding for the tool. */
  _vectors?: Record<string, number[]>;

  /** Stable content hash for incremental sync diagnostics. */
  content_hash?: string;

  /** Whether this document currently carries a vector. */
  has_vector?: boolean;

  /** What the decision model picked for cost and login (see labeling/types.ts); set only by the indexer. */
  decided?: import("../labeling/types.js").ToolDecided;

  /** What a real call to the tool returned, and when (checked-call.ts); sent with the server document. */
  checked_call?: import("../checked-call.js").CheckedCall;
}

/**
 * Raw tool data extracted from a server document's capabilities.
 * This is the input to the tool document builder (caps, ids, semantic text).
 */
export interface RawTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** Pre-rendered compact schema from a projected copy (no inputSchema). */
  compactSchema?: string;
  /** The decision model's pick for this tool, when the document carries one. */
  decided?: import("../labeling/types.js").ToolDecided;
  /** What a real call to the tool returned, when the document carries it (checked-call.ts). */
  checked_call?: import("../checked-call.js").CheckedCall;
}

/**
 * Options for a search query.
 */
export interface SearchOptions {
  /** Internal candidate pass restricted to display names; never capability dumps. */
  identityOnly?: boolean;
  /**
   * The whole query the vector was made from, when the keyword query is a
   * part of it ("weather" of "weather in Berlin"): sets the semantic weight.
   */
  semanticQuery?: string;
  /** Maximum number of results to return. */
  limit?: number;

  /** Offset for pagination. */
  offset?: number;

  /** Filter by tags (AND logic: server must have ALL specified tags). */
  tags?: string[];

  /** Filter by provider name (exact match). */
  provider?: string;

  /** Query embedding vector for hybrid/vector search. */
  vector?: number[];

  /** If true, bypass vector generation and perform standard lexical search. */
  lexicalOnly?: boolean;

  /** Maximum number of tool hits to extract and return. */
  maxTools?: number;

  /** Drop servers/tools whose publisher states a per-call cost (unknown cost is kept). */
  excludePaid?: boolean;

  /** Keep only servers with auth_status "open". */
  noLogin?: boolean;

  /** Drop servers whose last health check failed. */
  excludeUnhealthy?: boolean;

  /** Keep only tools with one of these costs (free | partly_paid | paid | unknown); servers keep only matching tools. */
  cost?: Array<"free" | "partly_paid" | "paid" | "unknown">;

  /** Keep only tools with one of these logins (none | oauth | api_key | required | unknown). */
  login?: Array<"none" | "oauth" | "api_key" | "required" | "unknown">;

  /** Keep only servers whose auth_status is one of these (open | partial | required | unknown). */
  auth?: string[];

  /**
   * Response shape. "full" (default on toolhub directly): every hit carries its tool list.
   * "summary": hits drop capabilities, cap description length, omit facets (unless
   * includeFacets is true), and carry tool_count + access instead.
   */
  view?: "full" | "summary";

  /** Include facet counts even in summary view (default: omitted in summary, included in full). */
  includeFacets?: boolean;
}

/**
 * A single search hit, extending the base document with search metadata.
 */
export interface SearchHit extends SearchDocument {
  /**
   * Relevance score assigned by the search backend.
   * Higher is more relevant. Scale is backend-dependent — do not compare
   * scores across different adapter implementations.
   */
  _score?: number;

  /** Roll-up of the per-tool `cost` fields (search responses only). */
  cost?: {
    cost: "free" | "paid" | "partly_paid" | "unknown";
    paid_tools: number;
    partly_paid_tools: number;
    free_tools: number;
    unknown_tools: number;
    payment?: string;
  };

  /** Other ids listing the identical tool set (merged into this hit). */
  also_listed_as?: string[];
  /**
   * This hit is its clone family's one place (same host, nearly the same
   * tools): how many of the family's other listings stand behind it, and the
   * first few of their ids. They are not in the list themselves.
   */
  more_like_this?: { count: number; ids: string[] };

  /** What kinds of tools the server has: counts per cost/login label and tags (see access.ts). */
  access?: import("../access.js").ServerAccess;

  /** Warning signs per kind: how many of the server's tools carry each (signals.ts; never used to rank). */
  signals?: Partial<Record<import("../signals.js").SignalKind, number>>;

  /** Self-declared MCP annotation counts across the server's full tool list (omitted when none annotated). */
  tool_hints?: import("../access.js").ToolHintsSummary;

  /** Distinct-install call outcome counts over the last 30 days (when usage data exists). */
  usage?: import("../usage.js").ServerUsage;

  /** Tools and labels observed across >= MIN_INSTALLS independent installs in the last 30 days. */
  observed?: import("../usage.js").ObservedInfo;

  /** Tools removed from capabilities.tools by a cost/login filter. */
  /** Set when the server meets the cost/login filter only with tools unrelated to the query. */
  filter_match?: "other_tools";
  tools_hidden?: number;

  /** Number of tools (summary view, where capabilities are dropped). */
  tool_count?: number;
}

export interface ToolHit {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  compactSchema?: string;
  annotations?: Record<string, unknown>;
  server_mcp_name: string;
  server_display_name: string;
  server_base_url?: string;
  server_provider?: string;
  server_tags?: string[];
  server_health_status?: string;
  server_health_last_checked?: string;
  /** Publisher-stated cost of one call: free | paid | partly_paid | unknown (never "free" by default). No amounts: prices vary. */
  cost?: "free" | "paid" | "partly_paid" | "unknown";
  /** How payment happens when stated ("x402", "credits"). */
  payment?: string;
  cost_source?: "tool_description" | "server_description" | "decision_model" | "checked_call";
  /** What a caller needs first: none | oauth | api_key | required | unknown (see access.ts). */
  login?: "none" | "oauth" | "api_key" | "required" | "unknown";
  login_source?: "tool_description" | "input_schema" | "server_description" | "server_probe" | "decision_model" | "checked_call";
  /** Machine warning signs of this tool (signals.ts): shown, never used to hide or rank. */
  signals?: import("../signals.js").ToolSignal[];
  /** The stored decision model pick; used for the labels above and not part of responses. */
  decided?: import("../labeling/types.js").ToolDecided;
  /** What a real call to the tool returned, and when (checked-call.ts). */
  checked_call?: import("../checked-call.js").CheckedCall;
}

/**
 * The result of a search query.
 */
export interface SearchResult {
  /** The matching documents, ordered by relevance. */
  hits: SearchHit[];

  /** The matching individual tools extracted from hits. */
  toolHits?: ToolHit[];

  /** Total number of matches (for pagination). */
  total: number;

  /** Offset applied to this result set. */
  offset: number;

  /** Limit applied to this result set. */
  limit: number;

  /** Time taken by the search backend to process the query (ms). */
  processingTimeMs: number;

  /**
   * Facet distribution counts for filterable attributes.
   * Each key is a field name, value is a map of field_value → count.
   * Example: { tags: { "code": 42, "ai": 15 }, provider: { "acme": 7 } }
   */
  facets?: Record<string, Record<string, number>>;

  /**
   * Exact engine-side keyword match count (before hybrid semantic union and
   * independent of the candidate `limit` requested internally). Present when
   * an adapter runs hybrid search.
   */
  lexicalTotal?: number;

  /**
   * Set by an adapter when it applied the server-level access filters
   * (excludeUnhealthy, noLogin, auth) itself, so `total` already counts only
   * servers that pass them.
   */
  accessFiltered?: boolean;

  /** Which presentation should be prominent: server grid or tool cards. */
  intent?: "server" | "tool";

  /** Confidence of the intent classification (0..1, best-effort). */
  intentConfidence?: number;

  /** Diagnostic info for observability and eval tooling. */
  diagnostics?: {
    serverHits: number;
    toolHits: number;
    usedToolIndex: boolean;
    fallbackReason?: string;
    /** Listings folded into another hit because their tool set is identical. */
    duplicatesMerged?: number;
    /** Listings that stand behind their clone family's one place (`more_like_this`). */
    familyListingsGrouped?: number;
    /** Candidates removed by the access filters after retrieval (filters the engine applied are not counted). */
    filteredOut?: number;
    /** True when `total` counts only the retrieved candidate window (so deeper pages or stricter pool filters can shift it). */
    totalIsLowerBound?: boolean;
    /** True when neither the server nor the tool index matched any query term lexically (hybrid vector-only guesses suppressed). */
    noLexicalMatch?: boolean;
  };
}

/**
 * Options for a tool-index search.
 */
export interface ToolSearchOptions {
  /** Maximum number of tool results. */
  limit?: number;

  /** Offset for pagination. */
  offset?: number;

  /** Filter by parent server (exact match on server_mcp_name). */
  serverMcpName?: string;

  /** Filter by tags (AND logic). */
  tags?: string[];

  /** Filter by provider (exact match). */
  provider?: string;

  /** Query embedding vector for hybrid search. */
  vector?: number[];

  /** Include per-hit ranking scores (showRankingScore). */
  withScores?: boolean;
}

/**
 * A single tool hit from the tool index, with ranking metadata.
 */
export interface ToolDocumentHit extends ToolDocument {
  /** Relevance score (0..1) when withScores is used. */
  _rankingScore?: number;
  _semanticScore?: number;
  /** 1-based rank of this hit in the tool search. */
  _rank?: number;
}

/**
 * The result of a tool-index search.
 */
export interface ToolSearchResult {
  hits: ToolDocumentHit[];
  total: number;
  offset: number;
  limit: number;
  processingTimeMs: number;
  /** Exact engine-side keyword match count (before hybrid semantic union). */
  lexicalTotal?: number;
}

/**
 * Minimal metadata about an indexed document, used for incremental sync diffs.
 */
export interface IndexListEntry {
  id: string;
  updated_at?: string;
  content_hash?: string;
  has_vector?: boolean;
}

/**
 * The pluggable search adapter interface.
 *
 * Implementations must be stateless with respect to query handling — all
 * state lives in the external search backend. The adapter is a thin
 * translation layer between the search service and the backend's native API.
 */
export interface SearchAdapter {
  /** Whether query vectors affect this adapter's search results. */
  readonly vectorSearchEnabled: boolean;
  /**
   * Check backend connectivity. Throws or returns false on failure.
   */
  health(): Promise<boolean>;

  /**
   * Execute a full-text search query.
   *
   * @param query - The user's search string (may be empty for browse-all).
   * @param options - Filtering and pagination options.
   * @returns Ranked search results with optional facet counts.
   */
  search(query: string, options?: SearchOptions): Promise<SearchResult>;

  /**
   * Retrieve a single document by its primary key (mcp_name).
   *
   * @param mcpName - The unique server identifier.
   * @returns The document, or null if not found.
   */
  getByName(mcpName: string): Promise<SearchDocument | null>;

  /**
   * Index (add or update) one or more documents.
   * This is an upsert operation — existing documents with the same
   * mcp_name are replaced.
   *
   * @param documents - The documents to index.
   */
  index(documents: SearchDocument[]): Promise<void>;

  /**
   * Remove a document from the index by its primary key.
   *
   * @param mcpName - The unique server identifier to remove.
   */
  remove(mcpName: string): Promise<void>;

  /**
   * Get the current facet distribution across all indexed documents.
   * Useful for populating filter dropdowns in the UI.
   *
   * @returns A map of field_name → { value → count }.
   */
  getFacets(): Promise<Record<string, Record<string, number>>>;

  /**
   * Get the total number of documents in the index.
   */
  getDocumentCount(): Promise<number>;

  /**
   * Clear all documents from the index.
   */
  clear(): Promise<void>;

  /** Replace both document indexes after their complete contents are ready. */
  replaceAll(servers: SearchDocument[], tools: ToolDocument[]): Promise<void>;

  /**
   * Retrieve all indexed documents. Used for full data export (search dump).
   * Implementations should paginate the underlying backend to avoid truncation.
   */
  getAllDocuments(): Promise<SearchDocument[]>;

  /**
   * What existing server documents were embedded from, with their vectors,
   * keyed by mcp_name. Lets a re-index keep the vector of a document whose
   * text did not change (only facts such as health or login did), instead of
   * embedding it again. Optional: without it every upsert is embedded.
   */
  readServerEmbeddings?(mcpNames: string[]): Promise<Map<string, StoredEmbedding>>;

  /** The same for the tool documents of these servers, keyed by tool document id. */
  readToolEmbeddings?(serverNames: string[]): Promise<Map<string, StoredEmbedding>>;

  /**
   * Change only these fields of stored documents (`ref`: a server's mcp_name,
   * a tool's document id). Every other field and the vector stay as they are,
   * which spares the backend the rework of its vector index (write-plan.ts).
   * Optional: without it documents are always written whole.
   */
  patchDocuments?(kind: "servers" | "tools", patches: DocumentPatch[]): Promise<void>;

  // -------------------------------------------------------------------------
  // Tool index (D7 parent-child model) — optional capabilities
  // -------------------------------------------------------------------------

  /** Whether the tool index is configured/enabled for this adapter. */
  readonly toolIndexEnabled: boolean;

  /** Ensure the tool index exists with the right settings. */
  initializeTools(): Promise<void>;

  /** Index (upsert) tool documents. */
  indexTools(documents: ToolDocument[]): Promise<void>;

  /** Remove all tool documents belonging to a server. */
  removeToolsByServer(mcpName: string): Promise<void>;

  /** Remove all tool documents belonging to any of several servers in one operation. */
  removeToolsByServers(mcpNames: string[]): Promise<void>;

  /** Remove tool documents by their document ids. */
  deleteTools(ids: string[]): Promise<void>;

  /** Ids of every tool document that belongs to any of these servers. */
  listToolIdsByServers(mcpNames: string[]): Promise<string[]>;

  /** Execute a search against the tool index. */
  searchTools(query: string, options?: ToolSearchOptions): Promise<ToolSearchResult>;

  /** Number of documents in the tool index. */
  getToolDocumentCount(): Promise<number>;

  /** Clear all tool documents. */
  clearTools(): Promise<void>;

  /** Retrieve all tool documents (used for the dump). */
  getAllToolDocuments(): Promise<ToolDocument[]>;

  /** Minimal metadata of all server docs (incremental sync diffing). */
  getIndexList(): Promise<IndexListEntry[]>;

  /** Every server's name and endpoint (finding mass-produced listing families). */
  listEndpoints?(): Promise<Array<{ mcp_name: string; base_url?: string }>>;

  /** Minimal metadata of all tool docs (incremental sync diffing). */
  getToolIndexList(): Promise<IndexListEntry[]>;

  // -------------------------------------------------------------------------
  // Embedding metadata (fingerprint)
  // -------------------------------------------------------------------------

  /** Read the persisted embedding fingerprint document (null when absent). */
  readEmbeddingMeta(): Promise<EmbeddingMeta | null>;

  /** Persist the embedding fingerprint document. */
  writeEmbeddingMeta(meta: EmbeddingMeta): Promise<void>;

  // -------------------------------------------------------------------------
  // Storage observability & self-healing maintenance (optional)
  // -------------------------------------------------------------------------

  /** Storage & fragmentation stats for managed indexes (servers, tools). */
  getStorageStats?(): Promise<IndexStorageStats[]>;

  /** True when the backend currently has enqueued or processing write tasks. */
  hasActiveTasks?(): Promise<boolean>;

  /** Trigger live index compaction to reclaim fragmented storage (Meilisearch v1.23+). */
  compactIndex?(uid: string): Promise<"compacted" | "unsupported">;

  /** Prune finished backend tasks older than the given date. */
  pruneFinishedTasks?(before: Date): Promise<boolean>;

  /** Delete orphaned staging indexes (`*_stage_*`) older than maxAgeMs; returns deleted UIDs. */
  cleanupStaleStagingIndexes?(maxAgeMs: number): Promise<string[]>;
}

/** Per-index storage metrics returned by adapters that expose LMDB/disk sizing. */
export interface IndexStorageStats {
  uid: string;
  numberOfDocuments: number;
  isIndexing: boolean;
  indexSize?: number;
  usedIndexSize?: number;
  rawDocumentDbSize?: number;
}

/**
 * Persisted embedding configuration fingerprint (stored in a tiny meta index).
 * `current` describes what the running config wants; `active` describes what
 * the indexes were actually built with. A mismatch means a reindex is needed.
 */
/** The embedding state of a stored document (see SearchAdapter.readServerEmbeddings). */
export interface StoredEmbedding {
  semantic_hash?: string;
  semantic_text?: string;
  vector: number[] | null;
  /** The whole stored document except its vector; absent when the adapter does not read it. */
  fields?: Record<string, unknown>;
}

/** New values for some fields of one stored document (see SearchAdapter.patchDocuments). */
export interface DocumentPatch {
  ref: string;
  fields: Record<string, unknown>;
}

export interface EmbeddingMeta {
  id: "embedding";
  current_fingerprint: string;
  active_fingerprint: string;
  provider: string;
  model: string;
  dimensions: number;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Label backfill store (partial reads and writes, see label-backfill.ts)
// ---------------------------------------------------------------------------

/** What the label backfill reads of a tool document. */
export interface LabelToolDoc {
  id: string;
  server_mcp_name: string;
  tool_name: string;
  tool_description: string;
  compact_schema: string;
  /** The stored pick, unvalidated (read it with sanitizeDecided). */
  decided?: unknown;
}

/** The label backfill that is working on an index right now (at most one at a time). */
export interface BackfillLease {
  /** Random id of the run that holds it. */
  owner: string;
  startedAt: string;
  /** Refreshed while the run is alive; a lease that stops being refreshed is a dead run. */
  seenAt: string;
  /** Servers finished, out of `total`. */
  done: number;
  total: number;
}

/**
 * The few operations a label-only backfill needs. Writes are PARTIAL updates
 * of existing documents: the stored vectors, the semantic text and every other
 * field stay exactly as they are, nothing is re-embedded, and a document that
 * does not exist is never created. (A normal index() replaces the whole document.)
 */
export interface LabelStore {
  /** Number of server documents. */
  labelServerCount(): Promise<number>;
  /** A page of server documents in index order: identity, auth facts, content_hash and the stored tool copies. */
  listServersForLabeling(offset: number, limit: number): Promise<SearchDocument[]>;
  /** The tool documents of these servers (complete tool lists, longer texts than the server copies). */
  listToolDocsForLabeling(mcpNames: string[]): Promise<LabelToolDoc[]>;
  /**
   * Replace the `capabilities` field of existing server documents. A server whose
   * content_hash is no longer `expectHash` was re-indexed meanwhile and is skipped.
   */
  patchServerCapabilities(items: Array<{ mcp_name: string; capabilities: Record<string, unknown>; expectHash?: string }>): Promise<{ written: number; skipped: number; failed: number }>;
  /** Set (or with null clear) `decided` on existing tool documents. */
  patchToolDecided(items: Array<{ id: string; decided: object | null }>): Promise<{ written: number; failed: number }>;
  /** Stored vectors by document id (null: no vector), for checking that a run left them alone. */
  readVectors(kind: "servers" | "tools", ids: string[]): Promise<Map<string, number[] | null>>;
  /** The lease stored with the index, or null. It lives in the index so every process and container sees it. */
  readBackfillLease(): Promise<BackfillLease | null>;
  writeBackfillLease(lease: BackfillLease): Promise<void>;
  clearBackfillLease(): Promise<void>;
}
