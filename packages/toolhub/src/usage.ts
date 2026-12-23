// ---------------------------------------------------------------------------
// toolhub — Agent call-outcome reporting & ranking signals
// ---------------------------------------------------------------------------
// Moves call-outcome ingestion, validation, 30-day aggregation, wall flagging,
// and page re-ranking into open-source Toolhub so self-hosters and toolrator.org
// share one implementation.
//
// Rules:
//   - Counts are distinct INSTALLS, never raw calls (one agent looping = 1 vote/day)
//   - Agent mistakes (invalid_arguments, tool_not_found) never count against a site
//   - Access walls (login/payment) flag metadata, they do not lower ranking
//   - Nothing moves ranking until >= MIN_INSTALLS independent installs agree
//   - Wall flags require >= MIN_INSTALLS AND >= WALL_MIN_RATIO of installs
// ---------------------------------------------------------------------------

import { createHash, createHmac } from "node:crypto";

export const OUTCOMES = [
  "ok", "empty", "invalid_arguments", "tool_not_found", "auth_required", "payment_required", "unreachable", "server_error",
] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const AUTH_KINDS = ["oauth", "api_key"] as const;
export type AuthKind = (typeof AUTH_KINDS)[number];
export type ObservedLogin = "none" | "oauth" | "api_key" | "required";
export type ObservedCost = "free" | "partly_paid" | "paid";
export type ObservedServerAuth = "open" | "partial" | "required";

/** Independent installs needed before a signal affects ranking or metadata. */
export const MIN_INSTALLS = 3;

/** Share of distinct installs hitting a wall before it is flagged (stops 3 votes flipping a popular tool). */
export const WALL_MIN_RATIO = 0.5;

/** Minority share needed on both sides (free vs paid, open vs locked) so 3 outliers cannot flip a popular tool. */
export const MIN_MINORITY_RATIO = 0.1;

/** Recent 7-day installs on one side (with 0 on the other) required to flip partly_paid after a real price switch. */
export const RECENT_FLIP_MIN = 10;

export const MAX_EVENTS_PER_BATCH = 50;
export const INSTALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isObservedWall(wallInstalls: number, totalInstalls: number): boolean {
  return wallInstalls >= MIN_INSTALLS && totalInstalls > 0 && wallInstalls / totalInstalls >= WALL_MIN_RATIO;
}

/** Classify observed per-tool login from anonymous successes vs auth walls (credentialed ok never counts as none). */
export function classifyObservedLogin(counts: {
  authWall: number;
  authOauth: number;
  authApiKey: number;
  anonOk: number;
}): ObservedLogin | undefined {
  const total = counts.authWall + counts.anonOk;
  if (total <= 0) return undefined;
  if (counts.authWall >= MIN_INSTALLS && counts.authWall / total >= WALL_MIN_RATIO) {
    if (counts.authOauth > counts.authApiKey && counts.authOauth >= 2) return "oauth";
    if (counts.authApiKey > counts.authOauth && counts.authApiKey >= 2) return "api_key";
    return "required";
  }
  if (counts.anonOk >= MIN_INSTALLS && counts.authWall / total < MIN_MINORITY_RATIO) return "none";
  return undefined;
}

/**
 * Classify observed per-tool cost from confirmed anonymous ok/empty calls vs
 * ALL payment_required calls (anonymous AND behind login walls).
 * Credentialed ok/empty never counts as free (it could be a paid subscription).
 */
export function classifyObservedCost(counts: {
  anonOk: number;
  payTotal: number;
  recentAnonOk: number;
  recentPayTotal: number;
}): ObservedCost | undefined {
  const total = counts.anonOk + counts.payTotal;
  if (total <= 0) return undefined;
  const hasPay = counts.payTotal >= MIN_INSTALLS;
  const hasAnonFree = counts.anonOk >= MIN_INSTALLS;
  if (hasPay && (!hasAnonFree || counts.anonOk / total < MIN_MINORITY_RATIO)) return "paid";
  if (hasAnonFree && (!hasPay || counts.payTotal / total < MIN_MINORITY_RATIO)) return "free";
  if (hasPay && hasAnonFree) {
    if (counts.recentPayTotal >= RECENT_FLIP_MIN && counts.recentAnonOk === 0) return "paid";
    if (counts.recentAnonOk >= RECENT_FLIP_MIN && counts.recentPayTotal === 0) return "free";
    return "partly_paid";
  }
  return undefined;
}

/** Roll up observed per-tool login labels to a server-level auth status. */
export function classifyObservedServerAuth(toolLogins: Iterable<ObservedLogin>): ObservedServerAuth | undefined {
  let openCount = 0;
  let lockedCount = 0;
  for (const login of toolLogins) {
    if (login === "none") openCount++;
    else lockedCount++;
  }
  if (openCount > 0 && lockedCount > 0) return "partial";
  if (lockedCount > 0) return "required";
  if (openCount > 0) return "open";
  return undefined;
}

