// ---------------------------------------------------------------------------
// toolhub — Search Service
// ---------------------------------------------------------------------------
// Business logic layer that sits between the HTTP API and the search adapter.
// Validates user input, enforces limits, and provides a clean interface for
// the server to call.
//
// D7 query flow:
//   1. embed the query ONCE
//   2. search both indexes in parallel (server index + tool index)
//   3. merge server hits via RRF with a per-server tool rollup term
//   4. roll up tool hits (capped per server, decayed)
//   5. classify intent (server-first heuristic, see classifyIntent)
// ---------------------------------------------------------------------------

import { toolSignals } from "./signals.js";
import { mergeUsage, type UsageEvidence } from "./usage.js";
import { validCheckedCall, withCheckedCall } from "./checked-call.js";
import type { SearchEngineConfig } from "./config.js";
import { computeEmbeddingFingerprint } from "./fingerprint.js";
import { hardwareHealthSnapshot } from "./hardware.js";
import type {
  EmbeddingMeta,
  SearchAdapter,
  SearchDocument,
  SearchHit,
  SearchOptions,
  SearchResult,
  ToolDocumentHit,
  ToolHit,
  ToolSearchResult,
} from "./adapters/types.js";
import { Indexer } from "./indexer.js";
import type { ToolLabeler } from "./labeling/index.js";
import { generateCompactSchema } from "./compact-schema.js";
import { LRUCache } from "lru-cache";
import { createEmbedder, type EmbeddingProvider } from "./embedder.js";
import { searchStarted } from "./search-first.js";
import { limitSpans, nameMatch, nameSpans, pickNamed, uncoveredSpans, words, type NameSpan } from "./name-rule.js";
import {
  annotateHit,
  AUTH_STATUSES,
  callabilityFactor,
  isUnusableHealth,
  COST_STATUSES,
  LOGIN_STATUSES,
  narrowHitTools,
  parseLabelList,
  toolLogin,
  toolPasses,
  mergeSameEndpoint,
  groupFamilies,
  demoteMassListings,
  canonicalEndpoint,
  nearlySameTools,
  NEAR_COPY_MIN_TOOLS,
  hasAccessFilters,
  passesFilters,
  passesOnRelevantTool,
  toolRelevance,
  serverCostInfo,
  toolCost,
  type AccessFilters,
} from "./access.js";

export class SearchService {
  readonly indexer: Indexer;
  private readonly embedder: EmbeddingProvider;
  private activeEmbeddingJobs = 0;
  private readonly maxEmbeddingJobs: number;
  private readonly maxInFlightSearches: number;
  private readonly annotationCacheMax: number;
  private readonly pendingResults = new Map<string, Promise<SearchResult>>();
  /** Lexical fallbacks for searches past their semantic budget, one per query. */
  private readonly pendingLexical = new Map<string, Promise<SearchResult>>();
  private runningLexical = 0;
  private readonly pendingEmbeddings = new Map<string, Promise<number[] | undefined>>();
  private cacheGeneration = 0;
  private activeFingerprint: string | null = null;
  private fingerprintCheckedAt = 0;
  private usageProvider: ((names: string[]) => UsageEvidence) | null = null;

  /** Wire a dynamic 30-day usage evidence reader (applied after cache so counts stay fresh). */
  setUsageProvider(provider: ((names: string[]) => UsageEvidence) | null): void {
    this.usageProvider = provider;
  }

  setStatsSink(sink: { onSitesIndexed?: (docs: SearchDocument[]) => void; onSiteRemoved?: (mcpName: string) => void } | null): void {
    this.indexer.setStatsSink(sink);
  }

  private readonly resultCache: LRUCache<string, SearchResult>;

  /**
   * Real server cards for servers found only through a tool. The same
   * popular servers come up across many queries, and each lookup is a
   * round trip to the index (~40 ms per search for ~10 of them). Index
   * changes call clearCache(), so the TTL only bounds staleness from writes
   * that skip it.
   */
  private readonly cardCache: LRUCache<string, SearchDocument>;

  private readonly embeddingCache: LRUCache<string, number[]>;

  constructor(
    private readonly adapter: SearchAdapter,
    private readonly config: SearchEngineConfig,
    private readonly logger: Pick<Console, "info" | "warn" | "error"> = console,
    embedder?: EmbeddingProvider,
    /** Decides tool cost/login while indexing (server.ts builds it from the environment; none = off). */
    labeler?: ToolLabeler | null,
  ) {
    const hw = config.hardware;
    this.maxInFlightSearches = hw.maxInFlightSearches;
    this.maxEmbeddingJobs = hw.maxEmbeddingJobs;
    this.annotationCacheMax = hw.annotationCacheEntries;
    this.resultCache = new LRUCache<string, SearchResult>({
      max: hw.resultCacheEntries,
      maxSize: hw.resultCacheBytes,
      maxEntrySize: Math.min(4 * 1024 * 1024, Math.max(512 * 1024, Math.floor(hw.resultCacheBytes / 4))),
      sizeCalculation: (value) => JSON.stringify(value).length * 2,
      ttl: 60 * 1000, // 60 seconds
    });
    this.cardCache = new LRUCache<string, SearchDocument>({
      max: hw.cardCacheEntries,
      maxSize: hw.cardCacheBytes,
      maxEntrySize: Math.min(2 * 1024 * 1024, Math.max(256 * 1024, Math.floor(hw.cardCacheBytes / 4))),
      sizeCalculation: (doc) => JSON.stringify(doc).length * 2,
      ttl: 5 * 60 * 1000,
    });
    this.embeddingCache = new LRUCache<string, number[]>({
      max: hw.embeddingCacheEntries,
      ttl: 60 * 60 * 1000, // 1 hour
    });
    this.embedder = embedder ?? createEmbedder(logger);
    this.indexer = new Indexer(adapter, this.embedder, logger, {
      labeler,
      maxDescriptionChars: config.maxDescriptionChars,
      maxSemanticChars: config.maxSemanticChars,
      vectorCacheBytes: hw.vectorCacheBytes,
      vectorCacheEntries: hw.vectorCacheEntries,
      toolBuildOptions: {
        maxToolsEmbedded: config.maxToolsEmbedded,
        maxToolDescChars: config.maxToolDescChars,
        maxToolSchemaChars: config.maxToolSchemaChars,
        maxToolSemanticChars: config.maxToolSemanticChars,
      },
    });
  }

  /**
   * Health check — verifies the search backend is reachable and reports
   * index counts plus the embedding fingerprint (current vs active).
   */
  async health(): Promise<{
    status: string;
    service: string;
    backend: string;
    documentCount: number;
    toolDocumentCount: number;
    embedding: {
      provider: string;
      model: string;
      dimensions: number;
      maxInputChars: number;
      currentFingerprint: string;
      activeFingerprint: string | null;
      needsReindex: boolean;
    };
    hardware: ReturnType<typeof hardwareHealthSnapshot>;
  }> {
    const backendOk = await this.adapter.health();
    let documentCount = 0;
    let toolDocumentCount = 0;
    try {
      documentCount = await this.adapter.getDocumentCount();
      if (this.adapter.toolIndexEnabled) {
        toolDocumentCount = await this.adapter.getToolDocumentCount();
      }
    } catch {
      // Non-critical — just report 0
    }

    const currentFingerprint = computeEmbeddingFingerprint(this.config);
    let activeFingerprint: string | null = null;
    try {
      const meta = await this.adapter.readEmbeddingMeta();
      activeFingerprint = meta?.active_fingerprint ?? null;
    } catch {
      // Non-critical
    }

    return {
      status: backendOk ? "ok" : "degraded",
      service: "toolhub",
      backend: this.config.searchBackend,
      documentCount,
      toolDocumentCount,
      embedding: {
        provider: this.embedder.provider,
        model: this.embedder.model,
        dimensions: this.embedder.dimensions,
        maxInputChars: this.embedder.maxInputChars,
        currentFingerprint,
        activeFingerprint,
        needsReindex: activeFingerprint !== null && activeFingerprint !== currentFingerprint,
      },
      hardware: hardwareHealthSnapshot(this.config.hardware),
    };
  }

  /**
   * Persist the current embedding fingerprint as "active" — called after a
   * full reindex so health checks stop reporting needsReindex.
   *
   * The previous implementation preserved the *old* active fingerprint from
   * the stored meta, so after any provider/model/dimension change /health
   * kept reporting needsReindex forever and an orchestrator polling health
   * would reindex on every cooldown cycle. After a full reindex the index IS
   * built with the current config, so active must equal current.
   */
  async recordEmbeddingFingerprint(): Promise<void> {
    const currentFingerprint = computeEmbeddingFingerprint(this.config);
    const meta: EmbeddingMeta = {
      id: "embedding",
      current_fingerprint: currentFingerprint,
      active_fingerprint: currentFingerprint,
      provider: this.embedder.provider,
      model: this.embedder.model,
      dimensions: this.embedder.dimensions,
      updated_at: new Date().toISOString(),
    };
    await this.adapter.writeEmbeddingMeta(meta);
    this.activeFingerprint = currentFingerprint;
    this.fingerprintCheckedAt = Date.now();
  }

  private async canUseCurrentVectors(): Promise<boolean> {
    if (Date.now() - this.fingerprintCheckedAt > 30_000) {
      try {
        const meta = await this.adapter.readEmbeddingMeta();
        this.activeFingerprint = meta?.active_fingerprint ?? null;
        this.fingerprintCheckedAt = Date.now();
      } catch (err) {
        this.logger.warn("[search] Could not read embedding fingerprint:", err);
        return false;
      }
    }
    return this.activeFingerprint === null || this.activeFingerprint === computeEmbeddingFingerprint(this.config);
  }

