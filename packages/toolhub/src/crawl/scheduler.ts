// ---------------------------------------------------------------------------
// toolhub — Autonomous background crawl & sync scheduler
// ---------------------------------------------------------------------------
// Zero-dependency timer scheduler inside Toolhub:
//   - Daily MCP Registry crawl at a configured UTC hour (when enabled)
//   - Periodic health/tool check batches (when enabled)
//   - Periodic dirty-catalog → search index flush (whenever catalog has dirty rows)
// Respects search-first busy checks and cleanly tears down via stop().
// ---------------------------------------------------------------------------

import type { CatalogStore } from "../catalog/store.js";
import type { CatalogSyncer } from "../catalog/sync-to-index.js";
import type { RegistryCrawler } from "./registry-crawler.js";
import type { SiteChecker } from "./site-checker.js";

export interface SchedulerConfig {
  registryCrawlEnabled: boolean;
  registryCrawlHourUtc: number;
  healthChecksEnabled: boolean;
  healthCheckIntervalMin: number;
  healthCheckBatchSize: number;
  toolProbesEnabled: boolean;
  syncIntervalMin: number;
  isBusy?: () => boolean;
}

export class CrawlScheduler {
  private timers: ReturnType<typeof setInterval>[] = [];
  private lastRegistryDayUtc: string | null = null;
  private started = false;

  constructor(
    private readonly store: CatalogStore,
    private readonly syncer: CatalogSyncer,
    private readonly registryCrawler: RegistryCrawler,
    private readonly siteChecker: SiteChecker,
    private readonly cfg: SchedulerConfig,
    private readonly logger: Pick<Console, "info" | "warn" | "error"> = console,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;

    // 1. Daily registry crawl check (polls once per minute, runs once per UTC day at configured hour).
    if (this.cfg.registryCrawlEnabled) {
      const regTimer = setInterval(() => {
        const now = new Date();
        const day = now.toISOString().slice(0, 10);
        if (now.getUTCHours() !== this.cfg.registryCrawlHourUtc) return;
        if (this.lastRegistryDayUtc === day) return;
        if (this.registryCrawler.isRunning()) return;
        this.lastRegistryDayUtc = day;
        void this.registryCrawler
          .crawlAll({ mode: "auto", syncAfter: true })
          .then((runs) => {
            for (const r of runs) {
              this.logger.info(
                `[crawl-scheduler] Registry crawl (${r.mode}) complete: upserted=${r.upserted} left=${r.left} returned=${r.returned}`,
              );
            }
          })
          .catch((err) => this.logger.error("[crawl-scheduler] Registry crawl failed:", err));
      }, 60_000);
      regTimer.unref();
      this.timers.push(regTimer);
    }

    // 2. Periodic site health & tool check batch.
    if (this.cfg.healthChecksEnabled) {
      const intervalMs = Math.max(1, this.cfg.healthCheckIntervalMin) * 60_000;
      const chkTimer = setInterval(() => {
        if (this.siteChecker.isRunning() || this.cfg.isBusy?.()) return;
        void this.siteChecker
          .runDueChecks({
            limit: this.cfg.healthCheckBatchSize,
            probeTools: this.cfg.toolProbesEnabled,
            syncAfter: true,
          })
          .then((stats) => {
            if (stats && stats.checked > 0) {
              this.logger.info(
                `[crawl-scheduler] Site checks: checked=${stats.checked} reachable=${stats.reachable} failed=${stats.failed} toolsProbed=${stats.toolsProbed}`,
              );
            }
          })
          .catch((err) => this.logger.error("[crawl-scheduler] Site check batch failed:", err));
      }, intervalMs);
      chkTimer.unref();
      this.timers.push(chkTimer);
    }

    // 3. Periodic dirty-catalog → search index flush (picks up discovery/manual edits).
    const syncMs = Math.max(1, this.cfg.syncIntervalMin) * 60_000;
    const syncTimer = setInterval(() => {
      if (this.syncer.isRunning() || this.cfg.isBusy?.()) return;
      const stats = this.store.getStats();
      if (stats.dirtySites === 0) return;
      void this.syncer
        .sync()
        .then((res) => {
          if (res.upserted > 0 || res.removed > 0) {
            this.logger.info(
              `[crawl-scheduler] Catalog sync: upserted=${res.upserted} removed=${res.removed} (${res.durationMs}ms)`,
            );
          }
        })
        .catch((err) => this.logger.error("[crawl-scheduler] Catalog sync failed:", err));
    }, syncMs);
    syncTimer.unref();
    this.timers.push(syncTimer);
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.started = false;
  }

  getStatus() {
    return {
      started: this.started,
      registryCrawlEnabled: this.cfg.registryCrawlEnabled,
      registryCrawlHourUtc: this.cfg.registryCrawlHourUtc,
      registryCrawlRunning: this.registryCrawler.isRunning(),
      healthChecksEnabled: this.cfg.healthChecksEnabled,
      healthCheckIntervalMin: this.cfg.healthCheckIntervalMin,
      healthChecksRunning: this.siteChecker.isRunning(),
      toolProbesEnabled: this.cfg.toolProbesEnabled,
      syncRunning: this.syncer.isRunning(),
    };
  }
}