/** Merge observed server auth with existing auth_status without falsely downgrading a declared partial server. */
export function mergeServerAuthStatus(current: unknown, observed: ObservedServerAuth): ObservedServerAuth {
  if (observed === "partial") return "partial";
  const cur = typeof current === "string" ? current : "unknown";
  if (observed === "required") return cur === "partial" ? "partial" : "required";
  // observed === "open": proves at least one tool works anonymously
  return cur === "required" || cur === "partial" ? "partial" : "open";
}

export interface ValidEvent {
  target: string;
  tool: string;
  outcome: Outcome;
  rank: number | null;
  query: string;
  auth_kind?: AuthKind;
  credentialed?: boolean;
}

export interface ServerUsage {
  agents_ok_30d: number;
  agents_tried_30d: number;
  login_walls_30d: number;
  payment_walls_30d: number;
}

export interface UsageEvidence {
  servers: Map<string, ServerUsage>;
  paymentWalls: Map<string, Set<string>>;
  loginWalls: Map<string, Set<string>>;
  toolLogin?: Map<string, Map<string, ObservedLogin>>;
  toolCost?: Map<string, Map<string, ObservedCost>>;
  serverAuth?: Map<string, ObservedServerAuth>;
}

export interface UsageSummaryJson {
  servers: Record<string, ServerUsage>;
  paymentWalls: Record<string, string[]>;
  loginWalls: Record<string, string[]>;
  toolLogin?: Record<string, Record<string, ObservedLogin>>;
  toolCost?: Record<string, Record<string, ObservedCost>>;
  serverAuth?: Record<string, ObservedServerAuth>;
}

export function serializeUsageEvidence(ev: UsageEvidence): UsageSummaryJson {
  const toolLogin = ev.toolLogin?.size
    ? Object.fromEntries([...ev.toolLogin].map(([k, v]) => [k, Object.fromEntries(v)]))
    : undefined;
  const toolCost = ev.toolCost?.size
    ? Object.fromEntries([...ev.toolCost].map(([k, v]) => [k, Object.fromEntries(v)]))
    : undefined;
  const serverAuth = ev.serverAuth?.size ? Object.fromEntries(ev.serverAuth) : undefined;
  return {
    servers: Object.fromEntries(ev.servers),
    paymentWalls: Object.fromEntries([...ev.paymentWalls].map(([k, v]) => [k, [...v]])),
    loginWalls: Object.fromEntries([...ev.loginWalls].map(([k, v]) => [k, [...v]])),
    ...(toolLogin ? { toolLogin } : {}),
    ...(toolCost ? { toolCost } : {}),
    ...(serverAuth ? { serverAuth } : {}),
  };
}

const TOOL_NAME = /^[A-Za-z0-9_.:/-]{1,128}$/;

// Prefixes API keys and tokens are issued with.
const SECRET_PREFIX = /^(?:(?:sk|pk|rk)[-_]|gh[pousr]_|github_pat_|glpat-|npm_|hf_|shpat_|whsec_|gsk_|tvly-|r8_|SG\.|xox[abprs]-|AKIA|ASIA|AIza|eyJ|ya29\.)/;

function withoutAnnounced(text: string): string {
  return text
    .replace(/\b((?:passw(?:or)?d|passwd|pwd|secret|token|api[ _-]?key)(?:\s*[:=](?=\s)|\s+[:=]|\s+is\b))\s+\S+/gi, "$1 ")
    .replace(/\b(passw(?:or)?d|passwd|pwd)\s+(?=\S*\d)\S+/gi, "$1");
}

