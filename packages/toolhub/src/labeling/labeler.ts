// ---------------------------------------------------------------------------
// toolhub — Labeling: deciding the tools of the documents being indexed
// ---------------------------------------------------------------------------
// Runs inside the indexer, before tool documents are built, so both the
// server document's tool copies and the tool documents carry `decided`.
//
//   1. Strip any `decided` that came in with the document: it is ours to set.
//   2. Settle what the rules and facts settle (access.ts: text statements, a
//      required credential argument, the server probe). A tool whose cost AND
//      login are both settled is never sent to the model; a tool with one open
//      label is asked only that question (TOOLHUB_DECISION_GATE=off asks both
//      for every tool).
//   3. Reuse the stored answer when the tool still reads the same
//      (fingerprint `h`, taken over the content, not the server's name): the
//      previous state comes from the live index. An answer given to the same
//      content on another server (a clone) is reused too.
//   4. Ask the model for the rest — bounded in count, time, input tokens and
//      concurrency, stopped for the run on an auth/payment/rate-limit answer.
//
// It never throws and never blocks indexing: a tool without an answer simply
// has no `decided`, and the regex rules in access.ts still apply to it.
// ---------------------------------------------------------------------------

import type { SearchDocument, ToolDocument } from "../adapters/types.js";
import { openQuestions } from "../access.js";
import {
  ALL_ASKS,
  askDecisionModel,
  decisionConfigFromEnv,
  decisionFingerprint,
  legacyDecisionFingerprint,
  DecisionError,
  type Ask,
  type DecisionConfig,
  type DecisionInput,
} from "./decision-model.js";
import { generateCompactSchema } from "../compact-schema.js";
import { cleanPublisherText } from "../text-clean.js";
import { sanitizeDecided, type ToolDecided } from "./types.js";

/** server mcp_name → tool name → the answer stored in the index. */
export type PreviousLabels = Map<string, Map<string, ToolDecided>>;

