// ---------------------------------------------------------------------------
// toolhub — Label backfill: labels for an index that already exists
// ---------------------------------------------------------------------------
// Reads the live index page by page (servers, then their tool documents), lets
// the labeler settle what the rules settle and ask the decision model the rest,
// and writes ONLY the `decided` picks back — as partial updates of existing
// documents. Nothing is re-embedded: the stored vectors, the semantic text and
// every other field stay as they are (LabelStore, adapters/types.ts).
//
//   - tool documents are the source of the tool text (complete lists, up to
//     TOOLHUB_MAX_TOOL_DESC_CHARS; the server card keeps a shorter copy), so a
//     later normal re-index finds the same fingerprints and asks nothing again
//   - the answer is written to the tool document AND the server card's copy
//   - a tool the rules settle completely is never asked; an old pick on such a
//     tool is cleared (the rules win, see access.ts)
//   - a tool the model did not answer this run keeps whatever it had
//   - re-running is cheap: stored picks with the same fingerprint are reused
//   - a server re-indexed while its page was being labeled (content_hash moved)
//     is skipped, never overwritten with an older snapshot
//   - the budget is counted in the input tokens the provider bills
//   - one run per index: a second one would ask the model about the same tools
//     and pay for them again. A lease stored with the index says who is running;
//     it is refreshed while the run lives and expires when the run is gone
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import { openQuestions } from "./access.js";
import type { BackfillLease, LabelStore, LabelToolDoc, SearchDocument } from "./adapters/types.js";
import {
  SharedAnswers,
  ToolLabeler,
  buildDecisionRequest,
  questionsFromEnv,
  gateFromEnv,
  mergePrevious,
  planLabels,
  previousFromServerDocs,
  previousFromToolDocs,
  sanitizeDecided,
  type Ask,
  type LabelStats,
  type ToolDecided,
} from "./labeling/index.js";

/**
 * Characters of the request JSON per billed input token, measured on SubQ with
 * real tool texts (see research/decision-models). Only used for the dry-run estimate.
 */
export const CHARS_PER_TOKEN = 3.9;

/** A lease not refreshed for this long belongs to a run that is gone. */
export const LEASE_STALE_MS = 5 * 60_000;
const LEASE_BEAT_MS = 30_000;

export interface BackfillOptions {
  /** Servers per page (default 25: about 900 tools, well under a minute of model calls). */
  pageSize?: number;
  startOffset?: number;
  /** Stop after this many servers (a pilot). */
  maxServers?: number;
  /** Plan and count only: no model call, no write. */
  dryRun?: boolean;
  /** Stop once the billed input tokens cost this much. */
  maxUsd?: number;
  /** Provider price per million input tokens (SubQ: 0.04). */
  usdPerMTok?: number;
  /** Ask only what the rules leave open (default, see TOOLHUB_DECISION_GATE). */
  gate?: boolean;
  /** Which questions may be asked (default both, see TOOLHUB_DECISION_QUESTIONS). */
  questions?: readonly Ask[];
  /** Vectors to compare before and after, per index (default 20). */
  verifyVectors?: number;
  /**
   * The provider's rate limit that does not clear within a call's own retries is waited out here
   * (default 60 s, one rate-window) and the page's remaining tools asked again, up to
   * `maxRateLimitRetries` times in a row (default 20) before the run stops.
   */
  rateLimitPauseMs?: number;
  maxRateLimitRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Start even though another run looks alive (only when you know it is gone). */
  force?: boolean;
  /** The clock for the lease (tests). */
  now?: () => number;
  /** Called with the servers whose labels were written so incremental stats stay fresh. */
  onServersLabeled?: (docs: SearchDocument[]) => void;
  logger?: Pick<Console, "info" | "warn">;
}

