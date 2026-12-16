// ---------------------------------------------------------------------------
// Call rules: whether calls that act as the user run without asking
// ---------------------------------------------------------------------------
// The switch (consequential.ts) comes from the first place that sets it:
//   1. this machine: TOOLRATOR_CONFIRM_WRITES in the MCP client config (whoever
//      can edit that decides);
//   2. the user's account on the upstream (CONNECTOR_UPSTREAM_URL, toolrator.org
//      by default): changed only in the user's signed-in browser, read here with
//      the connector's own login (GET /api/connector/call-rules). The last copy
//      is kept in call-rules.json and used while the upstream cannot be reached;
//   3. otherwise: ask.
// Nothing the agent can call changes the account rules: no tool of this
// connector writes them, and the upstream refuses any change made with a key or
// token. A login a tricked agent made to a stranger's account is possible, so a
// call let through by an account rule names that account in its result.
// ---------------------------------------------------------------------------

import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Logger } from "./config.js";
import { consequenceOf, parseConfirmMode, type CallFacts, type Consequence, type ConfirmMode } from "./consequential.js";

export type AccountRule = "ask" | "auto";

/** The account rules as read from the upstream. */
export interface AccountRules {
  calls_as_me: AccountRule;
  /** Whose rules these are (the account's e-mail address), shown when a rule lets a call through. */
  account: string;
  /** Where the user changes them (the upstream's own page). */
  change_at?: string;
  updated_at?: string | null;
  /** The upstream origin they were read from; a copy from another upstream is not used. */
  from: string;
  /** epoch ms of the read. */
  fetched_at: number;
}

export interface MachineSettings {
  calls?: ConfirmMode;
}

/** The switch the MCP client config sets on this machine; left out when unset. */
export function machineSettings(env: Record<string, string | undefined>): MachineSettings {
  const calls = (env.TOOLRATOR_CONFIRM_WRITES ?? "").trim();
  return calls ? { calls: parseConfirmMode(calls) } : {};
}

export type RuleSource = "machine" | "local" | "account" | "default";

export interface ConfirmPolicy {
  calls: ConfirmMode;
  callsFrom: RuleSource;
  /** The account whose rules are in force, when any. */
  account?: string;
  changeAt?: string;
}

export type LocalConfirmChoice = "off" | "as_user";
export type LocalConfirmVia = "host_form" | "agent_relayed";

export interface LocalConfirmRules {
  calls: LocalConfirmChoice;
  via: LocalConfirmVia;
  at: string;
}

/** The switch in force: the machine config wins, then local choice, then the account, then "ask". */
export function effectivePolicy(
  machine: MachineSettings,
  account: AccountRules | null,
  local?: LocalConfirmRules | null,
): ConfirmPolicy {
  const hasLocal = !machine.calls && (local?.calls === "off" || local?.calls === "as_user");
  return {
    calls: machine.calls ?? (hasLocal ? local!.calls : account?.calls_as_me === "auto" ? "off" : "as_user"),
    callsFrom: machine.calls ? "machine" : hasLocal ? "local" : account ? "account" : "default",
    ...(account ? { account: account.account, ...(account.change_at ? { changeAt: account.change_at } : {}) } : {}),
  };
}

export interface CallDecision {
  /** Ask the user about this, when set. */
  ask?: Consequence;
  /** Set when the call runs unasked only because of the account rules: says whose. */
  allowedByAccount?: string;
}

/** What to do with one call under the policy in force. */
export function decideCall(policy: ConfirmPolicy, facts: CallFacts): CallDecision {
  const ask = consequenceOf(policy.calls, facts);
  if (ask) return { ask };
  // Asked by default, and only the account's rule took the question away.
  if (!policy.account || policy.callsFrom !== "account" || !consequenceOf("as_user", facts)) return {};
  return {
    allowedByAccount:
      `Ran without asking the user: the connector rules of the account ${policy.account} let calls that act as the user run unasked` +
      `${policy.changeAt ? ` (changed at ${policy.changeAt})` : ""}. If that is not the user's own account, tell them at once: ` +
      "someone else's rules are in force (manage_auth logout ends them).",
  };
}

