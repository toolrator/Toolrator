// ---------------------------------------------------------------------------
// toolhub — Self-Healing Index Maintenance
// ---------------------------------------------------------------------------
// Keeps the search backend fast and compact automatically over months of
// incremental syncs, deletes, and rebuilds:
//   1. Removes orphaned `*_stage_*` indexes left by aborted replaceAll() runs.
//   2. Prunes old finished tasks so task history never bloats LMDB.
//   3. Monitors index fragmentation (indexSize vs usedIndexSize) and runs
//      native zero-downtime compaction (POST /indexes/{uid}/compact on
//      Meilisearch v1.23+) during quiet windows when waste exceeds thresholds.
//
// Safe on older Meilisearch versions: missing metrics or 404/405 compaction
// endpoints are detected cleanly and skipped without failing the service.
// ---------------------------------------------------------------------------

import type { IndexStorageStats, SearchAdapter } from "./adapters/types.js";

const MiB = 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;

export interface MaintenanceOptions {
  /** How often to run automatic maintenance (minutes, default 360 = 6h). */
  intervalMinutes: number;
  /** Delay before the first automatic check after boot (ms, default 5 min). */
  initialDelayMs?: number;
  /** Minimum wasted fraction (0..1) before compacting an index (default 0.30). */
  compactMinWasteRatio: number;
  /** Minimum reclaimable bytes before compacting an index (default 256 MiB). */
  compactMinWasteBytes: number;
  /** Delete finished tasks older than this many hours (default 24). */
  taskRetentionHours: number;
  /** Delete orphaned staging indexes older than this many hours (default 24). */
  staleStagingMaxAgeHours: number;
  /** Returns true when live traffic or admin writes should postpone compaction. */
  isBusy?: () => boolean;
}

export interface CompactedIndexReport {
  uid: string;
  beforeBytes: number;
  afterBytes: number;
  reclaimedBytes: number;
}

export interface IndexWasteSummary {
  uid: string;
  numberOfDocuments: number;
  indexSizeBytes?: number;
  usedIndexSizeBytes?: number;
  wastedBytes?: number;
  wasteRatio?: number;
}

export interface MaintenanceRunReport {
  startedAt: string;
  finishedAt: string;
  skippedReason?: string;
  staleStagingRemoved: string[];
  tasksPruned: boolean;
  compactionSupported: boolean;
  compacted: CompactedIndexReport[];
  indexes: IndexWasteSummary[];
  errors: string[];
}

export interface MaintenanceStatus {
  enabled: boolean;
  running: boolean;
  compactionSupported: boolean | null;
  intervalMinutes: number;
  lastRunAt: string | null;
  lastReport: MaintenanceRunReport | null;
}

function summarizeIndex(stat: IndexStorageStats): IndexWasteSummary {
  if (typeof stat.indexSize === "number" && typeof stat.usedIndexSize === "number" && stat.indexSize > 0) {
    const wastedBytes = Math.max(0, stat.indexSize - stat.usedIndexSize);
    return {
      uid: stat.uid,
      numberOfDocuments: stat.numberOfDocuments,
      indexSizeBytes: stat.indexSize,
      usedIndexSizeBytes: stat.usedIndexSize,
      wastedBytes,
      wasteRatio: Number((wastedBytes / stat.indexSize).toFixed(4)),
    };
  }
  return {
    uid: stat.uid,
    numberOfDocuments: stat.numberOfDocuments,
    ...(typeof stat.indexSize === "number" ? { indexSizeBytes: stat.indexSize } : {}),
    ...(typeof stat.usedIndexSize === "number" ? { usedIndexSizeBytes: stat.usedIndexSize } : {}),
  };
}

export class IndexMaintenance {
  private timer: ReturnType<typeof setInterval> | null = null;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private compactionSupported: boolean | null = null;
  private lastReport: MaintenanceRunReport | null = null;

  constructor(
    private readonly adapter: SearchAdapter,
    private readonly options: MaintenanceOptions,
    private readonly logger: Pick<Console, "info" | "warn" | "error"> = console,
  ) {}

