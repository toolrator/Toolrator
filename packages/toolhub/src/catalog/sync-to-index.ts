// ---------------------------------------------------------------------------
// toolhub — In-process Catalog → Search Index synchronizer
// ---------------------------------------------------------------------------
// Translates CatalogStore sites + tool_checks into canonical SearchDocuments
// and pushes incremental updates or removals straight into SearchService.
// No external HTTP orchestrator required.
// ---------------------------------------------------------------------------

import type { SearchDocument } from "../adapters/types.js";
import type { SearchService } from "../search-service.js";
import { CHECK_OUTCOMES, type CheckedCall } from "../checked-call.js";
import { clientTypesFromStore, resolveAuthGating } from "../crawl/auth-gating.js";
import { inSearch } from "../crawl/lifecycle.js";
import type { CatalogSite, CatalogStore, ToolCheckRecord } from "./store.js";

export interface SyncReport {
  upserted: number;
  removed: number;
  skipped: number;
  fullReindex: boolean;
  durationMs: number;
}

function attachCheckedCalls(
  capabilities: Record<string, unknown> | null,
  checks: ToolCheckRecord[],
): Record<string, unknown> | undefined {
  if (!capabilities) return undefined;
  if (checks.length === 0 || !Array.isArray(capabilities.tools)) return capabilities;
  const byTool = new Map<string, CheckedCall>();
  for (const r of checks) {
    if (!r.probeOutcome || !(CHECK_OUTCOMES as readonly string[]).includes(r.probeOutcome)) continue;
    if (!r.probedAt || Number.isNaN(Date.parse(r.probedAt))) continue;
    byTool.set(r.toolName, {
      outcome: r.probeOutcome as CheckedCall["outcome"],
      at: new Date(Date.parse(r.probedAt)).toISOString(),
    });
  }
  if (byTool.size === 0) return capabilities;
  return {
    ...capabilities,
    tools: (capabilities.tools as unknown[]).map((t) => {
      if (!t || typeof t !== "object") return t;
      const name = (t as { name?: unknown }).name;
      const chk = typeof name === "string" ? byTool.get(name) : undefined;
      return chk ? { ...(t as Record<string, unknown>), checked_call: chk } : t;
    }),
  };
}

export function siteToSearchDocument(
  site: CatalogSite,
  checks: ToolCheckRecord[],
): SearchDocument {
  const auth = resolveAuthGating({
    authLevel: site.authLevel,
    authDetectedLevel: site.authDetectedLevel,
    authDetectedMethods: site.authDetectedMethods,
  });
  const oauthClients = clientTypesFromStore(site.oauthClients);
  const capabilities = attachCheckedCalls(site.capabilities, checks);

  let newestMs = Date.parse(site.updatedAt) || Date.now();
  if (site.capabilitiesFetchedAt) {
    const capMs = Date.parse(site.capabilitiesFetchedAt);
    if (Number.isFinite(capMs)) newestMs = Math.max(newestMs, capMs);
  }
  for (const c of checks) {
    if (c.probedAt) {
      const pMs = Date.parse(c.probedAt);
      if (Number.isFinite(pMs)) newestMs = Math.max(newestMs, pMs);
    }
  }

  return {
    mcp_name: site.name,
    display_name: site.displayName,
    ...(site.description ? { description: site.description } : {}),
    tags: site.tags,
    provider: site.provider,
    ...(site.docsUrl ? { docs_url: site.docsUrl } : {}),
    ...(site.homepageUrl ? { homepage_url: site.homepageUrl } : {}),
    base_url: site.baseUrl,
    ...(site.protocolVersion ? { protocol_version: site.protocolVersion } : {}),
    ...(capabilities ? { capabilities } : {}),
    health_status: site.healthStatus,
    verified: site.verified,
    popularity: site.popularity,
    auth_status: auth.status,
    auth_source: auth.source,
    auth_methods: auth.methods,
    ...(oauthClients !== undefined ? { oauth_clients: oauthClients } : {}),
    ...(site.urlVariables && site.urlVariables.length > 0
      ? { url_variables: site.urlVariables }
      : {}),
    checks: {
      health_checked_at: site.lastHealthCheckAt,
      tools_listed: site.toolsCrawlStatus,
      tools_listed_at: site.lastToolsCheckAt,
      auth_checked_at: site.authCheckedAt,
      ...(site.unusableSince
        ? { unusable_since: site.unusableSince, unusable_reason: site.unusableReason ?? "unreachable" }
        : {}),
      last_ok_at: site.lastOkCheckAt,
    },
    updated_at: new Date(newestMs).toISOString(),
  };
}

