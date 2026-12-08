import { test, describe } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { CHECK_OUTCOMES, CHECKED_CALL_VALID_MS, sanitizeCheckedCall, validCheckedCall, withCheckedCall } from "../src/checked-call.js";
import { annotateHit } from "../src/access.js";

const NOW = Date.parse("2026-12-07T00:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe("checked calls", () => {
  test("the outcomes are Toolconnector's usage outcomes", () => {
    const reporter = readFileSync(new URL("../../toolconnector/src/usage-reporter.ts", import.meta.url), "utf8");
    const shared = JSON.parse(reporter.match(/USAGE_OUTCOMES: readonly UsageOutcome\[\] = (\[[^\]]*\])/)![1].replace(/,\s*\]/, "]"));
    assert.deepStrictEqual([...CHECK_OUTCOMES].sort(), [...shared].sort());
  });

  test("only known outcomes with a real date are accepted", () => {
    assert.deepStrictEqual(sanitizeCheckedCall({ outcome: "ok", at: "2026-12-06T10:00:00Z", extra: 1 }), { outcome: "ok", at: "2026-12-06T10:00:00.000Z" });
    assert.strictEqual(sanitizeCheckedCall({ outcome: "cheap", at: "2026-12-06T10:00:00Z" }), undefined);
    assert.strictEqual(sanitizeCheckedCall({ outcome: "free_call", at: "2026-12-06T10:00:00Z" }), undefined, "old names are not read");
    assert.strictEqual(sanitizeCheckedCall({ outcome: "ok", at: "yesterday" }), undefined);
    assert.strictEqual(sanitizeCheckedCall({ outcome: "ok" }), undefined);
    assert.strictEqual(sanitizeCheckedCall(["ok"]), undefined);
    assert.strictEqual(sanitizeCheckedCall(null), undefined);
  });

  test("an outcome counts for 45 days; a date in the future does not count", () => {
    assert.ok(validCheckedCall({ outcome: "ok", at: ago(60_000) }, NOW));
    assert.ok(validCheckedCall({ outcome: "ok", at: ago(CHECKED_CALL_VALID_MS - 60_000) }, NOW));
    assert.strictEqual(validCheckedCall({ outcome: "ok", at: ago(CHECKED_CALL_VALID_MS + 60_000) }, NOW), undefined);
    assert.strictEqual(validCheckedCall({ outcome: "ok", at: ago(-3_600_000) }, NOW), undefined);
    assert.ok(validCheckedCall({ outcome: "ok", at: ago(-60_000) }, NOW), "a minute of clock skew is fine");
  });

  test("an observation beats the stated label, in a fixed order", () => {
    const at = ago(1000);
    const none = { login: "none" as const, login_source: "tool_description" };
    const paid = { cost: "paid" as const, payment: "x402", cost_source: "server_description" };
    const partly = { cost: "partly_paid" as const, cost_source: "tool_description" };
    const unknown = { cost: "unknown" as const };
    const free = { cost: "free" as const, cost_source: "tool_description" };
    // payment_required
    assert.deepStrictEqual(withCheckedCall(unknown, none, { outcome: "payment_required", at }).cost, { cost: "paid", cost_source: "checked_call" });
    assert.deepStrictEqual(withCheckedCall(free, none, { outcome: "payment_required", at }).cost, { cost: "paid", cost_source: "checked_call" });
    assert.deepStrictEqual(withCheckedCall(partly, none, { outcome: "payment_required", at }).cost, partly, "a stated free tier stays partly paid");
    // ok (and empty: an answer with nothing in it still ran without a wall)
    assert.deepStrictEqual(withCheckedCall(unknown, none, { outcome: "empty", at }).cost, { cost: "free", cost_source: "checked_call" });
    assert.deepStrictEqual(withCheckedCall(unknown, none, { outcome: "ok", at }).cost, { cost: "free", cost_source: "checked_call" });
    assert.deepStrictEqual(withCheckedCall(paid, none, { outcome: "ok", at }).cost, { cost: "partly_paid", payment: "x402", cost_source: "checked_call" });
    assert.deepStrictEqual(withCheckedCall(partly, none, { outcome: "ok", at }).cost, partly);
    // auth_required
    const locked = withCheckedCall(unknown, none, { outcome: "auth_required", at });
    assert.deepStrictEqual(locked.login, { login: "required", login_source: "checked_call" });
    assert.deepStrictEqual(locked.cost, unknown, "a login wall says nothing about cost");
    // no evidence
    for (const outcome of ["invalid_arguments", "tool_not_found", "unreachable", "server_error"] as const) {
      const r = withCheckedCall(paid, none, { outcome, at });
      assert.deepStrictEqual(r, { cost: paid, login: none });
    }
    assert.deepStrictEqual(withCheckedCall(paid, none, undefined), { cost: paid, login: none });
  });

  test("annotated hits carry the checked label; an expired check falls back to the text", () => {
    const tool = (checked_call?: unknown) => ({ name: "t", description: "Look up a city.", inputSchema: { type: "object", properties: {} }, ...(checked_call ? { checked_call } : {}) });
    const hit = (checked_call?: unknown) => ({ mcp_name: "a/b", description: "Weather. Pay-per-call USDC via x402.", auth_status: "open", capabilities: { tools: [tool(checked_call)] } });
    const fresh = annotateHit(hit({ outcome: "ok", at: new Date().toISOString() }));
    const t = (fresh.capabilities as any).tools[0];
    assert.strictEqual(t.cost, "partly_paid");
    assert.strictEqual(t.cost_source, "checked_call");
    const stale = annotateHit(hit({ outcome: "ok", at: new Date(Date.now() - CHECKED_CALL_VALID_MS - 60_000).toISOString() }));
    assert.strictEqual((stale.capabilities as any).tools[0].cost, "paid");
    assert.strictEqual((annotateHit(hit()).capabilities as any).tools[0].cost, "paid");
  });
});
