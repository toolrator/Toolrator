// ---------------------------------------------------------------------------
// toolhub — label backfill command
// ---------------------------------------------------------------------------
//   node dist/label-backfill-cli.js                      dry run: counts and estimates, no model call, no write
//   node dist/label-backfill-cli.js --run --max-usd 4    ask the decision model and write the picks
//
// Options
//   --run              really ask and write (default is the dry run)
//   --max-usd N        stop once the billed input tokens cost N USD (default 5, only with --run)
//   --usd-per-mtok N   provider price per million input tokens (default 0.04, SubQ)
//   --page-size N      servers per page (default 25)
//   --start-offset N   first server (a pilot or a resume; stored picks are reused anyway)
//   --max-servers N    stop after N servers (a pilot)
//   --no-gate          ask both questions for every tool (default: only what the rules leave open)
//   --max-per-min N    most model requests per rolling minute (default 1000: under SubQ's default 1200)
//   --questions LIST   cost | login | cost,login (default both): a question left out stays with the rules
//   --verify-vectors N compare N stored vectors per index before and after (default 20)
//   --force            start although another run looks alive (only when you know it is gone)
//
// Only one run per index at a time (a lease stored with the index). Closing the
// terminal or `docker exec` does not stop a run inside a container: the dry run
// says whether one is still active.
//
// Environment: MEILI_URL, MEILI_ADMIN_KEY (index names as in the server), and for --run
// TOOLHUB_DECISION_API_KEY (+ TOOLHUB_DECISION_API_URL / _MODEL / _CONCURRENCY as usual).
// It never calls adapter.initialize(): no index setting is touched, no vector is computed.
// ---------------------------------------------------------------------------

import { MeiliSearchAdapter } from "./adapters/meilisearch.js";
import { loadConfig } from "./config.js";
import { runLabelBackfill } from "./label-backfill.js";
import { ALL_ASKS, ToolLabeler, decisionConfigFromEnv, type Ask } from "./labeling/index.js";

function flag(args: string[], name: string): boolean { return args.includes(name); }
function value(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
function num(args: string[], name: string): number | undefined {
  const v = value(args, name);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} needs a number, got "${v}"`);
  return n;
}

function questions(args: string[]): Ask[] | undefined {
  const raw = value(args, "--questions");
  if (raw === undefined) return undefined;
  const picked = ALL_ASKS.filter((a) => raw.split(/[\s,]+/).includes(a));
  if (picked.length === 0) throw new Error(`--questions needs cost, login or cost,login, got "${raw}"`);
  return picked;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const run = flag(args, "--run");
  const config = loadConfig();
  if (config.searchBackend !== "meilisearch") throw new Error("the backfill works on a MeiliSearch index (SEARCH_BACKEND=meilisearch)");
  if (!config.meiliAdminKey) console.warn("[backfill] MEILI_ADMIN_KEY is empty: writes will be refused unless the instance has no master key");

  const store = new MeiliSearchAdapter({
    url: config.meiliUrl,
    searchKey: config.meiliSearchKey,
    adminKey: config.meiliAdminKey,
    indexName: config.meiliIndexName,
    toolIndexName: config.toolIndexName,
    toolIndexEnabled: config.toolIndexEnabled,
  });

  let labeler: ToolLabeler | null = null;
  if (run) {
    const cfg = decisionConfigFromEnv();
    if (!cfg) throw new Error("--run needs TOOLHUB_DECISION_API_KEY");
    const conc = Number(process.env.TOOLHUB_DECISION_CONCURRENCY);
    labeler = new ToolLabeler(cfg, {
      concurrency: Number.isFinite(conc) && conc > 0 ? Math.min(Math.trunc(conc), 32) : 4,
      maxPerRun: 10_000_000,
      maxMs: 24 * 3_600_000,
      refresh: /^(1|true|yes)$/i.test(process.env.TOOLHUB_DECISION_REFRESH?.trim() ?? ""),
      gate: !flag(args, "--no-gate"),
      questions: questions(args),
      maxPerMinute: num(args, "--max-per-min") ?? 1000,
      logger: { info: () => {}, warn: (m: string) => console.warn(m) },
    });
  }

  const report = await runLabelBackfill(store, labeler, {
    dryRun: !run,
    pageSize: num(args, "--page-size"),
    startOffset: num(args, "--start-offset"),
    maxServers: num(args, "--max-servers"),
    maxUsd: run ? (num(args, "--max-usd") ?? 5) : undefined,
    usdPerMTok: num(args, "--usd-per-mtok"),
    gate: !flag(args, "--no-gate"),
    questions: questions(args),
    verifyVectors: num(args, "--verify-vectors"),
    force: flag(args, "--force"),
  });
  console.log(JSON.stringify(report, null, 2));
  if (run && report.vectorsChanged > 0) { console.error("[backfill] WARNING: some sampled vectors changed"); process.exitCode = 2; }
  if (report.stopped) process.exitCode ||= 3;
}

main().catch((err) => {
  console.error(`[backfill] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