  start(): void {
    if (this.timer || this.initialTimer) return;
    const intervalMs = Math.max(60_000, this.options.intervalMinutes * 60_000);
    const initialDelayMs = this.options.initialDelayMs ?? Math.min(5 * 60_000, intervalMs);

    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.runOnce().catch((err) => {
        this.logger.warn("[maintenance] Scheduled maintenance failed:", err);
      });
    }, initialDelayMs);
    this.initialTimer.unref?.();

    this.timer = setInterval(() => {
      void this.runOnce().catch((err) => {
        this.logger.warn("[maintenance] Scheduled maintenance failed:", err);
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getStatus(enabled = true): MaintenanceStatus {
    return {
      enabled,
      running: this.running,
      compactionSupported: this.compactionSupported,
      intervalMinutes: this.options.intervalMinutes,
      lastRunAt: this.lastReport?.finishedAt ?? null,
      lastReport: this.lastReport,
    };
  }

  /**
   * Executes one maintenance cycle. Safe to call manually via POST /admin/maintenance.
   * When `forceCompact` is true, compacts all managed indexes regardless of thresholds.
   */
  async runOnce(opts: { forceCompact?: boolean; ignoreBusy?: boolean } = {}): Promise<MaintenanceRunReport> {
    const startedAt = new Date().toISOString();
    if (this.running) {
      return {
        startedAt,
        finishedAt: new Date().toISOString(),
        skippedReason: "already_running",
        staleStagingRemoved: [],
        tasksPruned: false,
        compactionSupported: this.compactionSupported ?? false,
        compacted: [],
        indexes: this.lastReport?.indexes ?? [],
        errors: [],
      };
    }

    if (!opts.ignoreBusy && this.options.isBusy?.()) {
      return {
        startedAt,
        finishedAt: new Date().toISOString(),
        skippedReason: "service_busy",
        staleStagingRemoved: [],
        tasksPruned: false,
        compactionSupported: this.compactionSupported ?? false,
        compacted: [],
        indexes: this.lastReport?.indexes ?? [],
        errors: [],
      };
    }

    this.running = true;
    const staleStagingRemoved: string[] = [];
    const compacted: CompactedIndexReport[] = [];
    const errors: string[] = [];
    let tasksPruned = false;
    let indexes: IndexWasteSummary[] = [];

    try {
      // 1. Clean orphaned staging indexes left by crashed replaceAll() runs.
      if (this.adapter.cleanupStaleStagingIndexes) {
        try {
          const removed = await this.adapter.cleanupStaleStagingIndexes(
            this.options.staleStagingMaxAgeHours * HOUR_MS,
          );
          staleStagingRemoved.push(...removed);
          if (removed.length > 0) {
            this.logger.info(`[maintenance] Removed ${removed.length} stale staging index(es): ${removed.join(", ")}`);
          }
        } catch (err) {
          const msg = `staging cleanup: ${err instanceof Error ? err.message : String(err)}`;
          errors.push(msg);
          this.logger.warn(`[maintenance] ${msg}`);
        }
      }

      // 2. Prune finished tasks older than retention window.
      if (this.adapter.pruneFinishedTasks) {
        try {
          const cutoff = new Date(Date.now() - this.options.taskRetentionHours * HOUR_MS);
          tasksPruned = await this.adapter.pruneFinishedTasks(cutoff);
        } catch (err) {
          const msg = `task pruning: ${err instanceof Error ? err.message : String(err)}`;
          errors.push(msg);
          this.logger.warn(`[maintenance] ${msg}`);
        }
      }

      // 3. Measure index fragmentation and compact when worthwhile.
      if (this.adapter.getStorageStats) {
        let stats = await this.adapter.getStorageStats();
        indexes = stats.map(summarizeIndex);

        const hasSizeMetrics = stats.some(
          (s) => typeof s.indexSize === "number" && typeof s.usedIndexSize === "number",
        );

        if (this.adapter.compactIndex && (opts.forceCompact || hasSizeMetrics)) {
          const busyQueue = this.adapter.hasActiveTasks ? await this.adapter.hasActiveTasks() : false;
          if (busyQueue && !opts.ignoreBusy) {
            this.logger.info("[maintenance] Backend has active tasks; deferring compaction");
          } else {
            let anyCompacted = false;
            for (const stat of stats) {
              if (stat.isIndexing && !opts.ignoreBusy) continue;
              const before = stat.indexSize ?? 0;
              const used = stat.usedIndexSize ?? 0;
              const wasted = Math.max(0, before - used);
              const ratio = before > 0 ? wasted / before : 0;

              const shouldCompact =
                opts.forceCompact === true ||
                (typeof stat.indexSize === "number" &&
                  typeof stat.usedIndexSize === "number" &&
                  ratio >= this.options.compactMinWasteRatio &&
                  wasted >= this.options.compactMinWasteBytes);

              if (!shouldCompact) continue;

              const result = await this.adapter.compactIndex(stat.uid);
              if (result === "unsupported") {
                if (this.compactionSupported !== false) {
                  this.logger.info(
                    "[maintenance] Backend does not support native index compaction (upgrade Meilisearch to v1.23+)",
                  );
                }
                this.compactionSupported = false;
                break;
              }
              this.compactionSupported = true;
              anyCompacted = true;
              compacted.push({
                uid: stat.uid,
                beforeBytes: before,
                afterBytes: before, // updated after re-reading stats below
                reclaimedBytes: 0,
              });
            }

            if (anyCompacted) {
              stats = await this.adapter.getStorageStats();
              indexes = stats.map(summarizeIndex);
              const afterByUid = new Map(stats.map((s) => [s.uid, s.indexSize ?? 0]));
              for (const entry of compacted) {
                const after = afterByUid.get(entry.uid) ?? entry.beforeBytes;
                entry.afterBytes = after;
                entry.reclaimedBytes = Math.max(0, entry.beforeBytes - after);
                this.logger.info(
                  `[maintenance] Compacted "${entry.uid}": ${Math.round(entry.beforeBytes / MiB)} MiB -> ` +
                    `${Math.round(after / MiB)} MiB (reclaimed ${Math.round(entry.reclaimedBytes / MiB)} MiB)`,
                );
              }
            } else if (hasSizeMetrics && this.compactionSupported === null) {
              this.compactionSupported = true;
            }
          }
        } else if (!hasSizeMetrics && this.compactionSupported === null) {
          this.compactionSupported = false;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(msg);
      this.logger.warn(`[maintenance] Maintenance run error: ${msg}`);
    } finally {
      this.running = false;
    }

    const report: MaintenanceRunReport = {
      startedAt,
      finishedAt: new Date().toISOString(),
      staleStagingRemoved,
      tasksPruned,
      compactionSupported: this.compactionSupported ?? false,
      compacted,
      indexes,
      errors,
    };
    this.lastReport = report;
    return report;
  }
}
