// ---------------------------------------------------------------------------
// Call-outcome reporting for search ranking (opt-in: only after the user said
// yes, see data-sharing.ts)
// ---------------------------------------------------------------------------
// The search service ranks by what actually works for agents. That needs one
// fact per call: did a server found through search do the job? This module
// reports exactly that, and nothing more. Design: USAGE-RANKING.md.
//
// Rules this module must keep:
//   - Report ONLY calls to servers that appeared in a search result of this
//     process (public catalog URLs). Hand-typed, private or internal targets
//     are never reported. Query strings are stripped.
//   - Never send arguments, results, headers, tokens or user identity. The
//     search query is normalised locally first (words only, no e-mail
//     addresses, URLs, numbers or key-like strings, ≤ 10 words; names can remain).
//   - One random install id (local file, rotated every 30 days), no cookies.
//   - Fire-and-forget: bounded queue, capped batches, failures dropped.
//     Reporting must never block or fail a tool call.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export type UsageOutcome =
  | "ok"
  | "empty"
  | "invalid_arguments"
  | "tool_not_found"
  | "auth_required"
  | "payment_required"
  | "unreachable"
  | "server_error";

export const USAGE_OUTCOMES: readonly UsageOutcome[] = [
  "ok", "empty", "invalid_arguments", "tool_not_found", "auth_required", "payment_required", "unreachable", "server_error",
];

// Prefixes API keys and tokens are issued with.
const SECRET_PREFIX = /^(?:(?:sk|pk|rk)[-_]|gh[pousr]_|github_pat_|glpat-|npm_|hf_|shpat_|whsec_|gsk_|tvly-|r8_|SG\.|xox[abprs]-|AKIA|ASIA|AIza|eyJ|ya29\.)/;

/** Drops what the words themselves announce as a secret: "password is …", "api key: …". */
function withoutAnnounced(text: string): string {
  return text
    // Written without a space ("token=abc") it is one word, which looksLikeSecret drops.
    .replace(/\b((?:passw(?:or)?d|passwd|pwd|secret|token|api[ _-]?key)(?:\s*[:=](?=\s)|\s+[:=]|\s+is\b))\s+\S+/gi, "$1 ")
    .replace(/\b(passw(?:or)?d|passwd|pwd)\s+(?=\S*\d)\S+/gi, "$1");
}

/** A word that reads like a key, token or password, not like a search word. */
function looksLikeSecret(word: string): boolean {
  const w = word.replace(/^["'`([{<]+|["'`)\]}>.,;:!?]+$/g, "");
  if (/(?:key|token|secret|passw(?:or)?d|pwd)[=:]./i.test(w)) return true;
  if (!/^[A-Za-z0-9_\-+/=.]+$/.test(w)) return false; // keys are plain ASCII
  if (w.length >= 12 && SECRET_PREFIX.test(w)) return true;
  if (w.length >= 8 && /[A-Za-z]/.test(w) && /\d/.test(w)) return true;
  // Random capitals throughout; a camelCase name has only a few.
  if (w.length >= 16 && /^[A-Za-z]+$/.test(w) && (w.match(/[a-z][A-Z]/g)?.length ?? 0) >= 5) return true;
  return w.length >= 32 && !/[-./]/.test(w);
}

/**
 * Reduce a search query to what ranking needs: lowercase words of any language,
 * no e-mail addresses, URLs, numbers, symbols or anything that looks like a key,
 * at most 10 words / 80 characters. Names cannot be told apart from words.
 */
export function normalizeQueryForUsage(query: string): string {
  const words = withoutAnnounced(query.normalize("NFC"))
    .replace(/\S+@\S+/g, " ")
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ")
    .replace(/\bbearer\s+\S+/gi, " ")
    .split(/\s+/)
    .filter((w) => !looksLikeSecret(w))
    .join(" ")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\s]/gu, " ")
    .split(/\s+/)
    // Single Latin letters are noise; a single character of another script can be a word.
    .filter((w) => w.length > 1 || /[^\p{Script=Latin}\p{M}]/u.test(w))
    .slice(0, 10)
    .join(" ");
  return Array.from(words).slice(0, 80).join("").trim();
}

