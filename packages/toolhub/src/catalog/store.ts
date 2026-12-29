// ---------------------------------------------------------------------------
// toolhub — Embedded SQLite catalog state store (node:sqlite)
// ---------------------------------------------------------------------------
// Stores everything Toolhub needs to be a self-contained open-source search
// engine without Postgres or object storage:
//   - sites (known endpoints, crawled capabilities, health, auth, portal overrides)
//   - retired_sites (addresses deleted after 180d unusable so crawls don't re-add them)
//   - tool_checks (per-tool safe probe outcomes & fingerprints)
//   - registry_crawls (history of full/incremental MCP Registry reads)
//   - domain_discoveries (positive .well-known discoveries & resolve counts)
//   - name_forwards (claimed/renamed sites so crawls never recreate the old slug)
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { UrlVariable } from "../adapters/types.js";
import type { DomainDiscovery } from "../discovery/discover.js";
import { addressKey, LEAVE_SEARCH_AFTER_MS } from "../crawl/lifecycle.js";
import {
  classifyObservedCost,
  classifyObservedLogin,
  classifyObservedServerAuth,
  flagsFor,
  isObservedWall,
  type ObservedCost,
  type ObservedLogin,
  type UsageEvidence,
  type ValidEvent,
} from "../usage.js";
import type { CatalogOverviewStats, SiteToolStats } from "./tool-stats.js";

export type SiteSource = "registry" | "manual" | "discovery" | "external";
export type SiteStatus = "active" | "inactive" | "draft";

export interface CatalogSite {
  name: string;
  displayName: string;
  description: string | null;
  baseUrl: string;
  homepageUrl: string | null;
  docsUrl: string | null;
  provider: string;
  tags: string[];
  status: SiteStatus;
  inactiveReason: string | null;
  source: SiteSource;
  /** True for manual/claimed portal sites: never auto-deleted after 180d unusable. */
  managed: boolean;
  verified: boolean;
  popularity: number;
  authLevel: string | null;
  authDetectedLevel: string | null;
  authDetectedMethods: string | null;
  authCheckedAt: string | null;
  oauthClients: string | null;
  oauthClientsCheckedAt: string | null;
  urlVariables: UrlVariable[] | null;
  healthStatus: string;
  lastHealthCheckAt: string | null;
  lastOkCheckAt: string | null;
  nextCheckAt: string | null;
  unusableSince: string | null;
  unusableReason: string | null;
  protocolVersion: string | null;
  capabilities: Record<string, unknown> | null;
  capabilitiesFetchedAt: string | null;
  /** When tools/list last answered (even if the list did not change). */
  lastToolsCheckAt: string | null;
  toolsFingerprint: string | null;
  resourcesCount: number | null;
  promptsCount: number | null;
  toolsCrawlStatus: string | null;
  toolsCrawlError: string | null;
  registryFingerprint: string | null;
  createdAt: string;
  updatedAt: string;
  indexedAt: string | null;
}

export interface UpsertSiteInput {
  name: string;
  displayName: string;
  description?: string | null;
  baseUrl: string;
  homepageUrl?: string | null;
  docsUrl?: string | null;
  provider?: string;
  tags?: string[];
  status?: SiteStatus;
  inactiveReason?: string | null;
  source?: SiteSource;
  managed?: boolean;
  verified?: boolean;
  popularity?: number;
  authLevel?: string | null;
  urlVariables?: UrlVariable[] | null;
  protocolVersion?: string | null;
  capabilities?: Record<string, unknown> | null;
  registryFingerprint?: string | null;
}

export interface PatchSiteInput {
  displayName?: string;
  description?: string | null;
  baseUrl?: string;
  homepageUrl?: string | null;
  docsUrl?: string | null;
  provider?: string;
  tags?: string[];
  status?: SiteStatus;
  inactiveReason?: string | null;
  managed?: boolean;
  verified?: boolean;
  popularity?: number;
  authLevel?: string | null;
  authDetectedLevel?: string | null;
  authDetectedMethods?: string | null;
  authCheckedAt?: string | null;
  oauthClients?: string | null;
  oauthClientsCheckedAt?: string | null;
  urlVariables?: UrlVariable[] | null;
  healthStatus?: string;
  lastHealthCheckAt?: string | null;
  lastOkCheckAt?: string | null;
  nextCheckAt?: string | null;
  unusableSince?: string | null;
  unusableReason?: string | null;
  protocolVersion?: string | null;
  capabilities?: Record<string, unknown> | null;
  capabilitiesFetchedAt?: string | null;
  lastToolsCheckAt?: string | null;
  toolsFingerprint?: string | null;
  resourcesCount?: number | null;
  promptsCount?: number | null;
  toolsCrawlStatus?: string | null;
  toolsCrawlError?: string | null;
  registryFingerprint?: string | null;
  /** Set true when updatedAt should advance (triggers search index sync). Default true. */
  touchUpdatedAt?: boolean;
}

export interface ToolCheckRecord {
  siteName: string;
  toolName: string;
  fingerprint: string;
  probeOutcome: string | null;
  probedAt: string | null;
}

export interface RetiredSiteRecord {
  address: string;
  name: string;
  registryFingerprint: string | null;
  reason: string;
  unusableSince: string | null;
  retiredAt: string;
}

export interface RegistryCrawlRecord {
  id: number;
  registryUrl: string;
  mode: "full" | "changes";
  since: string | null;
  startedAt: string;
  finishedAt: string | null;
  status: "running" | "success" | "failed";
  stats: Record<string, unknown> | null;
  error: string | null;
}

export interface StoredDomainRecord {
  domain: string;
  result: DomainDiscovery;
  sources: string;
  endpointCount: number;
  firstSeenAt: string;
  lastProbedAt: string;
  resolveCount: number;
}

export interface CatalogStats {
  totalSites: number;
  activeSites: number;
  searchableSites: number;
  unhealthySites: number;
  emptySites: number;
  needsAddressSites: number;
  retiredSites: number;
  discoveredDomains: number;
  dueChecks: number;
  dirtySites: number;
  bySource: Record<string, number>;
}

