import fs from "node:fs";
import path from "node:path";
import { computeHardwarePlan, detectHardware, type HardwarePlan } from "./hardware.js";

// Auto-load .env from package root if present and not already loaded via --env-file
function ensureEnvLoaded() {
  if (process.env.TOOLHUB_EMBEDDING_PROVIDER) return;
  try {
    const envPath = path.resolve(process.cwd(), ".env");
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, "utf8");
      for (const line of content.split(/\r?\n/)) {
        const parsed = parseEnvLine(line);
        if (!parsed) continue;
        if (!(parsed.key in process.env)) {
          process.env[parsed.key] = parsed.val;
        }
      }
    }
  } catch {}
}
ensureEnvLoaded();

/**
 * Parse a single `.env` line into a key/val pair.
 * Handles: optional `export ` prefix, single/double-quoted values (with
 * trailing comments allowed after the closing quote), and trailing
 * ` # comment` on unquoted values. Returns null for blank/comment/invalid
 * lines. Unquoted `#` inside a value (e.g. URL fragments) is preserved —
 * only a `#` preceded by whitespace starts a comment.
 */
export function parseEnvLine(line: string): { key: string; val: string } | null {
  let trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (trimmed.startsWith("export ")) trimmed = trimmed.slice("export ".length).trimStart();
  const eqIdx = trimmed.indexOf("=");
  if (eqIdx <= 0) return null;
  const key = trimmed.slice(0, eqIdx).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null;
  let raw = trimmed.slice(eqIdx + 1).trim();
  if (!raw) return { key, val: "" };
  const quote = raw[0];
  if (quote === '"' || quote === "'") {
    let out = "";
    for (let i = 1; i < raw.length; i++) {
      const ch = raw[i];
      if (quote === '"' && ch === "\\" && i + 1 < raw.length) {
        const next = raw[i + 1];
        if (next === "n") out += "\n";
        else if (next === "r") out += "\r";
        else if (next === "t") out += "\t";
        else out += next;
        i++;
        continue;
      }
      if (ch === quote) {
        return { key, val: out };
      }
      out += ch;
    }
    // Unterminated quote — treat the rest as the value without the opener.
    return { key, val: out };
  }
  const commentIdx = raw.search(/[\t ]#.*$/);
  if (commentIdx !== -1) raw = raw.slice(0, commentIdx).trimEnd();
  return { key, val: raw };
}

export interface SearchEngineConfig {
  /** Host/interface the HTTP server binds to (127.0.0.1 by default). */
  host: string;

  /** Port the HTTP server listens on. */
  port: number;

  /** Bearer token required for admin endpoints (index, reindex, delete). */
  adminToken: string;

  /** Which search adapter backend to use. */
  searchBackend: "meilisearch" | "memory";

  /** MeiliSearch server URL (when searchBackend = "meilisearch"). */
  meiliUrl: string;

  /** MeiliSearch API key for search queries (read-only). */
  meiliSearchKey: string;

  /** MeiliSearch API key for admin/indexing operations (read-write). */
  meiliAdminKey: string;

  /** MeiliSearch index name for MCP server documents. */
  meiliIndexName: string;

  /** Whether the D7 tool index is enabled. */
  toolIndexEnabled: boolean;

  /** MeiliSearch index name for tool documents. */
  toolIndexName: string;

  /** Max number of search results returned per query. */
  maxResultsLimit: number;

  /** Default number of search results when limit is not specified. */
  defaultResultsLimit: number;

  /** Log level for the search engine. */
  logLevel: "debug" | "info" | "warn" | "error";

  /** Server top-K fetched for RRF merging (server index). */
  searchServerTopK: number;

  /** Tool top-K fetched for RRF merging (tool index). */
  searchToolTopK: number;

  /** Maximum number of tool hits returned in a search response. */
  maxToolHitsReturned: number;

  /** Results from one hostname ranked ahead of other hosts' results (0 = off). */
  maxResultsPerHost: number;

  /**
   * Time budget (ms) for a semantic (embedding + hybrid) search. When it runs
   * out, the caller gets a lexical answer instead and the semantic search
   * keeps running in the background to fill the result cache.
   */
  semanticBudgetMs: number;

  /**
   * How long the last request of a push (POST /admin/sync, `more: false`)
   * lets its caller wait (ms). Work that takes longer goes on after the
   * answer (HTTP 202, `unfinished: true`).
   */
  syncAnswerMs: number;

  /** RRF k constant. */
  rrfK: number;
  /** Multiplicative ranking bonus for verified publishers (0 = disabled). */
  verifiedBoost: number;
  /** Multiplicative ranking bonus weight for popularity (0 = disabled). */
  popularityBoost: number;
  /** Engagement count at which the popularity bonus is fully earned. */
  popularitySaturation: number;

  /** Weight of the direct server score in the RRF merge. */
  directServerWeight: number;

  /** Weight of the tool rollup score in the RRF merge. */
  toolRollupWeight: number;

  /** Whether the hybrid intent classifier is enabled. */
  intentEnabled: boolean;

  /** Intent fallback when the classifier is uncertain. */
  intentFallback: "server" | "tool";

  /** Minimum tool score (0..1) for a strong tool signal. */
  intentToolMinScore: number;

  /** Margin by which the top tool must beat the top server. */
  intentToolMargin: number;

  /** Number of strong tool hits from one server to trigger server intent. */
  intentMultiToolCount: number;

  /** Top-N tool results considered for the multi-tool aggregation. */
  intentMultiToolTopN: number;

  /** Minimum score for a tool hit to count in the aggregation. */
  intentMultiToolMinScore: number;

  /** Maximum number of tools embedded per server (tool index). */
  maxToolsEmbedded: number;

  /** Maximum tool description chars embedded per tool. */
  maxToolDescChars: number;

  /** Maximum compact schema chars embedded per tool. */
  maxToolSchemaChars: number;
  maxToolSemanticChars: number;
  maxDescriptionChars: number;
  maxSemanticChars: number;

  /** Detected host/container hardware and auto-tuned cache/concurrency budgets. */
  hardware: HardwarePlan;

  /** Opt-in Meilisearch vector binary quantization (default false; irreversible per embedder). */
  binaryQuantized: boolean;

  /** Enable automatic background index maintenance (compaction, task pruning, staging cleanup). */
  maintenanceEnabled: boolean;

  /** Interval between automatic maintenance runs in minutes (default 360 = 6h). */
  maintenanceIntervalMinutes: number;

  /** Minimum wasted storage ratio (0..1) before auto-compacting an index (default 0.30). */
  compactMinWasteRatio: number;

  /** Minimum reclaimable storage in MiB before auto-compacting an index (default 256). */
  compactMinWasteMb: number;

  /** Retention window for finished backend tasks in hours (default 24). */
  taskRetentionHours: number;

  /** Max age in hours before orphaned `*_stage_*` indexes are cleaned up (default 24). */
  staleStagingMaxAgeHours: number;

  /** Embedded SQLite catalog DB path (`:memory:` in memory mode, `./data/toolhub.db` otherwise). */
  stateDbPath: string;

  /** MCP-registry-compatible feed URLs crawled by Toolhub. */
  registryUrls: string[];

  /** Enable scheduled daily MCP Registry crawl inside Toolhub (default false). */
  registryCrawlEnabled: boolean;

  /** UTC hour (0-23) when the daily registry crawl runs (default 3). */
  registryCrawlHourUtc: number;

  /** Enable scheduled live health, tool-list & auth checks inside Toolhub (default false). */
  healthChecksEnabled: boolean;

  /** Minutes between scheduled check batches (default 5). */
  healthCheckIntervalMin: number;

  /** Max sites checked per scheduled batch (default 50). */
  healthCheckBatchSize: number;

  /** Allow safe anonymous per-tool calls during site checks (default true). */
  toolProbesEnabled: boolean;

  /** Enable public `.well-known` domain discovery (`GET /discover/:domain`, default true). */
  discoveryEnabled: boolean;

  /** Automatically seed positively discovered `.well-known` endpoints into the catalog (default false). */
  discoveryAutoSeed: boolean;

  /** Minutes between dirty-catalog → search-index flushes (default 5). */
  catalogSyncIntervalMin: number;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): SearchEngineConfig {
  const searchBackend = readString(env, "SEARCH_BACKEND", "meilisearch");
  if (searchBackend !== "meilisearch" && searchBackend !== "memory") {
    throw new Error(`Invalid SEARCH_BACKEND: "${searchBackend}". Must be "meilisearch" or "memory".`);
  }
  const hardware = computeHardwarePlan(detectHardware(env), env);

  return {
    host: readString(env, "HOST", "127.0.0.1"),
    port: readInt(env, "PORT", 7600),
    adminToken: readString(env, "SEARCH_ADMIN_TOKEN", ""),
    searchBackend,
    meiliUrl: readString(env, "MEILI_URL", "http://localhost:7700"),
    meiliSearchKey: readString(env, "MEILI_SEARCH_KEY", ""),
    meiliAdminKey: readString(env, "MEILI_ADMIN_KEY", ""),
    meiliIndexName: readString(env, "MEILI_INDEX_NAME", "mcp_servers"),
    toolIndexEnabled: readBool(env, "TOOLHUB_TOOL_INDEX_ENABLED", true),
    toolIndexName: readString(env, "TOOLHUB_TOOL_INDEX_NAME",
      readString(env, "MEILI_INDEX_NAME", "mcp_servers") === "mcp_servers" ? "mcp_tools" : `${readString(env, "MEILI_INDEX_NAME", "mcp_servers")}_tools`),
    maxResultsLimit: readInt(env, "SEARCH_MAX_LIMIT", 100),
    defaultResultsLimit: readInt(env, "SEARCH_DEFAULT_LIMIT", 20),
    logLevel: readLogLevel(env, "LOG_LEVEL", "info"),
    searchServerTopK: readInt(env, "TOOLHUB_SEARCH_SERVER_TOP_K", 20),
    searchToolTopK: readInt(env, "TOOLHUB_SEARCH_TOOL_TOP_K", 50),
    maxToolHitsReturned: readInt(env, "TOOLHUB_MAX_TOOL_HITS_RETURNED", 10),
    maxResultsPerHost: env.TOOLHUB_MAX_RESULTS_PER_HOST?.trim() === "0" ? 0 : readInt(env, "TOOLHUB_MAX_RESULTS_PER_HOST", 2),
    // Leaves room for the lexical fallback inside a caller's own timeout
    // (the hosted site gives search 5–8 s).
    semanticBudgetMs: readInt(env, "TOOLHUB_SEMANTIC_BUDGET_MS", 2000),
    // Below the 180 s the hosted site waits.
    syncAnswerMs: readInt(env, "TOOLHUB_SYNC_ANSWER_MS", 150_000),
    rrfK: readInt(env, "TOOLHUB_RRF_K", 30),
    // Kept small on purpose: RRF scores are nearly flat across ranks, so a
    // large multiplier would let a weakly-matching verified hit climb ~20
    // ranks. ~0.10 flips near-ties (the copycat case) without beating a
    // clearly better text match more than a few ranks away.
    verifiedBoost: readFloat(env, "TOOLHUB_VERIFIED_BOOST", 0.1),
    popularityBoost: readFloat(env, "TOOLHUB_POPULARITY_BOOST", 0.08),
    popularitySaturation: readInt(env, "TOOLHUB_POPULARITY_SATURATION", 1000),
    directServerWeight: readFloat(env, "TOOLHUB_DIRECT_SERVER_WEIGHT", 0.55),
    toolRollupWeight: readFloat(env, "TOOLHUB_TOOL_ROLLUP_WEIGHT", 0.45),
    intentEnabled: readBool(env, "TOOLHUB_INTENT_ENABLED", true),
    intentFallback: readString(env, "TOOLHUB_INTENT_FALLBACK", "server") === "tool" ? "tool" : "server",
    intentToolMinScore: readFloat(env, "TOOLHUB_INTENT_TOOL_MIN_SCORE", 0.35),
    intentToolMargin: readFloat(env, "TOOLHUB_INTENT_TOOL_MARGIN", 0.05),
    intentMultiToolCount: readInt(env, "TOOLHUB_INTENT_MULTI_TOOL_COUNT", 3),
    intentMultiToolTopN: readInt(env, "TOOLHUB_INTENT_MULTI_TOOL_TOP_N", 10),
    intentMultiToolMinScore: readFloat(env, "TOOLHUB_INTENT_MULTI_TOOL_MIN_SCORE", 0.3),
    maxToolsEmbedded: readInt(env, "TOOLHUB_MAX_TOOLS_EMBEDDED", 64),
    maxToolDescChars: readInt(env, "TOOLHUB_MAX_TOOL_DESC_CHARS", 1200),
    maxToolSchemaChars: readInt(env, "TOOLHUB_MAX_TOOL_SCHEMA_CHARS", 1200),
    maxToolSemanticChars: readInt(env, "TOOLHUB_MAX_TOOL_SEMANTIC_CHARS", 8000),
    maxDescriptionChars: readInt(env, "TOOLHUB_MAX_DESCRIPTION_CHARS", 4096),
    maxSemanticChars: readInt(env, "TOOLHUB_MAX_SEMANTIC_CHARS", 16000),
    hardware,
    binaryQuantized: (env.TOOLHUB_BINARY_QUANTIZED ?? "").trim().toLowerCase() === "on" || (env.TOOLHUB_BINARY_QUANTIZED ?? "").trim().toLowerCase() === "true",
    maintenanceEnabled: readBool(env, "TOOLHUB_MAINTENANCE_ENABLED", searchBackend === "meilisearch"),
    maintenanceIntervalMinutes: readInt(env, "TOOLHUB_MAINTENANCE_INTERVAL_MINUTES", 360),
    compactMinWasteRatio: Math.min(0.95, Math.max(0.05, readFloat(env, "TOOLHUB_COMPACT_MIN_WASTE_RATIO", 0.30))),
    compactMinWasteMb: readInt(env, "TOOLHUB_COMPACT_MIN_WASTE_MB", 256),
    taskRetentionHours: readInt(env, "TOOLHUB_TASK_RETENTION_HOURS", 24),
    staleStagingMaxAgeHours: readInt(env, "TOOLHUB_STAGING_MAX_AGE_HOURS", 24),
    stateDbPath: readString(
      env,
      "TOOLHUB_STATE_DB",
      searchBackend === "memory" ? ":memory:" : "./data/toolhub.db",
    ),
    registryUrls: readString(
      env,
      "TOOLHUB_REGISTRY_URLS",
      readString(env, "TOOLHUB_REGISTRY_URL", "https://registry.modelcontextprotocol.io"),
    )
      .split(",")
      .map((u) => u.trim().replace(/\/+$/, ""))
      .filter(Boolean),
    registryCrawlEnabled: readBool(env, "TOOLHUB_REGISTRY_CRAWL", false),
    registryCrawlHourUtc: Math.min(23, Math.max(0, readZeroOrPosInt(env, "TOOLHUB_REGISTRY_CRAWL_HOUR_UTC", 3))),
    healthChecksEnabled: readBool(env, "TOOLHUB_HEALTH_CHECKS", false),
    healthCheckIntervalMin: readInt(env, "TOOLHUB_HEALTH_CHECK_INTERVAL_MIN", 5),
    healthCheckBatchSize: readInt(env, "TOOLHUB_HEALTH_CHECK_BATCH_SIZE", 50),
    toolProbesEnabled: readBool(env, "TOOLHUB_TOOL_PROBES", true),
    discoveryEnabled: readBool(env, "TOOLHUB_DISCOVERY_ENABLED", true),
    discoveryAutoSeed: readBool(env, "TOOLHUB_DISCOVERY_AUTO_SEED", false),
    catalogSyncIntervalMin: readInt(env, "TOOLHUB_CATALOG_SYNC_INTERVAL_MIN", 5),
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function readString(
  env: Record<string, string | undefined>,
  key: string,
  fallback: string,
): string {
  const value = env[key];
  if (typeof value === "string" && value.trim() !== "") {
    return value.trim();
  }
  return fallback;
}

function readInt(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
): number {
  const raw = env[key];
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.trunc(parsed);
}

function readZeroOrPosInt(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.trunc(parsed);
}

function readFloat(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
): number {
  const raw = env[key];
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return parsed;
}

function readBool(
  env: Record<string, string | undefined>,
  key: string,
  fallback: boolean,
): boolean {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const v = raw.trim().toLowerCase();
  return v !== "false" && v !== "0";
}

function readLogLevel(
  env: Record<string, string | undefined>,
  key: string,
  fallback: "debug" | "info" | "warn" | "error",
): "debug" | "info" | "warn" | "error" {
  const raw = readString(env, key, fallback).toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") {
    return raw;
  }
  return fallback;
}