  /**
   * Load the query embedder ahead of the first search. Never throws: a
   * failure here only means the first semantic search loads it instead.
   */
  async warmUp(): Promise<void> {
    if (!this.shouldRunSemanticSearch("warm up embedder")) return;
    const t0 = Date.now();
    try {
      await this.embedder.embedQuery("warm up embedder");
      this.logger.info(`[search] Embedder warm in ${Date.now() - t0}ms`);
    } catch (err) {
      this.logger.warn("[search] Embedder warm-up failed; the first semantic search will retry:", err);
    }
  }

  /**
   * Determine if the query warrants semantic vector search.
   */
  private shouldRunSemanticSearch(query: string): boolean {
    if (!this.adapter.vectorSearchEnabled || this.embedder.provider === "null" || this.embedder.dimensions <= 0) return false;
    if (!query) return false;
    const trimmed = query.trim();
    if (trimmed.length < 3) return false;
    // Single short word is likely keyword lookup
    if (!trimmed.includes(" ") && trimmed.length < 15) return false;
    return true;
  }

  /**
   * Execute a search query with input validation, limit enforcement,
   * LRU caching, and the D7 dual-index hybrid flow. While it runs, document
   * embedding pauses between passes (search-first.ts).
   */
  async search(queryRaw: string, options?: SearchOptions): Promise<SearchResult> {
    const ended = searchStarted();
    try {
      const result = await this.runSearch(queryRaw, options);
      if (!this.usageProvider || result.hits.length === 0) return result;
      try {
        const names = [...new Set(result.hits.map((h) => h.mcp_name).filter((n): n is string => typeof n === "string"))].slice(0, 200);
        if (names.length === 0) return result;
        return mergeUsage(result, this.usageProvider(names));
      } catch {
        return result;
      }
    } finally {
      ended();
    }
  }

  private async runSearch(queryRaw: string, options?: SearchOptions): Promise<SearchResult> {
    const query = normalizeQuery(queryRaw);
    const limit = normalizeLimit(
      options?.limit,
      this.config.defaultResultsLimit,
      this.config.maxResultsLimit,
    );
    const offset = normalizeOffset(options?.offset);
    if (offset + limit > 1000) throw new RangeError("Search pagination is limited to the first 1000 results; narrow the query or use an index dump.");

    const sanitizedOptions: SearchOptions = {
      limit,
      offset,
      tags: options?.tags?.slice(0, 20).map((t) => t.trim().toLowerCase().slice(0, 64)).filter(Boolean),
      provider: options?.provider?.trim().slice(0, 128) || undefined,
      lexicalOnly: options?.lexicalOnly,
      maxTools: normalizeToolLimit(options?.maxTools, this.config.maxToolHitsReturned),
      excludePaid: options?.excludePaid === true || undefined,
      noLogin: options?.noLogin === true || undefined,
      excludeUnhealthy: options?.excludeUnhealthy === true || undefined,
      cost: parseLabelList(options?.cost, COST_STATUSES),
      login: parseLabelList(options?.login, LOGIN_STATUSES),
      auth: parseLabelList(options?.auth, AUTH_STATUSES),
      view: options?.view === "summary" ? "summary" : undefined,
      includeFacets: options?.includeFacets === true || undefined,
    };

    // Construct cache key based on query and filters
    const cacheKey = JSON.stringify({ query, sanitizedOptions });
    const cachedResult = this.resultCache.get(cacheKey);
    if (cachedResult) {
      return {
        ...cachedResult,
        processingTimeMs: 0,
      };
    }

    const inFlight = this.pendingResults.get(cacheKey);
    if (inFlight) return this.withSemanticBudget(inFlight, query, sanitizedOptions, limit, offset, cacheKey);
    if (this.pendingResults.size + this.runningLexical >= this.maxInFlightSearches) throw new SearchBusyError();
    const pending = this.searchUncached(query, sanitizedOptions, limit, offset, cacheKey, this.cacheGeneration);
    this.pendingResults.set(cacheKey, pending);
    // Cleared when the search settles, not when the caller returns: a search
    // that outlived its budget keeps coalescing duplicates until it finishes.
    const clear = () => {
      if (this.pendingResults.get(cacheKey) === pending) this.pendingResults.delete(cacheKey);
    };
    pending.then(clear, clear);
    return this.withSemanticBudget(pending, query, sanitizedOptions, limit, offset, cacheKey);
  }