/** Public catalog URL as reported: no query string, no fragment, no credentials. */
export function reportableTarget(target: string): string | null {
  try {
    const u = new URL(target);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password) return null;
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

// "0 books found", "No results for x". A clean check ("No errors found") is a result.
const NONE_FOUND = /^(?:(?:no|0|zero)\s+(?!(?:[\w-]+\s+){0,3}?(?:errors?|issues?|problems?|vulnerabilit(?:y|ies)|threats?|warnings?|conflicts?|violations?|malware|virus(?:es)?|breach(?:es)?|mistakes?|duplicates?|changes?|leaks?|risks?|failures?|secrets?|broken|unused|outdated|missing|dead|updates?|cycles?|regressions?|anomal(?:y|ies))\b)(?:[\w-]+\s+){0,3}?(?:found|results?|match(?:es)?|records|entries|items|hits)(?:\s+found)?|found\s+(?:no|0)\s+(?:results?|matches|records|entries|items|hits))(?:\s+(?:for|matching)\b[^.\n]{0,80})?[.!]?$/i;

/** Is a successful tool result empty? Weak signal by design (see design doc). */
export function looksEmpty(result: unknown): boolean {
  const structured = (result as { structuredContent?: unknown } | null)?.structuredContent;
  if (structured && typeof structured === "object" && emptyPayload(structured)) return true;
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content) || content.length === 0) return true;
  if (content.length === 1 && typeof (content[0] as { text?: unknown })?.text === "string") {
    const text = ((content[0] as { text: string }).text).trim();
    if (text.startsWith("{") && text.length < 4000) {
      try { if (emptyPayload(JSON.parse(text))) return true; } catch { /* not JSON */ }
    }
  }
  const texts = content.map((c) => (typeof (c as { text?: unknown })?.text === "string" ? (c as { text: string }).text.trim() : null));
  if (texts.some((t) => t === null)) return false; // images, resources, … count as content
  return texts.every((t) =>
    t!.length === 0 ||
    (t!.length < 200 && NONE_FOUND.test(t!)) ||
    (t!.length < 200 && /^(?:\[\s*\]|\{\s*\}|null|none|no (?:results?|matches|data|items|records)(?: (?:found|available))?\.?|0 results\.?|not found\.?)$/i.test(t!)),
  );
}

// Bookkeeping around the answer, not the answer itself.
const ENVELOPE_KEY = /^(?:status|success|ok|decision|approved|allowed|error|errors|code|message|request_?id|trace_?id|id|timestamp|time|took(?:_?ms)?|duration(?:_?ms)?|version|cached|capability_token|token|_meta|meta|warnings?)$/i;
const DATA_KEY = /^(?:result|results|data|output|items|value|values|records|matches|answer|content|response|payload)$/i;
// The request repeated back (query, paging): says nothing about what was found.
const ECHO_KEY = /^(?:query|q|limit|offset|page|per_?page|page_?size|has_?more|next_?cursor)$/i;
// "How many were found": 0 next to an empty list, or the answer itself when alone.
const COUNT_KEY = /^(?:total|count|total_?count|total_?results|total_?hits|result_?count|num_?results|num_?found)$/i;
const NOTHING_STATUS = /^(?:empty|not[ _-]found|no[ _-](?:results?|data|matches|records?|analysis|entries|items|hits))$/i;

/**
 * A JSON answer that says "done" but carries nothing: an empty list, a data
 * field that is null or empty, `found: false` or a "no results" status, and
 * nothing else with a value besides envelope fields, the request repeated back
 * and zero counts. `{"success": true}` or `{"count": 0}` alone is an answer.
 */
function emptyPayload(value: unknown): boolean {
  let emptyData = false;
  let substance = false;
  const walk = (v: unknown, key: string | null, depth: number): void => {
    if (substance || depth > 4) return;
    if (key === "status" && typeof v === "string" && NOTHING_STATUS.test(v)) emptyData = true;
    if (key === "found" && v === false) { emptyData = true; return; }
    if (key && (ENVELOPE_KEY.test(key) || ECHO_KEY.test(key))) return;
    if (key && COUNT_KEY.test(key) && v === 0) return;
    const blank = v === null || v === undefined || (typeof v === "string" && v.trim() === "")
      || (Array.isArray(v) && v.length === 0) || (typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0);
    if (blank) {
      if (Array.isArray(v) || (key && DATA_KEY.test(key))) emptyData = true;
      return;
    }
    if (Array.isArray(v)) { substance = true; return; }
    if (typeof v === "object") {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) walk(child, k, depth + 1);
      return;
    }
    substance = true;
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  walk(value, null, 0);
  return emptyData && !substance;
}

interface SearchEntry { query: string; rank: number; at: number }

/** Which catalog servers this process has seen in search results, with rank and query. */
export class SearchMemory {
  private readonly byTarget = new Map<string, SearchEntry>();
  private static readonly MAX = 2000;
  private static readonly TTL_MS = 6 * 60 * 60 * 1000; // an agent may think for a long time; sequence matters, not minutes

  remember(query: string, targets: Array<{ target: unknown; rank: number }>): void {
    const q = normalizeQueryForUsage(query);
    const now = Date.now();
    const seen = new Set<string>();
    for (const { target, rank } of targets) {
      if (typeof target !== "string") continue;
      const key = reportableTarget(target);
      if (!key || seen.has(key)) continue; // the first mention is the best position
      seen.add(key);
      this.byTarget.delete(key);
      this.byTarget.set(key, { query: q, rank, at: now });
    }
    while (this.byTarget.size > SearchMemory.MAX) {
      const oldest = this.byTarget.keys().next().value;
      if (oldest === undefined) break;
      this.byTarget.delete(oldest);
    }
  }