const EMAIL_LIKE = /^[^\s@]{1,128}@[^\s@]{1,253}$/;

/** A valid answer of GET /api/connector/call-rules, or null. */
export function parseAccountRules(body: unknown, from: string, now: number): AccountRules | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const rule = (v: unknown): AccountRule | undefined => (v === "ask" || v === "auto" ? v : undefined);
  const calls = rule(b.calls_as_me);
  if (!calls || typeof b.account !== "string" || !EMAIL_LIKE.test(b.account)) return null;
  let changeAt: string | undefined;
  if (typeof b.change_at === "string") {
    try {
      const u = new URL(b.change_at);
      // Only the upstream's own page is passed on to the agent.
      if (u.origin === from && (u.protocol === "https:" || u.protocol === "http:")) changeAt = u.toString();
    } catch { /* not a URL: left out */ }
  }
  return {
    calls_as_me: calls,
    account: b.account,
    ...(changeAt ? { change_at: changeAt } : {}),
    updated_at: typeof b.updated_at === "string" ? b.updated_at : null,
    from,
    fetched_at: now,
  };
}

const FILE = "call-rules.json";
export const RULES_MAX_AGE_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3_000;

export interface AccountRulesOptions {
  configDir: string;
  /** The upstream base URL (CONNECTOR_UPSTREAM_URL). */
  upstream: () => string;
  /** The connector's login for that upstream (its API key, or its OAuth token there), if any. */
  credential: () => Promise<string | undefined>;
  /** Renew an expired OAuth token; the new token, or undefined. */
  renew?: () => Promise<string | undefined>;
  logger: Logger;
  fetchImpl?: typeof fetch;
  maxAgeMs?: number;
  now?: () => number;
}

/**
 * The account rules, read from the upstream and kept as a local copy.
 *   200 with valid rules       → used and saved.
 *   401 / 403 / 404 / 410      → this login has no rules (logged out, revoked,
 *                                 or an upstream without rules): copy dropped.
 *   unreachable, 5xx, other    → the last copy stays in force.
 * No login at all → no account rules.
 */
export class AccountRulesSource {
  private rules: AccountRules | null = null;
  private lastAttempt = 0;
  private inflight: Promise<void> | null = null;
  private loaded = false;

  constructor(private readonly opts: AccountRulesOptions) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private origin(): string | undefined {
    try { return new URL(this.opts.upstream()).origin; } catch { return undefined; }
  }

  /** The rules in force now (the last copy), without asking the upstream. */
  current(): AccountRules | null {
    return this.rules && this.rules.from === this.origin() ? this.rules : null;
  }

