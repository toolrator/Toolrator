// ---------------------------------------------------------------------------
// toolhub — Self-contained runtime factory
// ---------------------------------------------------------------------------
// Bundles the embedded CatalogStore, CatalogSyncer, RegistryCrawler,
// SiteChecker, DomainResolver, and CrawlScheduler so server.ts and tests
// can wire a complete autonomous Toolhub instance in one call.
// ---------------------------------------------------------------------------

import type { SearchEngineConfig } from "./config.js";
import type { SearchService } from "./search-service.js";
import { CatalogStore } from "./catalog/store.js";
import { CatalogSyncer } from "./catalog/sync-to-index.js";
import { RegistryCrawler } from "./crawl/registry-crawler.js";
import { SiteChecker } from "./crawl/site-checker.js";
import { CrawlScheduler } from "./crawl/scheduler.js";
import { DEFAULT_RESOLVER_CONFIG, DomainResolver } from "./discovery/resolver.js";
import { discoverDomain, type DomainDiscovery } from "./discovery/discover.js";

export interface ToolhubRuntime {
  store: CatalogStore;
  syncer: CatalogSyncer;
  registryCrawler: RegistryCrawler;
  siteChecker: SiteChecker;
  resolver: DomainResolver;
  scheduler: CrawlScheduler;
  close(): void;
}

export interface RuntimeOverrides {
  dbPath?: string;
  allowLoopback?: boolean;
  isBusy?: () => boolean;
  discoveryProbe?: (domain: string) => Promise<DomainDiscovery>;
  logger?: Pick<Console, "info" | "warn" | "error">;
}

export function createToolhubRuntime(
  service: SearchService,
  config: SearchEngineConfig,
  overrides: RuntimeOverrides = {},
): ToolhubRuntime {
  const logger = overrides.logger ?? console;
  const store = new CatalogStore(overrides.dbPath ?? config.stateDbPath);
  const syncer = new CatalogSyncer(store, service, logger);
  const registryCrawler = new RegistryCrawler(store, syncer, config.registryUrls, logger);
  const siteChecker = new SiteChecker(
    store,
    syncer,
    {
      probeTools: config.toolProbesEnabled,
      allowLoopback: overrides.allowLoopback,
    },
    logger,
  );
  const resolver = new DomainResolver(
    store,
    {
      ...DEFAULT_RESOLVER_CONFIG,
      autoSeedCatalog: config.discoveryAutoSeed,
    },
    overrides.discoveryProbe ?? ((d) => discoverDomain(d)),
  );
  const scheduler = new CrawlScheduler(
    store,
    syncer,
    registryCrawler,
    siteChecker,
    {
      registryCrawlEnabled: config.registryCrawlEnabled,
      registryCrawlHourUtc: config.registryCrawlHourUtc,
      healthChecksEnabled: config.healthChecksEnabled,
      healthCheckIntervalMin: config.healthCheckIntervalMin,
      healthCheckBatchSize: config.healthCheckBatchSize,
      toolProbesEnabled: config.toolProbesEnabled,
      syncIntervalMin: config.catalogSyncIntervalMin,
      isBusy: overrides.isBusy,
    },
    logger,
  );

  let closed = false;
  return {
    store,
    syncer,
    registryCrawler,
    siteChecker,
    resolver,
    scheduler,
    close() {
      if (closed) return;
      closed = true;
      scheduler.stop();
      store.close();
    },
  };
}
