import { test } from "node:test";
import assert from "node:assert";
import { dailyLabelPlanFromEnv, msUntilNextRun, scheduleDailyLabels } from "../src/label-schedule.js";
import { MemorySearchAdapter } from "../src/adapters/memory.js";

test("the daily label run is off unless a budget is set", () => {
  assert.strictEqual(dailyLabelPlanFromEnv({}), null);
  assert.strictEqual(dailyLabelPlanFromEnv({ TOOLHUB_LABEL_DAILY_USD: "0" }), null);
  assert.strictEqual(dailyLabelPlanFromEnv({ TOOLHUB_LABEL_DAILY_USD: "abc" }), null);
  assert.deepStrictEqual(dailyLabelPlanFromEnv({ TOOLHUB_LABEL_DAILY_USD: "2" }), { usd: 2, hourUtc: 2 });
  assert.deepStrictEqual(dailyLabelPlanFromEnv({ TOOLHUB_LABEL_DAILY_USD: "0.5", TOOLHUB_LABEL_HOUR_UTC: "23" }), { usd: 0.5, hourUtc: 23 });
  assert.deepStrictEqual(dailyLabelPlanFromEnv({ TOOLHUB_LABEL_DAILY_USD: "1", TOOLHUB_LABEL_HOUR_UTC: "24" }), { usd: 1, hourUtc: 2 });
});

test("the next run is the next time the hour comes round, never now", () => {
  const h = 3_600_000;
  assert.strictEqual(msUntilNextRun(new Date("2026-12-07T01:00:00Z"), 2), h);
  assert.strictEqual(msUntilNextRun(new Date("2026-12-07T02:00:00Z"), 2), 24 * h);
  assert.strictEqual(msUntilNextRun(new Date("2026-12-07T03:00:00Z"), 2), 23 * h);
  assert.strictEqual(msUntilNextRun(new Date("2026-12-31T23:30:00Z"), 0), h / 2, "across a year end");
});

test("the run gets the day's budget, and a failed run does not stop the schedule", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date("2026-12-07T01:59:00Z").getTime() });
  const budgets: number[] = [];
  const warnings: string[] = [];
  let calls = 0;
  const stop = scheduleDailyLabels(
    new MemorySearchAdapter(),
    { url: "https://decider.test", model: "m", apiKey: "k", timeoutMs: 1000 },
    { usd: 1.5, hourUtc: 2 },
    { info: () => {}, warn: (m: string) => warnings.push(m) },
    async (_store, _labeler, usd) => {
      budgets.push(usd);
      if (++calls === 1) throw new Error("provider down");
      return { servers: 0, reused: 0, asked: 0, toolDocsWritten: 0, usd: 0 } as never;
    },
  );
  t.mock.timers.tick(60_000);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(budgets, [1.5]);
  assert.match(warnings[0], /provider down/);
  t.mock.timers.tick(24 * 3_600_000);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(budgets, [1.5, 1.5], "the next day runs again");
  stop();
});