  /**
   * Bound how long a caller waits for a semantic search. On a cold or
   * memory-starved index a hybrid query can take many seconds while the
   * lexical query takes well under one. Past the budget the caller gets the
   * lexical result (not cached, marked `semantic_timeout`); the semantic
   * search continues and caches its result for the next identical query.
   */
  private async withSemanticBudget(
    pending: Promise<SearchResult>,
    query: string,
    sanitizedOptions: SearchOptions,
    limit: number,
    offset: number,
    cacheKey: string,
  ): Promise<SearchResult> {
    const budget = this.config.semanticBudgetMs;
    if (sanitizedOptions.lexicalOnly || !this.shouldRunSemanticSearch(query)) return pending;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = Symbol("semantic-timeout");
    const deadline = new Promise<typeof timedOut>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), budget);
      timer.unref?.();
    });
    let outcome: SearchResult | typeof timedOut;
    try {
      outcome = await Promise.race([pending, deadline]);
    } finally {
      clearTimeout(timer);
    }
    if (outcome !== timedOut) return outcome;

    // One lexical fallback per query, shared by every caller that times out
    // while the semantic search is still running, and counted against the
    // in-flight cap: under overload each timed-out request otherwise started
    // a second full search past the cap (B8). At the cap, the caller keeps
    // waiting for the semantic search instead.
    let lexicalPending = this.pendingLexical.get(cacheKey);
    if (!lexicalPending) {
      if (this.pendingResults.size + this.runningLexical >= this.maxInFlightSearches) {
        this.logger.warn(`[search] Semantic search exceeded ${budget}ms at capacity — waiting for it: "${query}"`);
        return pending;
      }
      this.logger.warn(`[search] Semantic search exceeded ${budget}ms — answering lexically for: "${query}"`);
      this.runningLexical++;
      const started = this.searchUncached(query, sanitizedOptions, limit, offset, cacheKey, this.cacheGeneration, false);
      const done = () => { this.runningLexical--; };
      started.then(done, done);
      // Valid until the semantic answer exists (then that one is cached).
      this.pendingLexical.set(cacheKey, started);
      const clear = () => {
        if (this.pendingLexical.get(cacheKey) === started) this.pendingLexical.delete(cacheKey);
      };
      pending.then(clear, clear);
      started.catch(clear);
      lexicalPending = started;
    }
    const lexical = await lexicalPending;
    return {
      ...lexical,
      diagnostics: {
        serverHits: lexical.hits.length,
        toolHits: lexical.toolHits?.length ?? 0,
        usedToolIndex: false,
        ...lexical.diagnostics,
        fallbackReason: lexical.diagnostics?.fallbackReason ?? "semantic_timeout",
      },
    };
  }

  private async searchUncached(
    query: string,
    sanitizedOptions: SearchOptions,
    limit: number,
    offset: number,
    cacheKey: string,
    cacheGeneration: number,
    semantic = true,
  ): Promise<SearchResult> {

    // Calculate query vector if query warrants it (embedded ONCE for both indexes)
    let vector: number[] | undefined = undefined;
    let capacityFallback = !semantic;
    if (semantic && !sanitizedOptions.lexicalOnly && this.shouldRunSemanticSearch(query) && await this.canUseCurrentVectors()) {
      const cachedVector = this.embeddingCache.get(query);
      if (cachedVector) {
        vector = cachedVector;
      } else if (this.pendingEmbeddings.has(query)) {
        try {
          vector = await this.pendingEmbeddings.get(query);
        } catch (err) {
          this.logger.error("[search] Failed to generate shared query embedding:", err);
        }
      } else if (this.activeEmbeddingJobs >= this.maxEmbeddingJobs) {
        this.logger.warn(`[search] Embedding capacity busy (${this.activeEmbeddingJobs} jobs). Falling back to lexical search for: "${query}"`);
        capacityFallback = true;
      } else {
        this.activeEmbeddingJobs++;
        const pendingEmbedding = this.embedder.embedQuery(query);
        this.pendingEmbeddings.set(query, pendingEmbedding);
        try {
          vector = await pendingEmbedding;
          this.embeddingCache.set(query, vector);
        } catch (err) {
          this.logger.error(`[search] Failed to generate query embedding:`, err);
        } finally {
          this.activeEmbeddingJobs--;
          this.pendingEmbeddings.delete(query);
        }
      }
    }

    // Without the tool index there is no merge to paginate after the backend.
    const useToolIndex = !!query && this.adapter.toolIndexEnabled && !sanitizedOptions.lexicalOnly;
    const filters: AccessFilters = {
      excludePaid: sanitizedOptions.excludePaid,
      noLogin: sanitizedOptions.noLogin,
      excludeUnhealthy: sanitizedOptions.excludeUnhealthy,
      cost: sanitizedOptions.cost,
      login: sanitizedOptions.login,
      auth: sanitizedOptions.auth,
    };
    const filtering = hasAccessFilters(filters);
    const toolLevelFiltering = !!(filters.excludePaid || filters.cost?.length || filters.login?.length);
    // Filters and duplicate merging remove candidates after retrieval, so
    // fetch a deeper pool to keep pages full.
    //
    // Pages must slice ONE ranking: the pool used to grow with offset+limit,
    // so every page re-ranked a different pool ("send email", 6 pages of 20:
    // 47 duplicates). The pool now grows in fixed windows; all pages inside a
    // window see the same candidates and the same merge.
    const window = Math.ceil((offset + limit) / PAGE_WINDOW) * PAGE_WINDOW;
    const serverPool = (w: number) => Math.min(Math.max(this.config.searchServerTopK, w) * (filtering ? 2 : 1), 1000);
    const toolPool = (w: number) => Math.min(Math.max(this.config.searchToolTopK, w), 1000);
    // The backend's own top results depend on how many it is asked for (a
    // hybrid search merges its keyword and vector lists per limit), so the
    // first window is always retrieved at the first window's size, whatever
    // the page: page 3 then ranks the same first 50 as page 2 did ("send
    // email" live: 2 names repeated at the page 2/3 boundary). Deeper windows
    // are retrieved on their own in rankPool.
    const firstWindow = useToolIndex ? PAGE_WINDOW : window;
    const candidateCount = serverPool(firstWindow);

    // 1. Server index search (top-K for RRF; offset applied after the merge)
    // "weather in Berlin": the place is the tool's argument, not what the
    // tool does. Keyword matching on it put a Berlin estate agent first. The
    // keyword half searches without the trailing place; the embedding keeps
    // the whole query, so place-specific services still match by meaning.
    // A name that is a server ("issues in GitHub", "files in Google Drive")
    // is what the agent wants, not an argument: then nothing is dropped.
    const place = vector ? trailingPlace(query) : null;
    const placeIsServer = place
      ? await this.adapter.search(place.place, { identityOnly: true, offset: 0, limit: 5 })
          .then((r) => r.hits.some((h) => matchesIdentity(h.display_name, place.place)), () => true)
      : false;
    const keywordQuery = place && !placeIsServer ? place.rest : query;
    const serverPromise = this.adapter.search(keywordQuery, {
      ...sanitizedOptions,
      vector,
      ...(keywordQuery !== query ? { semanticQuery: query } : {}),
      offset: useToolIndex ? 0 : offset,
      limit: useToolIndex ? candidateCount : limit,
    });
    // Registry namespaces and copied capability dumps can crowd a known
    // service out of the top-K entirely. A small name-only lexical pass finds
    // identity matches without changing capability search recall.
    const identityPromise = useToolIndex && query.length <= 64 && query.split(" ").length <= 3
      ? this.adapter.search(query, { ...sanitizedOptions, identityOnly: true, vector: undefined, offset: 0, limit: 20 })
          .catch(() => null)
      : Promise.resolve(null);
    // The name rule's lookups (name-rule.ts) run alongside, so they add no
    // round trip; page 1 decides later which of them count.
    const namePromise = useToolIndex ? this.lookUpNames(query, sanitizedOptions) : null;

    // 2. Tool index search — skipped for /suggest (lexicalOnly) and browse-all
    let toolResult: ToolSearchResult | null = null;
    let toolSearchError: string | undefined;
    const toolPromise = useToolIndex
      ? this.adapter.searchTools(keywordQuery, {
          vector,
          limit: toolPool(firstWindow),
          tags: sanitizedOptions.tags,
          provider: sanitizedOptions.provider,
          withScores: true,
        }).catch((err: unknown) => {
        toolSearchError = err instanceof Error ? err.message : String(err);
        this.logger.error(`[search] Tool index search failed (${toolSearchError}) — using legacy extraction`);
        return null;
      })
      : Promise.resolve(null);
    const [serverResult, searchedTools, identityResult] = await Promise.all([serverPromise, toolPromise, identityPromise]);
    const backendHits = serverResult.hits;
    const identity = identityResult?.hits.filter((hit) => matchesIdentity(hit.display_name, query)) ?? [];
    const identityNames = new Set(identity.map((hit) => hit.mcp_name));
    const withIdentity = (hits: SearchHit[]) => [...identity, ...hits.filter((hit) => !identityNames.has(hit.mcp_name))];
    if (identityResult) serverResult.hits = withIdentity(backendHits);
    toolResult = searchedTools;

    // Suppress pure-vector nearest neighbors when neither index matched a
    // single term lexically (small E5 embeddings place nonsense tightly near
    // corpus hub vectors with 0.90+ raw hybrid scores). Fail open whenever
    // either lexical count is unavailable (undefined).
    if (
      useToolIndex &&
      serverResult.lexicalTotal === 0 &&
      toolResult?.lexicalTotal === 0 &&
      identity.length === 0
    ) {
      const includeFacets = sanitizedOptions.view !== "summary" || sanitizedOptions.includeFacets === true;
      const emptyResult: SearchResult = {
        hits: [],
        toolHits: [],
        total: 0,
        offset,
        limit,
        processingTimeMs: Math.max(serverResult.processingTimeMs, toolResult.processingTimeMs ?? 0),
        ...(includeFacets ? { facets: {} } : {}),
        intent: this.config.intentFallback,
        intentConfidence: 0,
        diagnostics: {
          serverHits: 0,
          toolHits: 0,
          usedToolIndex: true,
          noLexicalMatch: true,
        },
      };
      if (!capacityFallback && cacheGeneration === this.cacheGeneration) this.resultCache.set(cacheKey, emptyResult);
      return emptyResult;
    }

    // 3. Intent classification (server-first heuristic, D7)
    const intent = this.classifyIntent({
      query,
      serverHits: serverResult.hits,
      toolResult,
      toolSearchError,
    });

    // 4. Rank one pool: the candidates of the first `w` positions.
    const annotations = new Map<SearchHit, ReturnType<typeof this.annotated>>();
    // A deeper window: its own retrieval at that window's size.
    const retrieveWindow = async (w: number) => {
      const [deeperServers, deeperTools] = await Promise.all([
        this.adapter.search(keywordQuery, {
          ...sanitizedOptions,
          vector,
          ...(keywordQuery !== query ? { semanticQuery: query } : {}),
          offset: 0,
          limit: serverPool(w),
        }),
        toolResult
          ? this.adapter.searchTools(keywordQuery, {
              vector,
              limit: toolPool(w),
              tags: sanitizedOptions.tags,
              provider: sanitizedOptions.provider,
              withScores: true,
            }).catch(() => null)
          : Promise.resolve(null),
      ]);
      return { backend: deeperServers.hits, tools: deeperTools?.hits ?? toolResult?.hits ?? [] };
    };
    type RankedPool = {
      ordered: SearchHit[];
      ranked: SearchHit[];
      isRelevant: ((server: string, tool: { name?: unknown; description?: unknown }) => boolean) | null;
      merged: number;
      filteredOut: number;
      hidden: Set<string>;
      familyOf: Map<string, string>;
      poolTruncated: boolean;
    };
    // `depth`: how many candidates are retrieved for the window of `w` places.
    // It grows only when one clone family filled the candidates (below).
    const rankPool = async (w: number, depth = w): Promise<RankedPool> => {
      const source = useToolIndex && depth > firstWindow ? await retrieveWindow(depth) : { backend: backendHits, tools: toolResult?.hits ?? [] };
      const servers = useToolIndex ? withIdentity(source.backend.slice(0, serverPool(depth))) : serverResult.hits;
      const tools = source.tools.slice(0, toolPool(depth));
      // RRF merge of server hits with per-server tool rollup
      const merged0 = useToolIndex ? rrfMerge(servers, tools, this.config, query) : servers;
      // A server found only through one of its tools got a stand-in card
      // ('Provides the "x" tool', no tool list, no auth): the agent could not
      // see what else it does or whether it needs a login, and no_login
      // dropped it. Load the real documents for the window being ranked.
      const ranked = await this.withRealServerCards(merged0, w);

      // Access truth: per-tool cost, duplicate listings merged, agent filters.
      // Filter BEFORE merging duplicate listings: when the first copy fails a
      // filter (unhealthy, login wall), its passing twin must survive.
      const annotated = ranked.map((hit) => {
        let done = annotations.get(hit);
        if (!done) annotations.set(hit, (done = this.annotated(hit)));
        return done;
      });
      const passingRaw = filtering ? annotated.filter((hit) => passesFilters(hit, filters)) : annotated;
      const deduped = mergeSameEndpoint(passingRaw);
      // A family too big to show up 3 times in one pool (336 listings of one
      // publisher on one worker host, ~30 identical generic tools each) is
      // still a family when a single copy is here.
      const families = this.massFamilyMap();
      const indexFamily = (hit: object) => (families?.size && inMassFamily(hit as SearchHit, families) ? `index:${familyKey(hit as SearchHit)}` : null);
      if (families?.size) {
        for (const hit of deduped.hits) if (indexFamily(hit)) deduped.massListed.add(hit);
      }
      // One place per family (N14): its best-ranked listing names the others.
      const grouped = groupFamilies(deduped.hits, (hit) => {
        const head = deduped.familyHead.get(hit);
        return indexFamily(hit) ?? (head ? indexFamily(head) ?? `pool:${(head as SearchHit).mcp_name}` : null);
      });
      let passing = grouped.hits;
      let isRelevant: ((server: string, tool: { name?: unknown; description?: unknown }) => boolean) | null = null;
      if (filtering && query) {
        // A server whose only passing tools are unrelated to the query ("web
        // search" + free → a stack generator's free selftest) goes behind the
        // servers where a tool the query is about passes.
        const matched = new Map<string, Set<string>>();
        for (const t of tools) {
          const set = matched.get(t.server_mcp_name) ?? new Set<string>();
          set.add(t.tool_name);
          matched.set(t.server_mcp_name, set);
        }
        const relevant = toolRelevance(query, matched);
        isRelevant = relevant;
        const on: typeof passing = [];
        const off: typeof passing = [];
        for (const hit of passing) {
          if (passesOnRelevantTool(hit, filters, (t) => relevant(hit.mcp_name, t))) on.push(hit);
          else {
            const marked = { ...hit, filter_match: "other_tools" as const };
            if (deduped.massListed.has(hit)) deduped.massListed.add(marked);
            off.push(marked);
          }
        }
        passing = [...on, ...off];
      }
      // After the split above: moved down within the hits that answer the
      // query, not back above them when the ones behind are off-topic.
      passing = demoteMassListings(passing, deduped.massListed, MASS_LISTING_DEMOTION);
      // One host must not fill a page (a publisher with dozens of near-identical
      // listings on one hostname crowded out every other answer).
      const ordered = query ? diversifyByHost(passing, query, this.config.maxResultsPerHost) : passing;
      const poolTruncated = source.backend.length >= serverPool(depth) || source.tools.length >= toolPool(depth);
      const own: RankedPool = { ordered, ranked, isRelevant, merged: deduped.merged, filteredOut: annotated.length - passingRaw.length, hidden: grouped.hidden, familyOf: grouped.keyOf, poolTruncated };
      // One family filled the candidates ("utc time": 46 of 50 from one host),
      // so the window would show almost nothing else. Look 4x deeper (at most
      // twice: "utc time" still had one family in 190 of 200) and append what
      // that adds, after these places: the order found here stays (a deeper
      // retrieval reorders the top, and moved the best answer down).
      if (useToolIndex && depth < 16 * w && depth < 1000 && grouped.hidden.size * 5 >= w && grouped.hits.length < w) {
        const deeper = await rankPool(w, Math.min(1000, depth * 4));
        return appendPool(own, deeper);
      }
      return own;
    };
    /** `first` keeps its places; `more` adds what it has that `first` does not list (by name, address or family). */
    const appendPool = (first: RankedPool, more: RankedPool): RankedPool => {
      const familyOf = new Map([...first.familyOf, ...more.familyOf]);
      const keys = (hit: SearchHit) => [hit.mcp_name, canonicalEndpoint(hit.base_url), familyOf.get(hit.mcp_name)].filter((k): k is string => !!k);
      const listed = new Set([...first.ordered.flatMap(keys), ...first.hidden]);
      const ordered = [...first.ordered];
      for (const hit of more.ordered) {
        const own = keys(hit);
        if (own.some((k) => listed.has(k))) continue;
        for (const k of own) listed.add(k);
        ordered.push(hit);
      }
      const seen = new Set(first.ranked.map((h) => h.mcp_name));
      return {
        ...first,
        ordered,
        ranked: [...first.ranked, ...more.ranked.filter((h) => !seen.has(h.mcp_name))],
        hidden: new Set([...first.hidden, ...[...more.hidden].filter((n) => !ordered.some((h) => h.mcp_name === n))]),
        familyOf,
        poolTruncated: first.poolTruncated || more.poolTruncated,
      };
    };

    // A deeper page needs a deeper pool, and ranking a deeper pool reorders
    // what earlier pages showed (page 6 repeated up to 8 of the first 50). So
    // rank window by window and only append what each next window adds: a
    // position once served does not change.
    let pool = await rankPool(useToolIndex ? PAGE_WINDOW : window);
    const merged = [...pool.ordered];
    const hidden = new Set(pool.hidden);
    if (useToolIndex && window > PAGE_WINDOW) {
      // A family shown in an earlier window keeps its one place in later ones.
      const familyOf = new Map(pool.familyOf);
      const keys = (hit: SearchHit) => [hit.mcp_name, canonicalEndpoint(hit.base_url), familyOf.get(hit.mcp_name)].filter((k): k is string => !!k);
      const listed = new Set(merged.flatMap(keys));
      for (let w = 2 * PAGE_WINDOW; w <= window; w += PAGE_WINDOW) {
        pool = await rankPool(w);
        for (const [name, key] of pool.familyOf) familyOf.set(name, key);
        for (const name of pool.hidden) hidden.add(name);
        for (const hit of pool.ordered) {
          const own = keys(hit);
          if (own.some((k) => listed.has(k))) continue;
          for (const k of own) listed.add(k);
          merged.push(hit);
        }
      }
    }
    // The name rule (name-rule.ts): a server the question names ("stripe" in
    // "stripe create invoice") whose other words fit it comes first. Only for
    // names that page 1 does not already show as a server's exact name.
    const named = namePromise ? this.namedFirst(await namePromise, merged, hidden, filters) : [];
    if (named.length) {
      const keys = new Set(named.flatMap((h) => [h.mcp_name, canonicalEndpoint(h.base_url)]).filter((k): k is string => !!k));
      const rest = merged.filter((h) => !keys.has(h.mcp_name) && !keys.has(canonicalEndpoint(h.base_url) ?? ""));
      merged.splice(0, merged.length, ...named, ...rest);
    }
    const { ranked, isRelevant, filteredOut } = pool;
    const page = (useToolIndex ? merged.slice(offset, offset + limit) : merged)
      .map((hit) => shapeHit(relevantFirst(narrowHitTools(hit, filters), isRelevant), sanitizedOptions.view));

    // 5. Tool hit rollup (capped per server; more when intent is tool-first)
    const maxPerServer = intent.intent === "tool" ? 5 : 3;
    const rawToolHits = toolResult
      ? buildToolHits(toolResult.hits, maxPerServer, sanitizedOptions.maxTools, this.config.maxToolHitsReturned)
      : query
      ? this.extractToolHits(query, serverResult.hits, sanitizedOptions.maxTools)
      : [];
    // Tools of listings that stand behind their family's place are not listed on their own.
    const annotatedToolHits = annotateToolHits(rawToolHits.filter((t) => !hidden.has(t.server_mcp_name)), ranked, merged, filters);
    const toolHits = sanitizedOptions.view === "summary" ? annotatedToolHits.map(slimToolHit) : annotatedToolHits;

    const poolBoundTotal = filtering && useToolIndex && !(serverResult.accessFiltered && !toolLevelFiltering);
    const lexicalCount = serverResult.lexicalTotal;

    // When a per-tool filter (exclude_paid, cost, login) is combined with a
    // keyword query that has real lexical matches, count passing servers over
    // the exact lexical match set (capped at 500) instead of the offset-sized
    // hybrid window. That keeps `total` identical across pages and monotonic
    // when adding server filters (e.g. exclude_unhealthy can no longer raise it).
    let exactToolFilteredTotal: { total: number; lowerBound: boolean } | null = null;
    if (toolLevelFiltering && useToolIndex && typeof lexicalCount === "number" && lexicalCount > 0) {
      try {
        const countCap = 500;
        const countLimit = Math.min(lexicalCount, countCap);
        const lexRes = await this.adapter.search(keywordQuery, {
          ...sanitizedOptions,
          vector: undefined,
          semanticQuery: undefined,
          offset: 0,
          limit: countLimit,
        });
        const lexPassing = lexRes.hits
          .map((hit) => this.annotated(hit))
          .filter((hit) => passesFilters(hit, filters));
        const lexDeduped = mergeSameEndpoint(lexPassing);
        exactToolFilteredTotal = {
          total: lexDeduped.hits.length,
          lowerBound: lexicalCount > countCap,
        };
      } catch (err) {
        this.logger.warn?.(`[search] exactToolFilteredTotal failed: ${err instanceof Error ? err.message : String(err)}`);
        exactToolFilteredTotal = null;
      }
    }

    const shownFloor = page.length > 0 ? offset + page.length : 0;
    const zeroLexicalHybrid = useToolIndex && lexicalCount === 0 && merged.length > 0;
    const usedPoolCount = !exactToolFilteredTotal && (
      poolBoundTotal
      || (useToolIndex && merged.length > 0 && (
        serverResult.total === 0
        || lexicalCount === 0
        || (serverResult.total < shownFloor && merged.length > serverResult.total)
      ))
    );
    const total = exactToolFilteredTotal
      ? Math.max(exactToolFilteredTotal.total, shownFloor)
      : zeroLexicalHybrid
        ? Math.max(merged.length, shownFloor)
        : usedPoolCount
          ? merged.length
          : Math.max(serverResult.total, shownFloor);
    const totalIsLowerBound = exactToolFilteredTotal
      ? (exactToolFilteredTotal.lowerBound || shownFloor > exactToolFilteredTotal.total)
      : zeroLexicalHybrid || (usedPoolCount && pool.poolTruncated);

    const includeFacets = sanitizedOptions.view !== "summary" || sanitizedOptions.includeFacets === true;
    const result: SearchResult = {
      hits: page,
      toolHits,
      // Server-level filters the engine applied are already in its lexical
      // count — do not inflate it with the merged window count across pages
      // (that jumped e.g. 104 → 206 at offset=50). Per-tool filters (cost,
      // login) are not engine-filtered, so count what passed in the candidate
      // pool and mark `diagnostics.totalIsLowerBound` when the pool hit its cap.
      total,
      offset,
      limit,
      processingTimeMs: Math.max(serverResult.processingTimeMs, toolResult?.processingTimeMs ?? 0),
      ...(includeFacets ? { facets: serverResult.facets } : {}),
      intent: intent.intent,
      intentConfidence: intent.confidence,
      diagnostics: {
        serverHits: page.length,
        toolHits: toolHits.length,
        usedToolIndex: toolResult !== null,
        fallbackReason: toolSearchError ?? (useToolIndex && !toolResult ? "tool_index_unavailable" : undefined),
        ...(pool.merged > 0 ? { duplicatesMerged: pool.merged } : {}),
        ...(hidden.size > 0 ? { familyListingsGrouped: hidden.size } : {}),
        ...(named.length > 0 ? { namedFirst: named.length } : {}),
        ...(filteredOut > 0 ? { filteredOut } : {}),
        ...(totalIsLowerBound ? { totalIsLowerBound: true } : {}),
      },
    };

    if (!capacityFallback && cacheGeneration === this.cacheGeneration) this.resultCache.set(cacheKey, result);
    return result;
  }

  /** Name-only lookups for the parts of the question that could be a name. */
  private async lookUpNames(query: string, sanitizedOptions: SearchOptions): Promise<NameLookups> {
    const spans = limitSpans(nameSpans(query), MAX_NAME_LOOKUPS);
    const found = new Map<string, SearchHit[]>();
    await Promise.all(spans.map(async ({ span }) => {
      const r = await this.adapter
        .search(span, { ...sanitizedOptions, identityOnly: true, vector: undefined, semanticQuery: undefined, offset: 0, limit: NAME_LOOKUP_LIMIT })
        .catch(() => null);
      found.set(span, r?.hits ?? []);
    }));
    return { spans, found };
  }

  /**
   * The servers the question names, to put first (at most NAMED_FIRST_MAX):
   * only for names that page 1 does not already show exactly, with the
   * same access labels and filters as every other hit. Never a server that
   * the last check found dead or empty, nor one that stands behind its
   * family's place.
   */
  private namedFirst({ spans, found }: NameLookups, ordered: SearchHit[], hidden: Set<string>, filters: AccessFilters): SearchHit[] {
    const counted = uncoveredSpans(spans, ordered.slice(0, NAME_PAGE));
    if (counted.length === 0) return [];
    const filtering = hasAccessFilters(filters);
    const out: SearchHit[] = [];
    for (const { hit } of pickNamed(counted, found, NAMED_FIRST_MAX * 2)) {
      if (out.length >= NAMED_FIRST_MAX) break;
      if (hidden.has(hit.mcp_name) || isUnusableHealth(hit.health_status)) continue;
      const annotated = this.annotated(hit);
      if (filtering && !passesFilters(annotated, filters)) continue;
      out.push(annotated);
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Intent classification (D7)
  // -------------------------------------------------------------------------

  private classifyIntent(params: {
    query: string;
    serverHits: SearchHit[];
    toolResult: ToolSearchResult | null;
    toolSearchError?: string;
  }): { intent: "server" | "tool"; confidence: number } {
    if (!this.config.intentEnabled) {
      return { intent: this.config.intentFallback, confidence: 0.5 };
    }
    const { query, serverHits, toolResult } = params;
    if (!query) {
      return { intent: "server", confidence: 1 };
    }
    if (!toolResult) {
      return { intent: this.config.intentFallback, confidence: 0.5 };
    }

    const q = query.toLowerCase().trim();
    const { hits } = toolResult;

    // Rule 1: exact server match → server
    for (const hit of serverHits) {
      if (
        hit.mcp_name === q ||
        hit.mcp_name === q.replace(/\s+/g, "") ||
        hit.display_name?.toLowerCase() === q
      ) {
        return { intent: "server", confidence: 0.95 };
      }
    }

    // Rule 2: exact tool match → tool
    for (const hit of hits) {
      if (hit.tool_name.toLowerCase() === q) {
        return { intent: "tool", confidence: 0.95 };
      }
    }

    // Rule 3: specific tool — strong top tool beats the competing servers by a
    // margin AND shows a cue (action verb or tool-name overlap). Evaluated
    // before the multi-tool rule: a targeted tool with a cue outranks sibling
    // clustering (e.g. "turn on the living room lights" → control_device).
    // A tool always embeds close to its own server, so when the top server
    // IS the tool's home server the margin is measured against the best
    // *other* server with a stricter threshold.
    const topTool = hits[0];
    const topServer = serverHits[0];
    if (topTool) {
      const toolScore = scoreOf(topTool);
      const home = topTool.server_mcp_name;
      const homeDominates = topServer?.mcp_name === home;
      const competitor = serverHits.find((h) => h.mcp_name !== home) ?? topServer;
      const comparisonScore = homeDominates
        ? competitor
          ? scoreOf(competitor)
          : 0
        : topServer
          ? scoreOf(topServer)
          : 0;
      const requiredMargin = homeDominates
        ? this.config.intentToolMargin + 0.05
        : this.config.intentToolMargin;
      const toolName = topTool.tool_name.toLowerCase();
      // Whole words only: "add" must not fire on "address", "log" on "catalog";
      // a one- or two-letter token ("a", "to") is contained in most tool names.
      const tokens = q.split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
      const cue =
        tokens.some((token) => isActionCue(token)) ||
        tokens.some((token) => token.length >= 3 && (toolName.includes(token) || token.includes(toolName)));
      if (
        toolScore >= this.config.intentToolMinScore &&
        toolScore - comparisonScore >= requiredMargin &&
        cue
      ) {
        return { intent: "tool", confidence: Math.min(0.9, toolScore) };
      }
    }

    // Rule 4: strong multi-tool signal from one server → server
    // ("give me all your <domain> tools" — user's aggregation idea)
    const topN = hits.slice(0, this.config.intentMultiToolTopN);
    const strongByServer = new Map<string, number>();
    for (const hit of topN) {
      if (scoreOf(hit) >= this.config.intentMultiToolMinScore) {
        strongByServer.set(hit.server_mcp_name, (strongByServer.get(hit.server_mcp_name) ?? 0) + 1);
      }
    }
    const winner = [...strongByServer.entries()].sort((a, b) => b[1] - a[1])[0];
    if (winner && winner[1] >= this.config.intentMultiToolCount) {
      return { intent: "server", confidence: 0.8 };
    }

    // Fallback
    return { intent: this.config.intentFallback, confidence: 0.5 };
  }

  /**
   * Legacy tool extraction from server hits (fallback when the tool index
   * is unavailable — deprecated in favor of the D7 tool index).
   */
  private extractToolHits(query: string, hits: SearchHit[], maxTools: number = 10): ToolHit[] {
    if (!query || maxTools <= 0) return [];
    const normalizedQuery = query.toLowerCase().trim();
    const toolHits: ToolHit[] = [];

    for (const hit of hits) {
      if (hit.capabilities && typeof hit.capabilities === "object") {
        const tools = (hit.capabilities as any).tools;
        if (Array.isArray(tools)) {
          for (const tool of tools) {
            if (!tool || typeof tool !== "object") continue;
            const name = typeof tool.name === "string" ? tool.name : "";
            const description = typeof tool.description === "string" ? tool.description : "";

            const serverMatched =
              hit.mcp_name?.toLowerCase().includes(normalizedQuery) ||
              hit.display_name?.toLowerCase().includes(normalizedQuery) ||
              hit.description?.toLowerCase().includes(normalizedQuery) ||
              hit.tags?.some((tag) => tag.toLowerCase().includes(normalizedQuery));

            if (
              serverMatched ||
              name.toLowerCase().includes(normalizedQuery) ||
              description.toLowerCase().includes(normalizedQuery)
            ) {
              toolHits.push({
                name,
                description: tool.description,
                inputSchema: tool.inputSchema,
                compactSchema:
                  typeof tool.compact_schema === "string" && tool.compact_schema
                    ? tool.compact_schema
                    : generateCompactSchema(tool.inputSchema),
                annotations: tool.annotations,
                server_mcp_name: hit.mcp_name,
                server_display_name: hit.display_name,
                server_base_url: hit.base_url,
                server_provider: hit.provider,
                server_tags: hit.tags,
                server_health_status: hit.health_status,
                server_health_last_checked: hit.updated_at,
              });

              if (toolHits.length >= maxTools) {
                return toolHits;
              }
            }
          }
        }
      }
    }

    return toolHits;
  }

  /**
   * Get a single MCP server by name.
   */
  async getByName(mcpNameRaw: string): Promise<SearchDocument | null> {
    const mcpName = mcpNameRaw.trim().toLowerCase();
    if (!mcpName) return null;
    const ended = searchStarted();
    try {
      return await this.adapter.getByName(mcpName);
    } finally {
      ended();
    }
  }

  /**
   * Get facet distributions for building filter UIs.
   */
  async getFacets(): Promise<Record<string, Record<string, number>>> {
    return this.adapter.getFacets();
  }

  /**
   * Minimal metadata of all indexed documents (incremental sync diffing).
   *
   * `includeTools: false` skips the tool-document listing. Callers that only
   * diff SERVER stamps (the app's 10-minute incremental sync) must pass it:
   * at registry scale the tool index holds 200k+ docs, so listing them every
   * round triples the payload and starves the event loop (measured: wedge +
   * watchdog restarts, prod 2026-10-19).
   */
  async getIndexList(options: { includeTools?: boolean } = {}): Promise<{ servers: Array<{ id: string; updated_at?: string; content_hash?: string; has_vector?: boolean }>; tools: Array<{ id: string; updated_at?: string; content_hash?: string; has_vector?: boolean }> }> {
    const includeTools = options.includeTools !== false;
    const [servers, tools] = await Promise.all([
      this.adapter.getIndexList(),
      includeTools && this.adapter.toolIndexEnabled ? this.adapter.getToolIndexList() : Promise.resolve([]),
    ]);
    return { servers, tools };
  }

  /**
   * Evict entries from the result cache (e.g. after database changes).
   */
  private async withRealServerCards(hits: SearchHit[], window: number): Promise<SearchHit[]> {
    const standIns = hits.slice(0, window).filter((h) => (h as { _tool_only?: boolean })._tool_only).slice(0, MAX_REAL_CARD_LOOKUPS);
    if (standIns.length === 0) return hits;
    const generation = this.cacheGeneration;
    const found = await Promise.all(standIns.map(async (h) => {
      const cached = this.cardCache.get(h.mcp_name);
      if (cached) return cached;
      const doc = await this.adapter.getByName(h.mcp_name).catch(() => null);
      if (doc && generation === this.cacheGeneration) this.cardCache.set(h.mcp_name, doc);
      return doc;
    }));
    const real = new Map<string, SearchDocument>();
    found.forEach((doc, i) => { if (doc) real.set(standIns[i].mcp_name, doc); });
    if (real.size === 0) return hits;
    return hits.map((hit) => {
      const doc = real.get(hit.mcp_name);
      if (!doc || !(hit as { _tool_only?: boolean })._tool_only) return hit;
      const { _vectors: _v, semantic_text: _s, ...visible } = doc as SearchDocument & { _vectors?: unknown };
      return { ...visible, ...rankingFields(hit), _tool_only: undefined } as SearchHit;
    });
  }

  /**
   * annotateHit runs the cost/login readers over every tool (~35 µs each;
   * ~15 ms for a 50-candidate pool) and depends only on the document, so
   * keep it per content_hash (which covers tools, health and auth) and per
   * day: a checked call stops counting 45 days after it was made, without
   * the document changing (checked-call.ts).
   */
  private annotationCache = new Map<string, ReturnType<typeof annotateHit<SearchHit>>>();

  private annotated(hit: SearchHit): ReturnType<typeof annotateHit<SearchHit>> {
    const hash = typeof hit.content_hash === "string" ? hit.content_hash : "";
    if (!hash) return annotateHit(hit);
    const key = `${hit.mcp_name}\u0000${hash}\u0000${Math.floor(Date.now() / 86_400_000)}`;
    const cached = this.annotationCache.get(key);
    if (cached) {
      // Ranking fields (_score, _rankingScore, …) belong to this search.
      return { ...cached, ...rankingFields(hit) };
    }
    const fresh = annotateHit(hit);
    if (this.annotationCache.size >= this.annotationCacheMax) {
      this.annotationCache.delete(this.annotationCache.keys().next().value as string);
    }
    this.annotationCache.set(key, fresh);
    return fresh;
  }

  /**
   * Hosts where one publisher lists 10+ servers whose tool sets are nearly
   * the same: `host|namespace` → a sample tool set. Built in the background from the
   * index's names and endpoints plus a few sample cards; searches use the
   * last one built and never wait for it.
   */
  private massFamilies: { at: number; families: Map<string, Set<string>> } | null = null;
  private massFamiliesLoading: Promise<void> | null = null;

  private massFamilyMap(): Map<string, Set<string>> | null {
    const current = this.massFamilies;
    // Families change rarely: a fixed age, not every index write.
    const fresh = current && Date.now() - current.at < MASS_FAMILY_TTL_MS;
    if (!fresh) void this.refreshMassFamilies();
    return current?.families ?? null;
  }

  /** Rebuild the family map now (tests, and the background refresh). */
  refreshMassFamilies(): Promise<void> {
    if (this.massFamiliesLoading) return this.massFamiliesLoading;
    if (typeof this.adapter.listEndpoints !== "function") return Promise.resolve();
    this.massFamiliesLoading = this.loadMassFamilies()
      .then((families) => { this.massFamilies = { at: Date.now(), families }; })
      // Keep the last map (or none) and retry after the TTL, not on every search.
      .catch(() => { this.massFamilies = { at: Date.now(), families: this.massFamilies?.families ?? new Map() }; })
      .finally(() => { this.massFamiliesLoading = null; });
    return this.massFamiliesLoading;
  }

  private async loadMassFamilies(): Promise<Map<string, Set<string>>> {
    const entries = await this.adapter.listEndpoints!();
    const groups = new Map<string, string[]>();
    for (const e of entries) {
      const key = familyKey(e);
      if (!key) continue;
      const list = groups.get(key) ?? [];
      list.push(e.mcp_name);
      groups.set(key, list);
    }
    const families = new Map<string, Set<string>>();
    for (const [key, names] of groups) {
      if (names.length < MASS_FAMILY_LISTINGS) continue;
      // Five listings spread over the group; a family is one whose listings
      // with tools all carry nearly the same tools (a publisher with many
      // different servers on one host is not one).
      const picks = [0, 1, 2, 3, 4].map((i) => names[Math.floor((i * names.length) / 5)]);
      const cards = await Promise.all(picks.map((n) => this.adapter.getByName(n).catch(() => null)));
      const sets = cards.filter((c): c is SearchDocument => !!c).map((c) => new Set(toolNamesOf(c)));
      if (sets.length < 2) continue;
      const withTools = sets.filter((s) => s.size >= NEAR_COPY_MIN_TOOLS);
      // Listings without tools are not compared here: many different servers
      // on one platform simply were never listed (identical tool-less copies
      // are caught by their identical text in mergeSameEndpoint).
      if (withTools.length >= 2 && withTools.every((s) => nearlySameTools(withTools[0], s)) && sets.every((s) => s.size === 0 || s.size >= NEAR_COPY_MIN_TOOLS)) {
        families.set(key, withTools[0]);
      }
    }
    return families;
  }

  clearCache(): void {
    this.annotationCache.clear();
    this.cardCache.clear();
    this.cacheGeneration++;
    this.resultCache.clear();
    this.pendingResults.clear();
    this.pendingLexical.clear();
  }
}

export class SearchBusyError extends Error {
  constructor() { super("Search is busy. Try again shortly."); }
}

// ---------------------------------------------------------------------------
// RRF merge & tool rollup
// ---------------------------------------------------------------------------

/**
 * Reciprocal-Rank-Fusion merge of direct server hits and tool-index hits.
 * Each server's score = wDirect × RRF(direct rank) + wTool × rollup, where
 * the rollup is the decayed sum of its tool hits' RRF contributions, capped
 * at the rank-1 equivalent so tool evidence refines the direct ranking
 * without overwhelming it (a server must not outrank the #1 direct hit
 * purely from having many weak tool matches).
 */
function rrfMerge(
  serverHits: SearchHit[],
  toolHits: ToolDocumentHit[],
  config: SearchEngineConfig,
  query: string,
): SearchHit[] {
  const scores = new Map<string, { hit: SearchHit; score: number }>();

  // Equal relevance scores share a rank: the order of a tie is the engine's
  // arbitrary choice and must not outweigh trust or tool evidence.
  let tieRank = 0;
  serverHits.forEach((hit, i) => {
    const s = (hit as { _rankingScore?: unknown })._rankingScore;
    const prev = i > 0 ? (serverHits[i - 1] as { _rankingScore?: unknown })._rankingScore : undefined;
    if (i === 0 || typeof s !== "number" || s !== prev) tieRank = i + 1;
    const rank = tieRank;
    scores.set(hit.mcp_name, {
      hit,
      score: config.directServerWeight * (1 / (config.rrfK + rank)),
    });
  });

  const byServer = new Map<string, ToolDocumentHit[]>();
  for (const tool of toolHits) {
    const list = byServer.get(tool.server_mcp_name);
    if (list) list.push(tool);
    else byServer.set(tool.server_mcp_name, [tool]);
  }

  // Cap the rollup at the RRF contribution of a rank-1 hit: tool evidence
  // can at most match the best direct hit, never exceed it.
  const maxRollup = 1 / (config.rrfK + 1);

  for (const [serverName, tools] of byServer) {
    const top = tools.slice(0, TOOL_ROLLUP_TOP_N);
    let rollup = 0;
    top.forEach((tool, i) => {
      const rank = tool._rank ?? i + 1;
      rollup += (TOOL_ROLLUP_DECAY[i] ?? TOOL_ROLLUP_DECAY[TOOL_ROLLUP_DECAY.length - 1]) * (1 / (config.rrfK + rank));
    });
    rollup = Math.min(rollup, maxRollup);

    const existing = scores.get(serverName);
    if (existing) {
      existing.score += config.toolRollupWeight * rollup;
    } else if (top.length > 0) {
      // Tool-only match: fabricate a minimal server card from the best tool doc
      const best = top[0];
      scores.set(serverName, {
        hit: {
          mcp_name: serverName,
          display_name: best.server_display_name,
          description: `Provides the "${best.tool_name}" tool${best.tool_description ? ` — ${best.tool_description}` : ""}`.slice(0, 500),
          tags: best.tags,
          provider: best.provider,
          base_url: best.server_base_url,
          health_status: best.health_status,
          verified: best.server_verified,
          popularity: best.server_popularity,
          updated_at: best.updated_at,
          capabilities: { tools: [] },
          _tool_only: true,
        } as SearchHit,
        score: config.toolRollupWeight * rollup,
      });
    }
  }

  return [...scores.values()]
    .map((entry) => ({ ...entry, score: entry.score * trustFactor(entry.hit, config) * callabilityFactor(entry.hit) * (matchesIdentity(entry.hit.display_name, query) ? 2 : 1) }))
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.hit);
}