export interface LabelStats {
  /** Answers taken from the index (same fingerprint), including those of clones. */
  reused: number;
  /** Of `reused`: answers given to the same content on another server. */
  sharedReused: number;
  /** Requests sent to the model. */
  asked: number;
  /** Requests that came back with a usable response (the model may still have picked "unknown"). */
  answered: number;
  failed: number;
  /** Requests the provider rejected as too frequent or busy (HTTP 429, 503, 529); each was retried after a pause. */
  throttled: number;
  /** Tools left without an answer for this run (budget, deadline, breaker). */
  skipped: number;
  /** Tools the rules and facts settle completely: no question was needed. */
  settled: number;
  /** Tools with an open label that is not asked because the question is switched off (TOOLHUB_DECISION_QUESTIONS). */
  notAsked: number;
  /** Input tokens the provider billed for this run's requests. */
  inputTokens: number;
  /** Why the run stopped asking, when it did. */
  stopped?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function toolsOf(server: SearchDocument): unknown[] {
  const tools = (server.capabilities as Record<string, unknown> | undefined)?.tools;
  return Array.isArray(tools) ? tools : [];
}

/** What the model is shown for one tool; null when there is nothing to read. */
export function decisionInputFor(
  server: Pick<SearchDocument, "display_name" | "description">,
  tool: Record<string, unknown>,
): DecisionInput | null {
  if (typeof tool.name !== "string" || !tool.name.trim()) return null;
  const description = typeof tool.description === "string" ? cleanPublisherText(tool.description) : "";
  // The compact schema (parameter names, types, required markers, enums). On 102 live tools with a
  // required credential parameter it led the model to "api_key" for 83, the same schema as full text
  // (with property descriptions) for 68, no schema for 12. A projected copy has only this form.
  const projected = typeof tool.compact_schema === "string" ? tool.compact_schema : typeof tool.compactSchema === "string" ? tool.compactSchema : "";
  const params = isRecord(tool.inputSchema) ? generateCompactSchema(tool.inputSchema, 1200) : cleanPublisherText(projected).slice(0, 1200);
  if (!description.trim() && !params && !(server.description ?? "").trim()) return null;
  return {
    tool_name: tool.name,
    tool_description: description,
    input_parameters: params,
    server_name: cleanPublisherText(server.display_name),
    server_description: server.description === undefined ? undefined : cleanPublisherText(server.description),
  };
}

/** Previous answers from server documents (tools[].decided). */
export function previousFromServerDocs(docs: Array<SearchDocument | null | undefined>): PreviousLabels {
  const out: PreviousLabels = new Map();
  for (const doc of docs) {
    if (!doc) continue;
    for (const tool of toolsOf(doc)) {
      const decided = isRecord(tool) ? sanitizeDecided(tool.decided) : undefined;
      if (!decided || typeof (tool as { name?: unknown }).name !== "string") continue;
      let byTool = out.get(doc.mcp_name);
      if (!byTool) out.set(doc.mcp_name, (byTool = new Map()));
      byTool.set((tool as { name: string }).name, decided);
    }
  }
  return out;
}

/** Previous answers from tool documents (complete: the server copy may be trimmed). */
export function previousFromToolDocs(docs: Array<Pick<ToolDocument, "server_mcp_name" | "tool_name"> & { decided?: unknown }>): PreviousLabels {
  const out: PreviousLabels = new Map();
  for (const doc of docs) {
    const decided = sanitizeDecided(doc.decided);
    if (!decided) continue;
    let byTool = out.get(doc.server_mcp_name);
    if (!byTool) out.set(doc.server_mcp_name, (byTool = new Map()));
    byTool.set(doc.tool_name, decided);
  }
  return out;
}

export function mergePrevious(into: PreviousLabels, from: PreviousLabels): PreviousLabels {
  for (const [server, tools] of from) {
    const have = into.get(server);
    if (!have) into.set(server, tools);
    else for (const [name, d] of tools) if (!have.has(name)) have.set(name, d);
  }
  return into;
}

export interface LabelerOptions {
  /** Parallel requests (default 4: SubQ answered ~30 requests/s at 4 and began to throttle at 8). */
  concurrency?: number;
  /** Most requests per run (default 5000). */
  maxPerRun?: number;
  /** Stop asking after this long per run (default 90 s: pushes have their own timeout). */
  maxMs?: number;
  /** Ignore stored answers and ask again (a model switch). */
  refresh?: boolean;
  /** Ask only what the rules leave open (default; TOOLHUB_DECISION_GATE=off asks both questions for every tool). */
  gate?: boolean;
  /** Most requests started per rolling minute (default: no limit; the provider's own limit decides). */
  maxPerMinute?: number;
  /** Which questions may be asked at all (default both; TOOLHUB_DECISION_QUESTIONS=cost keeps login to the rules). */
  questions?: readonly Ask[];
  /** Stop asking once the provider has billed this many input tokens in a run (default: no limit). */
  maxInputTokens?: number;
  fetch?: typeof fetch;
  /** Waiting between retries and the clock (tests). */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  logger?: Pick<Console, "info" | "warn">;
}

interface Job {
  h: string;
  input: DecisionInput;
  /** The questions the rules leave open for this tool. */
  asks: Ask[];
  /** The server's new tool array and the position this tool has in it. */
  tools: unknown[];
  at: number;
}

/**
 * Attach stored answers to the tools of these servers without any network
 * call: what an instance without a key does, so a rebuilt index keeps its
 * labels. Also strips `decided` values that were not ours.
 */
export function carryOverLabels(servers: SearchDocument[], previous?: PreviousLabels, opts: { refresh?: boolean; gate?: boolean; questions?: readonly Ask[] } = {}): number {
  return new LabelPass(servers, previous, opts.refresh === true, opts.gate ?? gateFromEnv(), opts.questions ?? questionsFromEnv(), new SharedAnswers()).carry();
}

/**
 * Answers by fingerprint, across servers: the same tool content on another
 * server (a clone) gets the answer already given. Bounded; oldest go first.
 */
export class SharedAnswers {
  private readonly map = new Map<string, ToolDecided>();
  constructor(private readonly max = 200_000) {}
  get(h: string): ToolDecided | undefined { return this.map.get(h); }
  add(d: ToolDecided): void {
    if (this.map.has(d.h)) this.map.delete(d.h);
    this.map.set(d.h, d);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }
  addAll(previous: PreviousLabels | undefined): void {
    if (!previous) return;
    for (const tools of previous.values()) for (const d of tools.values()) this.add(d);
  }
  get size(): number { return this.map.size; }
}

/** TOOLHUB_DECISION_QUESTIONS="cost" | "login" | "cost,login" (default both). */
export function questionsFromEnv(env: NodeJS.ProcessEnv = process.env): Ask[] {
  const raw = env.TOOLHUB_DECISION_QUESTIONS?.trim();
  if (!raw) return [...ALL_ASKS];
  const picked = ALL_ASKS.filter((a) => raw.split(/[\s,]+/).includes(a));
  return picked.length > 0 ? picked : [...ALL_ASKS];
}

export interface LabelPlan {
  reused: number;
  settled: number;
  notAsked: number;
  /** What would be sent to the model: the tool's input, the questions open for it and the fingerprint. */
  jobs: Array<{ h: string; input: DecisionInput; asks: Ask[] }>;
}

/** What labelServers would do, without any network call and without touching the documents' own tools. */
export function planLabels(servers: SearchDocument[], previous?: PreviousLabels, opts: { refresh?: boolean; gate?: boolean; questions?: readonly Ask[]; shared?: SharedAnswers } = {}): LabelPlan {
  const pass = new LabelPass(servers, previous, opts.refresh === true, opts.gate ?? gateFromEnv(), opts.questions ?? questionsFromEnv(), opts.shared ?? new SharedAnswers());
  pass.carry();
  return { reused: pass.reused, settled: pass.settled, notAsked: pass.notAsked, jobs: pass.jobs.map(({ h, input, asks }) => ({ h, input, asks })) };
}

/** TOOLHUB_DECISION_GATE=off|0|false|no turns the gate off; on by default. */
export function gateFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(off|0|false|no)$/i.test(env.TOOLHUB_DECISION_GATE?.trim() ?? "");
}