export interface BackfillReport {
  dryRun: boolean;
  servers: number;
  tools: number;
  /** Tools with nothing to read (no text, no schema). */
  unreadable: number;
  settled: number;
  /** Tools with an open label that is not asked because the question is switched off. */
  notAsked: number;
  reused: number;
  /** Tools sent (or, in a dry run, that would be sent) to the model. */
  asked: number;
  askedBoth: number;
  askedCostOnly: number;
  askedLoginOnly: number;
  answered: number;
  failed: number;
  throttled: number;
  /** Tools the run could not answer (budget, errors); they keep what they had. */
  unanswered: number;
  inputTokens: number;
  usd: number;
  toolDocsWritten: number;
  serverCardsWritten: number;
  serversSkippedChanged: number;
  writeFailures: number;
  vectorsChecked: number;
  vectorsChanged: number;
  stopped?: string;
  ms: number;
}

const emptyReport = (dryRun: boolean): BackfillReport => ({
  dryRun, servers: 0, tools: 0, unreadable: 0, settled: 0, notAsked: 0, reused: 0, asked: 0, askedBoth: 0, askedCostOnly: 0, askedLoginOnly: 0,
  answered: 0, failed: 0, throttled: 0, unanswered: 0, inputTokens: 0, usd: 0, toolDocsWritten: 0, serverCardsWritten: 0,
  serversSkippedChanged: 0, writeFailures: 0, vectorsChecked: 0, vectorsChanged: 0, ms: 0,
});

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