/**
 * Ranking multiplier: popularity contributes a log-scaled bonus, so a widely
 * used server can outrank a keyword-stuffed copy of similar textual relevance
 * while a clearly better text match still wins. Small on purpose — relevance
 * dominates. The `verified` flag is ignored: it marked every registry import.
 */
function trustFactor(
  hit: { popularity?: number },
  config: SearchEngineConfig,
): number {
  const pop = Math.max(0, hit.popularity ?? 0);
  const saturation = Math.max(1, config.popularitySaturation);
  const popularityPart =
    config.popularityBoost * Math.min(1, Math.log10(1 + pop) / Math.log10(1 + saturation));
  return 1 + popularityPart;
}

const TOOL_ROLLUP_TOP_N = 5;

/**
 * The whole query is the server's name, or the start of it ("stripe" →
 * "Stripe MCP by X"). Names are compared word by word (name-rule.ts), so
 * "Canva MCP", "Stripe_connect" and a registry entry shown by its bare name
 * ("com.webflow/mcp" is named "webflow") count too.
 */
function matchesIdentity(displayName: string | undefined, query: string): boolean {
  return nameMatch(displayName, words(query).join(" ")) !== null;
}
const TOOL_ROLLUP_DECAY = [1, 0.75, 0.55, 0.4, 0.3];

