// ---------------------------------------------------------------------------
// toolhub — Endpoint check classification & lifecycle rules (pure, automatic)
// ---------------------------------------------------------------------------
// Applied equally to every indexed site:
//   - Unusable = unreachable, or answers without login and lists no tools,
//     no resources, and no prompts.
//   - Immediately ranked lower ("unhealthy" or "empty").
//   - After 30 days unusable: leaves search, stays in catalog, checked daily;
//     returns to search as soon as one check succeeds.
//   - After 180 days unusable: deleted and address recorded in retired_sites
//     (except managed/manual portal sites, which are never auto-deleted).
//   - Login walls and template addresses ("needs_address") are NOT unusable.
// ---------------------------------------------------------------------------

import crypto from "node:crypto";
import type { McpRpcResult } from "./mcp-probe.js";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const LEAVE_SEARCH_AFTER_MS = 30 * DAY_MS;
export const DELETE_AFTER_MS = 180 * DAY_MS;
export const TOOL_REPROBE_MS = 30 * DAY_MS;
export const AUTH_METADATA_RECHECK_MS = 7 * DAY_MS;

export type UnusableReason = "unreachable" | "empty";
export const NEEDS_ADDRESS = "needs_address";

export type CheckObservation =
  | { usable: true }
  | { usable: false; reason: UnusableReason };

export interface LifecycleState {
  healthStatus: "healthy" | "unhealthy" | "empty";
  unusableSince: Date | null;
  unusableReason: UnusableReason | null;
  lastOkCheckAt: Date | null;
}

export function healthStatusFor(obs: CheckObservation): "healthy" | "unhealthy" | "empty" {
  if (obs.usable) return "healthy";
  return obs.reason === "unreachable" ? "unhealthy" : "empty";
}

export function lifecycleAfterCheck(
  prev: { unusableSince: Date | null },
  obs: CheckObservation,
  now: Date,
): LifecycleState {
  if (obs.usable) {
    return { healthStatus: "healthy", unusableSince: null, unusableReason: null, lastOkCheckAt: now };
  }
  return {
    healthStatus: healthStatusFor(obs),
    unusableSince: prev.unusableSince ?? now,
    unusableReason: obs.reason,
    lastOkCheckAt: null,
  };
}

export function inSearch(
  row: { status: string; unusableSince: Date | null },
  now: Date = new Date(),
): boolean {
  if (row.status !== "active") return false;
  return !row.unusableSince || now.getTime() - row.unusableSince.getTime() < LEAVE_SEARCH_AFTER_MS;
}

export function dueForDeletion(
  row: { unusableSince: Date | null; managed: boolean },
  now: Date = new Date(),
): boolean {
  if (!row.unusableSince || row.managed) return false;
  return now.getTime() - row.unusableSince.getTime() >= DELETE_AFTER_MS;
}

/** Normalized address key: scheme + lowercase host + trimmed path + query (no fragment). */
export function addressKey(url: string): string {
  try {
    const u = new URL(url.trim());
    u.hash = "";
    const pathname = u.pathname.replace(/\/+$/, "");
    return `${u.protocol}//${u.host.toLowerCase()}${pathname}${u.search}`;
  } catch {
    return url.trim().replace(/\/+$/, "");
  }
}

export function emptyListMeansLogin(signs: {
  authLevel: string | null;
  oauthMetadata: boolean;
}): boolean {
  return signs.authLevel === "required" || signs.authLevel === "partial" || signs.oauthMetadata;
}

export function registryEntryFingerprint(entry: {
  name: string;
  version?: string;
  remoteUrl: string;
  title?: string;
  description?: string;
}): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        entry.name,
        entry.version ?? "",
        addressKey(entry.remoteUrl),
        entry.title ?? "",
        entry.description ?? "",
      ]),
    )
    .digest("hex")
    .slice(0, 32);
}

// ── List & Tool Probe Classification ─────────────────────────────────────────