class LabelPass {
  readonly jobs: Job[] = [];
  reused = 0;
  sharedReused = 0;
  settled = 0;
  notAsked = 0;
  constructor(
    private readonly servers: SearchDocument[],
    private readonly previous: PreviousLabels | undefined,
    private readonly refresh: boolean,
    private readonly gate: boolean = true,
    private readonly questions: readonly Ask[] = ALL_ASKS,
    private readonly shared: SharedAnswers = new SharedAnswers(),
  ) {
    if (!refresh) shared.addAll(previous);
  }

  /** Steps 1 and 2 for every server; collects what is left to ask. */
  carry(): number {
    for (const server of this.servers) {
      const tools = toolsOf(server);
      if (tools.length === 0) continue;
      const prev = this.previous?.get(server.mcp_name);
      const next: unknown[] = new Array(tools.length);
      tools.forEach((raw, i) => {
        if (!isRecord(raw)) { next[i] = raw; return; }
        const { decided: _foreign, ...tool } = raw;
        next[i] = tool;
        const input = decisionInputFor(server, tool);
        if (!input) return;
        const open: Ask[] = this.gate ? openQuestions(tool, server) : [...ALL_ASKS];
        // Cost and login both settled by the rules or the server's facts: nothing to ask, nothing to store.
        if (open.length === 0) { this.settled++; return; }
        const asks = open.filter((a) => this.questions.includes(a));
        if (asks.length === 0) { this.notAsked++; return; }
        const h = decisionFingerprint(input, asks);
        if (!this.refresh) {
          const stored = prev?.get(tool.name as string);
          // Stored under today's key, or under the key used before 2026-12-07 (server name included):
          // the same question either way; the answer is re-stamped with today's key.
          if (stored && (stored.h === h || stored.h === legacyDecisionFingerprint(input, asks))) {
            const decided = stored.h === h ? stored : { ...stored, h };
            this.reused++; this.shared.add(decided); next[i] = { ...tool, decided }; return;
          }
          const clone = this.shared.get(h);
          if (clone) { this.reused++; this.sharedReused++; next[i] = { ...tool, decided: clone }; return; }
        }
        this.jobs.push({ h, input, asks, tools: next, at: i });
      });
      server.capabilities = { ...(server.capabilities as Record<string, unknown>), tools: next };
    }
    return this.reused;
  }
}