/**
 * Converts tool-index hits into public ToolHit cards, capped per server
 * (3 default, 5 on strong tool intent) and by the global max.
 */
/**
 * Per-tool cost on tool hits (the tool's own statement, else its server's),
 * and the same filters the server list got: a tool on a filtered-out server,
 * or a paid tool under excludePaid, is not returned.
 */
function annotateToolHits(
  toolHits: ToolHit[],
  allServers: SearchHit[],
  keptServers: SearchHit[],
  filters: AccessFilters,
): ToolHit[] {
  const serverByName = new Map(allServers.map((h) => [h.mcp_name, h]));
  const kept = new Set(keptServers.map((h) => h.mcp_name));
  const filtering = hasAccessFilters(filters);
  const out: ToolHit[] = [];
  for (const t of toolHits) {
    const server = serverByName.get(t.server_mcp_name);
    const info = serverCostInfo(server?.description);
    // The stored model pick feeds the labels below and is not repeated in the response.
    // Tool docs indexed before labeling have none; the server card's copy of the tool may.
    const { decided: storedDecided, ...shown } = t;
    const decided = storedDecided ?? serverTool(server, t.name)?.decided;
    const annotated: ToolHit = {
      ...shown,
      // Tool docs indexed before compact schemas were carried over have an
      // empty one: the agent then had to guess argument names for exactly
      // the tool it was about to call. The server card has the schema.
      ...(!t.compactSchema && serverToolCompact(server, t.name) ? { compactSchema: serverToolCompact(server, t.name) } : {}),
      // What a real call returned beats what the texts say, while it is valid (checked-call.ts).
      ...(() => {
        const labels = withCheckedCall(
          toolCost(t.description, info.cost, info.mixed, decided),
          // The server card's copy of the tool carries the full input schema (a required api_key argument is a login signal).
          server ? toolLogin({ description: t.description, inputSchema: t.inputSchema ?? serverToolSchema(server, t.name), compactSchema: t.compactSchema || serverToolCompact(server, t.name), decided }, server) : { login: "unknown" as const },
          validCheckedCall(t.checked_call ?? serverTool(server, t.name)?.checked_call),
        );
        // Warning signs (5.9), read with the server's identity: shown, never used to hide or rank.
        const signals = toolSignals({ description: t.description, inputSchema: t.inputSchema ?? (server ? serverToolSchema(server, t.name) : undefined), compactSchema: t.compactSchema || serverToolCompact(server, t.name) }, server ?? { base_url: t.server_base_url, mcp_name: t.server_mcp_name, display_name: t.server_display_name, provider: t.server_provider });
        return { ...labels.cost, ...labels.login, ...(signals.length ? { signals } : {}) };
      })(),
    };
    if (filtering) {
      if (server && !kept.has(server.mcp_name)) continue;
      if (!toolPasses(annotated, filters)) continue;
      if (filters.excludeUnhealthy && isUnusableHealth(t.server_health_status)) continue;
      // Without the server card we cannot see its auth status: keep only what we can vouch for.
      if ((filters.noLogin || filters.auth?.length) && !server) continue;
      if (filters.noLogin && server!.auth_status !== "open") continue;
      if (filters.auth?.length && !filters.auth.includes(server!.auth_status ?? "unknown")) continue;
    }
    out.push(annotated);
  }
  return out;
}