const same = (a: ToolDecided | undefined, b: ToolDecided | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The estimated billed input tokens of one request (dry run only). */
export function estimateRequestTokens(job: { input: Parameters<typeof buildDecisionRequest>[1]; asks: Parameters<typeof buildDecisionRequest>[2] }): number {
  return Math.ceil(JSON.stringify(buildDecisionRequest("m", job.input, job.asks)).length / CHARS_PER_TOKEN);
}

/**
 * labelServers, repeated for the tools still unanswered when the provider's rate limit stopped a pass:
 * wait out the limit, keep what was answered (the stored-pick path reuses it), ask the rest.
 */
async function labelWithPauses(
  labeler: ToolLabeler,
  docs: SearchDocument[],
  previous: ReturnType<typeof previousFromServerDocs>,
  maxInputTokens: number | undefined,
  options: BackfillOptions,
  log: Pick<Console, "info" | "warn">,
): Promise<LabelStats> {
  const pause = options.rateLimitPauseMs ?? 60_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxRetries = options.maxRateLimitRetries ?? 20;
  let stats = await labeler.labelServers(docs, previous, maxInputTokens !== undefined ? { maxInputTokens } : {});
  let retries = 0;
  while (stats.stopped && /rate limit/i.test(stats.stopped) && retries < maxRetries) {
    retries++;
    log.warn(`[backfill] provider rate limit; waiting ${Math.round(pause / 1000)} s (${retries}/${maxRetries}), then asking the remaining ${stats.skipped} tools`);
    await sleep(pause);
    const kept = mergePrevious(previousFromServerDocs(docs), previous);
    const left = maxInputTokens !== undefined ? Math.max(0, maxInputTokens - stats.inputTokens) : undefined;
    const next = await labeler.labelServers(docs, kept, left !== undefined ? { maxInputTokens: left } : {});
    stats = {
      ...next,
      reused: stats.reused,
      asked: stats.asked + next.asked,
      answered: stats.answered + next.answered,
      failed: stats.failed + next.failed,
      throttled: stats.throttled + next.throttled,
      inputTokens: stats.inputTokens + next.inputTokens,
    };
  }
  return stats;
}

const alive = (lease: BackfillLease | null, now: number) => !!lease && now - Date.parse(lease.seenAt) < LEASE_STALE_MS;

const describeLease = (lease: BackfillLease) => `started ${lease.startedAt}, last seen ${lease.seenAt}, at server ${lease.done} of ${lease.total}`;

/**
 * Take the index's backfill lease, or throw when another run holds it. `beat`
 * refreshes it and returns false once another run has taken over.
 */
async function holdLease(store: LabelStore, total: number, done: number, options: BackfillOptions, log: Pick<Console, "info" | "warn">) {
  const now = options.now ?? Date.now;
  const current = await store.readBackfillLease();
  if (current && alive(current, now()) && !options.force) {
    throw new Error(
      `another label backfill is running on this index (${describeLease(current)}). A second run asks the model about the same tools again. ` +
        `Wait for it to finish. If you know it is gone, wait ${LEASE_STALE_MS / 60_000} minutes after "last seen" or pass --force.`,
    );
  }
  const stamp = () => new Date(now()).toISOString();
  const lease: BackfillLease = { owner: randomUUID(), startedAt: stamp(), seenAt: stamp(), done, total };
  await store.writeBackfillLease(lease);
  let lost = false;
  let busy: Promise<boolean> | undefined;
  const refresh = async (): Promise<boolean> => {
    const held = await store.readBackfillLease();
    if (held && held.owner !== lease.owner) lost = true;
    if (lost) return false;
    lease.seenAt = stamp();
    await store.writeBackfillLease(lease);
    return true;
  };
  const beat = (finished?: number): Promise<boolean> => {
    if (finished !== undefined) lease.done = finished;
    return (busy ??= refresh().finally(() => { busy = undefined; }));
  };
  // Pages can sit in rate-limit pauses for minutes: refresh on a timer too.
  const timer = setInterval(() => { beat().catch((err) => log.warn(`[backfill] could not refresh the lease: ${(err as Error).message}`)); }, LEASE_BEAT_MS);
  timer.unref?.();
  return {
    beat,
    async release(): Promise<void> {
      clearInterval(timer);
      try {
        await busy;
        if ((await store.readBackfillLease())?.owner === lease.owner) await store.clearBackfillLease();
      } catch (err) {
        log.warn(`[backfill] could not release the lease (it expires by itself): ${(err as Error).message}`);
      }
    },
  };
}

export async function runLabelBackfill(store: LabelStore, labeler: ToolLabeler | null, options: BackfillOptions = {}): Promise<BackfillReport> {
  const dryRun = options.dryRun === true || !labeler;
  const log = options.logger ?? console;
  const pageSize = Math.max(1, Math.trunc(options.pageSize ?? 25));
  const gate = options.gate ?? gateFromEnv();
  const usdPerMTok = options.usdPerMTok ?? 0.04;
  const report = emptyReport(dryRun);
  const t0 = Date.now();
  const total = await store.labelServerCount();
  const last = options.maxServers !== undefined ? Math.min(total, (options.startOffset ?? 0) + options.maxServers) : total;
  const clock = () => new Date((options.now ?? Date.now)()).toISOString();
  log.info(`[backfill] ${dryRun ? "dry run" : "run"}: ${total} servers in the index, page size ${pageSize}, gate ${gate ? "on" : "off"}, from server ${options.startOffset ?? 0}, ${clock()}`);
  if (dryRun) {
    const current = await store.readBackfillLease();
    if (current && alive(current, (options.now ?? Date.now)())) log.warn(`[backfill] a labeling run is active on this index: ${describeLease(current)}`);
  }
  const lease = dryRun ? undefined : await holdLease(store, total, options.startOffset ?? 0, options, log);

  // Vectors before: a sample of servers and tool documents, compared at the end.
  const wanted = options.verifyVectors ?? 20;
  const sample = { servers: [] as string[], tools: [] as string[] };
  let vectorsBefore: { servers: Map<string, number[] | null>; tools: Map<string, number[] | null> } | undefined;

  // Dry run: clones on later pages reuse what earlier pages would ask (labels hang on the content).
  const planShared = new SharedAnswers();
  const plannedAsks = new Set<string>();

  try {
    for (let offset = options.startOffset ?? 0; offset < last; offset += pageSize) {
      if (lease && !(await lease.beat(offset))) {
        report.stopped = "another label backfill took over this index";
        log.warn(`[backfill] stopped: ${report.stopped}`);
        break;
      }
      const servers = await store.listServersForLabeling(offset, Math.min(pageSize, last - offset));
      if (servers.length === 0) break;
      const toolDocs = await store.listToolDocsForLabeling(servers.map((s) => s.mcp_name));
      const byServer = new Map<string, LabelToolDoc[]>();
      for (const t of toolDocs) {
        const key = t.server_mcp_name.toLowerCase();
        let list = byServer.get(key);
        if (!list) byServer.set(key, (list = []));
        list.push(t);
      }

      if (!dryRun && !vectorsBefore && wanted > 0) {
        for (const s of servers) if (sample.servers.length < wanted) sample.servers.push(String(s.id ?? s.mcp_name));
        for (const t of toolDocs) if (sample.tools.length < wanted) sample.tools.push(t.id);
        vectorsBefore = { servers: await store.readVectors("servers", sample.servers), tools: await store.readVectors("tools", sample.tools) };
      }

      // The documents the labeler reads: server facts + the tool documents' text (the server card's own tool copies when a server has no tool documents).
      const docs: SearchDocument[] = servers.map((s) => {
        const own = byServer.get(s.mcp_name.toLowerCase()) ?? [];
        const copies = Array.isArray((s.capabilities as { tools?: unknown } | undefined)?.tools) ? ((s.capabilities as { tools: unknown[] }).tools) : [];
        const tools = own.length > 0
          ? own.map((t) => ({ name: t.tool_name, description: t.tool_description, compact_schema: t.compact_schema }))
          : copies.filter(isRecord).map((t) => ({ ...t, decided: undefined }));
        return { ...s, capabilities: { tools } } as SearchDocument;
      });
      const previous = mergePrevious(previousFromToolDocs(toolDocs), previousFromServerDocs(servers));

      report.servers += servers.length;
      const plan = planLabels(docs, previous, { gate, questions: options.questions ?? questionsFromEnv(), shared: dryRun ? planShared : undefined });
      const toolCount = docs.reduce((n, d) => n + ((d.capabilities as { tools: unknown[] }).tools.length), 0);
      report.tools += toolCount;
      report.unreadable += toolCount - plan.settled - plan.notAsked - plan.reused - plan.jobs.length;

      if (dryRun) {
        report.settled += plan.settled;
        report.notAsked += plan.notAsked;
        report.reused += plan.reused;
        for (const job of plan.jobs) {
          // The same content asked once per run, wherever it appears.
          if (plannedAsks.has(job.h)) { report.reused++; continue; }
          plannedAsks.add(job.h);
          report.asked++;
          if (job.asks.length === 2) report.askedBoth++; else if (job.asks[0] === "cost") report.askedCostOnly++; else report.askedLoginOnly++;
          report.inputTokens += estimateRequestTokens(job);
        }
        report.usd = (report.inputTokens / 1e6) * usdPerMTok;
      } else {
        const spent = report.inputTokens;
        const maxTokens = options.maxUsd !== undefined ? Math.max(0, Math.floor((options.maxUsd / usdPerMTok) * 1e6) - spent) : undefined;
        if (maxTokens === 0) { report.stopped = `budget of ${options.maxUsd} USD reached`; break; }
        const stats: LabelStats = await labelWithPauses(labeler!, docs, previous, maxTokens, options, log);
        report.settled += stats.settled;
        report.notAsked += stats.notAsked;
        report.reused += stats.reused;
        report.asked += stats.asked;
        report.answered += stats.answered;
        report.failed += stats.failed;
        report.throttled += stats.throttled;
        report.unanswered += stats.skipped;
        report.inputTokens += stats.inputTokens;
        for (const job of plan.jobs) { if (job.asks.length === 2) report.askedBoth++; else if (job.asks[0] === "cost") report.askedCostOnly++; else report.askedLoginOnly++; }
        report.usd = (report.inputTokens / 1e6) * usdPerMTok;

        // Writes: only what changed.
        const toolPatches: Array<{ id: string; decided: ToolDecided | null }> = [];
        const cardPatches: Array<{ mcp_name: string; capabilities: Record<string, unknown>; expectHash?: string }> = [];
        docs.forEach((doc, i) => {
          const server = servers[i];
          const labeled = (doc.capabilities as { tools: unknown[] }).tools.filter(isRecord);
          const picked = new Map<string, ToolDecided>();
          const settled = new Set<string>();
          for (const t of labeled) {
            const name = String(t.name);
            const d = sanitizeDecided(t.decided);
            if (d) picked.set(name, d);
            else if (gate && openQuestions(t, doc).length === 0) settled.add(name);
          }
          for (const td of byServer.get(server.mcp_name.toLowerCase()) ?? []) {
            const stored = sanitizeDecided(td.decided);
            const target = picked.get(td.tool_name);
            if (target) { if (!same(stored, target)) toolPatches.push({ id: td.id, decided: target }); }
            else if (settled.has(td.tool_name) && td.decided != null) toolPatches.push({ id: td.id, decided: null });
          }
          const caps = server.capabilities as Record<string, unknown> | undefined;
          const copies = Array.isArray(caps?.tools) ? (caps!.tools as unknown[]) : [];
          let changed = false;
          const next = copies.map((raw) => {
            if (!isRecord(raw)) return raw;
            const name = String(raw.name);
            const target = picked.get(name);
            const stored = sanitizeDecided(raw.decided);
            if (target) { if (same(stored, target)) return raw; changed = true; return { ...raw, decided: target }; }
            if (settled.has(name) && "decided" in raw) { changed = true; const { decided: _old, ...rest } = raw; return rest; }
            return raw;
          });
          if (changed) cardPatches.push({ mcp_name: server.mcp_name, capabilities: { ...caps, tools: next }, expectHash: typeof server.content_hash === "string" ? server.content_hash : undefined });
        });
        if (toolPatches.length > 0) {
          const r = await store.patchToolDecided(toolPatches);
          report.toolDocsWritten += r.written;
          report.writeFailures += r.failed;
        }
        if (cardPatches.length > 0) {
          const r = await store.patchServerCapabilities(cardPatches);
          report.serverCardsWritten += r.written;
          report.serversSkippedChanged += r.skipped;
          report.writeFailures += r.failed;
        }
        if (options.onServersLabeled && (toolPatches.length > 0 || cardPatches.length > 0)) {
          try {
            const changedNames = new Set<string>(cardPatches.map((p) => p.mcp_name.toLowerCase()));
            for (const tp of toolPatches) {
              const owner = docs.find((_, idx) =>
                (byServer.get(servers[idx].mcp_name.toLowerCase()) ?? []).some((td) => td.id === tp.id),
              );
              if (owner) changedNames.add(owner.mcp_name.toLowerCase());
            }
            const changedDocs = docs.filter((d) => changedNames.has(d.mcp_name.toLowerCase()));
            if (changedDocs.length > 0) options.onServersLabeled(changedDocs);
          } catch (err) {
            log.warn(`[backfill] stats update failed: ${(err as Error)?.message ?? err}`);
          }
        }
        if (stats.stopped) { report.stopped = stats.stopped; }
      }

      const done = Math.min(offset + servers.length, last);
      log.info(
        `[backfill] ${done}/${last} servers, ${report.tools} tools: ${report.settled} settled by rules, ${report.reused} reused, ${report.asked} ${dryRun ? "to ask" : "asked"}` +
          ` (${report.askedBoth} both, ${report.askedCostOnly} cost only, ${report.askedLoginOnly} login only), ~${(report.inputTokens / 1e6).toFixed(2)}M tokens ≈ $${report.usd.toFixed(3)}` +
          (dryRun ? "" : `, written ${report.toolDocsWritten} tool docs + ${report.serverCardsWritten} cards`) + (report.failed ? `, ${report.failed} failed` : "") + `, ${clock()}`,
      );
      if (report.stopped) { log.warn(`[backfill] stopped: ${report.stopped}`); break; }
    }
  } finally {
    await lease?.release();
  }

  if (vectorsBefore) {
    const after = { servers: await store.readVectors("servers", sample.servers), tools: await store.readVectors("tools", sample.tools) };
    for (const kind of ["servers", "tools"] as const) {
      for (const [id, before] of vectorsBefore[kind]) {
        report.vectorsChecked++;
        if (JSON.stringify(before) !== JSON.stringify(after[kind].get(id) ?? null)) report.vectorsChanged++;
      }
    }
  }
  report.ms = Date.now() - t0;
  return report;
}