export type ListOutcome =
  | { kind: "listed"; tools: Record<string, unknown>[] }
  | { kind: "login_required"; challenge: string | null }
  | { kind: "payment_required" }
  | { kind: "throttled" }
  | { kind: "failed"; error: string };

type RpcError = { code?: number; message?: unknown; data?: unknown };
type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown; tools?: unknown };

const rpcErrorOf = (res: McpRpcResult): RpcError | undefined =>
  res.data && typeof res.data.error === "object" && res.data.error !== null
    ? (res.data.error as RpcError)
    : undefined;

export function classifyListResponse(res: McpRpcResult): ListOutcome {
  if (res.status === 401 || res.status === 403) {
    const challenge =
      typeof res.error === "string" && res.error.includes(" — ")
        ? res.error.split(" — ").slice(1).join(" — ")
        : null;
    return { kind: "login_required", challenge };
  }
  if (res.status === 402) return { kind: "payment_required" };
  if (res.status === 429) return { kind: "throttled" };
  const rpcError = rpcErrorOf(res);
  if (rpcError) {
    const message = String(rpcError.message ?? "");
    if (rpcError.code === 402 || PAYMENT_TEXT.test(message)) {
      return { kind: "payment_required" };
    }
    if (
      rpcError.code === -32001 ||
      /unauthor|authenticat|forbidden|login required|api[ _-]?key/i.test(message)
    ) {
      return { kind: "login_required", challenge: null };
    }
    return { kind: "failed", error: `MCP error ${rpcError.code ?? "?"}: ${message}`.slice(0, 300) };
  }
  const result = res.data?.result as ToolResult | undefined;
  const tools = result?.tools;
  if (res.success && Array.isArray(tools)) {
    return {
      kind: "listed",
      tools: tools.filter((t: unknown) => t && typeof t === "object") as Record<string, unknown>[],
    };
  }
  return { kind: "failed", error: (res.error || "tools/list returned no tool array").slice(0, 300) };
}

export function rejectsModernProtocol(res: McpRpcResult): boolean {
  const e = rpcErrorOf(res);
  if (e?.code === -32022) return true;
  const rawError = typeof res.data?.error === "string" ? res.data.error : "";
  const detail = typeof res.data?.detail === "string" ? res.data.detail : "";
  const message = `${e?.message ?? ""} ${rawError} ${detail} ${res.error ?? ""}`;
  return /unsupported[ _-]+(?:mcp[ _-]+)?protocol[ _-]+version|protocol[ _-]+version .*not supported|mcp-protocol-version|start with initialize/i.test(
    message,
  );
}

/** True when a legacy MCP 2025-11-25 server rejects stateless calls without an initialized session. */
export function needsLegacySession(res: McpRpcResult): boolean {
  const e = rpcErrorOf(res);
  const body = res.data ? JSON.stringify(res.data).slice(0, 500) : "";
  const text = `${e?.message ?? ""} ${res.error ?? ""} ${body}`;
  return /missing session|no valid session|mcp-session-id|session id (?:is )?required|server not initialized|must be initialized|start with initialize/i.test(
    text,
  );
}