function buildToolHits(
  docs: ToolDocumentHit[],
  maxPerServer: number,
  maxTools: number | undefined,
  globalMax: number,
): ToolHit[] {
  const perServer = new Map<string, number>();
  const seen = new Set<string>();
  const out: ToolHit[] = [];
  const cap = Math.min(maxTools ?? globalMax, globalMax);
  if (cap <= 0) return out;

  for (const doc of docs) {
    const signature = JSON.stringify([doc.tool_name, doc.tool_description, doc.compact_schema]);
    if (seen.has(signature)) continue;
    const count = perServer.get(doc.server_mcp_name) ?? 0;
    if (count >= maxPerServer) continue;
    seen.add(signature);
    perServer.set(doc.server_mcp_name, count + 1);
    out.push({
      name: doc.tool_name,
      description: doc.tool_description,
      compactSchema: doc.compact_schema,
      server_mcp_name: doc.server_mcp_name,
      server_display_name: doc.server_display_name,
      server_base_url: doc.server_base_url,
      server_provider: doc.server_provider ?? doc.provider,
      server_tags: doc.tags,
      server_health_status: doc.health_status,
      server_health_last_checked: doc.server_health_last_checked,
      ...(doc.decided ? { decided: doc.decided } : {}),
      ...(doc.checked_call ? { checked_call: doc.checked_call } : {}),
    });
    if (out.length >= cap) break;
  }
  return out;
}