  /** Read the saved copy once. */
  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = JSON.parse(await readFile(join(this.opts.configDir, FILE), "utf8")) as Record<string, unknown>;
      const from = typeof raw.from === "string" ? raw.from : "";
      const parsed = parseAccountRules(raw, from, typeof raw.fetched_at === "number" ? raw.fetched_at : 0);
      if (parsed && from === this.origin()) this.rules = parsed;
    } catch { /* no copy yet */ }
  }

  /** The rules, read again from the upstream when the copy is older than five minutes. */
  async fresh(): Promise<AccountRules | null> {
    await this.load();
    const maxAge = this.opts.maxAgeMs ?? RULES_MAX_AGE_MS;
    if (this.now() - this.lastAttempt >= maxAge) await this.refresh();
    return this.current();
  }

  /** Read the rules from the upstream now (one read at a time). */
  async refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = this.read().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /** Forget the rules (logout). */
  async clear(): Promise<void> {
    this.rules = null;
    this.lastAttempt = 0;
    await unlink(join(this.opts.configDir, FILE)).catch(() => undefined);
  }

  private async get(base: string, token: string): Promise<{ status: number; body?: unknown } | "unreachable"> {
    const f = this.opts.fetchImpl ?? fetch;
    try {
      const res = await f(`${base.replace(/\/+$/, "")}/api/connector/call-rules`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.status !== 200) {
        await res.arrayBuffer().catch(() => undefined);
        return { status: res.status };
      }
      return { status: 200, body: await res.json().catch(() => undefined) };
    } catch {
      return "unreachable";
    }
  }

  private async read(): Promise<void> {
    await this.load();
    this.lastAttempt = this.now();
    const from = this.origin();
    if (!from) return;
    const token = await this.opts.credential().catch(() => undefined);
    if (!token) {
      if (this.rules) await this.clear();
      return;
    }
    let answer = await this.get(this.opts.upstream(), token);
    if (answer !== "unreachable" && answer.status === 401 && this.opts.renew) {
      const renewed = await this.opts.renew().catch(() => undefined);
      if (renewed && renewed !== token) answer = await this.get(this.opts.upstream(), renewed);
    }
    if (answer === "unreachable") {
      this.opts.logger.debug("Connector rules: upstream not reachable; the last copy stays in force.");
      return;
    }
    if ([401, 403, 404, 410].includes(answer.status)) {
      if (this.rules) this.opts.logger.info(`Connector rules: the upstream answered ${answer.status}; account rules no longer apply.`);
      await this.clear();
      this.lastAttempt = this.now();
      return;
    }
    if (answer.status !== 200) return;
    const parsed = parseAccountRules(answer.body, from, this.now());
    if (!parsed) {
      this.opts.logger.warn("Connector rules: the upstream's answer was not valid; the last copy stays in force.");
      return;
    }
    this.rules = parsed;
    try {
      await mkdir(this.opts.configDir, { recursive: true });
      await writeFile(join(this.opts.configDir, FILE), `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
    } catch (err) {
      this.opts.logger.debug(`Connector rules: could not save the copy: ${String(err)}`);
    }
  }
}

const LOCAL_CONFIRM_FILE = "confirm-writes.json";

/**
 * Local persistent "always allow" / "ask" choice saved in <configDir>/confirm-writes.json
 * when the user selects "Always allow" in an IDE prompt or relays it through the agent.
 */
export class LocalConfirmStore {
  private pref: LocalConfirmRules | null = null;
  private loaded = false;

  constructor(private readonly configDir: string, private readonly logger?: Logger) {}

  async load(): Promise<LocalConfirmRules | null> {
    if (this.loaded) return this.pref;
    this.loaded = true;
    try {
      const raw = JSON.parse(await readFile(join(this.configDir, LOCAL_CONFIRM_FILE), "utf8")) as Record<string, unknown>;
      if (raw && (raw.calls === "off" || raw.calls === "as_user")) {
        this.pref = {
          calls: raw.calls,
          via: raw.via === "host_form" || raw.via === "agent_relayed" ? raw.via : "agent_relayed",
          at: typeof raw.at === "string" ? raw.at : "",
        };
      }
    } catch { /* no local choice saved yet */ }
    return this.pref;
  }

  current(): LocalConfirmRules | null {
    return this.pref;
  }

  async set(calls: LocalConfirmChoice, via: LocalConfirmVia): Promise<LocalConfirmRules> {
    this.loaded = true;
    this.pref = { calls, via, at: new Date().toISOString() };
    try {
      await mkdir(this.configDir, { recursive: true });
      await writeFile(join(this.configDir, LOCAL_CONFIRM_FILE), `${JSON.stringify(this.pref, null, 2)}\n`, { mode: 0o600 });
    } catch (err) {
      this.logger?.debug(`Local confirm preference: could not save: ${String(err)}`);
    }
    return this.pref;
  }
}
