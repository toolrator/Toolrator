// The search benchmark's verdicts are fixed rules, not AI judgments. These
// tests pin those rules and keep the question file well-formed. Hermetic: no
// network, no model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  clockDistance,
  containsCheck,
  judgeExtracted,
  normalizeVersion,
  parseDate,
  parseNumber,
  parseTime,
  quoteGrounded,
  toCelsius,
  EXTRACT_TYPES,
  // @ts-ignore plain ESM helper without types
} from "../benchmark/lib/checks.mjs";
// @ts-ignore plain ESM helper without types
import { parseJsonObject } from "../benchmark/lib/llm.mjs";
// @ts-ignore plain ESM helper without types
import { placeOutcome, summarizeProbe } from "../benchmark/lib/probe.mjs";
// @ts-ignore plain ESM helper without types
import { PICK_SYSTEM, PROBE_PICK_SYSTEM } from "../benchmark/lib/prompts.mjs";

test("numbers are read the way people and APIs write them", () => {
  assert.equal(parseNumber("185.1680399963"), 185.1680399963);
  assert.equal(parseNumber("1,234.56 EUR"), 1234.56);
  assert.equal(parseNumber("1.234,56 €"), 1234.56);
  assert.equal(parseNumber("-2,2 °C"), -2.2);
  assert.equal(parseNumber("−3.5"), -3.5);
  assert.equal(parseNumber("92,604 stars"), 92604);
  assert.equal(parseNumber("0,925"), 0.925);
  assert.equal(parseNumber("9.16 million"), 9_160_000);
  assert.equal(parseNumber("9.159.993"), 9_159_993);
  assert.equal(parseNumber("298 km"), 298);
  assert.equal(parseNumber("no number"), null);
});

test("times, dates and versions are normalised", () => {
  assert.equal(parseTime("12/7/26, 6:44:29 AM GMT+9"), 6 * 60 + 44);
  assert.equal(parseTime("2:05 PM"), 14 * 60 + 5);
  assert.equal(parseTime("2026-12-07T06:31:00+09:00"), 6 * 60 + 31);
  assert.equal(clockDistance(23 * 60 + 55, 5), 10);
  assert.equal(parseDate("2027-10-26"), "2027-10-26");
  assert.equal(parseDate("26.10.2027"), "2027-10-26");
  assert.equal(parseDate("October 26, 2027"), "2027-10-26");
  assert.equal(parseDate("26. Oktober 2027"), "2027-10-26");
  assert.equal(normalizeVersion("v2.9.8"), normalizeVersion("2.9.8"));
  assert.equal(toCelsius(50, "50 °F"), 10);
  assert.equal(toCelsius(10, "10 °C"), 10);
});

test("a text the agent sent itself never counts as found", () => {
  const raw = '{"query":"Naples","hotels":[]}';
  assert.equal(containsCheck(raw, '{"city":"Naples"}', ["napl|napoli"]).ok, false);
  assert.equal(containsCheck('{"hotels":[{"name":"Hotel Napoli Centro","price":"€ 89"}]}', '{"city":"Naples"}', ["napl|napoli", "(€|eur)\\s?\\d"]).ok, true);
});

test("an extracted value must be written in the output and match the reference", () => {
  const raw = '{"to":"EUR","rate":0.9258402,"result":185.1680399963}';
  const check = { type: "number", field: "x", tolerance_pct: 3 };
  assert.equal(judgeExtracted(check, { found: true, value: "185.1680399963", quote: '"result":185.1680399963' }, raw, [185.17, 0.926]).ok, true);
  // An invented value is refused even when it is right.
  assert.equal(judgeExtracted(check, { found: true, value: "185.17", quote: '"result":185.17' }, raw, [185.17]).ok, false);
  // A wrong value is refused.
  assert.equal(judgeExtracted(check, { found: true, value: "0.9258402", quote: '"rate":0.9258402' }, raw, [100]).ok, false);
  assert.equal(judgeExtracted(check, { found: false }, raw, [185]).ok, false);
});

test("a quote with a dropped JSON field still counts, an invented one does not", () => {
  const raw = '[{"date":"2027-10-26","localName":"Nationalfeiertag","fixed":true,"name":"National Holiday","countryCode":"AT"}]';
  assert.equal(quoteGrounded(raw, '{"date":"2027-10-26","localName":"Nationalfeiertag","name":"National Holiday","countryCode":"AT"}'), true);
  assert.equal(quoteGrounded(raw, '{"date":"2027-10-26","name":"Independence Day of Narnia"}'), false);
});

