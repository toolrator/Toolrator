// ---------------------------------------------------------------------------
// Local call-outcome memory
// ---------------------------------------------------------------------------
// The registry's metadata is what publishers and probes claim. What a call
// actually did is only known here, on the user's machine. Remembering it means
// the next search does not present a tool as open and free right after it
// answered 402 or 401 — the agent stops rediscovering the same wall.
//
// Local only: stored in the config dir, never sent anywhere. Keys are the
// server URL and tool name; no arguments or results are kept.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";

export type CallOutcome = "ok" | "auth_required" | "payment_required" | "failed";

export interface OutcomeRecord {
  target: string;
  tool: string;
  outcome: CallOutcome;
  at: string;
}

const FILE = "call-outcomes.json";
const MAX_ENTRIES = 1000;

/** Normalised key so trailing slashes / case in the host do not split history. */
export function targetKey(target: string): string {
  try {
    const u = new URL(target);
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return target.trim().replace(/\/+$/, "");
  }
}

export class CallOutcomeStore {
  private records = new Map<string, OutcomeRecord>();
  private readonly file: string;
  private writeTimer: NodeJS.Timeout | null = null;

  constructor(configDir: string, private readonly persist = true) {
    this.file = path.join(configDir, FILE);
    if (!persist) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (Array.isArray(raw)) {
        for (const r of raw as OutcomeRecord[]) {
          if (r && typeof r.target === "string" && typeof r.tool === "string" && typeof r.outcome === "string") {
            // Only these four fields are kept (older files may carry more).
            this.records.set(`${targetKey(r.target)}#${r.tool}`, { target: r.target, tool: r.tool, outcome: r.outcome, at: String(r.at ?? "") });
          }
        }
      }
    } catch {
      // No history yet (or unreadable): start empty.
    }
  }

  record(target: string, tool: string, outcome: CallOutcome): void {
    const key = `${targetKey(target)}#${tool}`;
    this.records.delete(key); // re-insert keeps Map order = recency
    this.records.set(key, { target: targetKey(target), tool, outcome, at: new Date().toISOString() });
    while (this.records.size > MAX_ENTRIES) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
    this.scheduleWrite();
  }

  /** Everything this machine has seen for one server, newest first. */
  forTarget(target: string): OutcomeRecord[] {
    const key = targetKey(target);
    return [...this.records.values()].filter((r) => r.target === key).reverse();
  }

  private scheduleWrite(): void {
    if (!this.persist || this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file, JSON.stringify([...this.records.values()], null, 1), { mode: 0o600 });
      } catch {
        // Best effort: memory still works for this session.
      }
    }, 250);
    this.writeTimer.unref?.();
  }

  /** Flush pending writes (tests, shutdown). */
  flush(): void {
    if (!this.writeTimer) return;
    clearTimeout(this.writeTimer);
    this.writeTimer = null;
    if (!this.persist) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify([...this.records.values()], null, 1), { mode: 0o600 });
    } catch {
      /* best effort */
    }
  }
}

const PAYMENT_TEXT = /\b402\b|payment[ _-]?required|x402|insufficient (?:funds|balance|credits?)|out of credits|no credits (?:left|remaining)|credits? exhausted|billing required|requires? (?:a )?payment|pay(?:ment)? (?:to|before) (?:call|use)|PAYMENT-REQUIRED/i;
// The ways servers ask for a key or a login.
const AUTH_TEXT = new RegExp([
  "\\b401\\b|\\b403\\b|unauthori[sz]ed|forbidden",
  "not[ _-](?:authenticated|logged[ _-]in|signed[ _-]in)",
  "auth(?:entication|orization)?[ _-]?(?:required|failed|error)",
  "(?:login|sign[ _-]?in)[ _-]required",
  "oauth.{0,20}(?:expired|invalid|required|exception)",
  "api[ _-]?key[ _-](?:(?:is|was|has)[ _-])?(?:a[ _-])?(?:required|missing|invalid|incorrect|expired|revoked|needed|not[ _-](?:valid|provided|found|set|configured|supplied|given))",
  "incorrect[ _-]api[ _-]?key|set (?:the |your )?[a-z0-9_]*_api_key\\b",
  "token (?:has |is )?expired",
  "requires? authentication|please (?:log|sign)[ _-]?in",
  // The connector's own OAuth provider, when a stored login no longer works.
  "requires interactive authorization",
  "(?:needs?|requires?|provide|supply|include|specify) (?:(?:a|an|your|the|valid) ){0,3}(?:x-)?api[ _-]?key",
  "(?:missing|no)[ _-](?:(?:a|an|the|valid) )?(?:(?:x-)?api[ _-]?key|authorization header|bearer token|access token|credentials?)\\b(?! (?:needed|required))",
  "invalid[ _-](?:api[ _-]?key|(?:access|auth|bearer)[ _-]token|credentials)",
  // "Invalid token symbol" is about a coin, not about signing in.
  "invalid[ _-]token(?![ _-]?(?:symbol|address|id|name|pair|amount|type|ticker|contract|mint))",
].join("|"), "i");