/** Best available relevance score of a hit (hybrid ranking score). */
function scoreOf(hit: ToolDocumentHit | SearchHit): number {
  // Defensive: classifyIntent can reach here with undefined competitors when
  // a tool-index hit has no matching server hit yet (e.g. tools synced but
  // server index still empty). Throwing here turned a whole /search 500.
  if (!hit) return 0;
  const s = (hit as any)._rankingScore ?? (hit as any)._score;
  return typeof s === "number" && Number.isFinite(s) ? s : 0;
}

function isActionCue(token: string): boolean {
  if (ACTION_CUE_SET.has(token)) return true;
  for (const suffix of ["s", "es", "ing", "ed"]) {
    if (token.length > suffix.length + 2 && token.endsWith(suffix) && ACTION_CUE_SET.has(token.slice(0, -suffix.length))) return true;
  }
  return false;
}

const MASS_FAMILY_LISTINGS = 10;
const MASS_FAMILY_TTL_MS = 15 * 60 * 1000;

function familyKey(e: { mcp_name?: unknown; base_url?: unknown }): string | null {
  const host = canonicalEndpoint(e.base_url)?.split("/")[0];
  const ns = namespaceOf(e.mcp_name);
  return host && ns ? `${host}|${ns}` : null;
}

function toolNamesOf(doc: { capabilities?: { tools?: unknown } }): string[] {
  const tools = Array.isArray(doc.capabilities?.tools) ? (doc.capabilities!.tools as Array<{ name?: unknown }>) : [];
  return tools.map((t) => String(t.name ?? "")).filter(Boolean);
}

/** The hit is on a mass family's host and carries the family's tools (or none). */
function inMassFamily(hit: { mcp_name?: unknown; base_url?: unknown; capabilities?: { tools?: unknown } }, families: Map<string, Set<string>>): boolean {
  const key = familyKey(hit);
  if (!key || !families.has(key)) return false;
  // Its tool-less listings on that host belong to it too (as in mergeSameEndpoint).
  const names = new Set(toolNamesOf(hit));
  if (names.size === 0) return true;
  return names.size >= NEAR_COPY_MIN_TOOLS && nearlySameTools(families.get(key)!, names);
}
/** Stand-in cards replaced by their real document per search (parallel lookups). */
const MAX_REAL_CARD_LOOKUPS = 20;

/** Per-search fields on a hit (scores and ranks start with "_"). */
function rankingFields(hit: SearchHit): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(hit)) if (key.startsWith("_")) out[key] = value;
  return out;
}

/** Pagination window: pages within one window come from one candidate pool. */
const PAGE_WINDOW = 50;

/**
 * A trailing place or venue: "weather in Berlin" → { rest: "weather",
 * place: "Berlin" }. Only a capitalised name after in/near/around at the end
 * counts, and something must remain. Null when there is none.
 */