function looksLikeSecret(word: string): boolean {
  const w = word.replace(/^["'`([{<]+|["'`)\]}>.,;:!?]+$/g, "");
  if (/(?:key|token|secret|passw(?:or)?d|pwd)[=:]./i.test(w)) return true;
  if (!/^[A-Za-z0-9_\-+/=.]+$/.test(w)) return false;
  if (w.length >= 12 && SECRET_PREFIX.test(w)) return true;
  if (w.length >= 8 && /[A-Za-z]/.test(w) && /\d/.test(w)) return true;
  if (w.length >= 16 && /^[A-Za-z]+$/.test(w) && (w.match(/[a-z][A-Z]/g)?.length ?? 0) >= 5) return true;
  return w.length >= 32 && !/[-./]/.test(w);
}

/** Same normalisation toolconnector applies; re-applied so nothing else is ever stored. */
export function normalizeQuery(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const words = withoutAnnounced(raw.normalize("NFC"))
    .split(/\s+/)
    .filter((w) => !looksLikeSecret(w))
    .join(" ")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 || /[^\p{Script=Latin}\p{M}]/u.test(w))
    .slice(0, 10)
    .join(" ");
  return Array.from(words).slice(0, 80).join("").trim();
}

export function normalizeTarget(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 512) return null;
  try {
    const u = new URL(raw);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return null;
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/** Strict shape check; anything unexpected is dropped, never stored. */
export function validateEvent(raw: unknown): ValidEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  const target = normalizeTarget(e.target);
  if (!target) return null;
  if (typeof e.tool !== "string" || !TOOL_NAME.test(e.tool)) return null;
  if (typeof e.outcome !== "string" || !(OUTCOMES as readonly string[]).includes(e.outcome)) return null;
  const rank = Number.isInteger(e.rank) && (e.rank as number) >= 1 && (e.rank as number) <= 1000 ? (e.rank as number) : null;
  const auth_kind = e.outcome === "auth_required" && (e.auth_kind === "oauth" || e.auth_kind === "api_key")
    ? (e.auth_kind as AuthKind)
    : undefined;
  const credentialed = typeof e.credentialed === "boolean" ? e.credentialed : undefined;
  return {
    target,
    tool: e.tool,
    outcome: e.outcome as Outcome,
    rank,
    query: normalizeQuery(e.query),
    ...(auth_kind ? { auth_kind } : {}),
    ...(credentialed !== undefined ? { credentialed } : {}),
  };
}

export function hashInstall(install: string, secret: string): string {
  return createHmac("sha256", secret).update(`install:${install}`).digest("hex").slice(0, 32);
}

/** Derive the HMAC secret from env (falling back deterministically to the server admin token). */
export function resolveUsageHashSecret(adminToken: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.USAGE_HASH_SECRET?.trim() || env.TOOLHUB_USAGE_HASH_SECRET?.trim();
  if (explicit) return explicit;
  return createHash("sha256").update(`toolhub-usage:${adminToken}`).digest("hex");
}

/** Outcome → the row flags it sets. */
export function flagsFor(outcome: Outcome, authKind?: AuthKind, credentialed?: boolean) {
  return {
    ok: outcome === "ok",
    empty: outcome === "empty",
    agentError: outcome === "invalid_arguments" || outcome === "tool_not_found",
    authWall: outcome === "auth_required",
    paymentWall: outcome === "payment_required",
    unreachable: outcome === "unreachable",
    serverError: outcome === "server_error",
    anonOk: credentialed === false && (outcome === "ok" || outcome === "empty"),
    anonPay: credentialed === false && outcome === "payment_required",
    credPay: credentialed === true && outcome === "payment_required",
    authOauth: outcome === "auth_required" && authKind === "oauth",
    authApiKey: outcome === "auth_required" && authKind === "api_key",
  };
}

/** Wilson score lower bound (95 %) — "at least this good", robust for small n. */
export function wilsonLower(successes: number, n: number, z = 1.96): number {
  if (n <= 0) return 0;
  const p = successes / n;
  const z2 = z * z;
  return (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
}

/** Ranking multiplier from call outcomes, 0.9 … 1.1; neutral (1) until MIN_INSTALLS. */
export function usageFactor(okInstalls: number, triedInstalls: number): number {
  if (triedInstalls < MIN_INSTALLS) return 1;
  return 0.9 + 0.2 * wilsonLower(Math.min(okInstalls, triedInstalls), triedInstalls);
}

/** Re-rank one page of hits by usage while keeping relevance dominant. */
export function rerankByUsage<T extends { usage?: ServerUsage }>(hits: T[], k = 10): T[] {
  const scored = hits.map((hit, i) => ({
    hit,
    i,
    score: (1 / (k + i + 1)) * (hit.usage ? usageFactor(hit.usage.agents_ok_30d, hit.usage.agents_tried_30d) : 1),
  }));
  return scored.sort((a, b) => b.score - a.score || a.i - b.i).map((s) => s.hit);
}

export interface ObservedInfo {
  payment_required?: string[];
  login_required?: string[];
  login_kinds?: Record<string, ObservedLogin>;
  cost_observed?: Record<string, ObservedCost>;
  auth_status?: ObservedServerAuth;
}

export type UsageHit = {
  mcp_name?: unknown;
  auth_status?: unknown;
  usage?: ServerUsage;
  observed?: ObservedInfo;
  capabilities?: { tools?: unknown[] };
};

/** Attach 30-day usage counts & observed walls/labels to search hits and re-rank the page. */
export function mergeUsage<H extends UsageHit, T extends { hits: H[] }>(
  data: T,
  ev: UsageEvidence,
): T {
  const hits = data.hits;
  const hasAny = ev.servers.size > 0
    || ev.paymentWalls.size > 0
    || ev.loginWalls.size > 0
    || (ev.toolLogin?.size ?? 0) > 0
    || (ev.toolCost?.size ?? 0) > 0
    || (ev.serverAuth?.size ?? 0) > 0;
  if (hits.length === 0 || !hasAny) return data;
  const enriched = hits.map((h) => {
    const name = typeof h.mcp_name === "string" ? h.mcp_name : "";
    const usage = ev.servers.get(name);
    const pay = ev.paymentWalls.get(name);
    const login = ev.loginWalls.get(name);
    const tLogin = ev.toolLogin?.get(name);
    const tCost = ev.toolCost?.get(name);
    const sAuth = ev.serverAuth?.get(name);
    const loginKinds = tLogin && tLogin.size > 0 ? Object.fromEntries(tLogin) : undefined;
    const costObs = tCost && tCost.size > 0 ? Object.fromEntries(tCost) : undefined;
    const nextAuth = sAuth ? mergeServerAuthStatus(h.auth_status, sAuth) : undefined;
    const observed: ObservedInfo | undefined = pay || login || loginKinds || costObs || nextAuth
      ? {
          ...(pay ? { payment_required: [...pay] } : {}),
          ...(login ? { login_required: [...login] } : {}),
          ...(loginKinds ? { login_kinds: loginKinds } : {}),
          ...(costObs ? { cost_observed: costObs } : {}),
          ...(nextAuth ? { auth_status: nextAuth } : {}),
        }
      : undefined;
    // Update visible per-tool labels in full view when observed evidence exists (never overwrite free-tier partly_paid with paid blindly).
    let capabilities = h.capabilities;
    if (capabilities && Array.isArray(capabilities.tools) && (tLogin?.size || tCost?.size)) {
      capabilities = {
        ...capabilities,
        tools: capabilities.tools.map((raw) => {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
          const t = raw as Record<string, unknown>;
          const tName = typeof t.name === "string" ? t.name : "";
          const obsL = tLogin?.get(tName);
          const obsC = tCost?.get(tName);
          if (!obsL && !obsC) return raw;
          const nextCost = obsC === "paid" && t.cost === "partly_paid" ? "partly_paid" : obsC;
          return {
            ...t,
            ...(obsL ? { login: obsL, login_source: "observed" } : {}),
            ...(nextCost ? { cost: nextCost, cost_source: "observed" } : {}),
          };
        }),
      };
    }
    return {
      ...h,
      ...(nextAuth ? { auth_status: nextAuth } : {}),
      ...(capabilities !== h.capabilities ? { capabilities } : {}),
      ...(usage ? { usage } : {}),
      ...(observed ? { observed } : {}),
    };
  });
  return { ...data, hits: rerankByUsage(enriched) };
}

const MAX_BATCHES_PER_MINUTE = 10;
const MAX_INSTALLS_PER_IP_PER_DAY = 5;
const WINDOW_MS = 60_000;
const RECHECK_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** In-memory per-IP batch rate limit, per-IP daily install cap, and per-site recheck cooldown. */
export class UsageLimiter {
  private readonly batchTimes = new Map<string, number[]>();
  private readonly installsByIp = new Map<string, { day: string; installs: Set<string> }>();
  private readonly recentWallRechecks = new Map<string, number>();

  allowBatch(ip: string, now = Date.now()): boolean {
    const times = (this.batchTimes.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
    times.push(now);
    this.batchTimes.set(ip, times);
    if (this.batchTimes.size > 5000) {
      for (const [key, ts] of this.batchTimes) {
        if (ts.every((t) => now - t >= WINDOW_MS)) this.batchTimes.delete(key);
      }
    }
    return times.length <= MAX_BATCHES_PER_MINUTE;
  }

  allowInstall(ip: string, installHash: string, now = Date.now()): boolean {
    const day = new Date(now).toISOString().slice(0, 10);
    let entry = this.installsByIp.get(ip);
    if (!entry || entry.day !== day) {
      entry = { day, installs: new Set() };
      this.installsByIp.set(ip, entry);
      if (this.installsByIp.size > 20_000) {
        for (const [k, v] of this.installsByIp) {
          if (v.day !== day) this.installsByIp.delete(k);
        }
      }
    }
    if (entry.installs.has(installHash)) return true;
    if (entry.installs.size >= MAX_INSTALLS_PER_IP_PER_DAY) return false;
    entry.installs.add(installHash);
    return true;
  }

  allowWallRecheck(mcpName: string, now = Date.now()): boolean {
    const prev = this.recentWallRechecks.get(mcpName);
    if (prev && now - prev < RECHECK_COOLDOWN_MS) return false;
    this.recentWallRechecks.set(mcpName, now);
    if (this.recentWallRechecks.size > 10_000) {
      for (const [k, ts] of this.recentWallRechecks) {
        if (now - ts >= RECHECK_COOLDOWN_MS) this.recentWallRechecks.delete(k);
      }
    }
    return true;
  }
}