/**
 * Classify what a failed call ran into, from an HTTP status and/or text.
 * Payment is checked first: x402 challenges often also say "unauthorized".
 */
export function classifyFailure(status: number | undefined, text: string): Exclude<CallOutcome, "ok"> {
  if (status === 402 || PAYMENT_TEXT.test(text)) return "payment_required";
  if (status === 401 || status === 403 || AUTH_TEXT.test(text)) return "auth_required";
  return "failed";
}


// ---------------------------------------------------------------------------
// What a tool's answer means, from its text
// ---------------------------------------------------------------------------

export type ResultClass =
  | "ok"
  | "empty"
  | "invalid_arguments"
  | "tool_not_found"
  | "auth_required"
  | "payment_required"
  | "server_error";

const TOOL_NOT_FOUND_TEXT = /unknown tool|tool not found|no such tool|tool .{0,40} (?:does not exist|not found)/i;
// The caller's input was rejected: its mistake, not the server's.
const INPUT_PROBLEM_TEXT = /\binvalid (?:args?|arguments?|params?|parameters?|inputs?|fields?|format|date|email|url|value|type|symbol|address|id|token[ _-](?:symbol|address|id|name|pair|ticker|contract|mint)|[\w-]+ field)\b|\bmissing (?:required )?(?:args?|arguments?|params?|parameters?|inputs?|fields?|values?)\b|\brequired (?:args?|arguments?|params?|parameters?|inputs?|fields?)\b|\bmust be (?:a|an|one of|at least|at most|between|non-empty|valid)\b|\bexpected (?:string|number|boolean|object|array|integer|value|type)\b|\b(?:unrecogni[sz]ed|unexpected|unknown) (?:key|field|param|parameter|arg|argument|property)\b|\b(?:schema )?validation (?:error|failed)\b|\bmalformed (?:input|request|json|args?|arguments?|params?|parameters?)\b/i;
// The call worked and found nothing (or the thing asked for does not exist).
const NO_DATA_TEXT = /\bno (?:[\w-]+ ){0,3}(?:results?|matches|records?|data|entries|items|rows|hits)\b|\bnothing (?:was )?found\b|\b0 (?:results|matches)\b|\bnot found\b|\b404\b|\bdoes not exist\b|\bcould(?: not|n't) find\b/i;

/**
 * Sort a FAILED tool answer (isError true, or an error found inside a normal answer)
 * by who is at fault. Money and sign-in walls first, then a wrong tool name, then
 * arguments the server rejected, then "nothing found" (not an error of the server:
 * "No matches" must not count against it), and only the rest is a server error.
 */
export function classifyFailedResult(text: string): Exclude<ResultClass, "ok"> {
  const wall = classifyFailure(undefined, text);
  if (wall !== "failed") return wall;
  if (TOOL_NOT_FOUND_TEXT.test(text)) return "tool_not_found";
  if (INPUT_PROBLEM_TEXT.test(text)) return "invalid_arguments";
  if (NO_DATA_TEXT.test(text)) return "empty";
  return "server_error";
}

const DATA_FIELD = /^(?:result|results|data|items|records|matches|output|value|values|content|response|payload)$/i;

/**
 * Some servers answer a failure as a normal result: `{"error":"Invalid API key"}` or
 * "Error: rate limit" with isError left false. Recognised only when the answer is
 * short and unmistakably an error: a JSON object whose `error` is set (or whose
 * success/ok flag is false) and that carries no data field, or a text that opens with
 * "Error:" / "Failed". Anything else is the answer itself, whatever words it contains.
 */
export function looksLikeErrorAnswer(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 2000) return false;
  if (t.startsWith("{")) {
    try {
      const obj = JSON.parse(t) as Record<string, unknown>;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
      for (const [key, value] of Object.entries(obj)) {
        if (DATA_FIELD.test(key) && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0)) return false;
      }
      if (obj.success === true || obj.ok === true) return false;
      const err = obj.error ?? obj.errors;
      if (err && (typeof err === "string" || typeof err === "object")) return true;
      return obj.success === false || obj.ok === false || obj.isError === true;
    } catch {
      return false;
    }
  }
  return /^(?:error|failed|failure|exception|unauthori[sz]ed|forbidden)\b\s*[:\-–(]/i.test(t);
}