  lookup(target: string): SearchEntry | undefined {
    const key = reportableTarget(target);
    const entry = key ? this.byTarget.get(key) : undefined;
    if (!entry || Date.now() - entry.at > SearchMemory.TTL_MS) return undefined;
    return entry;
  }
}

export type UsageAuthKind = "oauth" | "api_key";

export interface UsageEvent {
  target: string;
  tool: string;
  outcome: UsageOutcome;
  rank: number;
  query: string;
  auth_kind?: UsageAuthKind;
  credentialed?: boolean;
}

export interface ReportMeta {
  auth_kind?: UsageAuthKind;
  credentialed?: boolean;
}

export interface UsageReporterOptions {
  endpoint: string;
  /** Asked at every report and flush: the user's answer can change while running. */
  enabled: boolean | (() => boolean);
  version: string;
  configDir: string;
  logger?: { warn?: (message: string, ...args: unknown[]) => void };
  fetchImpl?: typeof fetch;
  flushIntervalMs?: number;
  /** Persist the install id (false in tests). */
  persist?: boolean;
}

const INSTALL_FILE = "install-id.json";
const INSTALL_ROTATE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_QUEUE = 500;
const MAX_BATCH = 50;
const MAX_EVENTS_PER_DAY = 1000;

export class UsageReporter {
  readonly searches = new SearchMemory();
  private readonly queue: UsageEvent[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private install: { id: string; created: number } | null = null;
  private day = "";
  private sentToday = 0;

  constructor(private readonly options: UsageReporterOptions) {}

  get enabled(): boolean {
    const e = this.options.enabled;
    return typeof e === "function" ? e() : e;
  }

  get pending(): number {
    return this.queue.length;
  }

  private installRecord(): { id: string; created: number } {
    if (this.install && Date.now() - this.install.created < INSTALL_ROTATE_MS) return this.install;
    const file = path.join(this.options.configDir, INSTALL_FILE);
    let rec: { id: string; created: number } | null = null;
    if (this.options.persist !== false) {
      try {
        const raw = JSON.parse(fs.readFileSync(file, "utf8"));
        if (typeof raw?.id === "string" && typeof raw?.created === "number") rec = { id: raw.id, created: raw.created };
      } catch { /* first run */ }
    }
    if (!rec || Date.now() - rec.created >= INSTALL_ROTATE_MS) {
      rec = { id: randomUUID(), created: Date.now() };
      this.save(rec);
    }
    this.install = rec;
    return rec;
  }

  private save(rec: { id: string; created: number }): void {
    if (this.options.persist === false) return;
    try {
      fs.mkdirSync(this.options.configDir, { recursive: true });
      fs.writeFileSync(path.join(this.options.configDir, INSTALL_FILE), JSON.stringify(rec), { mode: 0o600 });
    } catch { /* best effort */ }
  }

  /** Record one tools/call outcome — only for servers found through search in this process. */
  report(target: string, tool: string, outcome: UsageOutcome, meta?: ReportMeta): void {
    if (!this.enabled || !tool) return;
    const seen = this.searches.lookup(target);
    const reported = reportableTarget(target);
    if (!seen || !reported) return;
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.day) { this.day = today; this.sentToday = 0; }
    if (this.sentToday >= MAX_EVENTS_PER_DAY) return;
    this.sentToday++;
    if (this.queue.length >= MAX_QUEUE) this.queue.shift();
    const authKind = outcome === "auth_required" && (meta?.auth_kind === "oauth" || meta?.auth_kind === "api_key")
      ? meta.auth_kind
      : undefined;
    const credentialed = typeof meta?.credentialed === "boolean" ? meta.credentialed : undefined;
    this.queue.push({
      target: reported,
      tool: tool.slice(0, 128),
      outcome,
      rank: seen.rank,
      query: seen.query,
      ...(authKind ? { auth_kind: authKind } : {}),
      ...(credentialed !== undefined ? { credentialed } : {}),
    });
    if (this.queue.length >= MAX_BATCH) {
      void this.flush();
    } else if (!this.timer) {
      this.timer = setInterval(() => void this.flush(), this.options.flushIntervalMs ?? 60_000);
      this.timer.unref?.();
    }
  }

  async flush(): Promise<void> {
    if (this.queue.length === 0) return;
    // A no given after events were queued: drop them instead of sending.
    if (!this.enabled) { this.queue.length = 0; return; }
    const batch = this.queue.splice(0, MAX_BATCH);
    try {
      await (this.options.fetchImpl ?? fetch)(this.options.endpoint, {
        method: "POST",
        credentials: "omit",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          install: this.installRecord().id,
          v: /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(this.options.version) ? this.options.version : "unknown",
          events: batch,
        }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch (err) {
      this.options.logger?.warn?.(`[usage] outcome batch dropped (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