export class CatalogSyncer {
  private active: Promise<SyncReport> | null = null;

  constructor(
    private readonly store: CatalogStore,
    private readonly service: SearchService,
    private readonly logger: Pick<Console, "info" | "warn" | "error"> = console,
  ) {}

  isRunning(): boolean {
    return this.active !== null;
  }

  /** Sync dirty catalog entries (or all entries if `full: true`) into SearchService. */
  async sync(opts: { full?: boolean; batchSize?: number; now?: Date } = {}): Promise<SyncReport> {
    if (this.active) return this.active;
    const work = this.runSync(opts).finally(() => {
      this.active = null;
    });
    this.active = work;
    return work;
  }

  /** Immediately push or remove one site in the search index. */
  async syncOne(name: string, now: Date = new Date()): Promise<{ indexed: boolean; removed: boolean }> {
    const site = this.store.getSite(name);
    if (!site || !inSearch({ status: site.status, unusableSince: site.unusableSince ? new Date(site.unusableSince) : null }, now)) {
      try {
        await this.service.indexer.remove(name);
      } catch {
        /* absent in index is fine */
      }
      if (site) this.store.markIndexed([name], now.toISOString());
      this.service.clearCache();
      return { indexed: false, removed: true };
    }
    const doc = siteToSearchDocument(site, this.store.getToolChecks(name));
    await this.service.indexer.indexBatch([doc], true);
    this.store.markIndexed([name], now.toISOString());
    this.service.clearCache();
    return { indexed: true, removed: false };
  }

  private async runSync(opts: { full?: boolean; batchSize?: number; now?: Date }): Promise<SyncReport> {
    const started = Date.now();
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();
    const batchSize = Math.max(1, Math.min(opts.batchSize ?? 100, 500));

    // Check if embedding fingerprint changed and a full reindex is needed.
    let full = opts.full === true;
    if (!full) {
      try {
        const health = await this.service.health();
        if (health.embedding?.needsReindex && this.store.getStats(now).searchableSites > 0) {
          full = true;
        }
      } catch {
        /* proceed with incremental sync */
      }
    }

    const candidates = full ? this.store.getAllSites() : this.store.getDirtySites(2000);
    const toIndex: { name: string; doc: SearchDocument }[] = [];
    const toRemove: string[] = [];

    for (const site of candidates) {
      const searchable = inSearch(
        {
          status: site.status,
          unusableSince: site.unusableSince ? new Date(site.unusableSince) : null,
        },
        now,
      );
      if (searchable) {
        toIndex.push({
          name: site.name,
          doc: siteToSearchDocument(site, this.store.getToolChecks(site.name)),
        });
      } else {
        toRemove.push(site.name);
      }
    }

    // Also remove any forwarded old names from the search index.
    const forwarded = this.store.getForwardedNames();
    for (const oldName of forwarded) {
      if (!toRemove.includes(oldName)) toRemove.push(oldName);
    }

    let upserted = 0;
    let skipped = 0;
    let removed = 0;

    if (full && toIndex.length > 0) {
      const res = await this.service.indexer.reindex(toIndex.map((x) => x.doc));
      upserted = res.indexed;
      skipped = res.skipped;
      await this.service.recordEmbeddingFingerprint();
      this.store.markIndexed(
        toIndex.map((x) => x.name),
        nowIso,
      );
    } else if (toIndex.length > 0) {
      for (let i = 0; i < toIndex.length; i += batchSize) {
        const slice = toIndex.slice(i, i + batchSize);
        const isLast = i + batchSize >= toIndex.length;
        const res = await this.service.indexer.indexBatch(
          slice.map((x) => x.doc),
          true,
          { more: !isLast },
        );
        upserted += res.indexed;
        skipped += res.skipped;
        this.store.markIndexed(
          slice.map((x) => x.name),
          nowIso,
        );
      }
    }

    for (const name of toRemove) {
      try {
        await this.service.indexer.remove(name);
        removed++;
      } catch (err) {
        this.logger.warn(`[catalog-sync] Failed to remove "${name}":`, err);
      }
      if (this.store.getSite(name)) {
        this.store.markIndexed([name], nowIso);
      }
    }

    if (upserted > 0 || removed > 0) {
      this.service.clearCache();
    }

    return {
      upserted,
      removed,
      skipped,
      fullReindex: full && toIndex.length > 0,
      durationMs: Date.now() - started,
    };
  }
}
