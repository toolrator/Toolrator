// ---------------------------------------------------------------------------
// toolhub — Daily label run: label what is still open, within a daily budget
// ---------------------------------------------------------------------------
// Indexing labels new and changed tools as they arrive, bounded per push (so
// a big push never waits on the model). What a push left open, and anything
// that arrived while no key was set, is picked up here: once a day the label
// backfill (label-backfill.ts) walks the index, reuses every stored answer
// (also the answers of clones: labels hang on the content, not the server's
// name) and asks the model only for the rest, until the day's budget is spent.
// It writes only the picks; nothing is re-embedded.
//
//   TOOLHUB_LABEL_DAILY_USD    budget per day in USD; unset or 0 = off
//   TOOLHUB_LABEL_HOUR_UTC     hour of the day to start (0-23, default 2)
//   TOOLHUB_DECISION_*         the decision model, as for indexing
//
// One run per index at a time (the backfill's lease), so several instances
// on one index do not pay twice.
// ---------------------------------------------------------------------------

import type { LabelStore, SearchDocument } from "./adapters/types.js";
import { runLabelBackfill, type BackfillReport } from "./label-backfill.js";
import { ToolLabeler, type DecisionConfig } from "./labeling/index.js";

export interface DailyLabelPlan {
  usd: number;
  hourUtc: number;
}

/** The daily run's settings, or null when it is off. */
export function dailyLabelPlanFromEnv(env: NodeJS.ProcessEnv = process.env): DailyLabelPlan | null {
  const usd = Number(env.TOOLHUB_LABEL_DAILY_USD);
  if (!Number.isFinite(usd) || usd <= 0) return null;
  const hour = Number(env.TOOLHUB_LABEL_HOUR_UTC);
  return { usd, hourUtc: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 2 };
}

/** Milliseconds from `now` to the next start at `hourUtc`:00 UTC (always in the future). */
export function msUntilNextRun(now: Date, hourUtc: number): number {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc, 0, 0));
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

/** The labeler for a long run: the day's budget is the limit, not the per-push bounds. */
export function backfillLabeler(config: DecisionConfig, env: NodeJS.ProcessEnv = process.env, logger?: Pick<Console, "info" | "warn">): ToolLabeler {
  const conc = Number(env.TOOLHUB_DECISION_CONCURRENCY);
  const perMin = Number(env.TOOLHUB_DECISION_MAX_PER_MIN);
  return new ToolLabeler(config, {
    concurrency: Number.isFinite(conc) && conc > 0 ? Math.min(Math.trunc(conc), 32) : 4,
    maxPerRun: 10_000_000,
    maxMs: 6 * 3_600_000,
    maxPerMinute: Number.isFinite(perMin) && perMin > 0 ? Math.trunc(perMin) : 1000,
    logger: logger ?? { info: () => {}, warn: (m: string) => console.warn(m) },
  });
}

/**
 * Start the daily run. Returns a function that stops it. A failed run is
 * logged and the next one is scheduled as usual.
 */
export function scheduleDailyLabels(
  store: LabelStore,
  config: DecisionConfig,
  plan: DailyLabelPlan,
  logger: Pick<Console, "info" | "warn">,
  run: (store: LabelStore, labeler: ToolLabeler, usd: number) => Promise<BackfillReport> = (s, l, usd) =>
    runLabelBackfill(s, l, { maxUsd: usd, logger, onServersLabeled: options?.onServersLabeled }),
  options?: { onServersLabeled?: (docs: SearchDocument[]) => void },
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const next = () => {
    if (stopped) return;
    timer = setTimeout(async () => {
      try {
        const report = await run(store, backfillLabeler(config), plan.usd);
        logger.info(
          `[labels] daily run: ${report.servers} servers, ${report.reused} reused, ${report.asked} asked, ` +
            `${report.toolDocsWritten} tool docs written, $${report.usd.toFixed(3)} of $${plan.usd}` +
            (report.stopped ? ` (stopped: ${report.stopped})` : ""),
        );
      } catch (err) {
        logger.warn(`[labels] daily run failed: ${(err as Error)?.message ?? err}`);
      }
      next();
    }, msUntilNextRun(new Date(), plan.hourUtc));
    timer.unref?.();
  };
  next();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
