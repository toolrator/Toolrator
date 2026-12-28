// ---------------------------------------------------------------------------
// toolhub — MeiliSearch Adapter
// ---------------------------------------------------------------------------
// Production adapter that delegates to a MeiliSearch instance. MeiliSearch
// provides typo tolerance, prefix search, faceted filtering, and sub-50ms
// query latency out of the box.
//
// Manages three indexes:
//   mcp_servers  — one document per MCP server (overview vectors)
//   mcp_tools    — one document per tool (per-tool vectors, D7 parent-child)
//   toolhub_meta — tiny metadata store for the embedding fingerprint
//
// This adapter is designed to be swappable. When a more advanced engine is
// needed, create a new adapter implementing SearchAdapter and update the
// config to select it.
// ---------------------------------------------------------------------------

import { Meilisearch, type SearchResponse, type Index } from "meilisearch";
import { randomUUID } from "node:crypto";
import { encodeServerId } from "../tool-indexer.js";
import type {
  EmbeddingMeta,
  IndexListEntry,
  IndexStorageStats,
  LabelStore,
  BackfillLease,
  DocumentPatch,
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

export interface MeiliSearchAdapterConfig {
  /** MeiliSearch server URL (e.g. "http://localhost:7700"). */
  url: string;

  /** API key for search queries (can be a search-only key). */
  searchKey: string;

  /** API key for admin operations (indexing, settings). Needs write access. */
  adminKey: string;

  /** Name of the MeiliSearch index to use. */
  indexName: string;

  /** Vector dimensionality of the embedding provider (default 384). */
  dimensions?: number;

  /** Whether the D7 tool index is enabled (default true). */
  toolIndexEnabled?: boolean;

  /** Name of the MeiliSearch tool index (default "mcp_tools"). */
  toolIndexName?: string;

  /** Name of the metadata index (default "toolhub_meta"). */
  metaIndexName?: string;

  /** Opt-in binary quantization for Meilisearch vector indexes (default false). */
  binaryQuantized?: boolean;
}

/** Attributes that users can filter on. */
const FILTERABLE_ATTRIBUTES = ["tags", "provider", "health_status", "auth_status"];

/** Attributes that appear in facet distributions. */
const FACET_ATTRIBUTES = ["tags", "provider", "health_status"];

/**
 * Attributes used for text search ranking on `mcp_servers`. Order matters —
 * higher = more weight. When the dedicated `mcp_tools` index is enabled,
 * `capabilities` is intentionally kept out of lexical indexing (it stays in
 * `displayedAttributes`) because `mcp_tools` already indexes every tool with
 * its own vector — indexing nested capabilities inside `mcp_servers` duplicated
 * hundreds of thousands of tools in LMDB and bloated the index by gigabytes.
 */
const SEARCHABLE_ATTRIBUTES_BASE = [
  "mcp_name",
  "display_name",
  "description",
  "tags",
  "provider",
];

const SEARCHABLE_ATTRIBUTES_WITH_CAPABILITIES = [
  ...SEARCHABLE_ATTRIBUTES_BASE,
  "capabilities",
];

/** Attributes that can be used for sorting. */
const SORTABLE_ATTRIBUTES = ["mcp_name", "updated_at"];

/**
 * Tool index searchable attributes. `compact_schema` is kept in
 * `displayedAttributes` and folded into the tool's semantic vector, but left
 * out of lexical indexing so schema boilerplate (`string`, `object`, `optional`,
 * `limit`, etc.) does not bloat the inverted index or dilute word matches.
 */
const TOOL_SEARCHABLE_ATTRIBUTES = [
  "tool_name",
  "tool_description",
  "server_display_name",
  "tags",
  "provider",
];

/** Tool index filterable attributes. */
const TOOL_FILTERABLE_ATTRIBUTES = ["server_mcp_name", "tags", "provider", "health_status"];

/** Tool index sortable attributes. */
const TOOL_SORTABLE_ATTRIBUTES = ["updated_at"];

const META_INDEX_NAME = "toolhub_meta";
const META_DOC_ID = "embedding";
const BACKFILL_LEASE_ID = "label_backfill";

/**
 * Meilisearch `userProvided` embedder opt-out.
 *
 * Both document indexes configure an embedder ("default") with
 * `source: "userProvided"`: the engine expects the caller to supply vectors
 * and refuses to embed missing ones. A document without a usable
 * `_vectors.default` therefore makes Meilisearch reject the ENTIRE batch with
 * `vector_embedding_error` — not just the offending document. Explicitly
 * setting `_vectors.default: null` marks the document as intentionally
 * un-embedded: it is stored and stays fully searchable via its lexical fields.
 *
 * Prod incident 2026-10-18: tool docs beyond the maxToolsEmbedded budget
 * carry no vector, so every `indexTools` batch containing one failed — after
 * `removeToolsByServers` had already deleted the servers' tools, silently
 * wiping them from the index on each incremental sync.
 */
/** Engine-side filter expressions for the server-level access filters. */
export function serverAccessFilters(options?: { excludeUnhealthy?: boolean; noLogin?: boolean; auth?: string[] }): string[] {
  const out: string[] = [];
  // "unhealthy" (did not answer) and "empty" (answered, listed nothing): see access.ts UNUSABLE_HEALTH.
  if (options?.excludeUnhealthy) out.push(`health_status NOT IN ["unhealthy", "empty"]`);
  if (options?.noLogin) out.push(`auth_status = "open"`);
  const auth = (options?.auth ?? []).filter((v) => /^[a-z_]+$/.test(v));
  if (auth.length > 0) {
    const known = auth.filter((v) => v !== "unknown");
    const parts: string[] = [];
    if (known.length > 0) parts.push(`auth_status IN [${known.map((v) => `"${v}"`).join(", ")}]`);
    // Never probed: stored as no auth_status at all (or as "unknown").
    if (auth.includes("unknown")) parts.push(`auth_status NOT EXISTS`, `auth_status = "unknown"`);
    out.push(parts.length === 1 ? parts[0] : `(${parts.join(" OR ")})`);
  }
  return out;
}

function isNotFilterableError(err: unknown): boolean {
  const e = err as { code?: unknown; cause?: { code?: unknown }; message?: unknown };
  const code = e?.cause?.code ?? e?.code;
  const message = typeof e?.message === "string" ? e.message : "";
  return code === "invalid_search_filter" && /not filterable/i.test(message) || /attribute `?auth_status`? is not filterable/i.test(message);
}

function withVectorOptOut<T extends Record<string, any>>(docs: T[]): T[] {
  return docs.map((doc) => {
    const vectors = doc._vectors as Record<string, unknown> | undefined;
    const current = vectors?.default;
    if (Array.isArray(current) && current.length > 0) return doc;
    const next: Record<string, any> = { ...doc, _vectors: { ...(vectors ?? {}), default: null } };
    return next as T;
  });
}

export function serverSettings(
  dimensions: number,
  options: { toolIndexEnabled?: boolean; binaryQuantized?: boolean } = {},
): Record<string, unknown> {
  const toolIndexEnabled = options.toolIndexEnabled ?? true;
  return {
    filterableAttributes: FILTERABLE_ATTRIBUTES,
    searchableAttributes: toolIndexEnabled
      ? SEARCHABLE_ATTRIBUTES_BASE
      : SEARCHABLE_ATTRIBUTES_WITH_CAPABILITIES,
    sortableAttributes: SORTABLE_ATTRIBUTES,
    displayedAttributes: [
      "id", "mcp_name", "display_name", "description", "tags", "provider",
      "docs_url", "homepage_url", "base_url", "protocol_version",
      "capabilities", "health_status", "verified", "popularity", "updated_at",
      "auth_status", "auth_source", "auth_methods", "oauth_clients", "url_variables",
      "checks",
    ],
    typoTolerance: { enabled: true, minWordSizeForTypos: { oneTypo: 4, twoTypos: 8 } },
    ...(dimensions > 0
      ? {
          embedders: {
            default: {
              source: "userProvided",
              dimensions,
              ...(options.binaryQuantized ? { binaryQuantized: true } : {}),
            },
          },
        }
      : {}),
  };
}

export function toolSettings(
  dimensions: number,
  options: { binaryQuantized?: boolean } = {},
): Record<string, unknown> {
  return {
    searchableAttributes: TOOL_SEARCHABLE_ATTRIBUTES,
    filterableAttributes: TOOL_FILTERABLE_ATTRIBUTES,
    sortableAttributes: TOOL_SORTABLE_ATTRIBUTES,
    displayedAttributes: [
      "id", "server_mcp_name", "server_display_name", "tool_name",
      "tool_description", "compact_schema", "provider", "tags", "health_status",
      "server_base_url", "server_health_last_checked", "server_verified",
      "server_popularity", "updated_at", "decided", "checked_call",
    ],
    typoTolerance: { enabled: true, minWordSizeForTypos: { oneTypo: 4, twoTypos: 8 } },
    ...(dimensions > 0
      ? {
          embedders: {
            default: {
              source: "userProvided",
              dimensions,
              ...(options.binaryQuantized ? { binaryQuantized: true } : {}),
            },
          },
        }
      : {}),
  };
}

/**
 * Every stored server field except semantic_text (the embedding input, up to
 * 16k chars, never shown) and _vectors. Ranking needs whole candidates
 * (tools, auth, health) for a pool of 50+, so the bytes Meili serializes per
 * search matter.
 */
const SERVER_RESULT_ATTRIBUTES = [
  "id", "mcp_name", "display_name", "description", "tags", "provider", "docs_url", "homepage_url", "base_url",
  "protocol_version", "capabilities", "content_hash", "has_vector", "health_status", "auth_status", "auth_source",
  "auth_methods", "oauth_clients", "url_variables", "checks", "verified", "popularity", "updated_at",
];

export class MeiliSearchAdapter implements SearchAdapter, LabelStore {
  readonly toolIndexEnabled: boolean;
  readonly vectorSearchEnabled: boolean;
  private searchClient: Meilisearch;
  private adminClient: Meilisearch;
  private indexName: string;
  private toolIndexName: string;
  private metaIndexName: string;
  private host: string;
  private adminKey: string;
  private dimensions: number;
  private binaryQuantized: boolean;

  constructor(config: MeiliSearchAdapterConfig) {
    this.indexName = config.indexName;
    // Keep historical default names, but isolate custom catalogs and their
    // embedding fingerprints. Sharing metadata made fresh test indexes skip
    // required settings after an unrelated catalog changed model dimensions.
    this.toolIndexName = config.toolIndexName ?? (config.indexName === "mcp_servers" ? "mcp_tools" : `${config.indexName}_tools`);
    this.metaIndexName = config.metaIndexName ?? (config.indexName === "mcp_servers" ? META_INDEX_NAME : `${config.indexName}_meta`);
    this.host = config.url;
    this.adminKey = config.adminKey;
    this.dimensions = config.dimensions ?? 384;
    this.vectorSearchEnabled = this.dimensions > 0;
    this.toolIndexEnabled = config.toolIndexEnabled ?? true;
    this.binaryQuantized = config.binaryQuantized ?? false;

    // Use separate clients for search vs admin to respect key scoping.
    // In production, the search key should be read-only.
    this.searchClient = new Meilisearch({
      host: config.url,
      apiKey: config.searchKey || config.adminKey || undefined,
    });

    this.adminClient = new Meilisearch({
      host: config.url,
      apiKey: config.adminKey || undefined,
    });
  }

  /**
   * Ensure the server index exists and has the correct settings.
   * Call this once at startup.
   */
  async initialize(): Promise<void> {
    // Enable experimental vectorStore ONLY on Meilisearch < 1.13 (it graduated
    // to stable in v1.13 and the experimental flag was removed).
    if (this.vectorSearchEnabled) {
      let needsLegacyFlag = false;
      try {
        const version = await this.adminClient.getVersion();
        needsLegacyFlag = isLegacyVectorStoreVersion(version.pkgVersion);
        console.log(`[meili] Connected to Meilisearch v${version.pkgVersion}`);
      } catch {
        needsLegacyFlag = true;
      }
      if (needsLegacyFlag) {
        try {
          const response = await fetch(`${this.host}/experimental-features`, {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              ...(this.adminKey ? { Authorization: `Bearer ${this.adminKey}` } : {}),
            },
            body: JSON.stringify({ vectorStore: true }),
          });
          if (!response.ok) {
            console.warn(`[meili] Warning: Could not enable vectorStore feature. Status: ${response.status}`);
          }
        } catch (err) {
          console.warn(`[meili] Warning: Failed to contact experimental-features endpoint:`, err);
        }
      }
    }

    await this.ensureIndex(this.indexName);

    // Wait for the index to be available, then configure settings
    const index = this.adminClient.index(this.indexName);

    await this.ensureMetaIndex();
    const previous = await this.readEmbeddingMeta();
    const dimensionChange = previous && previous.dimensions !== this.dimensions;
    if (dimensionChange) {
      console.warn("[meili] Vector dimensions changed; keeping live settings until a staged reindex replaces the indexes");
    } else {
      await this.applySettingsIfChanged(
        index,
        serverSettings(this.dimensions, {
          toolIndexEnabled: this.toolIndexEnabled,
          binaryQuantized: this.binaryQuantized,
        }),
        "server settings",
      );
    }

    if (this.toolIndexEnabled) {
      await this.initializeTools(!!dimensionChange);
    }

    console.log(`[meili] Index "${this.indexName}" initialized with search and vector settings`);
  }

  /**
   * Ensure the tool index exists and has the correct settings.
   */
  async initializeTools(deferSettings = false): Promise<void> {
    await this.ensureIndex(this.toolIndexName);

    if (!deferSettings) {
      const index = this.adminClient.index(this.toolIndexName);
      await this.applySettingsIfChanged(
        index,
        toolSettings(this.dimensions, { binaryQuantized: this.binaryQuantized }),
        "tool settings",
      );
    }

    console.log(`[meili] Tool index "${this.toolIndexName}" initialized with search and vector settings`);
  }

  private async applySettingsIfChanged(
    index: Index<any>,
    desired: Record<string, unknown>,
    label: string,
  ): Promise<void> {
    try {
      if (typeof index.getSettings === "function") {
        const current = (await index.getSettings()) as Record<string, unknown>;
        if (managedSettingsMatch(current, desired)) {
          console.log(`[meili] Settings for "${index.uid}" already up to date`);
          return;
        }
      }
    } catch {
      // Fall through and apply settings unconditionally if read fails.
    }
    await this.waitForSuccess((await index.updateSettings(desired)).taskUid, label);
  }

  /** Ensure the tiny metadata index exists (fingerprint storage). */
  private async ensureMetaIndex(): Promise<void> {
    await this.ensureIndex(this.metaIndexName);
  }

  private async ensureIndex(name: string): Promise<void> {
    try {
      const task = await this.adminClient.createIndex(name, { primaryKey: "id" });
      await this.waitForSuccess(task.taskUid, `create index ${name}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes("already exists")) throw err;
    }
  }

  async health(): Promise<boolean> {
    try {
      const info = await this.searchClient.health();
      return info.status === "available";
    } catch {
      return false;
    }
  }

  async search(query: string, options?: SearchOptions): Promise<SearchResult> {
    const index = this.getSearchIndex();
    const limit = options?.limit ?? 20;
    const offset = options?.offset ?? 0;

    // Build MeiliSearch filter expressions
    const filters: string[] = [];
    if (options?.provider) {
      filters.push(`provider = "${sanitizeFilterValue(options.provider)}"`);
    }
    if (options?.tags && options.tags.length > 0) {
      // MeiliSearch uses AND for multiple tag filters
      for (const tag of options.tags) {
        filters.push(`tags = "${sanitizeFilterValue(tag)}"`);
      }
    }

    const searchParams: any = {
      limit,
      offset,
      facets: FACET_ATTRIBUTES,
      attributesToRetrieve: SERVER_RESULT_ATTRIBUTES,
      showRankingScore: true,
    };
    if (options?.identityOnly) searchParams.attributesToSearchOn = ["display_name"];

    // Server-level access filters run in the engine, so a page of filtered
    // results is filled from every match, not from a post-filtered top-K
    // (B10: "no_login" kept 14 of 20 when ~35% of servers are open). The
    // service still applies the same filters afterwards.
    const accessFilters = serverAccessFilters(options);
    if (filters.length + accessFilters.length > 0) {
      searchParams.filter = [...filters, ...accessFilters];
    }

    if (options?.vector) {
      searchParams.vector = options.vector;

      // Determine semantic weight adaptively based on query length/words
      let semanticRatio = 0.5;
      const wordCount = (options.semanticQuery ?? query).trim().split(/\s+/).length;
      if (wordCount <= 2) {
        semanticRatio = 0.3;
      } else if (wordCount >= 5) {
        semanticRatio = 0.7;
      }

      searchParams.hybrid = {
        semanticRatio,
        embedder: "default",
      };
    }

    let response: SearchResponse<SearchDocument>;
    let accessFiltered = accessFilters.length > 0;
    try {
      response = await this.searchWithRetry(index, query || null, searchParams);
    } catch (err: unknown) {
      if (accessFilters.length > 0 && isNotFilterableError(err)) {
        accessFiltered = false;
        // An index whose settings predate auth_status being filterable:
        // search without the engine-side access filters (the service still
        // filters the results, pages may just come back short).
        console.warn(`[meili] Access filters not filterable yet (${err instanceof Error ? err.message : String(err)}) — filtering after retrieval`);
        searchParams.filter = filters.length > 0 ? filters : undefined;
        if (!searchParams.filter) delete searchParams.filter;
        response = await this.searchWithRetry(index, query || null, searchParams);
      } else if (searchParams.vector || searchParams.hybrid) {
        console.warn(`[meili] Vector search failed (${err instanceof Error ? err.message : String(err)}) — falling back to lexical search`);
        delete searchParams.vector;
        delete searchParams.hybrid;
        response = await this.searchWithRetry(index, query || null, searchParams);
      } else {
        throw err;
      }
    }

    const hits: SearchHit[] = response.hits.map((hit) => ({
      ...hit,
    }));

    // In hybrid search Meili's estimatedTotalHits counts the semantic side
    // too, and semantic search "matches" every document with a vector
    // ("xqzv blorpt" → 1000; in production tens of thousands; also when every
    // hit on the page matched words). Count the word matches instead (a
    // limit-0 lexical query: no ranking work, ~1 ms) and never report fewer
    // than the results actually returned.
    let total = response.estimatedTotalHits ?? response.hits.length;
    let lexicalTotal: number | undefined;
    if (searchParams.hybrid) {
      try {
        const lexical = await this.searchWithRetry(index, query || null, {
          limit: 0,
          ...(searchParams.filter ? { filter: searchParams.filter } : {}),
          ...(searchParams.attributesToSearchOn ? { attributesToSearchOn: searchParams.attributesToSearchOn } : {}),
        });
        lexicalTotal = lexical.estimatedTotalHits ?? 0;
        total = Math.max(lexicalTotal, offset + hits.length);
      } catch {
        // Keep Meili's estimate.
      }
    } else {
      // Non-hybrid (lexical-only or semantic fallback): Meili's estimate IS
      // the lexical count, independent of candidate limit/offset.
      lexicalTotal = response.estimatedTotalHits ?? response.hits.length;
    }

    // Transform facet distribution
    const facets: Record<string, Record<string, number>> = {};
    if (response.facetDistribution) {
      for (const [key, dist] of Object.entries(response.facetDistribution)) {
        facets[key] = dist as Record<string, number>;
      }
    }

    return {
      hits,
      total,
      offset,
      limit,
      processingTimeMs: response.processingTimeMs ?? 0,
      facets,
      ...(lexicalTotal !== undefined ? { lexicalTotal } : {}),
      ...(accessFiltered ? { accessFiltered } : {}),
    };
  }

  async getByName(mcpName: string): Promise<SearchDocument | null> {
    const index = this.getSearchIndex();
    try {
      const doc = await index.getDocument<SearchDocument>(encodeDocumentId(mcpName), { fields: SERVER_RESULT_ATTRIBUTES } as never);
      return doc ?? null;
    } catch (err: unknown) {
      // Only "not found" means null; any other error (timeout, auth, a
      // broken index) must surface instead of looking like a missing server.
      const e = err as { code?: unknown; cause?: { code?: unknown }; httpStatus?: unknown; response?: { status?: unknown } };
      const code = e?.cause?.code ?? e?.code;
      const status = e?.httpStatus ?? e?.response?.status;
      const message = err instanceof Error ? err.message : String(err);
      if (code === "document_not_found" || code === "index_not_found" || status === 404 || /not found/i.test(message)) {
        return null;
      }
      throw err;
    }
  }

  async index(documents: SearchDocument[]): Promise<void> {
    if (documents.length === 0) return;

    const index = this.getAdminIndex();

    // Normalize primary keys and map to safe alphanumeric document ID
    const normalized = documents.map((doc) => ({
      ...doc,
      id: encodeDocumentId(doc.mcp_name),
      mcp_name: doc.mcp_name.toLowerCase(),
    }));

    // MeiliSearch handles batching internally, but for very large sets
    // we chunk to avoid timeout issues.
    const CHUNK_SIZE = 500;
    for (let i = 0; i < normalized.length; i += CHUNK_SIZE) {
      const chunk = normalized.slice(i, i + CHUNK_SIZE);
      await this.submitWithRetry(() => index.addDocuments(withVectorOptOut(chunk)), "index servers");
    }
  }

  async patchDocuments(kind: "servers" | "tools", patches: DocumentPatch[]): Promise<void> {
    const index: Index<any> = this.adminClient.index(kind === "servers" ? this.indexName : this.toolIndexName);
    const documents = patches.map(({ ref, fields }) => ({ ...fields, id: kind === "servers" ? encodeDocumentId(ref) : ref }));
    const CHUNK_SIZE = 500;
    for (let i = 0; i < documents.length; i += CHUNK_SIZE) {
      const chunk = documents.slice(i, i + CHUNK_SIZE);
      // updateDocuments merges fields into the stored document (addDocuments
      // would replace it). No _vectors, and no opt-out either: that would
      // delete the stored vector.
      await this.submitWithRetry(() => index.updateDocuments(chunk), `patch ${kind}`);
    }
  }

  /**
   * Submit one chunk of writes and wait for its task, retrying transient
   * failures (prod: 408 Request Timeout storms when dumps and indexing
   * overlap). These writes are idempotent, so re-submitting a chunk whose
   * wait failed can neither duplicate nor lose documents.
   */
  private async submitWithRetry(
    submit: () => Promise<{ taskUid: number }>,
    action: string,
    attempts = 3,
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        const task = await submit();
        await this.waitForSuccess(task.taskUid, action);
        return;
      } catch (err) {
        if (attempt >= attempts || !isTransientMeiliError(err)) throw err;
        const message = err instanceof Error ? err.message : String(err);
        const delayMs = 1_000 * attempt;
        console.warn(
          `[meili] ${action} attempt ${attempt}/${attempts} failed transiently (${message}) — retrying in ${delayMs}ms`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  async remove(mcpName: string): Promise<void> {
    const index = this.getAdminIndex();
    const task = await index.deleteDocument(encodeDocumentId(mcpName));
    await this.waitForSuccess(task.taskUid, "remove server");
  }

  async getFacets(): Promise<Record<string, Record<string, number>>> {
    // Perform an empty search with facets to get the full distribution
    const result = await this.search("", { limit: 0 });
    return result.facets ?? {};
  }

  async getDocumentCount(): Promise<number> {
    const index = this.getSearchIndex();
    const stats = await index.getStats();
    return stats.numberOfDocuments;
  }

  async getAllDocuments(): Promise<SearchDocument[]> {
    return this.coalesceListing("getAllDocuments", async () => {
      const index = this.getAdminIndex();
      const all: SearchDocument[] = [];
      let offset = 0;

      while (true) {
        const { results } = await this.getDocumentsWithRetry<SearchDocument>(index, {
          limit: this.DUMP_PAGE_SIZE,
          offset,
        });
        if (results.length === 0) break;
        all.push(...results);
        offset += results.length;
        await MeiliSearchAdapter.yieldBetweenPages();
      }

      return all;
    });
  }

  async clear(): Promise<void> {
    const index = this.getAdminIndex();
    const task = await index.deleteAllDocuments();
    await this.waitForSuccess(task.taskUid, "clear servers");
  }

  async replaceAll(servers: SearchDocument[], tools: ToolDocument[]): Promise<void> {
    const suffix = randomUUID().replace(/-/g, "");
    const stagedServerName = `${this.indexName}_stage_${suffix}`;
    const stagedToolName = `${this.toolIndexName}_stage_${suffix}`;
    const stagedNames = this.toolIndexEnabled
      ? [stagedServerName, stagedToolName]
      : [stagedServerName];
    let swapped = false;
    try {
      for (const name of stagedNames) {
        await this.waitForSuccess((await this.adminClient.createIndex(name, { primaryKey: "id" })).taskUid, `create ${name}`);
      }
      const stagedServer = this.adminClient.index<SearchDocument>(stagedServerName);
      await this.waitForSuccess(
        (
          await stagedServer.updateSettings(
            serverSettings(this.dimensions, {
              toolIndexEnabled: this.toolIndexEnabled,
              binaryQuantized: this.binaryQuantized,
            }),
          )
        ).taskUid,
        "stage server settings",
      );
      for (let i = 0; i < servers.length; i += 500) {
        const documents = servers.slice(i, i + 500).map((doc) => ({ ...doc, id: encodeDocumentId(doc.mcp_name) }));
        await this.waitForSuccess((await stagedServer.addDocuments(withVectorOptOut(documents))).taskUid, "stage servers");
      }

      const swaps: Array<{ indexes: [string, string]; rename: boolean }> = [
        { indexes: [this.indexName, stagedServerName], rename: false },
      ];
      if (this.toolIndexEnabled) {
        const stagedTools = this.adminClient.index<ToolDocument>(stagedToolName);
        await this.waitForSuccess(
          (
            await stagedTools.updateSettings(
              toolSettings(this.dimensions, { binaryQuantized: this.binaryQuantized }),
            )
          ).taskUid,
          "stage tool settings",
        );
        for (let i = 0; i < tools.length; i += 500) {
          await this.waitForSuccess((await stagedTools.addDocuments(withVectorOptOut(tools.slice(i, i + 500)))).taskUid, "stage tools");
        }
        swaps.push({ indexes: [this.toolIndexName, stagedToolName], rename: false });
      }
      await this.waitForSuccess((await this.adminClient.swapIndexes(swaps)).taskUid, "swap search indexes");
      swapped = true;
    } finally {
      for (const name of stagedNames) {
        try {
          await this.waitForSuccess((await this.adminClient.deleteIndex(name)).taskUid, `remove temporary index ${name}`);
        } catch (error) {
          // A failed cleanup leaves an extra index but must not hide a failed swap.
          console.warn(`[meili] Could not clean up temporary index ${name}:`, error);
        }
      }
      if (swapped) console.log("[meili] Replaced search indexes after staged indexing completed");
    }
  }

  // -------------------------------------------------------------------------
  // Tool index
  // -------------------------------------------------------------------------

  async indexTools(documents: ToolDocument[]): Promise<void> {
    if (documents.length === 0) return;
    const index = this.adminClient.index(this.toolIndexName);
    const CHUNK_SIZE = 500;
    for (let i = 0; i < documents.length; i += CHUNK_SIZE) {
      const chunk = documents.slice(i, i + CHUNK_SIZE);
      await this.submitWithRetry(() => index.addDocuments(withVectorOptOut(chunk)), "index tools");
    }
  }

  async removeToolsByServer(mcpName: string): Promise<void> {
    const index = this.adminClient.index(this.toolIndexName);
    const filter = `server_mcp_name = "${sanitizeFilterValue(mcpName.toLowerCase())}"`;
    let task: { taskUid: number };
    try {
      task = await index.deleteDocuments({ filter });
    } catch (err) {
      // Older Meili versions reject delete-by-filter; fall back to listing
      // matching documents and deleting them individually.
      console.warn("[meili] delete-by-filter failed, falling back to per-id deletion:", err);
      const docs = await this.searchTools("", { serverMcpName: mcpName, limit: 10_000 });
      if (docs.hits.length > 0) {
        await this.deleteTools(docs.hits.map((h) => h.id));
      }
      return;
    }
    await this.waitForSuccess(task.taskUid, "remove server tools");
  }

  /** Batched variant: one delete-by-filter task for every listed server. */
  async removeToolsByServers(mcpNames: string[]): Promise<void> {
    if (mcpNames.length === 0) return;
    const index = this.adminClient.index(this.toolIndexName);
    const values = mcpNames.map((name) => `"${sanitizeFilterValue(name.toLowerCase())}"`);
    const filter = `server_mcp_name IN [${values.join(", ")}]`;
    let task: { taskUid: number };
    try {
      task = await index.deleteDocuments({ filter });
    } catch (err) {
      console.warn("[meili] batched delete-by-filter failed, falling back to per-server removal:", err);
      for (const name of mcpNames) {
        await this.removeToolsByServer(name);
      }
      return;
    }
    await this.waitForSuccess(task.taskUid, "remove server tools");
  }

  async deleteTools(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const index = this.adminClient.index(this.toolIndexName);
    const task = await index.deleteDocuments(ids);
    await this.waitForSuccess(task.taskUid, "remove tools");
  }

  async listToolIdsByServers(mcpNames: string[]): Promise<string[]> {
    if (mcpNames.length === 0) return [];
    const index = this.adminClient.index(this.toolIndexName);
    const ids: string[] = [];
    // Filters are bounded in size: list in groups of servers.
    const GROUP = 100;
    for (let g = 0; g < mcpNames.length; g += GROUP) {
      const values = mcpNames.slice(g, g + GROUP).map((name) => `"${sanitizeFilterValue(name.toLowerCase())}"`);
      const filter = `server_mcp_name IN [${values.join(", ")}]`;
      let offset = 0;
      while (true) {
        const { results } = await this.getDocumentsWithRetry<ToolDocument>(index, {
          limit: this.LISTING_PAGE_SIZE,
          offset,
          fields: ["id"],
          filter,
        });
        if (results.length === 0) break;
        for (const doc of results) ids.push(doc.id);
        offset += results.length;
        if (results.length < this.LISTING_PAGE_SIZE) break;
      }
    }
    return ids;
  }

  async searchTools(query: string, options?: ToolSearchOptions): Promise<ToolSearchResult> {
    const index = this.searchClient.index<ToolDocument>(this.toolIndexName);
    const limit = options?.limit ?? 20;
    const offset = options?.offset ?? 0;

    const filters: string[] = [];
    if (options?.serverMcpName) {
      filters.push(`server_mcp_name = "${sanitizeFilterValue(options.serverMcpName)}"`);
    }
    if (options?.provider) {
      filters.push(`provider = "${sanitizeFilterValue(options.provider)}"`);
    }
    if (options?.tags && options.tags.length > 0) {
      for (const tag of options.tags) {
        filters.push(`tags = "${sanitizeFilterValue(tag)}"`);
      }
    }

    const searchParams: any = {
      limit,
      offset,
      attributesToRetrieve: ["*"],
      showRankingScore: options?.withScores ?? true,
    };

    if (filters.length > 0) {
      searchParams.filter = filters.join(" AND ");
    }

    if (options?.vector) {
      searchParams.vector = options.vector;
      searchParams.hybrid = {
        semanticRatio: 0.6,
        embedder: "default",
      };
    }

    let response: SearchResponse<ToolDocument>;
    try {
      response = await this.searchWithRetry(index, query || null, searchParams);
    } catch (err: unknown) {
      if (searchParams.vector || searchParams.hybrid) {
        console.warn(`[meili] Tool vector search failed (${err instanceof Error ? err.message : String(err)}) — falling back to lexical tool search`);
        delete searchParams.vector;
        delete searchParams.hybrid;
        response = await this.searchWithRetry(index, query || null, searchParams);
      } else {
        throw err;
      }
    }

    let lexicalTotal: number | undefined;
    if (searchParams.hybrid) {
      try {
        const lexical = await this.searchWithRetry(index, query || null, {
          limit: 0,
          ...(searchParams.filter ? { filter: searchParams.filter } : {}),
        });
        lexicalTotal = lexical.estimatedTotalHits ?? 0;
      } catch {
        // Leave undefined so callers fail open if the lexical count fails.
      }
    } else {
      lexicalTotal = response.estimatedTotalHits ?? response.hits.length;
    }

    const hits: ToolDocumentHit[] = response.hits.map((hit, idx) => ({
      ...hit,
      _rank: offset + idx + 1,
    }));

    return {
      hits,
      total: response.estimatedTotalHits ?? response.hits.length,
      offset,
      limit,
      processingTimeMs: response.processingTimeMs ?? 0,
      ...(lexicalTotal !== undefined ? { lexicalTotal } : {}),
    };
  }

  async getToolDocumentCount(): Promise<number> {
    const index = this.searchClient.index(this.toolIndexName);
    const stats = await index.getStats();
    return stats.numberOfDocuments;
  }

  async clearTools(): Promise<void> {
    const index = this.adminClient.index(this.toolIndexName);
    const task = await index.deleteAllDocuments();
    await this.waitForSuccess(task.taskUid, "clear tools");
  }

  async getAllToolDocuments(): Promise<ToolDocument[]> {
    return this.coalesceListing("getAllToolDocuments", async () => {
      const index = this.adminClient.index(this.toolIndexName);
      const all: ToolDocument[] = [];
      let offset = 0;

      while (true) {
        const { results } = await this.getDocumentsWithRetry<ToolDocument>(index, {
          limit: this.DUMP_PAGE_SIZE,
          offset,
        });
        if (results.length === 0) break;
        all.push(...results);
        offset += results.length;
        await MeiliSearchAdapter.yieldBetweenPages();
      }

      return all;
    });
  }

  async listEndpoints(): Promise<Array<{ mcp_name: string; base_url?: string }>> {
    return this.coalesceListing("listEndpoints", async () => {
      const index = this.adminClient.index(this.indexName);
      const entries: Array<{ mcp_name: string; base_url?: string }> = [];
      let offset = 0;
      while (true) {
        const { results } = await this.getDocumentsWithRetry<SearchDocument>(index, {
          limit: this.LISTING_PAGE_SIZE,
          offset,
          fields: ["mcp_name", "base_url"],
        });
        if (results.length === 0) break;
        for (const doc of results) entries.push({ mcp_name: doc.mcp_name, base_url: doc.base_url });
        offset += results.length;
        await MeiliSearchAdapter.yieldBetweenPages();
      }
      return entries;
    });
  }

  async getIndexList(): Promise<IndexListEntry[]> {
    return this.coalesceListing("getIndexList", async () => {
      const index = this.adminClient.index(this.indexName);
      const entries: IndexListEntry[] = [];
      let offset = 0;

      while (true) {
        const { results } = await this.getDocumentsWithRetry<SearchDocument>(index, {
          limit: this.LISTING_PAGE_SIZE,
          offset,
          fields: ["id", "mcp_name", "updated_at", "content_hash", "has_vector"],
        });
        if (results.length === 0) break;
        for (const doc of results) {
          entries.push({
            id: doc.mcp_name,
            updated_at: doc.updated_at,
            content_hash: doc.content_hash,
            has_vector: doc.has_vector ?? !!doc._vectors,
          });
        }
        offset += results.length;
        await MeiliSearchAdapter.yieldBetweenPages();
      }

      return entries;
    });
  }

  async getToolIndexList(): Promise<IndexListEntry[]> {
    return this.coalesceListing("getToolIndexList", async () => {
      const index = this.adminClient.index(this.toolIndexName);
      const entries: IndexListEntry[] = [];
      let offset = 0;

      while (true) {
        const { results } = await this.getDocumentsWithRetry<ToolDocument>(index, {
          limit: this.LISTING_PAGE_SIZE,
          offset,
          fields: ["id", "server_mcp_name", "updated_at", "content_hash", "has_vector"],
        });
        if (results.length === 0) break;
        for (const doc of results) {
          entries.push({
            id: doc.id,
            updated_at: doc.updated_at,
            content_hash: doc.content_hash,
            has_vector: doc.has_vector ?? !!doc._vectors,
          });
        }
        offset += results.length;
        await MeiliSearchAdapter.yieldBetweenPages();
      }

      return entries;
    });
  }

  // -------------------------------------------------------------------------
  // Embedding metadata (fingerprint)
  // -------------------------------------------------------------------------

  async readEmbeddingMeta(): Promise<EmbeddingMeta | null> {
    const index = this.adminClient.index(this.metaIndexName);
    try {
      const doc = await index.getDocument<EmbeddingMeta>(META_DOC_ID);
      return doc ?? null;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (
        message.includes("not found") ||
        message.includes("Document") ||
        message.includes("404")
      ) {
        return null;
      }
      throw err;
    }
  }

  async writeEmbeddingMeta(meta: EmbeddingMeta): Promise<void> {
    const index = this.adminClient.index(this.metaIndexName);
    const task = await index.addDocuments([meta]);
    await this.waitForSuccess(task.taskUid, "write embedding fingerprint");
  }

  // -------------------------------------------------------------------------
  // Storage observability & self-healing maintenance (Meilisearch v1.23+)
  // -------------------------------------------------------------------------

  async getStorageStats(): Promise<IndexStorageStats[]> {
    const uids = this.toolIndexEnabled ? [this.indexName, this.toolIndexName] : [this.indexName];
    const out: IndexStorageStats[] = [];
    for (const uid of uids) {
      try {
        const stats = (await this.adminClient.index(uid).getStats()) as unknown as Record<string, unknown>;
        out.push({
          uid,
          numberOfDocuments: typeof stats.numberOfDocuments === "number" ? stats.numberOfDocuments : 0,
          isIndexing: stats.isIndexing === true,
          ...(typeof stats.indexSize === "number" ? { indexSize: stats.indexSize } : {}),
          ...(typeof stats.usedIndexSize === "number" ? { usedIndexSize: stats.usedIndexSize } : {}),
          ...(typeof stats.rawDocumentDbSize === "number" ? { rawDocumentDbSize: stats.rawDocumentDbSize } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/not found|404/i.test(msg)) throw err;
      }
    }
    return out;
  }

  async hasActiveTasks(): Promise<boolean> {
    const res = await this.adminClient.tasks.getTasks({
      statuses: ["enqueued", "processing"],
      limit: 1,
    });
    return (res.total ?? res.results.length) > 0;
  }

  async compactIndex(uid: string): Promise<"compacted" | "unsupported"> {
    try {
      const task = await this.adminClient.index(uid).compact();
      await this.waitForSuccess(task.taskUid, `compact ${uid}`, 1_800_000);
      return "compacted";
    } catch (err: unknown) {
      const e = err as { httpStatus?: number; response?: { status?: number }; message?: string };
      const status = e?.httpStatus ?? e?.response?.status;
      const msg = e?.message ?? "";
      if (status === 404 || status === 405 || /404|405|not found|method not allowed/i.test(msg)) {
        return "unsupported";
      }
      throw err;
    }
  }

  async pruneFinishedTasks(before: Date): Promise<boolean> {
    try {
      const task = await this.adminClient.tasks.deleteTasks({
        statuses: ["succeeded", "failed", "canceled"],
        beforeFinishedAt: before.toISOString(),
      });
      await this.waitForSuccess(task.taskUid, "prune finished tasks");
      return true;
    } catch (err: unknown) {
      const e = err as { httpStatus?: number; response?: { status?: number }; message?: string };
      const status = e?.httpStatus ?? e?.response?.status;
      if (status === 404 || status === 405) return false;
      throw err;
    }
  }

  async cleanupStaleStagingIndexes(maxAgeMs: number): Promise<string[]> {
    const prefixes = [`${this.indexName}_stage_`, `${this.toolIndexName}_stage_`];
    const cutoff = Date.now() - maxAgeMs;
    const { results } = await this.adminClient.getRawIndexes({ limit: 100 });
    const removed: string[] = [];
    for (const info of results) {
      if (!prefixes.some((p) => info.uid.startsWith(p))) continue;
      const created = info.createdAt ? new Date(info.createdAt).getTime() : 0;
      if (created > 0 && created > cutoff) continue;
      const task = await this.adminClient.deleteIndex(info.uid);
      await this.waitForSuccess(task.taskUid, `remove stale staging index ${info.uid}`);
      removed.push(info.uid);
    }
    return removed;
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private getSearchIndex(): Index<SearchDocument> {
    return this.searchClient.index<SearchDocument>(this.indexName);
  }

  // -------------------------------------------------------------------------
  // Label backfill (LabelStore): partial reads and partial updates only
  // -------------------------------------------------------------------------

  async readBackfillLease(): Promise<BackfillLease | null> {
    try {
      const doc = await this.adminClient.index(this.metaIndexName).getDocument<BackfillLease & { id: string }>(BACKFILL_LEASE_ID);
      const { id: _id, ...lease } = doc;
      return lease;
    } catch (err: unknown) {
      // Only "there is none" means free. Anything else must not read as "nobody is running".
      const code = (err as { cause?: { code?: string } } | undefined)?.cause?.code;
      if (code === "document_not_found" || code === "index_not_found") return null;
      throw err;
    }
  }

  async writeBackfillLease(lease: BackfillLease): Promise<void> {
    const task = await this.adminClient.index(this.metaIndexName).addDocuments([{ id: BACKFILL_LEASE_ID, ...lease }]);
    await this.waitForSuccess(task.taskUid, "write backfill lease");
  }

  async clearBackfillLease(): Promise<void> {
    const task = await this.adminClient.index(this.metaIndexName).deleteDocument(BACKFILL_LEASE_ID);
    await this.waitForSuccess(task.taskUid, "clear backfill lease");
  }

  async labelServerCount(): Promise<number> {
    return (await this.adminClient.index(this.indexName).getStats()).numberOfDocuments;
  }

  async listServersForLabeling(offset: number, limit: number): Promise<SearchDocument[]> {
    const { results } = await this.getDocumentsWithRetry<SearchDocument>(this.getAdminIndex(), {
      offset,
      limit,
      fields: ["id", "mcp_name", "display_name", "description", "auth_status", "auth_methods", "content_hash", "capabilities"],
    });
    return results;
  }

  async listToolDocsForLabeling(mcpNames: string[]): Promise<LabelToolDoc[]> {
    if (mcpNames.length === 0) return [];
    const index = this.adminClient.index<ToolDocument>(this.toolIndexName);
    const out: LabelToolDoc[] = [];
    const GROUP = 50;
    for (let g = 0; g < mcpNames.length; g += GROUP) {
      const values = mcpNames.slice(g, g + GROUP).map((name) => `"${sanitizeFilterValue(name.toLowerCase())}"`);
      const filter = `server_mcp_name IN [${values.join(", ")}]`;
      let offset = 0;
      while (true) {
        const { results } = await this.getDocumentsWithRetry<ToolDocument>(index, {
          limit: this.LISTING_PAGE_SIZE,
          offset,
          fields: ["id", "server_mcp_name", "tool_name", "tool_description", "compact_schema", "decided"],
          filter,
        });
        for (const doc of results) out.push(doc as LabelToolDoc);
        offset += results.length;
        if (results.length < this.LISTING_PAGE_SIZE) break;
      }
    }
    return out;
  }

  async patchServerCapabilities(items: Array<{ mcp_name: string; capabilities: Record<string, unknown>; expectHash?: string }>): Promise<{ written: number; skipped: number; failed: number }> {
    const index = this.getAdminIndex();
    const live: typeof items = [];
    let skipped = 0;
    for (const item of items) {
      if (item.expectHash !== undefined) {
        const current = await this.readContentHash(index, encodeDocumentId(item.mcp_name));
        if (current !== item.expectHash) { skipped++; continue; }
      }
      live.push(item);
    }
    const docs = live.map((i) => ({ id: encodeDocumentId(i.mcp_name), capabilities: i.capabilities }));
    const { written, failed } = await this.patchWithSplit(index, docs, "label servers");
    return { written, skipped, failed };
  }

  async patchToolDecided(items: Array<{ id: string; decided: object | null }>): Promise<{ written: number; failed: number }> {
    const index = this.adminClient.index(this.toolIndexName);
    return this.patchWithSplit(index, items.map((i) => ({ id: i.id, decided: i.decided })), "label tools");
  }

  async readServerEmbeddings(mcpNames: string[]): Promise<Map<string, StoredEmbedding>> {
    const out = new Map<string, StoredEmbedding>();
    const uid = encodeURIComponent(this.indexName);
    // One small GET per document (the server index has no filter on its key);
    // eight at a time keeps a 50-document sync batch well under a second.
    for (let i = 0; i < mcpNames.length; i += 8) {
      await Promise.all(mcpNames.slice(i, i + 8).map(async (name) => {
        const id = encodeURIComponent(encodeDocumentId(name));
        const res = await fetch(`${this.host}/indexes/${uid}/documents/${id}?retrieveVectors=true`, {
          headers: this.adminKey ? { Authorization: `Bearer ${this.adminKey}` } : {},
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 404) return;
        if (!res.ok) throw new Error(`read stored embedding of "${name}": HTTP ${res.status}`);
        out.set(name, storedEmbeddingOf(await res.json()));
      }));
    }
    return out;
  }

  async readToolEmbeddings(serverNames: string[]): Promise<Map<string, StoredEmbedding>> {
    const out = new Map<string, StoredEmbedding>();
    if (!this.toolIndexEnabled || serverNames.length === 0) return out;
    const uid = encodeURIComponent(this.toolIndexName);
    const GROUP = 50;
    for (let g = 0; g < serverNames.length; g += GROUP) {
      const values = serverNames.slice(g, g + GROUP).map((name) => `"${sanitizeFilterValue(name.toLowerCase())}"`);
      let offset = 0;
      while (true) {
        const res = await fetch(`${this.host}/indexes/${uid}/documents/fetch`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(this.adminKey ? { Authorization: `Bearer ${this.adminKey}` } : {}) },
          body: JSON.stringify({
            filter: `server_mcp_name IN [${values.join(", ")}]`,
            retrieveVectors: true,
            limit: VECTOR_PAGE_SIZE,
            offset,
          }),
          signal: AbortSignal.timeout(30_000),
        });
        if (res.status === 404) return out; // no tool index yet
        if (!res.ok) throw new Error(`read stored tool embeddings: HTTP ${res.status}`);
        const body = (await res.json()) as { results?: Array<Record<string, unknown>> };
        const results = Array.isArray(body.results) ? body.results : [];
        for (const doc of results) if (typeof doc.id === "string") out.set(doc.id, storedEmbeddingOf(doc));
        offset += results.length;
        if (results.length < VECTOR_PAGE_SIZE) break;
      }
    }
    return out;
  }

  async readVectors(kind: "servers" | "tools", ids: string[]): Promise<Map<string, number[] | null>> {
    const uid = kind === "servers" ? this.indexName : this.toolIndexName;
    const out = new Map<string, number[] | null>();
    for (const id of ids) {
      const res = await fetch(`${this.host}/indexes/${encodeURIComponent(uid)}/documents/${encodeURIComponent(id)}?retrieveVectors=true&fields=id,_vectors`, {
        headers: this.adminKey ? { Authorization: `Bearer ${this.adminKey}` } : {},
      });
      if (!res.ok) { out.set(id, null); continue; }
      const body = (await res.json()) as { _vectors?: { default?: { embeddings?: unknown } } };
      const emb = body._vectors?.default?.embeddings;
      const first = Array.isArray(emb) && Array.isArray(emb[0]) ? (emb[0] as number[]) : Array.isArray(emb) && typeof emb[0] === "number" ? (emb as number[]) : null;
      out.set(id, first && first.length > 0 ? first : null);
    }
    return out;
  }

  private async readContentHash(index: Index<SearchDocument>, id: string): Promise<string | undefined> {
    try {
      const doc = await index.getDocument<SearchDocument>(id, { fields: ["content_hash"] } as never);
      return typeof doc.content_hash === "string" ? doc.content_hash : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Partial update (updateDocuments merges fields into the stored document; addDocuments would replace it
   * and drop its vector). A rejected chunk — a document over MeiliSearch's field limit fails the whole
   * task — is split down to single documents so one bad document costs only itself.
   */
  private async patchWithSplit<T extends Record<string, any>>(index: Index<any>, docs: T[], action: string): Promise<{ written: number; failed: number }> {
    if (docs.length === 0) return { written: 0, failed: 0 };
    const CHUNK = 500;
    let written = 0, failed = 0;
    const submit = async (batch: T[]): Promise<void> => {
      for (let attempt = 1; ; attempt++) {
        try {
          const task = await index.updateDocuments(batch);
          await this.waitForSuccess(task.taskUid, action);
          written += batch.length;
          return;
        } catch (err) {
          if (isTransientMeiliError(err) && attempt < 3) { await new Promise((r) => setTimeout(r, 1_000 * attempt)); continue; }
          if (batch.length > 1) {
            const mid = Math.ceil(batch.length / 2);
            await submit(batch.slice(0, mid));
            await submit(batch.slice(mid));
            return;
          }
          failed++;
          console.warn(`[meili] ${action}: document ${String(batch[0]?.id)} not updated (${err instanceof Error ? err.message : String(err)})`);
          return;
        }
      }
    };
    for (let i = 0; i < docs.length; i += CHUNK) await submit(docs.slice(i, i + CHUNK));
    return { written, failed };
  }

  private getAdminIndex(): Index<SearchDocument> {
    return this.adminClient.index<SearchDocument>(this.indexName);
  }

  private async waitForSuccess(taskUid: number, action: string, timeout = 120_000): Promise<void> {
    // Task polling can hit transient backend errors (prod: 408 Request Timeout
    // during concurrent read/write storms — one such poll failed a 9-minute
    // batch mid-flight on 2026-10-16). The task itself keeps running, so the
    // only correct response to a transient poll failure is to keep waiting.
    const attempts = 4;
    for (let attempt = 1; ; attempt++) {
      let task;
      try {
        task = await this.adminClient.tasks.waitForTask(taskUid, { timeout, interval: 100 });
      } catch (err) {
        if (attempt >= attempts || !isTransientMeiliError(err)) throw err;
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[meili] waitForTask(${action}) attempt ${attempt}/${attempts} failed transiently (${message}) — continuing to wait`);
        continue;
      }
      if (task.status !== "succeeded") {
        throw new Error(`[meili] Could not ${action}: ${task.error?.message ?? task.status}`);
      }
      return;
    }
  }

  /** In-flight read-only enumerations keyed by method, so concurrent callers
   *  (boot sync, cron, manual admin) share one backend scan instead of
   *  stacking several full-collection scans on the search backend. */
  private inflightListings = new Map<string, Promise<unknown>>();

  /** Page size for light, field-projected listings. Large pages cut the
   *  number of full-collection scans the backend must perform: 26k docs go
   *  from 26 offset pages to 6 (measured: listing scans saturate a small
   *  VM's CPU for minutes at 1000-doc pages). */
  private readonly LISTING_PAGE_SIZE = 5000;

  /** Page size for full-document exports — bounded by memory, not speed. */
  private readonly DUMP_PAGE_SIZE = 1000;

  private coalesceListing<T>(key: string, run: () => Promise<T>): Promise<T> {
    const existing = this.inflightListings.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const promise = run().finally(() => this.inflightListings.delete(key));
    this.inflightListings.set(key, promise);
    return promise;
  }

  /** Yield to the event loop between listing pages so health and search
   *  traffic keep being served while a long enumeration is in progress. */
  private static yieldBetweenPages(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  /**
   * getDocuments with bounded retries on transient backend failures (see
   *  searchWithRetry). Listings walk the whole collection and are the most
   *  expensive reads we issue, so a 408/429 burst must not abort them.
   */
  private async getDocumentsWithRetry<T extends Record<string, any>>(
    index: Index<T>,
    params: Record<string, unknown>,
    attempts = 5,
  ): Promise<{ results: T[] }> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await index.getDocuments<T>(params as never);
      } catch (err) {
        lastError = err;
        if (attempt === attempts || !isTransientMeiliError(err)) throw err;
        const message = err instanceof Error ? err.message : String(err);
        // Exponential backoff: transient 408s cluster into multi-second
        // storms when dumps and indexing overlap — retrying instantly just
        // re-enters the same storm.
        const delayMs = Math.min(500 * 2 ** (attempt - 1), 8_000);
        console.warn(
          `[meili] getDocuments attempt ${attempt}/${attempts} failed transiently (${message}) — retrying in ${delayMs}ms`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    throw lastError;
  }

  /**
   * Search with bounded retries on transient backend failures. Meilisearch
   * answers 408 Request Timeout while it is compacting/merging under load,
   * which surfaced as user-facing /search 500s; a short backoff and retry
   * rides out those bursts. Non-transient errors are rethrown immediately.
   */
  private async searchWithRetry<T extends Record<string, any>>(
    index: Index<T>,
    query: string | null,
    params: Record<string, unknown>,
    attempts = 3,
  ): Promise<SearchResponse<T>> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return (await index.search(query as never, params as never)) as SearchResponse<T>;
      } catch (err) {
        lastError = err;
        if (attempt === attempts || !isTransientMeiliError(err)) throw err;
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[meili] Search attempt ${attempt}/${attempts} failed transiently (${message}) — retrying`);
        await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
      }
    }
    throw lastError;
  }
}

/**
 * True for backend failures worth retrying (Meilisearch overload timeouts,
 * gateway errors, network resets). Everything else is a real error.
 */
function isTransientMeiliError(err: unknown): boolean {
  const e = err as {
    httpStatus?: number;
    status?: number;
    response?: { status?: number };
    cause?: { httpStatus?: number; status?: number; message?: string };
    message?: string;
  };
  const status = e?.httpStatus ?? e?.status ?? e?.response?.status ?? e?.cause?.httpStatus ?? e?.cause?.status;
  if (typeof status === "number" && [408, 429, 502, 503, 504].includes(status)) return true;
  const message = `${e?.message ?? ""} ${e?.cause?.message ?? ""}`;
  return /\b(408|429|502|503|504)\b|timed? ?out|timeout|fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|network/i.test(message);
}

/**
 * Sanitize a filter value to prevent MeiliSearch filter injection.
 * MeiliSearch uses double quotes in filter expressions; we strip them.
 */
function sanitizeFilterValue(value: string): string {
  return value.replace(/"/g, "").replace(/\\/g, "").trim();
}

/**
 * Uses the same collision-resistant server id as the tool document builder.
 */
function encodeDocumentId(mcpName: string): string {
  return encodeServerId(mcpName);
}

/** Documents per page when reading vectors (a 384-dimension vector is ~3 KB of JSON). */
const VECTOR_PAGE_SIZE = 500;

/** A stored document as returned with retrieveVectors=true ({ embeddings: [[...]] } or a bare array). */
function storedEmbeddingOf(doc: Record<string, unknown>): StoredEmbedding {
  const { _vectors, ...fields } = doc;
  const raw = (_vectors as { default?: unknown } | undefined)?.default;
  const emb = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { embeddings?: unknown }).embeddings : raw;
  let vector: number[] | null = null;
  if (Array.isArray(emb) && Array.isArray(emb[0])) vector = emb[0] as number[];
  else if (Array.isArray(emb) && typeof emb[0] === "number") vector = emb as number[];
  return {
    semantic_hash: typeof doc.semantic_hash === "string" ? doc.semantic_hash : undefined,
    semantic_text: typeof doc.semantic_text === "string" ? doc.semantic_text : undefined,
    vector: vector && vector.length > 0 ? vector : null,
    fields,
  };
}

/** True for Meilisearch < 1.13 where vector search still needed the experimental feature flag. */
export function isLegacyVectorStoreVersion(pkgVersion: string): boolean {
  const m = pkgVersion.trim().match(/^(\d+)\.(\d+)/);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major < 1 || (major === 1 && minor < 13);
}

/** Compares only the settings fields managed by toolhub so clean restarts skip redundant tasks. */
export function managedSettingsMatch(
  current: Record<string, unknown>,
  desired: Record<string, unknown>,
): boolean {
  const sameOrderedList = (a: unknown, b: unknown): boolean =>
    Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
  const sameSet = (a: unknown, b: unknown): boolean => {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    const sa = [...a].map(String).sort();
    const sb = [...b].map(String).sort();
    return sa.every((v, i) => v === sb[i]);
  };

  if (!sameOrderedList(current.searchableAttributes, desired.searchableAttributes)) return false;
  if (!sameSet(current.filterableAttributes, desired.filterableAttributes)) return false;
  if (!sameSet(current.sortableAttributes, desired.sortableAttributes)) return false;
  if (!sameOrderedList(current.displayedAttributes, desired.displayedAttributes)) return false;

  const curTypo = current.typoTolerance as { enabled?: unknown; minWordSizeForTypos?: { oneTypo?: unknown; twoTypos?: unknown } } | undefined;
  const desTypo = desired.typoTolerance as { enabled?: unknown; minWordSizeForTypos?: { oneTypo?: unknown; twoTypos?: unknown } } | undefined;
  if (
    curTypo?.enabled !== desTypo?.enabled ||
    curTypo?.minWordSizeForTypos?.oneTypo !== desTypo?.minWordSizeForTypos?.oneTypo ||
    curTypo?.minWordSizeForTypos?.twoTypos !== desTypo?.minWordSizeForTypos?.twoTypos
  ) {
    return false;
  }

  const desEmb = (desired.embedders as { default?: { source?: unknown; dimensions?: unknown; binaryQuantized?: unknown } } | undefined)?.default;
  const curEmb = (current.embedders as { default?: { source?: unknown; dimensions?: unknown; binaryQuantized?: unknown } } | undefined)?.default;
  if (desEmb) {
    if (!curEmb || curEmb.source !== desEmb.source || curEmb.dimensions !== desEmb.dimensions) return false;
    if (desEmb.binaryQuantized === true && curEmb.binaryQuantized !== true) return false;
  }
  return true;
}
