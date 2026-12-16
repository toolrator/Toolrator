// ---------------------------------------------------------------------------
// toolhub — Cached, abuse-bounded domain discovery resolver
// ---------------------------------------------------------------------------
// Backed by Toolhub's CatalogStore:
//   - positive results cached in SQLite (6 h) & counted by demand
//   - negative results cached in memory only (30 min, bounded)
//   - concurrent requests for one domain share a single probe
//   - per-minute live probe budget prevents outbound amplification
//   - optional auto-seeding of discovered endpoints into Toolhub's catalog
// ---------------------------------------------------------------------------

import { discoverDomain, type DomainDiscovery } from "./discover.js";
import { normalizeDomain } from "./domain.js";
import { sanitizeName, MAX_SITE_NAME } from "../crawl/registry-rules.js";
import type { CatalogStore } from "../catalog/store.js";

export interface ResolveOutcome {
  result: DomainDiscovery;
  cached: boolean;
  ageSec: number;
  stale: boolean;
  busy?: boolean;
  /** The requested string is not a public domain; nothing was probed. */
  invalid?: boolean;
}

export interface ResolverConfig {
  positiveTtlMs: number;
  negativeTtlMs: number;
  maxNegativeEntries: number;
  maxLivePerMinute: number;
  /** When true, newly discovered endpoints are automatically seeded into the catalog. */
  autoSeedCatalog: boolean;
}

export const DEFAULT_RESOLVER_CONFIG: ResolverConfig = {
  positiveTtlMs: 6 * 60 * 60 * 1000,
  negativeTtlMs: 30 * 60 * 1000,
  maxNegativeEntries: 5000,
  maxLivePerMinute: 40,
  autoSeedCatalog: false,
};

export class DomainResolver {
  private negatives = new Map<string, { result: DomainDiscovery; at: number }>();
  private inflight = new Map<string, Promise<DomainDiscovery>>();
  private liveStamps: number[] = [];

  constructor(
    private readonly store: CatalogStore,
    private readonly cfg: ResolverConfig = DEFAULT_RESOLVER_CONFIG,
    private readonly probe: (domain: string) => Promise<DomainDiscovery> = (d) => discoverDomain(d),
    private readonly clock: () => number = () => Date.now(),
  ) {}

  private takeLiveBudget(): boolean {
    const now = this.clock();
    this.liveStamps = this.liveStamps.filter((t) => now - t < 60_000);
    if (this.liveStamps.length >= this.cfg.maxLivePerMinute) return false;
    this.liveStamps.push(now);
    return true;
  }

  private rememberNegative(domain: string, result: DomainDiscovery): void {
    if (this.negatives.size >= this.cfg.maxNegativeEntries) {
      const oldest = this.negatives.keys().next().value;
      if (oldest !== undefined) this.negatives.delete(oldest);
    }
    this.negatives.set(domain, { result, at: this.clock() });
  }

  private seedCatalogFromDiscovery(result: DomainDiscovery): void {
    if (!this.cfg.autoSeedCatalog || !result.found) return;
    const byUrl = this.store.getExistingByNormalizedUrl();
    const nowIso = new Date(this.clock()).toISOString();
    for (let i = 0; i < result.endpoints.length; i++) {
      const ep = result.endpoints[i];
      const normUrl = ep.url.replace(/\/+$/, "");
      if (byUrl.has(normUrl)) continue;
      const slugBase = ep.name
        ? sanitizeName(ep.name)
        : sanitizeName(i === 0 ? result.domain : `${result.domain}-${i + 1}`);
      const name = `discovered/${slugBase}`.slice(0, MAX_SITE_NAME);
      if (this.store.getSite(name)) continue;
      this.store.upsertSite(
        {
          name,
          displayName: ep.title ?? ep.name ?? result.domain,
          description: ep.description,
          baseUrl: normUrl,
          homepageUrl: `https://${result.domain}`,
          provider: result.domain,
          tags: ep.tags.slice(0, 10),
          status: "active",
          source: "discovery",
          managed: false,
          authLevel: ep.requiredHeaders.some((h) => /^authorization$/i.test(h)) ? "required" : null,
          protocolVersion: ep.protocolVersions[0] ?? null,
        },
        nowIso,
      );
      byUrl.set(normUrl, { name });
    }
  }

  async resolve(rawDomain: string): Promise<ResolveOutcome> {
    const domain = normalizeDomain(rawDomain);
    if (!domain) {
      // Never probe invalid/private names (no outbound work, no budget used).
      return {
        result: {
          domain: rawDomain.trim(),
          host: rawDomain.trim(),
          probedAt: new Date(this.clock()).toISOString(),
          found: false,
          endpoints: [],
          otherArtifacts: [],
          ucp: null,
          checks: [],
        },
        cached: false,
        ageSec: 0,
        stale: false,
        invalid: true,
      };
    }
    const now = this.clock();

    const neg = this.negatives.get(domain);
    if (neg && now - neg.at < this.cfg.negativeTtlMs) {
      return {
        result: neg.result,
        cached: true,
        ageSec: Math.round((now - neg.at) / 1000),
        stale: false,
      };
    }

    const stored = this.store.getDomainDiscovery(domain);
    if (stored) {
      const age = now - Date.parse(stored.lastProbedAt);
      if (age < this.cfg.positiveTtlMs) {
        try {
          this.store.touchDomainDiscovery(domain);
        } catch {
          /* demand counter is best-effort */
        }
        return {
          result: stored.result,
          cached: true,
          ageSec: Math.round(age / 1000),
          stale: false,
        };
      }
    }

    const running = this.inflight.get(domain);
    if (running) {
      const result = await running;
      return { result, cached: false, ageSec: 0, stale: false };
    }

    if (!this.takeLiveBudget()) {
      if (stored) {
        return {
          result: stored.result,
          cached: true,
          ageSec: Math.round((now - Date.parse(stored.lastProbedAt)) / 1000),
          stale: true,
        };
      }
      return {
        result: {
          domain,
          host: domain,
          probedAt: new Date(now).toISOString(),
          found: false,
          endpoints: [],
          otherArtifacts: [],
          ucp: null,
          checks: [],
        },
        cached: false,
        ageSec: 0,
        stale: false,
        busy: true,
      };
    }

    const promise = this.probe(domain)
      .then((result) => {
        if (result.found) {
          this.store.putDomainDiscovery(result, new Date(this.clock()).toISOString());
          this.negatives.delete(domain);
          this.seedCatalogFromDiscovery(result);
        } else {
          this.rememberNegative(domain, result);
        }
        return result;
      })
      .finally(() => this.inflight.delete(domain));

    this.inflight.set(domain, promise);
    const result = await promise;
    return { result, cached: false, ageSec: 0, stale: false };
  }

  getStats() {
    return this.store.getDiscoveryStats();
  }
}
