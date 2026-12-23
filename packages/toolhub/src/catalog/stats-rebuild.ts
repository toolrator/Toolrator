// ---------------------------------------------------------------------------
// toolhub — Chunked one-time/manual rebuild of `tool_stats_by_site`
// ---------------------------------------------------------------------------
// Walks the live search index in small pages, yields between pages so search
// traffic and health checks stay responsive, and writes per-site aggregate
// rows into SQLite. Normal operation updates rows incrementally on sync and
// label runs, so this only needs to run once after upgrading or on manual
// request from the admin page.
// ---------------------------------------------------------------------------

import type { LabelStore, LabelToolDoc } from "../adapters/types.js";
import { CHECK_OUTCOMES, type CheckedCall, type CheckOutcome } from "../checked-call.js";
import type { CatalogStore } from "./store.js";
import { computeSiteToolStats, type StatsRebuildStatus } from "./tool-stats.js";

const VALID_OUTCOMES = new Set<string>(CHECK_OUTCOMES);

const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export class StatsRebuilder {
  private status: StatsRebuildStatus = {
    running: false,
    processed: 0,
    total: 0,
    startedAt: null,
    finishedAt: null,
    error: null,
  };
  private activePromise: Promise<StatsRebuildStatus> | null = null;

  constructor(
    private readonly store: CatalogStore,
    private readonly labelStore: LabelStore,
    private readonly logger: Pick<Console, "info" | "warn" | "error"> = console,
    private readonly pageSize = 100,
  ) {}

  getStatus(): StatsRebuildStatus {
    return { ...this.status };
  }

  isRunning(): boolean {
    return this.status.running;
  }

  start(): Promise<StatsRebuildStatus> {
    if (this.activePromise) return this.activePromise;
    this.status = {
      running: true,
      processed: 0,
      total: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
    };
    this.activePromise = this.run()
      .finally(() => {
        this.activePromise = null;
      });
    return this.activePromise;
  }

  private async run(): Promise<StatsRebuildStatus> {
    try {
      const total = await this.labelStore.labelServerCount();
      this.status.total = total;
      let offset = 0;

      while (offset < total) {
        const servers = await this.labelStore.listServersForLabeling(offset, this.pageSize);
        if (servers.length === 0) break;

        const names = servers.map((s) => s.mcp_name);
        const toolDocs = await this.labelStore.listToolDocsForLabeling(names);
        const byServer = new Map<string, LabelToolDoc[]>();
        for (const td of toolDocs) {
          const key = td.server_mcp_name.toLowerCase();
          let list = byServer.get(key);
          if (!list) {
            list = [];
            byServer.set(key, list);
          }
          list.push(td);
        }

        const nowIso = new Date().toISOString();
        const rows = servers.map((server) => {
          const checkMap = new Map<string, CheckedCall>();
          for (const rec of this.store.getToolChecks(server.mcp_name)) {
            if (rec.probeOutcome && rec.probedAt && VALID_OUTCOMES.has(rec.probeOutcome)) {
              checkMap.set(rec.toolName, {
                outcome: rec.probeOutcome as CheckOutcome,
                at: rec.probedAt,
              });
            }
          }
          return computeSiteToolStats(
            server,
            byServer.get(server.mcp_name.toLowerCase()),
            nowIso,
            checkMap,
          );
        });
        this.store.upsertToolStatsBatch(rows);

        offset += servers.length;
        this.status.processed = Math.min(offset, total);
        await yieldLoop();
      }

      this.status.running = false;
      this.status.finishedAt = new Date().toISOString();
      this.logger.info(
        `[catalog-stats] Rebuilt per-site stats for ${this.status.processed} servers.`,
      );
    } catch (err) {
      this.status.running = false;
      this.status.finishedAt = new Date().toISOString();
      this.status.error = (err as Error)?.message ?? String(err);
      this.logger.warn(`[catalog-stats] Rebuild failed: ${this.status.error}`);
    }
    return this.getStatus();
  }
}