export class ToolLabeler {
  /** Start times of recent requests (for LabelerOptions.maxPerMinute), shared by every labelServers call. */
  private readonly started: number[] = [];
  /** Answers by fingerprint, kept for the life of the labeler: clones indexed later reuse them. */
  readonly shared = new SharedAnswers();
  constructor(readonly config: DecisionConfig, private readonly options: LabelerOptions = {}) {}

  /** null (labeling off) unless TOOLHUB_DECISION_API_KEY is set. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, logger?: LabelerOptions["logger"]): ToolLabeler | null {
    const config = decisionConfigFromEnv(env);
    if (!config) return null;
    const int = (raw: string | undefined, fallback: number, max: number) => {
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), max) : fallback;
    };
    return new ToolLabeler(config, {
      concurrency: int(env.TOOLHUB_DECISION_CONCURRENCY, 4, 32),
      maxPerRun: int(env.TOOLHUB_DECISION_MAX_PER_RUN, 5000, 1_000_000),
      maxMs: int(env.TOOLHUB_DECISION_MAX_MS, 90_000, 3_600_000),
      refresh: /^(1|true|yes)$/i.test(env.TOOLHUB_DECISION_REFRESH?.trim() ?? ""),
      gate: gateFromEnv(env),
      questions: questionsFromEnv(env),
      maxInputTokens: int(env.TOOLHUB_DECISION_MAX_INPUT_TOKENS, 0, 10_000_000_000) || undefined,
      maxPerMinute: int(env.TOOLHUB_DECISION_MAX_PER_MIN, 0, 1_000_000) || undefined,
      logger,
    });
  }

  /**
   * Label the tools of these (normalized) documents in place. `previous` is
   * what the live index already holds for them.
   */
  async labelServers(servers: SearchDocument[], previous?: PreviousLabels, run: Pick<LabelerOptions, "maxInputTokens"> = {}): Promise<LabelStats> {
    const o = { ...this.options, ...(run.maxInputTokens !== undefined ? { maxInputTokens: run.maxInputTokens } : {}) };
    const pass = new LabelPass(servers, previous, o.refresh === true, o.gate ?? gateFromEnv(), o.questions ?? questionsFromEnv(), this.shared);
    pass.carry();
    const stats: LabelStats = { reused: pass.reused, sharedReused: pass.sharedReused, asked: 0, answered: 0, failed: 0, throttled: 0, skipped: 0, settled: pass.settled, notAsked: pass.notAsked, inputTokens: 0 };
    const queue = pass.jobs.slice();
    if (queue.length === 0) return stats;

    const maxPerRun = o.maxPerRun ?? 5000;
    const now = o.now ?? Date.now;
    const deadline = now() + (o.maxMs ?? 90_000);
    const fetchImpl = o.fetch ?? fetch;
    const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const inflight = new Map<string, Promise<ToolDecided | null>>();
    const stop = (reason: string) => { stats.stopped ??= reason; };

    // Providers rate-limit (HTTP 429 without a Retry-After): every worker waits
    // out a growing pause, and fewer requests run in parallel until the
    // provider takes them again. Only a limit that does not clear stops the run.
    const maxParallel = Math.max(1, Math.min(o.concurrency ?? 8, queue.length));
    let allowed = maxParallel;
    let active = 0;
    let okStreak = 0;
    let pauseUntil = 0;
    let backoff = 1000;
    let consecutiveFailures = 0;
    const MAX_ATTEMPTS = 4;
    // Rolling-minute request limit, shared by all workers: staying under the provider's limit
    // costs a short wait; running into it costs a pause of a whole rate window.
    const started = this.started; // kept on the labeler: a pass per page of a long run shares one minute
    const takeSlot = async () => {
      const cap = o.maxPerMinute;
      if (!cap || cap <= 0) return;
      for (;;) {
        const t = now();
        while (started.length > 0 && t - started[0] >= 60_000) started.shift();
        if (started.length < cap) { started.push(t); return; }
        await sleep(Math.max(10, 60_000 - (t - started[0])));
      }
    };

    const request = async (job: Job): Promise<ToolDecided | null> => {
      for (let attempt = 1; ; attempt++) {
        const wait = pauseUntil - now();
        if (wait > 0) await sleep(wait);
        if (stats.stopped) return null;
        await takeSlot();
        try {
          const decided = await askDecisionModel(this.config, job.input, fetchImpl, job.asks, (n) => { stats.inputTokens += n; });
          stats.answered++;
          consecutiveFailures = 0;
          backoff = 1000;
          if (++okStreak >= 30 && allowed < maxParallel) { allowed++; okStreak = 0; }
          return decided;
        } catch (err) {
          const status = err instanceof DecisionError ? err.status : undefined;
          // 429 (rate limit), 503 (temporarily unavailable) and 529 (overloaded): the provider
          // asks for a pause and a retry (SubQ's docs: "Retry 429 and 5xx with backoff").
          if (status === 429 || status === 503 || status === 529) {
            stats.throttled++;
            okStreak = 0;
            allowed = Math.max(1, Math.floor(allowed / 2));
            // Several requests in flight get their 429 together: one pause for all of them, not one doubling each.
            if (now() >= pauseUntil) {
              pauseUntil = now() + Math.round(backoff * (0.75 + Math.random() * 0.5));
              backoff = Math.min(backoff * 2, 30_000);
            }
            if (attempt < MAX_ATTEMPTS && pauseUntil < deadline) continue;
            stats.failed++;
            stop(status === 429 ? "decision API rate limit (HTTP 429) did not clear" : `decision API busy (HTTP ${status}) did not clear`);
            return null;
          }
          stats.failed++;
          consecutiveFailures++;
          // Out of credit or a bad key: asking more only repeats it.
          if (status === 401 || status === 402 || status === 403) stop(`decision API HTTP ${status}`);
          else if (consecutiveFailures >= 8) stop("decision API failing repeatedly");
          return null;
        }
      }
    };

    const ask = (job: Job): Promise<ToolDecided | null> => {
      // Identical questions share one request: the same tool content (the server's name is not part
      // of the fingerprint), so clones indexed together are asked once.
      const shared = inflight.get(job.h);
      if (shared) return shared;
      stats.asked++;
      const p = request(job);
      inflight.set(job.h, p);
      return p;
    };

    const worker = async () => {
      for (;;) {
        const job = queue.shift();
        if (!job) return;
        if (stats.stopped) { stats.skipped++; continue; }
        if (stats.asked >= maxPerRun) { stop(`budget of ${maxPerRun} requests per run reached`); stats.skipped++; continue; }
        if (o.maxInputTokens && stats.inputTokens >= o.maxInputTokens) { stop(`budget of ${o.maxInputTokens} input tokens reached`); stats.skipped++; continue; }
        if (now() > deadline) { stop("time budget for this run used up"); stats.skipped++; continue; }
        while (active >= allowed) await sleep(25);
        active++;
        let decided: ToolDecided | null;
        try { decided = await ask(job); } finally { active--; }
        if (decided) {
          this.shared.add(decided);
          const tool = job.tools[job.at];
          if (isRecord(tool)) job.tools[job.at] = { ...tool, decided };
        } else {
          stats.skipped++;
        }
      }
    };
    await Promise.all(Array.from({ length: maxParallel }, worker));

    const log = o.logger;
    if (log) {
      const line = `[labeling] ${stats.settled} settled by rules, ${stats.reused} reused (${stats.sharedReused} from clones), ${stats.asked} asked (${stats.answered} answered, ${stats.failed} failed, ${stats.throttled} throttled), ${stats.skipped} left without a label`;
      if (stats.stopped) log.warn(`${line} — stopped: ${stats.stopped}`);
      else log.info(line);
    }
    return stats;
  }
}