const stable = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v as object)
        .sort()
        .map((k) => [k, stable((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
};

const sha = (v: unknown) =>
  crypto.createHash("sha256").update(JSON.stringify(stable(v))).digest("hex");

export function toolFingerprint(tool: Record<string, unknown>): string {
  return sha({
    n: tool.name,
    t: tool.title,
    d: tool.description,
    i: tool.inputSchema,
    a: tool.annotations,
  }).slice(0, 32);
}

export function toolListFingerprint(tools: Record<string, unknown>[]): string {
  return sha(tools.map(toolFingerprint).sort()).slice(0, 32);
}

const UNSAFE_NAME =
  /(?:^|[_\-.\s])(?:delete|remove|drop|destroy|purge|wipe|erase|clear|reset|revoke|cancel|refund|send|post|publish|tweet|reply|email|mail|sms|notify|transfer|pay|purchase|buy|sell|order|checkout|book|reserve|withdraw|deposit|trade|swap|mint|burn|execute|exec|run|deploy|create|add|insert|update|edit|write|set|upload|import|kill|stop|shutdown|restart|start|approve|sign|merge|push|commit|archive|ban|block|invite|subscribe|unsubscribe)(?:$|[_\-.\s])/i;

export function isSafeToProbe(tool: Record<string, unknown>): boolean {
  const name = typeof tool.name === "string" ? tool.name : "";
  if (!name || name.length > 128) return false;
  const ann = (tool.annotations ?? {}) as Record<string, unknown>;
  if (ann.destructiveHint === true) return false;
  if (ann.readOnlyHint !== true) return false;
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  if (UNSAFE_NAME.test(spaced)) return false;
  return true;
}

export type ProbeOutcome =
  | "ok"
  | "empty"
  | "payment_required"
  | "auth_required"
  | "invalid_arguments"
  | "tool_not_found"
  | "unreachable"
  | "server_error"
  | "unclear";

const PAYMENT_TEXT =
  /\b402\b|payment[ _-]?required|x402|insufficient (?:funds|balance|credits)|requires? (?:a )?payment|pay(?:ment)? (?:to|before) (?:call|use)|PAYMENT-REQUIRED|out of credits|no credits/i;
const AUTH_TEXT =
  /\b401\b|\b403\b|unauthori[sz]ed|forbidden|authentication_required|session[ _-]+required|requires? (?:an? )?authentication|authentication (?:is )?required|requires? (?:an? )?(?:[\w-]+\s+){0,2}(?:api[ _-]?key|bearer token|access token|account)|api[ _-]?key (?:is )?(?:required|missing|invalid|not (?:set|provided))|no (?:[\w-]+\s+){0,2}(?:api[ _-]?key|agent key|bearer token|access token|token)|no [\w-]+ key (?:available|provided|configured|present|set|found)|missing (?:api[ _-]?key|agent key|auth|token|credentials)|connect (?:a|an|your) (?:[\w-]+\s+){0,2}account|needs? (?:a |an )?(?:[\w-]+\s+){0,2}(?:api[ _-]?key|key|token|account)|sign up with|claim a free key|free anonymous calls are used up|free (?:tier|quota|limit) (?:exceeded|exhausted|used up)|authentication required|login required|sign[ -]?in required|sign[ -]?in to (?:open|use|access|continue|view)|"error"\s*:\s*"sign_in"|invalid (?:token|credentials)|not authenticated/i;
const VALIDATION_TEXT =
  /invalid (?:arguments?|params?|input|request)|invalid_request|validation(?: error)?|required (?:property|parameter|field|argument)|missing (?:required )?(?:property|parameter|field|argument)|is required|must (?:be|have|not be)|not a valid\b|is not valid\b|expected .* (?:received|got)|bad request|malformed|unknown (?:component|type|category|option|format|method|model|field|param|parameter|argument|command|action|mode|status|key|code|tool|metric)|-32602/i;
// Clear signs of a real server failure. Anything else that answers with an
// error we cannot read is "unclear": the tool refused, but nothing says it broke.
const SERVER_FAILURE_TEXT =
  /internal (?:server )?error|internal_error|server error|server_error|(?:type|reference|range|syntax)error|exception|traceback|stack trace|unhandled|panic|ECONN[A-Z]+|ETIMEDOUT|connection (?:refused|reset|closed)|database error|out of memory|cannot read propert/i;
const NOT_FOUND_TEXT =
  /not[ _-]found|no (?:results?|records?|data|match(?:es)?|items?|products?|pages?|sounds?|listings?|pieces?|templates?|entries?|such)\b|does not exist|doesn't exist|unknown (?:id|user|symbol|ticker|city|item|record)|could not find|unable to find|aucun\b.*identifiant/i;
const ANSWERED_BADLY =
  /No SSE response body|Stream ended without response|did not return a matching JSON-RPC response/;

function resultText(result: ToolResult | undefined): string {
  if (!result) return "";
  const parts = Array.isArray(result.content)
    ? result.content
        .map((c: { text?: unknown } | null) => (typeof c?.text === "string" ? c.text : ""))
        .join(" ")
    : "";
  return (parts || (result.structuredContent ? JSON.stringify(result.structuredContent) : "")).slice(
    0,
    2000,
  );
}

export function classifyProbeResponse(
  res: McpRpcResult,
  hasRequiredArgs: boolean,
): { outcome: ProbeOutcome; message: string } {
  const bodyText = res.data ? JSON.stringify(res.data).slice(0, 2000) : "";
  const text = `${res.error ?? ""} ${bodyText}`.trim();
  if (res.status === 402) return { outcome: "payment_required", message: text.slice(0, 500) };
  if (res.status === 401 || res.status === 403) {
    return {
      outcome: PAYMENT_TEXT.test(text) ? "payment_required" : "auth_required",
      message: text.slice(0, 500),
    };
  }
  if (res.status === 429) return { outcome: "unclear", message: text.slice(0, 500) || "HTTP 429" };
  if ((res.status ?? 0) >= 500) return { outcome: "server_error", message: text.slice(0, 500) || `HTTP ${res.status}` };
  const rpcError = rpcErrorOf(res);
  if (rpcError) {
    const msg = `${rpcError.code ?? ""} ${rpcError.message ?? ""} ${rpcError.data ? JSON.stringify(rpcError.data) : ""}`.slice(
      0,
      500,
    );
    if (PAYMENT_TEXT.test(msg)) return { outcome: "payment_required", message: msg };
    if (rpcError.code === -32001 || AUTH_TEXT.test(msg)) {
      return { outcome: "auth_required", message: msg };
    }
    if (rpcError.code === -32602 || VALIDATION_TEXT.test(msg)) {
      return { outcome: "invalid_arguments", message: msg };
    }
    if (rpcError.code === -32601) return { outcome: "tool_not_found", message: msg };
    if (rpcError.code === -32603 || SERVER_FAILURE_TEXT.test(msg)) return { outcome: "server_error", message: msg };
    if (NOT_FOUND_TEXT.test(msg)) return { outcome: "empty", message: msg };
    return { outcome: "unclear", message: msg };
  }
  const result = res.data?.result as ToolResult | undefined;
  const hasHttpResult =
    res.status !== undefined && res.status >= 400 && res.status < 500 && !!result && typeof result === "object";
  if ((!res.success && !hasHttpResult) || !result) {
    if (res.status === 404 && res.data && typeof res.data === "object") {
      const errCode = typeof res.data.error === "string" ? res.data.error : typeof res.data.code === "string" ? res.data.code : "";
      if (/^not[ _-]?found$/i.test(errCode)) {
        return { outcome: "empty", message: text.slice(0, 500) };
      }
    }
    if (res.status && res.status >= 400 && res.status < 500 && res.status !== 404) {
      return { outcome: "unclear", message: text.slice(0, 500) || `HTTP ${res.status}` };
    }
    const answered = !!res.status || !!res.data || ANSWERED_BADLY.test(res.error ?? "");
    return { outcome: answered ? "server_error" : "unreachable", message: text.slice(0, 500) };
  }
  const out = resultText(result);
  if (PAYMENT_TEXT.test(out)) return { outcome: "payment_required", message: out.slice(0, 500) };
  if (AUTH_TEXT.test(out)) return { outcome: "auth_required", message: out.slice(0, 500) };
  if (result.isError === true || hasRequiredArgs) {
    if (VALIDATION_TEXT.test(out)) {
      return { outcome: "invalid_arguments", message: out.slice(0, 500) };
    }
    if (result.isError === true && NOT_FOUND_TEXT.test(out)) {
      return { outcome: "empty", message: out.slice(0, 500) };
    }
    if (result.isError === true) {
      return SERVER_FAILURE_TEXT.test(out)
        ? { outcome: "server_error", message: out.slice(0, 500) }
        : { outcome: "unclear", message: out.slice(0, 500) };
    }
    return { outcome: "ok", message: out.slice(0, 500) };
  }
  return { outcome: "ok", message: out.slice(0, 500) };
}