export interface CatalogProbeReport {
  totalServers: number;
  uniqueHosts: number;
  auth: {
    open: number;
    required: number;
    partial: number;
    unknown: number;
  };
  probes: {
    totalChecked: number;
    skippedUnsafe: number;
    actuallyCalled: number;
    ok: number;
    invalidArguments: number;
    authRequired: number;
    serverError: number;
    paymentRequired: number;
    unreachable: number;
  };
  topHosts: Array<{
    rank: number;
    host: string;
    listings: number;
  }>;
  top10Total: number;
  otherHostsCount: number;
  otherHostsAvg: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sites (
  name TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  description TEXT,
  base_url TEXT NOT NULL,
  homepage_url TEXT,
  docs_url TEXT,
  provider TEXT NOT NULL DEFAULT 'community',
  tags_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  inactive_reason TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  managed INTEGER NOT NULL DEFAULT 0,
  verified INTEGER NOT NULL DEFAULT 0,
  popularity INTEGER NOT NULL DEFAULT 0,
  auth_level TEXT,
  auth_detected_level TEXT,
  auth_detected_methods TEXT,
  auth_checked_at TEXT,
  oauth_clients TEXT,
  oauth_clients_checked_at TEXT,
  url_variables_json TEXT,
  health_status TEXT NOT NULL DEFAULT 'unknown',
  last_health_check_at TEXT,
  last_ok_check_at TEXT,
  next_check_at TEXT,
  unusable_since TEXT,
  unusable_reason TEXT,
  protocol_version TEXT,
  capabilities_json TEXT,
  capabilities_fetched_at TEXT,
  last_tools_check_at TEXT,
  tools_fingerprint TEXT,
  resources_count INTEGER,
  prompts_count INTEGER,
  tools_crawl_status TEXT,
  tools_crawl_error TEXT,
  registry_fingerprint TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  indexed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sites_status ON sites(status);
CREATE INDEX IF NOT EXISTS idx_sites_next_check ON sites(next_check_at);
CREATE INDEX IF NOT EXISTS idx_sites_source ON sites(source);
CREATE INDEX IF NOT EXISTS idx_sites_base_url ON sites(base_url);
CREATE INDEX IF NOT EXISTS idx_sites_base_url_lower ON sites(lower(base_url));

CREATE TABLE IF NOT EXISTS retired_sites (
  address TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  registry_fingerprint TEXT,
  reason TEXT NOT NULL,
  unusable_since TEXT,
  retired_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_checks (
  site_name TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  probe_outcome TEXT,
  probed_at TEXT,
  PRIMARY KEY (site_name, tool_name),
  FOREIGN KEY (site_name) REFERENCES sites(name) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS registry_crawls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  registry_url TEXT NOT NULL,
  mode TEXT NOT NULL,
  since TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  stats_json TEXT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS domain_discoveries (
  domain TEXT PRIMARY KEY,
  result_json TEXT NOT NULL,
  sources TEXT NOT NULL DEFAULT '',
  endpoint_count INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  last_probed_at TEXT NOT NULL,
  resolve_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS name_forwards (
  old_name TEXT PRIMARY KEY,
  new_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_usage_daily (
  day TEXT NOT NULL,
  install_hash TEXT NOT NULL,
  mcp_name TEXT NOT NULL,
  tool TEXT NOT NULL,
  query TEXT NOT NULL,
  best_rank INTEGER,
  ok INTEGER NOT NULL DEFAULT 0,
  empty INTEGER NOT NULL DEFAULT 0,
  agent_error INTEGER NOT NULL DEFAULT 0,
  auth_wall INTEGER NOT NULL DEFAULT 0,
  payment_wall INTEGER NOT NULL DEFAULT 0,
  unreachable INTEGER NOT NULL DEFAULT 0,
  server_error INTEGER NOT NULL DEFAULT 0,
  anon_ok INTEGER NOT NULL DEFAULT 0,
  anon_pay INTEGER NOT NULL DEFAULT 0,
  cred_pay INTEGER NOT NULL DEFAULT 0,
  auth_oauth INTEGER NOT NULL DEFAULT 0,
  auth_api_key INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, install_hash, mcp_name, tool, query)
);

CREATE INDEX IF NOT EXISTS idx_tool_usage_daily_mcp_day ON tool_usage_daily(mcp_name, day);

CREATE TABLE IF NOT EXISTS tool_stats_by_site (
  site_name TEXT PRIMARY KEY,
  tools_total INTEGER NOT NULL DEFAULT 0,
  hint_read_only INTEGER NOT NULL DEFAULT 0,
  hint_write INTEGER NOT NULL DEFAULT 0,
  hint_destructive INTEGER NOT NULL DEFAULT 0,
  hint_idempotent INTEGER NOT NULL DEFAULT 0,
  hint_open_world INTEGER NOT NULL DEFAULT 0,
  hint_unannotated INTEGER NOT NULL DEFAULT 0,
  cost_free INTEGER NOT NULL DEFAULT 0,
  cost_partly_paid INTEGER NOT NULL DEFAULT 0,
  cost_paid INTEGER NOT NULL DEFAULT 0,
  cost_unknown INTEGER NOT NULL DEFAULT 0,
  cost_src_desc INTEGER NOT NULL DEFAULT 0,
  cost_src_model INTEGER NOT NULL DEFAULT 0,
  cost_src_checked INTEGER NOT NULL DEFAULT 0,
  login_none INTEGER NOT NULL DEFAULT 0,
  login_oauth INTEGER NOT NULL DEFAULT 0,
  login_api_key INTEGER NOT NULL DEFAULT 0,
  login_required INTEGER NOT NULL DEFAULT 0,
  login_unknown INTEGER NOT NULL DEFAULT 0,
  login_src_desc INTEGER NOT NULL DEFAULT 0,
  login_src_schema INTEGER NOT NULL DEFAULT 0,
  login_src_probe INTEGER NOT NULL DEFAULT 0,
  login_src_model INTEGER NOT NULL DEFAULT 0,
  login_src_checked INTEGER NOT NULL DEFAULT 0,
  unlabeled_any INTEGER NOT NULL DEFAULT 0,
  unlabeled_both INTEGER NOT NULL DEFAULT 0,
  open_for_model INTEGER NOT NULL DEFAULT 0,
  decided_by_model INTEGER NOT NULL DEFAULT 0,
  unreadable_for_model INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
`;

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToSite(row: Record<string, unknown>): CatalogSite {
  return {
    name: String(row.name),
    displayName: String(row.display_name),
    description: typeof row.description === "string" ? row.description : null,
    baseUrl: String(row.base_url),
    homepageUrl: typeof row.homepage_url === "string" ? row.homepage_url : null,
    docsUrl: typeof row.docs_url === "string" ? row.docs_url : null,
    provider: String(row.provider ?? "community"),
    tags: parseJson<string[]>(row.tags_json, []),
    status: (row.status as SiteStatus) || "active",
    inactiveReason: typeof row.inactive_reason === "string" ? row.inactive_reason : null,
    source: (row.source as SiteSource) || "manual",
    managed: Number(row.managed) === 1,
    verified: Number(row.verified) === 1,
    popularity: Number(row.popularity) || 0,
    authLevel: typeof row.auth_level === "string" ? row.auth_level : null,
    authDetectedLevel: typeof row.auth_detected_level === "string" ? row.auth_detected_level : null,
    authDetectedMethods:
      typeof row.auth_detected_methods === "string" ? row.auth_detected_methods : null,
    authCheckedAt: typeof row.auth_checked_at === "string" ? row.auth_checked_at : null,
    oauthClients: typeof row.oauth_clients === "string" ? row.oauth_clients : null,
    oauthClientsCheckedAt:
      typeof row.oauth_clients_checked_at === "string" ? row.oauth_clients_checked_at : null,
    urlVariables: parseJson<UrlVariable[] | null>(row.url_variables_json, null),
    healthStatus: String(row.health_status ?? "unknown"),
    lastHealthCheckAt: typeof row.last_health_check_at === "string" ? row.last_health_check_at : null,
    lastOkCheckAt: typeof row.last_ok_check_at === "string" ? row.last_ok_check_at : null,
    nextCheckAt: typeof row.next_check_at === "string" ? row.next_check_at : null,
    unusableSince: typeof row.unusable_since === "string" ? row.unusable_since : null,
    unusableReason: typeof row.unusable_reason === "string" ? row.unusable_reason : null,
    protocolVersion: typeof row.protocol_version === "string" ? row.protocol_version : null,
    capabilities: parseJson<Record<string, unknown> | null>(row.capabilities_json, null),
    capabilitiesFetchedAt:
      typeof row.capabilities_fetched_at === "string" ? row.capabilities_fetched_at : null,
    lastToolsCheckAt:
      typeof row.last_tools_check_at === "string" ? row.last_tools_check_at : null,
    toolsFingerprint: typeof row.tools_fingerprint === "string" ? row.tools_fingerprint : null,
    resourcesCount: typeof row.resources_count === "number" ? row.resources_count : null,
    promptsCount: typeof row.prompts_count === "number" ? row.prompts_count : null,
    toolsCrawlStatus: typeof row.tools_crawl_status === "string" ? row.tools_crawl_status : null,
    toolsCrawlError: typeof row.tools_crawl_error === "string" ? row.tools_crawl_error : null,
    registryFingerprint:
      typeof row.registry_fingerprint === "string" ? row.registry_fingerprint : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    indexedAt: typeof row.indexed_at === "string" ? row.indexed_at : null,
  };
}

export class CatalogStore {
  private readonly db: DatabaseSync;
  private closed = false;
  private statsCache: { value: CatalogOverviewStats; expiresAt: number } | null = null;
  public readonly dbPath: string;

  constructor(dbPath: string = ":memory:") {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      const dir = path.dirname(path.resolve(dbPath));
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
    }
    this.db.exec(SCHEMA_SQL);
    this.ensureColumns();
  }

  /** Add columns introduced after a database file was first created. */
  private ensureColumns(): void {
    const cols = new Set(
      (this.db.prepare("PRAGMA table_info(sites)").all() as { name: string }[]).map((r) => r.name),
    );
    if (!cols.has("last_tools_check_at")) {
      this.db.exec("ALTER TABLE sites ADD COLUMN last_tools_check_at TEXT");
    }
    const usageCols = new Set(
      (this.db.prepare("PRAGMA table_info(tool_usage_daily)").all() as Array<{ name: string }>).map((r) => r.name),
    );
    for (const col of ["anon_ok", "anon_pay", "cred_pay", "auth_oauth", "auth_api_key"]) {
      if (!usageCols.has(col)) {
        this.db.exec(`ALTER TABLE tool_usage_daily ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // ── Sites ────────────────────────────────────────────────────────────────

  getSite(name: string): CatalogSite | null {
    const row = this.db.prepare("SELECT * FROM sites WHERE name = ?").get(name) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToSite(row) : null;
  }

  listSites(opts: {
    source?: string;
    status?: string;
    healthStatus?: string;
    q?: string;
    limit?: number;
    offset?: number;
  } = {}): { sites: CatalogSite[]; total: number } {
    const clauses: string[] = [];
    const params: (string | number | null)[] = [];
    if (opts.source) {
      clauses.push("source = ?");
      params.push(opts.source);
    }
    if (opts.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts.healthStatus) {
      clauses.push("health_status = ?");
      params.push(opts.healthStatus);
    }
    if (opts.q) {
      clauses.push("(name LIKE ? OR display_name LIKE ? OR base_url LIKE ?)");
      const like = `%${opts.q}%`;
      params.push(like, like, like);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM sites ${where}`)
      .get(...params) as { cnt: number };
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
    const offset = Math.max(opts.offset ?? 0, 0);
    const rows = this.db
      .prepare(`SELECT * FROM sites ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Record<string, unknown>[];
    return { sites: rows.map(rowToSite), total: Number(totalRow.cnt) };
  }

  getAllSites(): CatalogSite[] {
    const rows = this.db.prepare("SELECT * FROM sites").all() as Record<string, unknown>[];
    return rows.map(rowToSite);
  }

  getDirtySites(limit = 500): CatalogSite[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM sites WHERE indexed_at IS NULL OR updated_at > indexed_at ORDER BY updated_at ASC LIMIT ?",
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map(rowToSite);
  }

  markIndexed(names: string[], indexedAt: string = new Date().toISOString()): void {
    if (names.length === 0) return;
    const stmt = this.db.prepare("UPDATE sites SET indexed_at = ? WHERE name = ?");
    this.db.exec("BEGIN");
    try {
      for (const name of names) {
        stmt.run(indexedAt, name);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  upsertSite(input: UpsertSiteInput, nowIso: string = new Date().toISOString()): CatalogSite {
    const existing = this.getSite(input.name);
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO sites (
            name, display_name, description, base_url, homepage_url, docs_url,
            provider, tags_json, status, inactive_reason, source, managed,
            verified, popularity, auth_level, url_variables_json,
            protocol_version, capabilities_json, capabilities_fetched_at,
            registry_fingerprint, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.name,
          input.displayName,
          input.description ?? null,
          input.baseUrl,
          input.homepageUrl ?? null,
          input.docsUrl ?? null,
          input.provider ?? "community",
          JSON.stringify(input.tags ?? []),
          input.status ?? "active",
          input.inactiveReason ?? null,
          input.source ?? "manual",
          input.managed ? 1 : 0,
          input.verified ? 1 : 0,
          input.popularity ?? 0,
          input.authLevel ?? null,
          input.urlVariables ? JSON.stringify(input.urlVariables) : null,
          input.protocolVersion ?? null,
          input.capabilities ? JSON.stringify(input.capabilities) : null,
          input.capabilities ? nowIso : null,
          input.registryFingerprint ?? null,
          nowIso,
          nowIso,
        );
      return this.getSite(input.name)!;
    }

    // Detect real change so unchanged re-reads never bump updated_at or re-embed.
    const nextDisplayName = input.displayName;
    const nextDescription = input.description !== undefined ? input.description : existing.description;
    const nextBaseUrl = input.baseUrl;
    const nextHomepageUrl = input.homepageUrl !== undefined ? input.homepageUrl : existing.homepageUrl;
    const nextDocsUrl = input.docsUrl !== undefined ? input.docsUrl : existing.docsUrl;
    const nextProvider = input.provider ?? existing.provider;
    const nextTags = input.tags !== undefined ? input.tags : existing.tags;
    const nextStatus = input.status ?? existing.status;
    const nextInactiveReason =
      input.inactiveReason !== undefined ? input.inactiveReason : existing.inactiveReason;
    const nextManaged = input.managed !== undefined ? input.managed : existing.managed;
    const nextVerified = input.verified !== undefined ? input.verified : existing.verified;
    const nextPopularity = input.popularity !== undefined ? input.popularity : existing.popularity;
    const nextAuthLevel = input.authLevel !== undefined ? input.authLevel : existing.authLevel;
    const nextUrlVars =
      input.urlVariables !== undefined ? input.urlVariables : existing.urlVariables;
    const nextProtocol =
      input.protocolVersion !== undefined ? input.protocolVersion : existing.protocolVersion;
    const nextCaps = input.capabilities !== undefined ? input.capabilities : existing.capabilities;
    const nextRegFp =
      input.registryFingerprint !== undefined
        ? input.registryFingerprint
        : existing.registryFingerprint;

    const changed =
      nextDisplayName !== existing.displayName ||
      nextDescription !== existing.description ||
      nextBaseUrl !== existing.baseUrl ||
      nextHomepageUrl !== existing.homepageUrl ||
      nextDocsUrl !== existing.docsUrl ||
      nextProvider !== existing.provider ||
      JSON.stringify(nextTags) !== JSON.stringify(existing.tags) ||
      nextStatus !== existing.status ||
      nextInactiveReason !== existing.inactiveReason ||
      nextManaged !== existing.managed ||
      nextVerified !== existing.verified ||
      nextPopularity !== existing.popularity ||
      nextAuthLevel !== existing.authLevel ||
      JSON.stringify(nextUrlVars) !== JSON.stringify(existing.urlVariables) ||
      nextProtocol !== existing.protocolVersion ||
      JSON.stringify(nextCaps) !== JSON.stringify(existing.capabilities) ||
      nextRegFp !== existing.registryFingerprint;

    if (!changed) return existing;

    this.db
      .prepare(
        `UPDATE sites SET
          display_name = ?, description = ?, base_url = ?, homepage_url = ?, docs_url = ?,
          provider = ?, tags_json = ?, status = ?, inactive_reason = ?, managed = ?,
          verified = ?, popularity = ?, auth_level = ?, url_variables_json = ?,
          protocol_version = ?, capabilities_json = ?,
          capabilities_fetched_at = CASE WHEN ? != COALESCE(capabilities_json, '') THEN ? ELSE capabilities_fetched_at END,
          registry_fingerprint = ?, updated_at = ?
        WHERE name = ?`,
      )
      .run(
        nextDisplayName,
        nextDescription,
        nextBaseUrl,
        nextHomepageUrl,
        nextDocsUrl,
        nextProvider,
        JSON.stringify(nextTags),
        nextStatus,
        nextInactiveReason,
        nextManaged ? 1 : 0,
        nextVerified ? 1 : 0,
        nextPopularity,
        nextAuthLevel,
        nextUrlVars ? JSON.stringify(nextUrlVars) : null,
        nextProtocol,
        nextCaps ? JSON.stringify(nextCaps) : null,
        nextCaps ? JSON.stringify(nextCaps) : "",
        nowIso,
        nextRegFp,
        nowIso,
        input.name,
      );
    return this.getSite(input.name)!;
  }

  patchSite(
    name: string,
    patch: PatchSiteInput,
    nowIso: string = new Date().toISOString(),
  ): CatalogSite | null {
    const existing = this.getSite(name);
    if (!existing) return null;

    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    const add = (col: string, val: string | number | null) => {
      sets.push(`${col} = ?`);
      values.push(val);
    };

    if (patch.displayName !== undefined) add("display_name", patch.displayName);
    if (patch.description !== undefined) add("description", patch.description);
    if (patch.baseUrl !== undefined) add("base_url", patch.baseUrl);
    if (patch.homepageUrl !== undefined) add("homepage_url", patch.homepageUrl);
    if (patch.docsUrl !== undefined) add("docs_url", patch.docsUrl);
    if (patch.provider !== undefined) add("provider", patch.provider);
    if (patch.tags !== undefined) add("tags_json", JSON.stringify(patch.tags));
    if (patch.status !== undefined) add("status", patch.status);
    if (patch.inactiveReason !== undefined) add("inactive_reason", patch.inactiveReason);
    if (patch.managed !== undefined) add("managed", patch.managed ? 1 : 0);
    if (patch.verified !== undefined) add("verified", patch.verified ? 1 : 0);
    if (patch.popularity !== undefined) add("popularity", patch.popularity);
    if (patch.authLevel !== undefined) add("auth_level", patch.authLevel);
    if (patch.authDetectedLevel !== undefined) add("auth_detected_level", patch.authDetectedLevel);
    if (patch.authDetectedMethods !== undefined) {
      add("auth_detected_methods", patch.authDetectedMethods);
    }
    if (patch.authCheckedAt !== undefined) add("auth_checked_at", patch.authCheckedAt);
    if (patch.oauthClients !== undefined) add("oauth_clients", patch.oauthClients);
    if (patch.oauthClientsCheckedAt !== undefined) {
      add("oauth_clients_checked_at", patch.oauthClientsCheckedAt);
    }
    if (patch.urlVariables !== undefined) {
      add("url_variables_json", patch.urlVariables ? JSON.stringify(patch.urlVariables) : null);
    }
    if (patch.healthStatus !== undefined) add("health_status", patch.healthStatus);
    if (patch.lastHealthCheckAt !== undefined) add("last_health_check_at", patch.lastHealthCheckAt);
    if (patch.lastOkCheckAt !== undefined) add("last_ok_check_at", patch.lastOkCheckAt);
    if (patch.nextCheckAt !== undefined) add("next_check_at", patch.nextCheckAt);
    if (patch.unusableSince !== undefined) add("unusable_since", patch.unusableSince);
    if (patch.unusableReason !== undefined) add("unusable_reason", patch.unusableReason);
    if (patch.protocolVersion !== undefined) add("protocol_version", patch.protocolVersion);
    if (patch.capabilities !== undefined) {
      add("capabilities_json", patch.capabilities ? JSON.stringify(patch.capabilities) : null);
    }
    if (patch.capabilitiesFetchedAt !== undefined) {
      add("capabilities_fetched_at", patch.capabilitiesFetchedAt);
    }
    if (patch.lastToolsCheckAt !== undefined) add("last_tools_check_at", patch.lastToolsCheckAt);
    if (patch.toolsFingerprint !== undefined) add("tools_fingerprint", patch.toolsFingerprint);
    if (patch.resourcesCount !== undefined) add("resources_count", patch.resourcesCount);
    if (patch.promptsCount !== undefined) add("prompts_count", patch.promptsCount);
    if (patch.toolsCrawlStatus !== undefined) add("tools_crawl_status", patch.toolsCrawlStatus);
    if (patch.toolsCrawlError !== undefined) add("tools_crawl_error", patch.toolsCrawlError);
    if (patch.registryFingerprint !== undefined) {
      add("registry_fingerprint", patch.registryFingerprint);
    }
    if (sets.length === 0) return existing;
    if (patch.touchUpdatedAt !== false) add("updated_at", nowIso);

    this.db.prepare(`UPDATE sites SET ${sets.join(", ")} WHERE name = ?`).run(...values, name);
    return this.getSite(name);
  }

  deleteSite(name: string): boolean {
    const res = this.db.prepare("DELETE FROM sites WHERE name = ?").run(name);
    this.db.prepare("DELETE FROM tool_stats_by_site WHERE site_name = ?").run(name.toLowerCase());
    this.statsCache = null;
    return Number(res.changes) > 0;
  }

  getDueSitesForCheck(limit: number, nowIso: string = new Date().toISOString()): CatalogSite[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sites
         WHERE status = 'active' AND (next_check_at IS NULL OR next_check_at <= ?)
         ORDER BY CASE WHEN next_check_at IS NULL THEN 0 ELSE 1 END, next_check_at ASC
         LIMIT ?`,
      )
      .all(nowIso, limit) as Record<string, unknown>[];
    return rows.map(rowToSite);
  }

  getExistingByNormalizedUrl(): Map<string, { name: string }> {
    const rows = this.db.prepare("SELECT name, base_url FROM sites").all() as {
      name: string;
      base_url: string;
    }[];
    const map = new Map<string, { name: string }>();
    for (const r of rows) {
      map.set(r.base_url.replace(/\/+$/, ""), { name: r.name });
      map.set(addressKey(r.base_url), { name: r.name });
    }
    return map;
  }

  // ── Signals (batch portal hints: popularity / verified) ──────────────────

  applySignals(
    updates: Array<{ name: string; popularity?: number; verified?: boolean }>,
    nowIso: string = new Date().toISOString(),
  ): { updated: number; missing: number } {
    let updated = 0;
    let missing = 0;
    this.db.exec("BEGIN");
    try {
      for (const u of updates) {
        const existing = this.getSite(u.name);
        if (!existing) {
          missing++;
          continue;
        }
        const nextPop = u.popularity !== undefined ? u.popularity : existing.popularity;
        const nextVer = u.verified !== undefined ? u.verified : existing.verified;
        if (nextPop === existing.popularity && nextVer === existing.verified) continue;
        this.db
          .prepare("UPDATE sites SET popularity = ?, verified = ?, updated_at = ? WHERE name = ?")
          .run(nextPop, nextVer ? 1 : 0, nowIso, u.name);
        updated++;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return { updated, missing };
  }

  // ── Tool Checks ──────────────────────────────────────────────────────────

  getToolChecks(siteName: string): ToolCheckRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM tool_checks WHERE site_name = ?")
      .all(siteName) as Record<string, unknown>[];
    return rows.map((r) => ({
      siteName: String(r.site_name),
      toolName: String(r.tool_name),
      fingerprint: String(r.fingerprint),
      probeOutcome: typeof r.probe_outcome === "string" ? r.probe_outcome : null,
      probedAt: typeof r.probed_at === "string" ? r.probed_at : null,
    }));
  }

  upsertToolCheck(rec: ToolCheckRecord): void {
    this.db
      .prepare(
        `INSERT INTO tool_checks (site_name, tool_name, fingerprint, probe_outcome, probed_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(site_name, tool_name) DO UPDATE SET
           fingerprint = excluded.fingerprint,
           probe_outcome = excluded.probe_outcome,
           probed_at = excluded.probed_at`,
      )
      .run(rec.siteName, rec.toolName, rec.fingerprint, rec.probeOutcome, rec.probedAt);
  }

  deleteToolCheck(siteName: string, toolName: string): void {
    this.db
      .prepare("DELETE FROM tool_checks WHERE site_name = ? AND tool_name = ?")
      .run(siteName, toolName);
  }

  // ── Retired Sites ────────────────────────────────────────────────────────

  getRetiredMap(): Map<string, RetiredSiteRecord> {
    const rows = this.db.prepare("SELECT * FROM retired_sites").all() as Record<string, unknown>[];
    const map = new Map<string, RetiredSiteRecord>();
    for (const r of rows) {
      const rec: RetiredSiteRecord = {
        address: String(r.address),
        name: String(r.name),
        registryFingerprint:
          typeof r.registry_fingerprint === "string" ? r.registry_fingerprint : null,
        reason: String(r.reason),
        unusableSince: typeof r.unusable_since === "string" ? r.unusable_since : null,
        retiredAt: String(r.retired_at),
      };
      map.set(rec.address, rec);
    }
    return map;
  }

  retireSite(site: CatalogSite, reason: string, nowIso: string = new Date().toISOString()): void {
    const key = addressKey(site.baseUrl);
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO retired_sites (address, name, registry_fingerprint, reason, unusable_since, retired_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(address) DO UPDATE SET
             name = excluded.name,
             registry_fingerprint = excluded.registry_fingerprint,
             reason = excluded.reason,
             unusable_since = excluded.unusable_since,
             retired_at = excluded.retired_at`,
        )
        .run(key, site.name, site.registryFingerprint, reason, site.unusableSince, nowIso);
      this.db.prepare("DELETE FROM sites WHERE name = ?").run(site.name);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  removeRetired(address: string): void {
    this.db.prepare("DELETE FROM retired_sites WHERE address = ?").run(address);
  }

  // ── Name Forwards (claimed/renamed sites) ────────────────────────────────

  getForwardedNames(): Set<string> {
    const rows = this.db.prepare("SELECT old_name FROM name_forwards").all() as {
      old_name: string;
    }[];
    return new Set(rows.map((r) => r.old_name));
  }

  getForward(oldName: string): string | null {
    const row = this.db
      .prepare("SELECT new_name FROM name_forwards WHERE old_name = ?")
      .get(oldName) as { new_name: string } | undefined;
    return row?.new_name ?? null;
  }

  getFormerNames(names: string[]): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    if (names.length === 0) return out;
    const placeholders = names.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT old_name, new_name FROM name_forwards WHERE new_name IN (${placeholders})`)
      .all(...names) as { old_name: string; new_name: string }[];
    for (const r of rows) {
      (out[r.new_name] ??= []).push(r.old_name);
    }
    return out;
  }

  /**
   * Look up catalog sites by exact name(s) (optionally following name forwards),
   * hostname(s) (exact or subdomain match), and/or normalized base URL(s).
   */
  lookupSites(opts: {
    names?: string[];
    hosts?: string[];
    baseUrls?: string[];
    includeForwards?: boolean;
    status?: string;
    limit?: number;
  }): {
    sites: CatalogSite[];
    forwards: Record<string, string>;
    formerNames: Record<string, string[]>;
    totalMatched: number;
  } {
    const cap = Math.min(Math.max(opts.limit ?? 200, 1), 500);
    const byName = new Map<string, CatalogSite>();
    const matchedNames = new Set<string>();
    const forwards: Record<string, string> = {};

    const keep = (site: CatalogSite) => {
      if (opts.status && site.status !== opts.status) return;
      matchedNames.add(site.name);
      if (!byName.has(site.name) && byName.size < cap) {
        byName.set(site.name, site);
      }
    };

    // 1. Names (+ optional forward resolution)
    const rawNames = (opts.names ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean).slice(0, 100);
    if (rawNames.length > 0) {
      const lookupNames = new Set(rawNames);
      if (opts.includeForwards) {
        for (const n of rawNames) {
          const to = this.getForward(n);
          if (to) {
            forwards[n] = to;
            lookupNames.add(to);
          }
        }
      }
      const list = [...lookupNames];
      const placeholders = list.map(() => "?").join(",");
      const rows = this.db
        .prepare(`SELECT * FROM sites WHERE name IN (${placeholders})`)
        .all(...list) as Record<string, unknown>[];
      for (const r of rows) keep(rowToSite(r));
    }

    // 2. Normalized base URLs (strip trailing slashes, lowercase)
    const rawUrls = (opts.baseUrls ?? [])
      .map((u) => u.trim().toLowerCase().replace(/\/+$/, ""))
      .filter(Boolean)
      .slice(0, 200);
    if (rawUrls.length > 0) {
      const variants = new Set<string>();
      for (const u of rawUrls) {
        variants.add(u);
        variants.add(`${u}/`);
      }
      const list = [...variants];
      const placeholders = list.map(() => "?").join(",");
      const rows = this.db
        .prepare(`SELECT * FROM sites WHERE lower(base_url) IN (${placeholders})`)
        .all(...list) as Record<string, unknown>[];
      for (const r of rows) keep(rowToSite(r));

      // Handle rare multi-slash URLs (e.g. `https://example.com/mcp//`) via prefix fallback.
      const foundNorm = new Set(
        [...byName.values()].map((s) => s.baseUrl.toLowerCase().replace(/\/+$/, "")),
      );
      const missing = rawUrls.filter((u) => !foundNorm.has(u));
      if (missing.length > 0) {
        const stmt = this.db.prepare(
          "SELECT * FROM sites WHERE rtrim(lower(base_url), '/') = ? LIMIT 10",
        );
        for (const u of missing) {
          const mRows = stmt.all(u) as Record<string, unknown>[];
          for (const r of mRows) keep(rowToSite(r));
        }
      }
    }

    // 3. Hosts (matches exact host or any subdomain, e.g. `api.example.com` for `example.com`).
    // Scan beyond `cap` and order active + shallowest subdomain + shallowest path first
    // before capping so deep third-party subdomains cannot crowd out root/official endpoints.
    const rawHosts = (opts.hosts ?? [])
      .map((h) => h.trim().toLowerCase().replace(/\.$/, ""))
      .filter((h) => /^[a-z0-9.-]+$/.test(h) && h.length <= 253)
      .slice(0, 50);
    if (rawHosts.length > 0) {
      const stmt = this.db.prepare(
        `SELECT * FROM sites
         WHERE lower(base_url) LIKE ? ESCAPE '\\'
         ORDER BY (status = 'active') DESC, (instr(lower(base_url), '://' || ?) > 0) DESC, name ASC
         LIMIT 5000`,
      );
      const hostMatches: Array<{ site: CatalogSite; active: number; subDepth: number; pathDepth: number }> = [];
      for (const host of rawHosts) {
        const escaped = host.replace(/([\\%_])/g, "\\$1");
        const candidates = stmt.all(`%${escaped}%`, host) as Record<string, unknown>[];
        for (const r of candidates) {
          const site = rowToSite(r);
          let u: URL;
          try {
            u = new URL(site.baseUrl);
          } catch {
            continue;
          }
          const h = u.hostname.toLowerCase().replace(/\.$/, "");
          if (h === host || h.endsWith(`.${host}`)) {
            const subDepth = h === host ? 0 : h.slice(0, -(host.length + 1)).split(".").filter(Boolean).length;
            const pathDepth = u.pathname.split("/").filter(Boolean).length;
            hostMatches.push({ site, active: site.status === "active" ? 0 : 1, subDepth, pathDepth });
          }
        }
      }
      hostMatches.sort(
        (a, b) =>
          a.active - b.active ||
          a.subDepth - b.subDepth ||
          a.pathDepth - b.pathDepth ||
          a.site.name.localeCompare(b.site.name),
      );
      for (const m of hostMatches) keep(m.site);
    }

    const sites = [...byName.values()];
    const formerNames = this.getFormerNames(sites.map((s) => s.name));
    return { sites, forwards, formerNames, totalMatched: matchedNames.size };
  }

  renameSite(
    oldName: string,
    newName: string,
    overrides: { provider?: string; verified?: boolean; managed?: boolean } = {},
    nowIso: string = new Date().toISOString(),
  ): CatalogSite | null {
    const existing = this.getSite(oldName);
    if (!existing) return null;
    if (this.getSite(newName)) {
      throw new Error(`Target site name "${newName}" already exists`);
    }
    const checks = this.getToolChecks(oldName);
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM sites WHERE name = ?").run(oldName);
      this.db
        .prepare(
          `INSERT INTO sites (
            name, display_name, description, base_url, homepage_url, docs_url,
            provider, tags_json, status, inactive_reason, source, managed,
            verified, popularity, auth_level, auth_detected_level, auth_detected_methods,
            auth_checked_at, oauth_clients, oauth_clients_checked_at, url_variables_json,
            health_status, last_health_check_at, last_ok_check_at, next_check_at,
            unusable_since, unusable_reason, protocol_version, capabilities_json,
            capabilities_fetched_at, last_tools_check_at, tools_fingerprint, resources_count, prompts_count,
            tools_crawl_status, tools_crawl_error, registry_fingerprint,
            created_at, updated_at, indexed_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?,
            ?, ?, NULL
          )`,
        )
        .run(
          newName,
          existing.displayName,
          existing.description,
          existing.baseUrl,
          existing.homepageUrl,
          existing.docsUrl,
          overrides.provider ?? existing.provider,
          JSON.stringify(existing.tags),
          existing.status,
          existing.inactiveReason,
          existing.source,
          (overrides.managed ?? existing.managed) ? 1 : 0,
          (overrides.verified ?? existing.verified) ? 1 : 0,
          existing.popularity,
          existing.authLevel,
          existing.authDetectedLevel,
          existing.authDetectedMethods,
          existing.authCheckedAt,
          existing.oauthClients,
          existing.oauthClientsCheckedAt,
          existing.urlVariables ? JSON.stringify(existing.urlVariables) : null,
          existing.healthStatus,
          existing.lastHealthCheckAt,
          existing.lastOkCheckAt,
          existing.nextCheckAt,
          existing.unusableSince,
          existing.unusableReason,
          existing.protocolVersion,
          existing.capabilities ? JSON.stringify(existing.capabilities) : null,
          existing.capabilitiesFetchedAt,
          existing.lastToolsCheckAt,
          existing.toolsFingerprint,
          existing.resourcesCount,
          existing.promptsCount,
          existing.toolsCrawlStatus,
          existing.toolsCrawlError,
          existing.registryFingerprint,
          existing.createdAt,
          nowIso,
        );
      for (const chk of checks) {
        this.upsertToolCheck({ ...chk, siteName: newName });
      }
      this.db
        .prepare(
          `INSERT INTO tool_usage_daily (
             day, install_hash, mcp_name, tool, query, best_rank,
             ok, empty, agent_error, auth_wall, payment_wall, unreachable, server_error,
             anon_ok, anon_pay, cred_pay, auth_oauth, auth_api_key
           )
           SELECT day, install_hash, ?, tool, query, best_rank,
                  ok, empty, agent_error, auth_wall, payment_wall, unreachable, server_error,
                  anon_ok, anon_pay, cred_pay, auth_oauth, auth_api_key
           FROM tool_usage_daily
           WHERE mcp_name = ?
           ON CONFLICT (day, install_hash, mcp_name, tool, query) DO UPDATE SET
             best_rank = CASE
               WHEN tool_usage_daily.best_rank IS NULL THEN excluded.best_rank
               WHEN excluded.best_rank IS NULL THEN tool_usage_daily.best_rank
               ELSE MIN(tool_usage_daily.best_rank, excluded.best_rank)
             END,
             ok = MAX(tool_usage_daily.ok, excluded.ok),
             empty = MAX(tool_usage_daily.empty, excluded.empty),
             agent_error = MAX(tool_usage_daily.agent_error, excluded.agent_error),
             auth_wall = MAX(tool_usage_daily.auth_wall, excluded.auth_wall),
             payment_wall = MAX(tool_usage_daily.payment_wall, excluded.payment_wall),
             unreachable = MAX(tool_usage_daily.unreachable, excluded.unreachable),
             server_error = MAX(tool_usage_daily.server_error, excluded.server_error),
             anon_ok = MAX(tool_usage_daily.anon_ok, excluded.anon_ok),
             anon_pay = MAX(tool_usage_daily.anon_pay, excluded.anon_pay),
             cred_pay = MAX(tool_usage_daily.cred_pay, excluded.cred_pay),
             auth_oauth = MAX(tool_usage_daily.auth_oauth, excluded.auth_oauth),
             auth_api_key = MAX(tool_usage_daily.auth_api_key, excluded.auth_api_key)`,
        )
        .run(newName, oldName);
      this.db.prepare("DELETE FROM tool_usage_daily WHERE mcp_name = ?").run(oldName);
      this.db
        .prepare(
          `INSERT OR REPLACE INTO tool_stats_by_site (
             site_name, tools_total,
             hint_read_only, hint_write, hint_destructive, hint_idempotent, hint_open_world, hint_unannotated,
             cost_free, cost_partly_paid, cost_paid, cost_unknown,
             cost_src_desc, cost_src_model, cost_src_checked,
             login_none, login_oauth, login_api_key, login_required, login_unknown,
             login_src_desc, login_src_schema, login_src_probe, login_src_model, login_src_checked,
             unlabeled_any, unlabeled_both, open_for_model, decided_by_model, unreadable_for_model,
             updated_at
           )
           SELECT ?, tools_total,
                  hint_read_only, hint_write, hint_destructive, hint_idempotent, hint_open_world, hint_unannotated,
                  cost_free, cost_partly_paid, cost_paid, cost_unknown,
                  cost_src_desc, cost_src_model, cost_src_checked,
                  login_none, login_oauth, login_api_key, login_required, login_unknown,
                  login_src_desc, login_src_schema, login_src_probe, login_src_model, login_src_checked,
                  unlabeled_any, unlabeled_both, open_for_model, decided_by_model, unreadable_for_model,
                  updated_at
           FROM tool_stats_by_site
           WHERE site_name = ?`,
        )
        .run(newName.toLowerCase(), oldName.toLowerCase());
      this.db.prepare("DELETE FROM tool_stats_by_site WHERE site_name = ?").run(oldName.toLowerCase());
      this.db
        .prepare("UPDATE name_forwards SET new_name = ? WHERE new_name = ?")
        .run(newName, oldName);
      this.db
        .prepare(
          `INSERT INTO name_forwards (old_name, new_name, created_at)
           VALUES (?, ?, ?)
           ON CONFLICT(old_name) DO UPDATE SET new_name = excluded.new_name, created_at = excluded.created_at`,
        )
        .run(oldName, newName, nowIso);
      this.db.prepare("DELETE FROM name_forwards WHERE old_name = ?").run(newName);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getSite(newName);
  }

  // ── Registry Crawl History ───────────────────────────────────────────────

  startRegistryCrawl(
    registryUrl: string,
    mode: "full" | "changes",
    since: string | null,
    startedAt: string = new Date().toISOString(),
  ): number {
    const res = this.db
      .prepare(
        `INSERT INTO registry_crawls (registry_url, mode, since, started_at, status)
         VALUES (?, ?, ?, ?, 'running')`,
      )
      .run(registryUrl, mode, since, startedAt);
    return Number(res.lastInsertRowid);
  }

  finishRegistryCrawl(
    id: number,
    status: "success" | "failed",
    stats: Record<string, unknown> | null,
    error: string | null,
    finishedAt: string = new Date().toISOString(),
  ): void {
    this.db
      .prepare(
        `UPDATE registry_crawls
         SET status = ?, stats_json = ?, error = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(status, stats ? JSON.stringify(stats) : null, error, finishedAt, id);
  }

  getLastSuccessfulCrawls(registryUrl: string): {
    lastSuccessStartedAt: Date | null;
    lastFullStartedAt: Date | null;
  } {
    const anyRow = this.db
      .prepare(
        `SELECT started_at FROM registry_crawls
         WHERE registry_url = ? AND status = 'success'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(registryUrl) as { started_at: string } | undefined;
    const fullRow = this.db
      .prepare(
        `SELECT started_at FROM registry_crawls
         WHERE registry_url = ? AND status = 'success' AND mode = 'full'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(registryUrl) as { started_at: string } | undefined;
    return {
      lastSuccessStartedAt: anyRow ? new Date(anyRow.started_at) : null,
      lastFullStartedAt: fullRow ? new Date(fullRow.started_at) : null,
    };
  }

  getRecentRegistryCrawls(limit = 10): RegistryCrawlRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM registry_crawls ORDER BY id DESC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      registryUrl: String(r.registry_url),
      mode: r.mode === "full" ? "full" : "changes",
      since: typeof r.since === "string" ? r.since : null,
      startedAt: String(r.started_at),
      finishedAt: typeof r.finished_at === "string" ? r.finished_at : null,
      status: (r.status as RegistryCrawlRecord["status"]) || "failed",
      stats: parseJson<Record<string, unknown> | null>(r.stats_json, null),
      error: typeof r.error === "string" ? r.error : null,
    }));
  }

  // ── Domain Discoveries ───────────────────────────────────────────────────

  getDomainDiscovery(domain: string): StoredDomainRecord | null {
    const row = this.db
      .prepare("SELECT * FROM domain_discoveries WHERE domain = ?")
      .get(domain) as Record<string, unknown> | undefined;
    if (!row) return null;
    const result = parseJson<DomainDiscovery | null>(row.result_json, null);
    if (!result) return null;
    return {
      domain: String(row.domain),
      result,
      sources: String(row.sources ?? ""),
      endpointCount: Number(row.endpoint_count) || 0,
      firstSeenAt: String(row.first_seen_at),
      lastProbedAt: String(row.last_probed_at),
      resolveCount: Number(row.resolve_count) || 0,
    };
  }

  getDomainDiscoveries(domains: string[]): StoredDomainRecord[] {
    const list = [...new Set(domains.map((d) => d.trim().toLowerCase()).filter(Boolean))].slice(0, 50);
    if (list.length === 0) return [];
    const placeholders = list.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM domain_discoveries WHERE domain IN (${placeholders})`)
      .all(...list) as Record<string, unknown>[];
    const out: StoredDomainRecord[] = [];
    for (const row of rows) {
      const result = parseJson<DomainDiscovery | null>(row.result_json, null);
      if (!result) continue;
      out.push({
        domain: String(row.domain),
        result,
        sources: String(row.sources ?? ""),
        endpointCount: Number(row.endpoint_count) || 0,
        firstSeenAt: String(row.first_seen_at),
        lastProbedAt: String(row.last_probed_at),
        resolveCount: Number(row.resolve_count) || 0,
      });
    }
    return out;
  }

  putDomainDiscovery(result: DomainDiscovery, nowIso: string = new Date().toISOString()): void {
    const sources = [...new Set(result.endpoints.flatMap((e) => e.sources))].sort().join(",");
    this.db
      .prepare(
        `INSERT INTO domain_discoveries (domain, result_json, sources, endpoint_count, first_seen_at, last_probed_at, resolve_count)
         VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(domain) DO UPDATE SET
           result_json = excluded.result_json,
           sources = excluded.sources,
           endpoint_count = excluded.endpoint_count,
           last_probed_at = excluded.last_probed_at,
           resolve_count = domain_discoveries.resolve_count + 1`,
      )
      .run(result.domain, JSON.stringify(result), sources, result.endpoints.length, nowIso, nowIso);
  }

  touchDomainDiscovery(domain: string): void {
    this.db
      .prepare("UPDATE domain_discoveries SET resolve_count = resolve_count + 1 WHERE domain = ?")
      .run(domain);
  }

  getDiscoveryStats(): {
    domains: number;
    endpoints: number;
    resolves: number;
    bySource: Record<string, number>;
  } {
    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS domains,
                COALESCE(SUM(endpoint_count), 0) AS endpoints,
                COALESCE(SUM(resolve_count), 0) AS resolves
         FROM domain_discoveries`,
      )
      .get() as { domains: number; endpoints: number; resolves: number };
    const sourceRows = this.db
      .prepare("SELECT sources FROM domain_discoveries")
      .all() as { sources: string }[];
    const bySource: Record<string, number> = {};
    for (const r of sourceRows) {
      for (const s of r.sources.split(",").filter(Boolean)) {
        bySource[s] = (bySource[s] ?? 0) + 1;
      }
    }
    return {
      domains: Number(totals.domains),
      endpoints: Number(totals.endpoints),
      resolves: Number(totals.resolves),
      bySource,
    };
  }

  // ── Aggregate Stats ──────────────────────────────────────────────────────

  getStats(now: Date = new Date()): CatalogStats {
    const nowIso = now.toISOString();
    // Same rule as inSearch(): still searchable while unusable for < 30 days.
    const cutoffIso = new Date(now.getTime() - LEAVE_SEARCH_AFTER_MS).toISOString();
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active,
           COALESCE(SUM(CASE WHEN status = 'active' AND (unusable_since IS NULL OR unusable_since > ?) THEN 1 ELSE 0 END), 0) AS searchable,
           COALESCE(SUM(CASE WHEN health_status = 'unhealthy' THEN 1 ELSE 0 END), 0) AS unhealthy,
           COALESCE(SUM(CASE WHEN health_status = 'empty' THEN 1 ELSE 0 END), 0) AS empty,
           COALESCE(SUM(CASE WHEN health_status = 'needs_address' THEN 1 ELSE 0 END), 0) AS needs_address,
           COALESCE(SUM(CASE WHEN status = 'active' AND (next_check_at IS NULL OR next_check_at <= ?) THEN 1 ELSE 0 END), 0) AS due_checks,
           COALESCE(SUM(CASE WHEN indexed_at IS NULL OR updated_at > indexed_at THEN 1 ELSE 0 END), 0) AS dirty
         FROM sites`,
      )
      .get(cutoffIso, nowIso) as Record<string, number>;
    const sourceRows = this.db
      .prepare("SELECT source, COUNT(*) AS cnt FROM sites GROUP BY source")
      .all() as { source: string; cnt: number }[];
    const bySource: Record<string, number> = {};
    for (const r of sourceRows) bySource[r.source] = Number(r.cnt);

    const retiredRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM retired_sites").get() as {
      cnt: number;
    };
    const discRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM domain_discoveries").get() as {
      cnt: number;
    };

    return {
      totalSites: Number(row.total),
      activeSites: Number(row.active),
      searchableSites: Number(row.searchable),
      unhealthySites: Number(row.unhealthy),
      emptySites: Number(row.empty),
      needsAddressSites: Number(row.needs_address),
      retiredSites: Number(retiredRow.cnt),
      discoveredDomains: Number(discRow.cnt),
      dueChecks: Number(row.due_checks),
      dirtySites: Number(row.dirty),
      bySource,
    };
  }

  /** Active endpoint URLs and health states for weekly web/domain adoption snapshots. */
  listActiveEndpoints(): Array<{ baseUrl: string; healthStatus: string }> {
    const rows = this.db
      .prepare("SELECT base_url, health_status FROM sites WHERE status = 'active' AND base_url IS NOT NULL")
      .all() as Array<{ base_url: string; health_status: string }>;
    return rows.map((r) => ({
      baseUrl: String(r.base_url),
      healthStatus: String(r.health_status ?? "unknown"),
    }));
  }

  /** Empirical probe, auth, and host-concentration breakdown across active catalog sites. */
  getProbeReport(): CatalogProbeReport {
    const siteRows = this.db
      .prepare(
        `SELECT base_url, COALESCE(auth_detected_level, auth_level, 'unknown') AS auth_state
         FROM sites
         WHERE status = 'active'`,
      )
      .all() as Array<{ base_url: string | null; auth_state: string }>;

    const totalServers = siteRows.length;
    const auth = { open: 0, required: 0, partial: 0, unknown: 0 };
    const hostCounts = new Map<string, number>();

    for (const r of siteRows) {
      const k = String(r.auth_state ?? "unknown");
      if (k === "none" || k === "open") auth.open++;
      else if (k === "required") auth.required++;
      else if (k === "partial") auth.partial++;
      else auth.unknown++;

      if (r.base_url) {
        const cleaned = r.base_url.replace(/^https?:\/\//i, "").split("/")[0]?.split("?")[0]?.toLowerCase() ?? "";
        if (cleaned) hostCounts.set(cleaned, (hostCounts.get(cleaned) ?? 0) + 1);
      }
    }

    const sortedHosts = [...hostCounts.entries()].sort((a, b) => b[1] - a[1]);
    const topHosts = sortedHosts.slice(0, 10).map(([host, listings], idx) => ({
      rank: idx + 1,
      host,
      listings,
    }));
    const top10Total = topHosts.reduce((sum, h) => sum + h.listings, 0);
    const uniqueHosts = hostCounts.size;
    const otherHostsCount = Math.max(1, uniqueHosts - topHosts.length);
    const otherListings = Math.max(0, totalServers - top10Total);
    const otherHostsAvg = Number((otherListings / otherHostsCount).toFixed(2));

    const probeRows = this.db
      .prepare("SELECT COALESCE(probe_outcome, 'other') AS outcome, COUNT(*) AS cnt FROM tool_checks GROUP BY 1")
      .all() as Array<{ outcome: string; cnt: number }>;

    const probes = {
      totalChecked: 0,
      skippedUnsafe: 0,
      actuallyCalled: 0,
      ok: 0,
      empty: 0,
      invalidArguments: 0,
      authRequired: 0,
      serverError: 0,
      unclear: 0,
      paymentRequired: 0,
      unreachable: 0,
    };
    for (const r of probeRows) {
      const k = String(r.outcome ?? "");
      const c = Number(r.cnt) || 0;
      probes.totalChecked += c;
      if (k === "skipped_unsafe") probes.skippedUnsafe += c;
      else if (k === "ok") probes.ok += c;
      else if (k === "empty") probes.empty += c;
      else if (k === "invalid_arguments") probes.invalidArguments += c;
      else if (k === "auth_required") probes.authRequired += c;
      else if (k === "server_error") probes.serverError += c;
      else if (k === "unclear") probes.unclear += c;
      else if (k === "payment_required") probes.paymentRequired += c;
      else probes.unreachable += c;
    }
    probes.actuallyCalled = probes.totalChecked - probes.skippedUnsafe;

    return {
      totalServers,
      uniqueHosts,
      auth,
      probes,
      topHosts,
      top10Total,
      otherHostsCount,
      otherHostsAvg,
    };
  }

  /** Map normalized lowercase base URLs (no trailing slashes) to active catalog site names. */
  lookupActiveNamesByBaseUrls(targets: string[]): Map<string, string> {
    const out = new Map<string, string>();
    const normalized = [...new Set(targets.map((t) => t.toLowerCase().replace(/\/+$/, "")).filter(Boolean))];
    if (normalized.length === 0) return out;
    const placeholders = normalized.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT name, lower(rtrim(base_url, '/')) AS url
         FROM sites
         WHERE status = 'active' AND lower(rtrim(base_url, '/')) IN (${placeholders})`,
      )
      .all(...normalized) as Array<{ name: string; url: string }>;
    for (const r of rows) out.set(r.url, r.name);
    return out;
  }

  /** Record daily per-install agent call outcome flags (one row per day/install/site/tool/query). */
  recordUsageOutcomes(installHash: string, events: Array<ValidEvent & { mcpName: string }>, day?: string): number {
    if (events.length === 0) return 0;
    const useDay = day ?? new Date().toISOString().slice(0, 10);
    const stmt = this.db.prepare(
      `INSERT INTO tool_usage_daily (
         day, install_hash, mcp_name, tool, query, best_rank,
         ok, empty, agent_error, auth_wall, payment_wall, unreachable, server_error,
         anon_ok, anon_pay, cred_pay, auth_oauth, auth_api_key
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (day, install_hash, mcp_name, tool, query) DO UPDATE SET
         best_rank = CASE
           WHEN tool_usage_daily.best_rank IS NULL THEN excluded.best_rank
           WHEN excluded.best_rank IS NULL THEN tool_usage_daily.best_rank
           ELSE MIN(tool_usage_daily.best_rank, excluded.best_rank)
         END,
         ok = MAX(tool_usage_daily.ok, excluded.ok),
         empty = MAX(tool_usage_daily.empty, excluded.empty),
         agent_error = MAX(tool_usage_daily.agent_error, excluded.agent_error),
         auth_wall = MAX(tool_usage_daily.auth_wall, excluded.auth_wall),
         payment_wall = MAX(tool_usage_daily.payment_wall, excluded.payment_wall),
         unreachable = MAX(tool_usage_daily.unreachable, excluded.unreachable),
         server_error = MAX(tool_usage_daily.server_error, excluded.server_error),
         anon_ok = MAX(tool_usage_daily.anon_ok, excluded.anon_ok),
         anon_pay = MAX(tool_usage_daily.anon_pay, excluded.anon_pay),
         cred_pay = MAX(tool_usage_daily.cred_pay, excluded.cred_pay),
         auth_oauth = MAX(tool_usage_daily.auth_oauth, excluded.auth_oauth),
         auth_api_key = MAX(tool_usage_daily.auth_api_key, excluded.auth_api_key)`,
    );
    let stored = 0;
    for (const e of events) {
      const f = flagsFor(e.outcome, e.auth_kind, e.credentialed);
      stmt.run(
        useDay,
        installHash,
        e.mcpName,
        e.tool,
        e.query,
        e.rank,
        f.ok ? 1 : 0,
        f.empty ? 1 : 0,
        f.agentError ? 1 : 0,
        f.authWall ? 1 : 0,
        f.paymentWall ? 1 : 0,
        f.unreachable ? 1 : 0,
        f.serverError ? 1 : 0,
        f.anonOk ? 1 : 0,
        f.anonPay ? 1 : 0,
        f.credPay ? 1 : 0,
        f.authOauth ? 1 : 0,
        f.authApiKey ? 1 : 0,
      );
      stored++;
    }
    return stored;
  }

  /** Idempotent bulk import for migrating existing tool_usage_daily rows from Postgres. */
  importUsageRows(
    rows: Array<{
      day: string;
      install_hash: string;
      mcp_name: string;
      tool: string;
      query: string;
      best_rank: number | null;
      ok: boolean | number;
      empty: boolean | number;
      agent_error: boolean | number;
      auth_wall: boolean | number;
      payment_wall: boolean | number;
      unreachable: boolean | number;
      server_error: boolean | number;
    }>,
  ): number {
    if (rows.length === 0) return 0;
    const stmt = this.db.prepare(
      `INSERT INTO tool_usage_daily (
         day, install_hash, mcp_name, tool, query, best_rank,
         ok, empty, agent_error, auth_wall, payment_wall, unreachable, server_error
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (day, install_hash, mcp_name, tool, query) DO UPDATE SET
         best_rank = CASE
           WHEN tool_usage_daily.best_rank IS NULL THEN excluded.best_rank
           WHEN excluded.best_rank IS NULL THEN tool_usage_daily.best_rank
           ELSE MIN(tool_usage_daily.best_rank, excluded.best_rank)
         END,
         ok = MAX(tool_usage_daily.ok, excluded.ok),
         empty = MAX(tool_usage_daily.empty, excluded.empty),
         agent_error = MAX(tool_usage_daily.agent_error, excluded.agent_error),
         auth_wall = MAX(tool_usage_daily.auth_wall, excluded.auth_wall),
         payment_wall = MAX(tool_usage_daily.payment_wall, excluded.payment_wall),
         unreachable = MAX(tool_usage_daily.unreachable, excluded.unreachable),
         server_error = MAX(tool_usage_daily.server_error, excluded.server_error)`,
    );
    let imported = 0;
    this.db.exec("BEGIN");
    try {
      for (const r of rows) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(r.day) || !r.install_hash || !r.mcp_name || !r.tool) continue;
        stmt.run(
          r.day,
          String(r.install_hash),
          String(r.mcp_name),
          String(r.tool),
          String(r.query ?? ""),
          typeof r.best_rank === "number" && Number.isInteger(r.best_rank) ? r.best_rank : null,
          r.ok ? 1 : 0,
          r.empty ? 1 : 0,
          r.agent_error ? 1 : 0,
          r.auth_wall ? 1 : 0,
          r.payment_wall ? 1 : 0,
          r.unreachable ? 1 : 0,
          r.server_error ? 1 : 0,
        );
        imported++;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return imported;
  }

  /** Drop agent outcome rows older than 35 days. */
  deleteExpiredUsageOutcomes(): number {
    const res = this.db
      .prepare("DELETE FROM tool_usage_daily WHERE day < date('now', '-35 days')")
      .run();
    return Number(res.changes ?? 0);
  }

  /** Aggregate 30-day distinct-install outcome counts, walls, and observed login/cost/server-auth labels. */
  getUsageEvidence(names: string[]): UsageEvidence {
    const toolLogin = new Map<string, Map<string, ObservedLogin>>();
    const toolCost = new Map<string, Map<string, ObservedCost>>();
    const serverAuth = new Map<string, "open" | "partial" | "required">();
    const out: UsageEvidence = {
      servers: new Map(),
      paymentWalls: new Map(),
      loginWalls: new Map(),
      toolLogin,
      toolCost,
      serverAuth,
    };
    const unique = [...new Set(names.filter(Boolean))].slice(0, 200);
    if (unique.length === 0) return out;
    const placeholders = unique.map(() => "?").join(", ");

    const serverRows = this.db
      .prepare(
        `SELECT mcp_name,
           COUNT(DISTINCT CASE WHEN ok = 1 THEN install_hash END) AS ok,
           COUNT(DISTINCT CASE WHEN ok = 1 OR empty = 1 OR unreachable = 1 OR server_error = 1 THEN install_hash END) AS tried,
           COUNT(DISTINCT CASE WHEN auth_wall = 1 THEN install_hash END) AS login_walls,
           COUNT(DISTINCT CASE WHEN payment_wall = 1 THEN install_hash END) AS payment_walls
         FROM tool_usage_daily
         WHERE mcp_name IN (${placeholders}) AND day >= date('now', '-30 days')
         GROUP BY mcp_name`,
      )
      .all(...unique) as Array<{ mcp_name: string; ok: number; tried: number; login_walls: number; payment_walls: number }>;

    for (const r of serverRows) {
      out.servers.set(r.mcp_name, {
        agents_ok_30d: Number(r.ok) || 0,
        agents_tried_30d: Number(r.tried) || 0,
        login_walls_30d: Number(r.login_walls) || 0,
        payment_walls_30d: Number(r.payment_walls) || 0,
      });
    }

    const toolRows = this.db
      .prepare(
        `SELECT mcp_name, tool,
           COUNT(DISTINCT CASE WHEN payment_wall = 1 THEN install_hash END) AS pay,
           COUNT(DISTINCT CASE WHEN auth_wall = 1 THEN install_hash END) AS login,
           COUNT(DISTINCT CASE WHEN auth_oauth = 1 THEN install_hash END) AS auth_oauth,
           COUNT(DISTINCT CASE WHEN auth_api_key = 1 THEN install_hash END) AS auth_api_key,
           COUNT(DISTINCT CASE WHEN anon_ok = 1 THEN install_hash END) AS anon_ok,
           COUNT(DISTINCT CASE WHEN anon_pay = 1 OR cred_pay = 1 THEN install_hash END) AS pay_typed,
           COUNT(DISTINCT CASE WHEN day >= date('now', '-7 days') AND anon_ok = 1 THEN install_hash END) AS recent_anon_ok,
           COUNT(DISTINCT CASE WHEN day >= date('now', '-7 days') AND (anon_pay = 1 OR cred_pay = 1) THEN install_hash END) AS recent_pay_typed,
           COUNT(DISTINCT CASE WHEN ok = 1 OR empty = 1 OR unreachable = 1 OR server_error = 1 OR payment_wall = 1 OR auth_wall = 1 THEN install_hash END) AS total
         FROM tool_usage_daily
         WHERE mcp_name IN (${placeholders}) AND day >= date('now', '-30 days')
         GROUP BY mcp_name, tool`,
      )
      .all(...unique) as Array<{
        mcp_name: string;
        tool: string;
        pay: number;
        login: number;
        auth_oauth: number;
        auth_api_key: number;
        anon_ok: number;
        pay_typed: number;
        recent_anon_ok: number;
        recent_pay_typed: number;
        total: number;
      }>;

    for (const r of toolRows) {
      const pay = Number(r.pay) || 0;
      const login = Number(r.login) || 0;
      const authOauth = Number(r.auth_oauth) || 0;
      const authApiKey = Number(r.auth_api_key) || 0;
      const anonOk = Number(r.anon_ok) || 0;
      const payTotal = Math.max(Number(r.pay_typed) || 0, pay);
      const recentAnonOk = Number(r.recent_anon_ok) || 0;
      const recentPayTotal = Number(r.recent_pay_typed) || 0;
      const total = Number(r.total) || 0;

      if (isObservedWall(pay, total)) {
        let set = out.paymentWalls.get(r.mcp_name);
        if (!set) out.paymentWalls.set(r.mcp_name, (set = new Set()));
        set.add(r.tool);
      }
      if (isObservedWall(login, total)) {
        let set = out.loginWalls.get(r.mcp_name);
        if (!set) out.loginWalls.set(r.mcp_name, (set = new Set()));
        set.add(r.tool);
      }
      const obsLogin = classifyObservedLogin({ authWall: login, authOauth, authApiKey, anonOk });
      if (obsLogin) {
        let map = toolLogin.get(r.mcp_name);
        if (!map) toolLogin.set(r.mcp_name, (map = new Map()));
        map.set(r.tool, obsLogin);
      }
      const obsCost = classifyObservedCost({ anonOk, payTotal, recentAnonOk, recentPayTotal });
      if (obsCost) {
        let map = toolCost.get(r.mcp_name);
        if (!map) toolCost.set(r.mcp_name, (map = new Map()));
        map.set(r.tool, obsCost);
      }
    }

    for (const [site, map] of toolLogin) {
      const rolled = classifyObservedServerAuth(map.values());
      if (rolled) serverAuth.set(site, rolled);
    }

    return out;
  }

  // ── Incremental per-site tool statistics & catalog overview ──────────────

  upsertToolStatsBatch(rows: SiteToolStats[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO tool_stats_by_site (
         site_name, tools_total,
         hint_read_only, hint_write, hint_destructive, hint_idempotent, hint_open_world, hint_unannotated,
         cost_free, cost_partly_paid, cost_paid, cost_unknown,
         cost_src_desc, cost_src_model, cost_src_checked,
         login_none, login_oauth, login_api_key, login_required, login_unknown,
         login_src_desc, login_src_schema, login_src_probe, login_src_model, login_src_checked,
         unlabeled_any, unlabeled_both, open_for_model, decided_by_model, unreadable_for_model,
         updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(site_name) DO UPDATE SET
         tools_total = excluded.tools_total,
         hint_read_only = excluded.hint_read_only,
         hint_write = excluded.hint_write,
         hint_destructive = excluded.hint_destructive,
         hint_idempotent = excluded.hint_idempotent,
         hint_open_world = excluded.hint_open_world,
         hint_unannotated = excluded.hint_unannotated,
         cost_free = excluded.cost_free,
         cost_partly_paid = excluded.cost_partly_paid,
         cost_paid = excluded.cost_paid,
         cost_unknown = excluded.cost_unknown,
         cost_src_desc = excluded.cost_src_desc,
         cost_src_model = excluded.cost_src_model,
         cost_src_checked = excluded.cost_src_checked,
         login_none = excluded.login_none,
         login_oauth = excluded.login_oauth,
         login_api_key = excluded.login_api_key,
         login_required = excluded.login_required,
         login_unknown = excluded.login_unknown,
         login_src_desc = excluded.login_src_desc,
         login_src_schema = excluded.login_src_schema,
         login_src_probe = excluded.login_src_probe,
         login_src_model = excluded.login_src_model,
         login_src_checked = excluded.login_src_checked,
         unlabeled_any = excluded.unlabeled_any,
         unlabeled_both = excluded.unlabeled_both,
         open_for_model = excluded.open_for_model,
         decided_by_model = excluded.decided_by_model,
         unreadable_for_model = excluded.unreadable_for_model,
         updated_at = excluded.updated_at`,
    );
    this.db.exec("BEGIN");
    try {
      for (const r of rows) {
        stmt.run(
          r.siteName.toLowerCase(),
          r.toolsTotal,
          r.hintReadOnly,
          r.hintWrite,
          r.hintDestructive,
          r.hintIdempotent,
          r.hintOpenWorld,
          r.hintUnannotated,
          r.costFree,
          r.costPartlyPaid,
          r.costPaid,
          r.costUnknown,
          r.costSrcDesc,
          r.costSrcModel,
          r.costSrcChecked,
          r.loginNone,
          r.loginOauth,
          r.loginApiKey,
          r.loginRequired,
          r.loginUnknown,
          r.loginSrcDesc,
          r.loginSrcSchema,
          r.loginSrcProbe,
          r.loginSrcModel,
          r.loginSrcChecked,
          r.unlabeledAny,
          r.unlabeledBoth,
          r.openForModel,
          r.decidedByModel,
          r.unreadableForModel,
          r.updatedAt,
        );
      }
      this.db.exec("COMMIT");
      this.statsCache = null;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  deleteToolStats(siteName: string): void {
    this.db.prepare("DELETE FROM tool_stats_by_site WHERE site_name = ?").run(siteName.toLowerCase());
    this.statsCache = null;
  }

  /**
   * Read the cached catalog overview directly from SQLite rollup tables
   * (zero Meilisearch scan). Split into `ecosystem` (safe to expose publicly
   * later) and `internal` (admin-only feedback/popularity counts).
   */
  getCatalogStats(options: { bypassCache?: boolean; cacheMs?: number } = {}): CatalogOverviewStats {
    const now = Date.now();
    const cacheMs = options.cacheMs ?? 5 * 60_000;
    if (!options.bypassCache && this.statsCache && now < this.statsCache.expiresAt) {
      return this.statsCache.value;
    }

    // Single pass over `sites` for status, health, auth, protocol, popularity,
    // and unknown-reason counts (replaces 5 separate full scans).
    const sRow = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN status != 'active' THEN 1 ELSE 0 END) AS inactive,
           SUM(CASE WHEN status = 'active' AND health_status = 'healthy' THEN 1 ELSE 0 END) AS healthy,
           SUM(CASE WHEN status = 'active' AND health_status = 'unhealthy' THEN 1 ELSE 0 END) AS unhealthy,
           SUM(CASE WHEN status = 'active' AND health_status = 'empty' THEN 1 ELSE 0 END) AS empty,
           SUM(CASE WHEN status = 'active' AND health_status = 'needs_address' THEN 1 ELSE 0 END) AS needs_address,
           SUM(CASE WHEN status = 'active' AND health_status NOT IN ('healthy', 'unhealthy', 'empty', 'needs_address') THEN 1 ELSE 0 END) AS unknown_health,
           SUM(CASE WHEN status = 'active' AND COALESCE(auth_detected_level, auth_level, 'unknown') IN ('open', 'none') THEN 1 ELSE 0 END) AS auth_open,
           SUM(CASE WHEN status = 'active' AND COALESCE(auth_detected_level, auth_level, 'unknown') = 'partial' THEN 1 ELSE 0 END) AS auth_partial,
           SUM(CASE WHEN status = 'active' AND COALESCE(auth_detected_level, auth_level, 'unknown') = 'required' THEN 1 ELSE 0 END) AS auth_required,
           SUM(CASE WHEN status = 'active' AND COALESCE(auth_detected_level, auth_level, 'unknown') NOT IN ('open', 'none', 'partial', 'required') THEN 1 ELSE 0 END) AS auth_unknown,
           SUM(CASE WHEN status = 'active' AND tools_crawl_status IN ('ok', 'listed') THEN 1 ELSE 0 END) AS tools_crawl_listed,
           SUM(CASE WHEN status = 'active' AND tools_crawl_status = 'auth_required' THEN 1 ELSE 0 END) AS tools_crawl_auth_required,
           SUM(CASE WHEN status = 'active' AND tools_crawl_status = 'payment_required' THEN 1 ELSE 0 END) AS tools_crawl_payment_required,
           SUM(CASE WHEN status = 'active' AND popularity > 0 THEN 1 ELSE 0 END) AS with_pop,
           COALESCE(SUM(CASE WHEN status = 'active' THEN popularity ELSE 0 END), 0) AS total_score,
           SUM(CASE WHEN status = 'active' AND protocol_version = '2026-07-28' THEN 1 ELSE 0 END) AS proto_v2026,
           SUM(CASE WHEN status = 'active' AND protocol_version = '2025-11-25' THEN 1 ELSE 0 END) AS proto_v2025,
           SUM(CASE WHEN status = 'active' AND protocol_version IS NOT NULL AND protocol_version != '' AND protocol_version NOT IN ('2026-07-28', '2025-11-25') THEN 1 ELSE 0 END) AS proto_other,
           SUM(CASE WHEN status = 'active' AND (protocol_version IS NULL OR protocol_version = '') THEN 1 ELSE 0 END) AS proto_unknown,
           SUM(CASE WHEN status = 'active' AND COALESCE(auth_detected_level, auth_level, 'unknown') NOT IN ('open', 'none', 'partial', 'required') AND health_status = 'unhealthy' THEN 1 ELSE 0 END) AS auth_unk_unhealthy,
           SUM(CASE WHEN status = 'active' AND COALESCE(auth_detected_level, auth_level, 'unknown') NOT IN ('open', 'none', 'partial', 'required') AND health_status = 'needs_address' THEN 1 ELSE 0 END) AS auth_unk_needs_address,
           SUM(CASE WHEN status = 'active' AND COALESCE(auth_detected_level, auth_level, 'unknown') NOT IN ('open', 'none', 'partial', 'required') AND health_status NOT IN ('unhealthy', 'needs_address') THEN 1 ELSE 0 END) AS auth_unk_other,
           SUM(CASE WHEN status = 'active' AND (protocol_version IS NULL OR protocol_version = '') AND health_status = 'unhealthy' THEN 1 ELSE 0 END) AS proto_unk_unhealthy,
           SUM(CASE WHEN status = 'active' AND (protocol_version IS NULL OR protocol_version = '') AND health_status = 'needs_address' THEN 1 ELSE 0 END) AS proto_unk_needs_address,
           SUM(CASE WHEN status = 'active' AND (protocol_version IS NULL OR protocol_version = '') AND health_status NOT IN ('unhealthy', 'needs_address') THEN 1 ELSE 0 END) AS proto_unk_healthy_no_version
         FROM sites`,
      )
      .get() as Record<string, number | null>;

    // Single pass over `tool_stats_by_site JOIN sites` for tool totals and
    // unknown-reason buckets (replaces 3 separate join scans).
    const tRow = this.db
      .prepare(
        `SELECT
           COUNT(*) AS indexed_sites,
           COALESCE(SUM(t.tools_total), 0) AS total,
           MAX(t.updated_at) AS updated_at,
           COALESCE(SUM(t.hint_read_only), 0) AS hint_read_only,
           COALESCE(SUM(t.hint_write), 0) AS hint_write,
           COALESCE(SUM(t.hint_destructive), 0) AS hint_destructive,
           COALESCE(SUM(t.hint_idempotent), 0) AS hint_idempotent,
           COALESCE(SUM(t.hint_open_world), 0) AS hint_open_world,
           COALESCE(SUM(t.hint_unannotated), 0) AS hint_unannotated,
           COALESCE(SUM(t.cost_free), 0) AS cost_free,
           COALESCE(SUM(t.cost_partly_paid), 0) AS cost_partly_paid,
           COALESCE(SUM(t.cost_paid), 0) AS cost_paid,
           COALESCE(SUM(t.cost_unknown), 0) AS cost_unknown,
           COALESCE(SUM(t.cost_src_desc), 0) AS cost_src_desc,
           COALESCE(SUM(t.cost_src_model), 0) AS cost_src_model,
           COALESCE(SUM(t.cost_src_checked), 0) AS cost_src_checked,
           COALESCE(SUM(t.login_none), 0) AS login_none,
           COALESCE(SUM(t.login_oauth), 0) AS login_oauth,
           COALESCE(SUM(t.login_api_key), 0) AS login_api_key,
           COALESCE(SUM(t.login_required), 0) AS login_required,
           COALESCE(SUM(t.login_unknown), 0) AS login_unknown,
           COALESCE(SUM(t.login_src_desc), 0) AS login_src_desc,
           COALESCE(SUM(t.login_src_schema), 0) AS login_src_schema,
           COALESCE(SUM(t.login_src_probe), 0) AS login_src_probe,
           COALESCE(SUM(t.login_src_model), 0) AS login_src_model,
           COALESCE(SUM(t.login_src_checked), 0) AS login_src_checked,
           COALESCE(SUM(t.unlabeled_any), 0) AS unlabeled_any,
           COALESCE(SUM(t.unlabeled_both), 0) AS unlabeled_both,
           COALESCE(SUM(t.open_for_model), 0) AS open_for_model,
           COALESCE(SUM(t.decided_by_model), 0) AS decided_by_model,
           COALESCE(SUM(t.unreadable_for_model), 0) AS unreadable_for_model,
           SUM(CASE WHEN t.cost_unknown > 0 AND (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') THEN 1 ELSE 0 END) AS cost_down_sites,
           COALESCE(SUM(CASE WHEN t.cost_unknown > 0 AND (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') THEN t.cost_unknown ELSE 0 END), 0) AS cost_down_tools,
           SUM(CASE WHEN t.cost_unknown > 0 AND NOT (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') AND (COALESCE(s.auth_detected_level, '') = 'required' OR COALESCE(s.tools_crawl_status, '') = 'auth_required') THEN 1 ELSE 0 END) AS cost_login_wall_sites,
           COALESCE(SUM(CASE WHEN t.cost_unknown > 0 AND NOT (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') AND (COALESCE(s.auth_detected_level, '') = 'required' OR COALESCE(s.tools_crawl_status, '') = 'auth_required') THEN t.cost_unknown ELSE 0 END), 0) AS cost_login_wall_tools,
           SUM(CASE WHEN t.cost_unknown > 0 AND NOT (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') AND NOT (COALESCE(s.auth_detected_level, '') = 'required' OR COALESCE(s.tools_crawl_status, '') = 'auth_required') AND COALESCE(s.auth_detected_level, '') = 'partial' THEN 1 ELSE 0 END) AS cost_partial_sites,
           COALESCE(SUM(CASE WHEN t.cost_unknown > 0 AND NOT (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') AND NOT (COALESCE(s.auth_detected_level, '') = 'required' OR COALESCE(s.tools_crawl_status, '') = 'auth_required') AND COALESCE(s.auth_detected_level, '') = 'partial' THEN t.cost_unknown ELSE 0 END), 0) AS cost_partial_tools,
           SUM(CASE WHEN t.cost_unknown > 0 AND NOT (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') AND NOT (COALESCE(s.auth_detected_level, '') = 'required' OR COALESCE(s.tools_crawl_status, '') = 'auth_required') AND COALESCE(s.auth_detected_level, '') != 'partial' THEN 1 ELSE 0 END) AS cost_open_sites,
           COALESCE(SUM(CASE WHEN t.cost_unknown > 0 AND NOT (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') AND NOT (COALESCE(s.auth_detected_level, '') = 'required' OR COALESCE(s.tools_crawl_status, '') = 'auth_required') AND COALESCE(s.auth_detected_level, '') != 'partial' THEN t.cost_unknown ELSE 0 END), 0) AS cost_open_tools,
           SUM(CASE WHEN t.login_unknown > 0 AND (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') THEN 1 ELSE 0 END) AS login_down_sites,
           COALESCE(SUM(CASE WHEN t.login_unknown > 0 AND (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') THEN t.login_unknown ELSE 0 END), 0) AS login_down_tools,
           SUM(CASE WHEN t.login_unknown > 0 AND NOT (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') AND COALESCE(s.auth_detected_level, '') = 'partial' THEN 1 ELSE 0 END) AS login_partial_sites,
           COALESCE(SUM(CASE WHEN t.login_unknown > 0 AND NOT (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') AND COALESCE(s.auth_detected_level, '') = 'partial' THEN t.login_unknown ELSE 0 END), 0) AS login_partial_tools,
           SUM(CASE WHEN t.login_unknown > 0 AND NOT (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') AND COALESCE(s.auth_detected_level, '') != 'partial' THEN 1 ELSE 0 END) AS login_other_sites,
           COALESCE(SUM(CASE WHEN t.login_unknown > 0 AND NOT (s.health_status IN ('unhealthy', 'needs_address') OR COALESCE(s.tools_crawl_status, '') = 'failed') AND COALESCE(s.auth_detected_level, '') != 'partial' THEN t.login_unknown ELSE 0 END), 0) AS login_other_tools
         FROM tool_stats_by_site t
         JOIN sites s ON lower(s.name) = t.site_name
         WHERE s.status = 'active'`,
      )
      .get() as Record<string, number | string | null>;

    const fbAll = this.db
      .prepare(
        `SELECT COUNT(*) AS rows, COUNT(DISTINCT day) AS days, MAX(day) AS latest_day
         FROM tool_usage_daily`,
      )
      .get() as { rows: number; days: number; latest_day: string | null };

    const fb30 = this.db
      .prepare(
        `SELECT
           COUNT(DISTINCT install_hash) AS installs,
           COUNT(DISTINCT mcp_name) AS servers,
           COUNT(DISTINCT mcp_name || '|' || tool) AS tools,
           COALESCE(SUM(ok), 0) AS ok,
           COALESCE(SUM(empty), 0) AS empty,
           COALESCE(SUM(auth_wall), 0) AS auth_required,
           COALESCE(SUM(payment_wall), 0) AS payment_required,
           COALESCE(SUM(agent_error), 0) AS invalid_arguments,
           COALESCE(SUM(unreachable), 0) AS unreachable,
           COALESCE(SUM(server_error), 0) AS server_error,
           COALESCE(SUM(anon_ok), 0) AS anon_ok,
           COALESCE(SUM(anon_pay), 0) AS anon_pay,
           COALESCE(SUM(cred_pay), 0) AS cred_pay,
           COALESCE(SUM(auth_oauth), 0) AS auth_oauth,
           COALESCE(SUM(auth_api_key), 0) AS auth_api_key
         FROM tool_usage_daily
         WHERE day >= date('now', '-30 days')`,
      )
      .get() as Record<string, number | null>;

    const popAgg = { with_pop: sRow.with_pop, total_score: sRow.total_score };

    const topSites = this.db
      .prepare(
        `SELECT name, display_name, popularity, base_url
         FROM sites
         WHERE status = 'active' AND popularity > 0
         ORDER BY popularity DESC, name ASC
         LIMIT 10`,
      )
      .all() as Array<{ name: string; display_name: string; popularity: number; base_url: string }>;

    const protoRow = {
      v2026: sRow.proto_v2026,
      v2025: sRow.proto_v2025,
      other: sRow.proto_other,
      unknown: sRow.proto_unknown,
    };

    const discRow = this.db
      .prepare(`SELECT COUNT(*) AS domains, COALESCE(SUM(resolve_count), 0) AS resolves FROM domain_discoveries`)
      .get() as { domains: number | null; resolves: number | null };

    const authUnkRow = {
      unhealthy: sRow.auth_unk_unhealthy,
      needs_address: sRow.auth_unk_needs_address,
      other: sRow.auth_unk_other,
    };

    const protoUnkRow = {
      unhealthy: sRow.proto_unk_unhealthy,
      needs_address: sRow.proto_unk_needs_address,
      healthy_no_version: sRow.proto_unk_healthy_no_version,
    };

    const costReasonRow = {
      down_sites: tRow.cost_down_sites,
      down_tools: tRow.cost_down_tools,
      login_wall_sites: tRow.cost_login_wall_sites,
      login_wall_tools: tRow.cost_login_wall_tools,
      partial_sites: tRow.cost_partial_sites,
      partial_tools: tRow.cost_partial_tools,
      open_sites: tRow.cost_open_sites,
      open_tools: tRow.cost_open_tools,
    };

    const loginReasonRow = {
      down_sites: tRow.login_down_sites,
      down_tools: tRow.login_down_tools,
      partial_sites: tRow.login_partial_sites,
      partial_tools: tRow.login_partial_tools,
      other_sites: tRow.login_other_sites,
      other_tools: tRow.login_other_tools,
    };

    const active = Number(sRow.active) || 0;
    const indexedSites = Number(tRow.indexed_sites) || 0;

    const value: CatalogOverviewStats = {
      generatedAt: new Date(now).toISOString(),
      ecosystem: {
        servers: {
          active,
          inactive: Number(sRow.inactive) || 0,
          healthy: Number(sRow.healthy) || 0,
          unhealthy: Number(sRow.unhealthy) || 0,
          empty: Number(sRow.empty) || 0,
          needsAddress: Number(sRow.needs_address) || 0,
          unknownHealth: Number(sRow.unknown_health) || 0,
          authOpen: Number(sRow.auth_open) || 0,
          authPartial: Number(sRow.auth_partial) || 0,
          authRequired: Number(sRow.auth_required) || 0,
          authUnknown: Number(sRow.auth_unknown) || 0,
          toolsCrawlListed: Number(sRow.tools_crawl_listed) || 0,
          toolsCrawlAuthRequired: Number(sRow.tools_crawl_auth_required) || 0,
          toolsCrawlPaymentRequired: Number(sRow.tools_crawl_payment_required) || 0,
          protocols: {
            v2026: Number(protoRow.v2026) || 0,
            v2025: Number(protoRow.v2025) || 0,
            other: Number(protoRow.other) || 0,
            unknown: Number(protoRow.unknown) || 0,
          },
          discoveries: {
            domains: Number(discRow.domains) || 0,
            resolves: Number(discRow.resolves) || 0,
          },
        },
        unknownReasons: {
          siteAuth: {
            unhealthy: Number(authUnkRow.unhealthy) || 0,
            needsAddress: Number(authUnkRow.needs_address) || 0,
            other: Number(authUnkRow.other) || 0,
          },
          protocol: {
            unhealthy: Number(protoUnkRow.unhealthy) || 0,
            needsAddress: Number(protoUnkRow.needs_address) || 0,
            healthyNoVersion: Number(protoUnkRow.healthy_no_version) || 0,
          },
          cost: {
            downSites: Number(costReasonRow.down_sites) || 0,
            downToolCount: Number(costReasonRow.down_tools) || 0,
            loginWallSites: Number(costReasonRow.login_wall_sites) || 0,
            loginWallTools: Number(costReasonRow.login_wall_tools) || 0,
            partialSites: Number(costReasonRow.partial_sites) || 0,
            partialTools: Number(costReasonRow.partial_tools) || 0,
            openSites: Number(costReasonRow.open_sites) || 0,
            openTools: Number(costReasonRow.open_tools) || 0,
          },
          login: {
            downSites: Number(loginReasonRow.down_sites) || 0,
            downToolCount: Number(loginReasonRow.down_tools) || 0,
            partialSites: Number(loginReasonRow.partial_sites) || 0,
            partialTools: Number(loginReasonRow.partial_tools) || 0,
            otherSites: Number(loginReasonRow.other_sites) || 0,
            otherTools: Number(loginReasonRow.other_tools) || 0,
          },
        },
        tools: {
          indexedSites,
          total: Number(tRow.total) || 0,
          coveragePct: active > 0 ? Math.min(100, Math.round((indexedSites / active) * 1000) / 10) : 0,
          statsUpdatedAt: typeof tRow.updated_at === "string" ? tRow.updated_at : null,
          hints: {
            readOnly: Number(tRow.hint_read_only) || 0,
            write: Number(tRow.hint_write) || 0,
            destructive: Number(tRow.hint_destructive) || 0,
            idempotent: Number(tRow.hint_idempotent) || 0,
            openWorld: Number(tRow.hint_open_world) || 0,
            unannotated: Number(tRow.hint_unannotated) || 0,
          },
          cost: {
            free: Number(tRow.cost_free) || 0,
            partlyPaid: Number(tRow.cost_partly_paid) || 0,
            paid: Number(tRow.cost_paid) || 0,
            unknown: Number(tRow.cost_unknown) || 0,
          },
          costSources: {
            description: Number(tRow.cost_src_desc) || 0,
            decisionModel: Number(tRow.cost_src_model) || 0,
            checkedCall: Number(tRow.cost_src_checked) || 0,
          },
          login: {
            none: Number(tRow.login_none) || 0,
            oauth: Number(tRow.login_oauth) || 0,
            apiKey: Number(tRow.login_api_key) || 0,
            required: Number(tRow.login_required) || 0,
            unknown: Number(tRow.login_unknown) || 0,
          },
          loginSources: {
            description: Number(tRow.login_src_desc) || 0,
            inputSchema: Number(tRow.login_src_schema) || 0,
            serverProbe: Number(tRow.login_src_probe) || 0,
            decisionModel: Number(tRow.login_src_model) || 0,
            checkedCall: Number(tRow.login_src_checked) || 0,
          },
          backlog: {
            unlabeledAny: Number(tRow.unlabeled_any) || 0,
            unlabeledBoth: Number(tRow.unlabeled_both) || 0,
            openForModel: Number(tRow.open_for_model) || 0,
            decidedByModel: Number(tRow.decided_by_model) || 0,
            unreadableForModel: Number(tRow.unreadable_for_model) || 0,
          },
        },
      },
      internal: {
        feedback: {
          allTimeRows: Number(fbAll.rows) || 0,
          daysTracked: Number(fbAll.days) || 0,
          latestDay: fbAll.latest_day ?? null,
          last30d: {
            installs: Number(fb30.installs) || 0,
            servers: Number(fb30.servers) || 0,
            tools: Number(fb30.tools) || 0,
            outcomes: {
              ok: Number(fb30.ok) || 0,
              empty: Number(fb30.empty) || 0,
              authRequired: Number(fb30.auth_required) || 0,
              paymentRequired: Number(fb30.payment_required) || 0,
              invalidArguments: Number(fb30.invalid_arguments) || 0,
              toolNotFound: 0,
              unreachable: Number(fb30.unreachable) || 0,
              serverError: Number(fb30.server_error) || 0,
            },
            details: {
              anonOk: Number(fb30.anon_ok) || 0,
              anonPay: Number(fb30.anon_pay) || 0,
              credPay: Number(fb30.cred_pay) || 0,
              authOauth: Number(fb30.auth_oauth) || 0,
              authApiKey: Number(fb30.auth_api_key) || 0,
            },
          },
        },
        popularity: {
          sitesWithPopularity: Number(popAgg.with_pop) || 0,
          totalScore: Number(popAgg.total_score) || 0,
          topSites: topSites.map((r) => ({
            name: r.name,
            displayName: r.display_name,
            popularity: Number(r.popularity) || 0,
            baseUrl: r.base_url,
          })),
        },
      },
    };

    this.statsCache = { value, expiresAt: now + cacheMs };
    return value;
  }
}