export function trailingPlace(query: string): { rest: string; place: string } | null {
  const m = query.match(/^(.*\S)\s+(?:in|near|around|for)\s+(?:the\s+)?(\p{Lu}[\p{L}\p{M}'.-]*(?:\s+\p{Lu}[\p{L}\p{M}'.-]*){0,3})[?.!]?$/u);
  const rest = m?.[1]?.trim();
  return rest && m?.[2] && /\p{L}{3,}/u.test(rest) ? { rest, place: m[2] } : null;
}
/** Name rule (name-rule.ts): the lookups of one search, by span. */
interface NameLookups { spans: NameSpan[]; found: Map<string, SearchHit[]> }
/** Name rule (name-rule.ts): the places it reads as "page 1". */
const NAME_PAGE = 10;
/** Name-only lookups per search at most (one per part of the question; one-word parts are kept first). */
const MAX_NAME_LOOKUPS = 8;
/** Servers each name-only lookup returns. */
const NAME_LOOKUP_LIMIT = 10;
/** Servers the name rule puts first, at most. */
const NAMED_FIRST_MAX = 2;
/** Places a hit standing for a mass-produced listing family moves down. */
const MASS_LISTING_DEMOTION = 5;

const ACTION_CUES = [
  "send", "create", "generate", "get", "fetch", "list", "search", "update",
  "delete", "post", "call", "run", "convert", "translate", "summarize",
  "execute", "add", "remove", "start", "stop", "write", "read", "set", "make",
  "build", "find", "query", "lookup", "retrieve", "check", "sync", "upload",
  "download", "copy", "move", "analyze", "calculate", "compute",
  "turn", "track", "log", "count", "scan", "shorten", "open", "close",
  "lock", "play", "schedule", "book", "order", "buy", "sell", "compare",
  "ask", "tell", "predict", "monitor", "watch", "share", "invite", "approve",
];
const ACTION_CUE_SET = new Set(ACTION_CUES);

// ---------------------------------------------------------------------------
// Input normalization
// ---------------------------------------------------------------------------

function normalizeQuery(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").slice(0, 500);
}

function normalizeLimit(
  raw: number | undefined,
  defaultLimit: number,
  maxLimit: number,
): number {
  if (!Number.isFinite(raw) || raw === undefined) return defaultLimit;
  const parsed = Math.trunc(raw);
  if (parsed <= 0) return defaultLimit;
  return Math.min(parsed, maxLimit);
}

function normalizeOffset(raw: number | undefined): number {
  if (!Number.isFinite(raw) || raw === undefined) return 0;
  const parsed = Math.trunc(raw);
  return parsed >= 0 ? parsed : 0;
}


function normalizeToolLimit(raw: number | undefined, maximum: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return maximum;
  return Math.min(maximum, Math.max(0, Math.trunc(raw)));
}

/**
 * The response shape of one hit. "summary" drops the tool list (often the
 * bulk of a response) and keeps what an agent needs to choose a server: its
 * tool count and the access summary of the kinds of tools it has.
 */
function shapeHit<T extends SearchHit>(hit: T, view: SearchOptions["view"]): T {
  // semantic_text is the embedding input (name + description + tool text
  // again): internal, and ~1/3 of a hit's bytes. Never part of a result.
  const { semantic_text: _internal, _tool_only: _flag, ...visible } = hit as T & { _tool_only?: boolean };
  if (view !== "summary") return visible as T;
  const tools = Array.isArray(hit.capabilities?.tools) ? hit.capabilities!.tools!.length : 0;
  const { capabilities: _drop, ...rest } = visible;
  const description = typeof rest.description === "string" && rest.description.length > SUMMARY_MAX_DESC_CHARS
    ? `${rest.description.slice(0, SUMMARY_MAX_DESC_CHARS - 1)}…`
    : rest.description;
  return { ...rest, ...(description !== undefined ? { description } : {}), tool_count: tools + (hit.tools_hidden ?? 0) } as T;
}

const SUMMARY_MAX_DESC_CHARS = 400;

/** Filtered results list the tools the query is about first. */
function relevantFirst<T extends SearchHit>(hit: T, isRelevant: ((server: string, tool: { name?: unknown; description?: unknown }) => boolean) | null): T {
  const tools = hit.capabilities?.tools;
  if (!isRelevant || !Array.isArray(tools) || tools.length < 2) return hit;
  const about = tools.filter((t) => isRelevant(hit.mcp_name, t));
  if (about.length === 0 || about.length === tools.length) return hit;
  return { ...hit, capabilities: { ...hit.capabilities, tools: [...about, ...tools.filter((t) => !about.includes(t))] } };
}

/** Summary view: a tool hit is its name, its server and its labels. */
function slimToolHit({ name, server_mcp_name, server_display_name, cost, login }: ToolHit): ToolHit {
  return { name, server_mcp_name, server_display_name, ...(cost ? { cost } : {}), ...(login ? { login } : {}) };
}

function serverTool(server: SearchHit | undefined, name: string): { inputSchema?: unknown; compactSchema?: unknown; compact_schema?: unknown; decided?: unknown; checked_call?: unknown } | undefined {
  if (!server) return undefined;
  const tools = Array.isArray(server.capabilities?.tools) ? (server.capabilities!.tools as Array<{ name?: unknown; inputSchema?: unknown; compactSchema?: unknown; compact_schema?: unknown; decided?: unknown; checked_call?: unknown }>) : [];
  return tools.find((tool) => tool.name === name);
}

function serverToolSchema(server: SearchHit, name: string): unknown {
  return serverTool(server, name)?.inputSchema;
}

/** The server card's compact schema for a tool, for tool docs indexed without one. */
function serverToolCompact(server: SearchHit | undefined, name: string): string | undefined {
  if (!server) return undefined;
  const tool = serverTool(server, name);
  const value = tool?.compactSchema ?? tool?.compact_schema;
  return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Stable re-rank: after `perHost` results from one hostname, further results
 * from it move behind every other result (in their original order). Nothing
 * is dropped. Skipped when the query names the host ("zovo currency" wants
 * zovo's listings).
 */
export function diversifyByHost<T extends { base_url?: string; mcp_name?: string }>(hits: T[], query: string, perHost: number): T[] {
  if (!(perHost > 0) || hits.length <= perHost) return hits;
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  const seen = new Map<string, number>();
  const head: T[] = [];
  const tail: T[] = [];
  for (const hit of hits) {
    // Two publisher keys: the site (registrable domain / hosting account)
    // and the registry namespace ("io.github.someone" in
    // "registry/io.github.someone/x"). One spam family listed hundreds of
    // micro-servers under one namespace.
    const keys = [hostOf(hit.base_url), namespaceOf(hit.mcp_name)].filter((k): k is string => !!k);
    // Whole words only: "search" must not exempt "elasticsearch-stack.getvda.ai".
    const hostLabels = typeof hit.base_url === "string" ? (hit.base_url.toLowerCase().split("/")[2] ?? "").split(/[.\-:]/) : [];
    // Only the namespace's own words: "github" is in every "io.github.*".
    const nsLabels = (namespaceOf(hit.mcp_name) ?? "").replace(/^ns:/, "").split(/[.\-_]/).filter((w) => !GENERIC_NAMESPACE_WORDS.has(w));
    const named = words.some((w) => hostLabels.includes(w) || nsLabels.includes(w));
    if (keys.length === 0 || named) { head.push(hit); continue; }
    const over = keys.some((k) => (seen.get(k) ?? 0) >= perHost);
    for (const k of keys) seen.set(k, (seen.get(k) ?? 0) + 1);
    (over ? tail : head).push(hit);
  }
  return tail.length ? [...head, ...tail] : hits;
}

const GENERIC_NAMESPACE_WORDS = new Set(["io", "github", "gitlab", "com", "net", "org", "ai", "app", "dev", "co", "www", "mcp", "api"]);

/** "registry/io.github.someone/server" → "io.github.someone"; "acme/server" → "acme". */
export function namespaceOf(mcpName: unknown): string | null {
  if (typeof mcpName !== "string") return null;
  const parts = mcpName.toLowerCase().split("/").filter(Boolean);
  if (parts.length >= 3) return `ns:${parts[parts.length - 2]}`;
  if (parts.length === 2) return `ns:${parts[0]}`;
  return null;
}

/**
 * The site a URL belongs to, for "one publisher must not fill a page": the
 * registrable domain (a.getvda.ai and b.getvda.ai are one publisher), except
 * on shared hosting, where the label left of the platform is the owner
 * (worker.account.workers.dev → account.workers.dev; app.vercel.app).
 */
export function hostOf(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return null; }
  if (/^[\d.]+$/.test(host) || host.includes(":")) return host;
  const labels = host.split(".");
  const platform = SHARED_HOSTING.find((suffix) => host.endsWith(`.${suffix}`));
  if (platform) {
    const keep = platform.split(".").length + 1;
    return labels.slice(-keep).join(".");
  }
  // Two-letter country TLD with a generic second level: example.co.uk.
  const keep = labels.length >= 3 && labels.at(-1)!.length === 2 && /^(?:co|com|org|net|gov|ac|edu|ne|or|go)$/.test(labels.at(-2)!) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

const SHARED_HOSTING = [
  "workers.dev", "pages.dev", "vercel.app", "netlify.app", "onrender.com", "herokuapp.com", "fly.dev",
  "up.railway.app", "railway.app", "github.io", "deno.dev", "deno.net", "run.app", "a.run.app", "modal.run",
  "azurewebsites.net", "appspot.com", "replit.app", "repl.co", "glitch.me", "ngrok.app", "ngrok-free.app",
  "web.app", "firebaseapp.com", "hf.space", "lovable.app", "supabase.co", "amazonaws.com", "cloudfront.net",
  "smithery.ai", "vercel.sh", "render.com", "koyeb.app", "zeabur.app", "fastmcp.app", "trycloudflare.com",
].sort((a, b) => b.length - a.length);
