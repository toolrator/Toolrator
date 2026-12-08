// ---------------------------------------------------------------------------
// toolhub — Checked calls: what a real call to a tool returned
// ---------------------------------------------------------------------------
// The operator of an index may call tools itself (an anonymous call with no
// arguments, only for tools that are safe to call) and send the outcome with
// the document, per tool:
//
//   capabilities.tools[].checked_call = { outcome: "ok", at: "2026-12-07T03:12:00Z" }
//
// Outcomes are the classes Toolconnector reports for real calls (its usage
// reporter), so a check and an agent's call mean the same thing.
//
// The search service is the one place that combines it with the stated
// labels, before it filters and ranks: a tool that a call showed to be free is
// found by `cost: free`, and counts match the page.
//
// Order (an observation beats a statement, Bundle 5 item 2.3):
//   - payment_required: paid (a stated free tier stays partly paid: a free
//     tier can still end in a payment request for an anonymous caller);
//   - ok, empty: the call ran without a wall: free (a tool stated as paid
//     answered for free, so it has a free path: partly paid);
//   - auth_required: the tool needs a login;
//   - invalid_arguments, tool_not_found, unreachable, server_error: say
//     nothing about cost or login.
// An outcome is valid for CHECKED_CALL_VALID_MS. After that it no longer
// counts and the stated label applies again (the operator re-checks within
// that time; an outcome it did not renew is no longer evidence).
// ---------------------------------------------------------------------------

import type { CostStatus } from "./access.js";

export const CHECK_OUTCOMES = ["ok", "empty", "payment_required", "auth_required", "invalid_arguments", "tool_not_found", "unreachable", "server_error"] as const;
export type CheckOutcome = (typeof CHECK_OUTCOMES)[number];

export interface CheckedCall {
  outcome: CheckOutcome;
  /** When the call was made (ISO 8601). */
  at: string;
}

/** 45 days: tools are re-called at least every 30 days, with room for a missed run. */
export const CHECKED_CALL_VALID_MS = 45 * 24 * 60 * 60 * 1000;

/** The only way a received value becomes a CheckedCall: unknown outcomes and bad dates are dropped. */
export function sanitizeCheckedCall(value: unknown): CheckedCall | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.outcome !== "string" || !(CHECK_OUTCOMES as readonly string[]).includes(v.outcome)) return undefined;
  if (typeof v.at !== "string" || v.at.length > 40 || Number.isNaN(Date.parse(v.at))) return undefined;
  return { outcome: v.outcome as CheckOutcome, at: new Date(Date.parse(v.at)).toISOString() };
}

/** The outcome when it is still valid at `now`; a date in the future is not trusted. */
export function validCheckedCall(value: unknown, now: number = Date.now()): CheckedCall | undefined {
  const c = sanitizeCheckedCall(value);
  if (!c) return undefined;
  const age = now - Date.parse(c.at);
  return age >= -5 * 60_000 && age < CHECKED_CALL_VALID_MS ? c : undefined;
}

type CostLabel = { cost: CostStatus; payment?: string; cost_source?: string };
type LoginLabel = { login: string; login_source?: string };

/** The stated labels with a valid checked call applied (see the order above). */
export function withCheckedCall<C extends CostLabel, L extends LoginLabel>(
  cost: C,
  login: L,
  check: CheckedCall | undefined,
): { cost: C | { cost: CostStatus; payment?: string; cost_source: "checked_call" }; login: L | { login: "required"; login_source: "checked_call" } } {
  if (!check) return { cost, login };
  const payment = cost.payment ? { payment: cost.payment } : {};
  let nextCost: C | { cost: CostStatus; payment?: string; cost_source: "checked_call" } = cost;
  if (check.outcome === "payment_required") {
    if (cost.cost !== "partly_paid") nextCost = { cost: "paid", ...payment, cost_source: "checked_call" };
  } else if (check.outcome === "ok" || check.outcome === "empty") {
    if (cost.cost === "paid") nextCost = { cost: "partly_paid", ...payment, cost_source: "checked_call" };
    else if (cost.cost !== "partly_paid") nextCost = { cost: "free", cost_source: "checked_call" };
  }
  const nextLogin = check.outcome === "auth_required" ? { login: "required" as const, login_source: "checked_call" as const } : login;
  return { cost: nextCost, login: nextLogin };
}