test("the model's JSON is found inside chatter, fences and thinking", () => {
  assert.deepEqual(parseJsonObject('\n\n{"city":"Vienna"}'), { city: "Vienna" });
  assert.deepEqual(parseJsonObject('<think>{"no":1}</think>```json\n{"picks":[]}\n```'), { picks: [] });
  assert.deepEqual(parseJsonObject('Sure: {"a":"}"} done'), { a: "}" });
  assert.equal(parseJsonObject("no json"), null);
});

test("the question file is well-formed", () => {
  const { questions } = JSON.parse(readFileSync(new URL("../benchmark/questions.json", import.meta.url), "utf8"));
  const ids = new Set<string>();
  for (const q of questions) {
    assert.ok(q.id && !ids.has(q.id), `unique id: ${q.id}`);
    ids.add(q.id);
    assert.ok(q.task, `${q.id}: task`);
    assert.ok(q.query || q.domain, `${q.id}: query or domain`);
    const c = q.check;
    assert.ok(c.type === "contains" || c.type === "nothing" || EXTRACT_TYPES.has(c.type), `${q.id}: known check type`);
    if (c.type === "contains") for (const p of c.all) assert.doesNotThrow(() => new RegExp(p, "i"), `${q.id}: pattern ${p}`);
    if (EXTRACT_TYPES.has(c.type)) assert.ok(c.field, `${q.id}: field to extract`);
    if (c.type === "number") assert.ok(c.reference && (c.tolerance !== undefined || c.tolerance_pct !== undefined), `${q.id}: reference and tolerance`);
    if (c.type === "time") assert.ok(c.timezone, `${q.id}: time zone`);
  }
  assert.ok(questions.length >= 45, "about 50 questions");
});

test("the top-N check names one outcome per place, from what happened there", () => {
  const st = (o: object) => ({ picked: 0, okCalls: 0, walls: 0, attempts: 0, capped: false, ...o });
  assert.equal(placeOutcome(st({ picked: 1, attempts: 1, okCalls: 1 }), true), "works");
  assert.equal(placeOutcome(st({}), false), "does_not_fit");
  assert.equal(placeOutcome(st({ picked: 1, attempts: 1, okCalls: 1 }), false), "wrong_answer");
  assert.equal(placeOutcome(st({ picked: 1, walls: 1 }), false), "wall", "announced wall, never called");
  assert.equal(placeOutcome(st({ picked: 1, attempts: 1, walls: 1 }), false), "wall", "wall found by calling");
  assert.equal(placeOutcome(st({ picked: 1, attempts: 2 }), false), "call_failed");
  assert.equal(placeOutcome(st({ picked: 1 }), false), "needs_input");
  assert.equal(placeOutcome(st({ picked: 1, capped: true }), false), "unknown_call_limit", "never counted as a failure of the server");

  const s = summarizeProbe([
    { places: [{ outcome: "works" }, { outcome: "does_not_fit" }, { outcome: "wall" }] },
    { places: [{ outcome: "does_not_fit" }, { outcome: "works" }, { outcome: "works" }] },
    { places: [{ outcome: "call_failed" }] },
    { skipped: "nonsense question", places: null },
  ], 3);
  assert.equal(s.tasks, 3);
  assert.equal(s.place_1_works, 1);
  assert.equal(s.top_3_has_one_that_works, 2);
  // "Fits" counts a wall or a failed call too: the ranking put a fitting server there.
  assert.equal(s.place_1_fits, 2);
  assert.deepEqual(s.first_fit_place, { "1": 2, "2": 1 });
  assert.deepEqual([s.per_place[0].shown, s.per_place[0].works, s.per_place[0].does_not_fit, s.per_place[0].call_failed], [3, 1, 1, 1]);
  assert.deepEqual([s.per_place[2].shown, s.per_place[2].works, s.per_place[2].wall], [2, 1, 1]);

  // The probe asks "does it fit?" first; a wall is recorded by the call guard, not hidden as "does not fit".
  assert.ok(PICK_SYSTEM.includes("Skip a tool whose"));
  assert.ok(!PROBE_PICK_SYSTEM.includes("Skip a tool whose"));
  assert.ok(PROBE_PICK_SYSTEM.includes("checked afterwards.\n- If the tools shown do not fit"));
});