/** All text parts of a tool result, joined (capped; only the start is ever classified). */
export function resultText(result: unknown): string {
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return typeof result === "string" ? result.slice(0, 4000) : "";
  return content
    .map((c) => (typeof (c as { text?: unknown })?.text === "string" ? (c as { text: string }).text : ""))
    .join(" ")
    .slice(0, 4000);
}

// The connection broke after the request may have reached the server (a timeout, a reset,
// a gateway giving up). Unlike "refused" or "does not resolve", this leaves open whether
// the call ran.
const UNCLEAR_END = /ETIMEDOUT|timed? ?out|AbortError|aborted|ECONNRESET|socket hang up|other side closed|UND_ERR_SOCKET|\bterminated\b|\b50[24]\b.{0,40}(?:bad gateway|gateway time-?out)|gateway time-?out/i;
const NEVER_REACHED = /ENOTFOUND|EAI_AGAIN|getaddrinfo|ECONNREFUSED|CERT_|certificate|self[- ]signed|TLS handshake|EHOSTUNREACH|ENETUNREACH/i;

// A protocol error whose words say the server rejected an input.
const INPUT_REJECTED = /\b(?:invalid|missing|required|unrecogni[sz]ed|unknown|unexpected)\b.{0,40}\b(?:argument|param(?:eter)?|field|input|value|property)s?\b|\b(?:argument|param(?:eter)?|field|input|property)s?\b.{0,40}\b(?:invalid|missing|required|must)\b/i;
export const inputRejected = (text: string): boolean => INPUT_REJECTED.test(text);

// Words that name a missing key or login (narrower than AUTH_TEXT: a CDN's "403 Forbidden" page is not one).
const KEY_WANTED = /api[ _-]?key|(?:authentication|auth|login|sign[ _-]?in)[ _-]required|missing[ _-](?:token|credentials)|not[ _-](?:logged|signed)[ _-]in|requires? authentication|please (?:log|sign)[ _-]?in/i;
export const asksForKey = (text: string): boolean => KEY_WANTED.test(text) && classifyFailure(undefined, text) === "auth_required";

const OAUTH_KIND_TEXT = /\boauth\b|\binteractive authorization\b|\b(?:sign|log)[ _-]?in\b|\bconnect (?:an|your) account\b|\bbrowser (?:login|sign[ _-]?in|auth)\b/i;
const API_KEY_KIND_TEXT = /\b(?:x-)?api[ _-]?key\b|\bsecret[ _-]?key\b|\baccess[ _-]?token\b|\bbearer[ _-]?token\b|\bpersonal access token\b/i;

/** Infer whether an auth_required error text specifically names OAuth or an API key. Returns undefined when ambiguous. */
export function classifyAuthKind(text: string): "oauth" | "api_key" | undefined {
  const oauth = OAUTH_KIND_TEXT.test(text);
  const apiKey = API_KEY_KIND_TEXT.test(text);
  if (oauth && !apiKey) return "oauth";
  if (apiKey && !oauth) return "api_key";
  return undefined;
}

// Strict credential input names: avoids matching crypto fields like token_symbol, token_address, or token_id.
const CREDENTIAL_ARG_NAME = /(?:^|[_-])(?:api[_-]?key|access[_-]?token|auth[_-]?token|bearer[_-]?token|secret(?:[_-]?key)?|password|passwd)$/i;

/** True when a tool call includes a non-empty credential input parameter (values are never inspected or sent). */
export function hasCredentialArgument(args: unknown): boolean {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (!CREDENTIAL_ARG_NAME.test(key)) continue;
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}

/** The wait a server asked for, in seconds, from a Retry-After value or its message. */
export function retryAfterSeconds(header: string | null | undefined, text: string): number | undefined {
  if (header) {
    if (/^\d{1,7}$/.test(header.trim())) return Number(header);
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.max(0, Math.round((at - Date.now()) / 1000));
  }
  const m = text.match(/(retry[ _-]?after|retry in|resets? in|wait(?: another| a further)?|try again (?:in|after))\W{0,4}(?:(?:about|at least) )?(\d{1,6}(?:\.\d+)?)(?![\d:\/-])\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)?(?![a-z])/i);
  // A bare number means seconds only after "retry after", as in the HTTP header.
  if (!m || (!m[3] && !/^retry/i.test(m[1]))) return undefined;
  const unit = m[3]?.[0].toLowerCase();
  return Math.ceil(Number(m[2])) * (unit === "h" ? 3600 : unit === "m" ? 60 : 1);
}

/** True when an error leaves open whether the server already ran the call. */
export function endedUnclear(errorMessage: string): boolean {
  return !NEVER_REACHED.test(errorMessage) && UNCLEAR_END.test(errorMessage);
}
