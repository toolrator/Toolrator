#!/usr/bin/env node
// Search benchmark: real agent tasks, answered through the real toolconnector
// against the live search, judged by fixed rules. Per task one verdict:
// worked yes or no, and at which place in the results the first working
// server was. See README.md.
//
//   node benchmark/run.mjs                      all questions, connector from npm (latest)
//   node benchmark/run.mjs --only fx-usd-eur,isbn
//   node benchmark/run.mjs --connector local    this checkout's build (npm run build first)
//   node benchmark/run.mjs --compare a.json b.json   do two runs give the same verdicts?
//   node benchmark/run.mjs --probe-top 3        try each of the first 3 results on its own
//
// The model is any OpenAI-compatible endpoint: BENCH_LLM_URL, BENCH_LLM_KEY, BENCH_LLM_MODEL.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startConnector } from "./lib/connector.mjs";
import { llmFromEnv } from "./lib/llm.mjs";
import { EXTRACT_SYSTEM, PICK_SYSTEM, PROBE_PICK_SYSTEM, extractUser, fillSystem, fillUser, pickUser } from "./lib/prompts.mjs";
import { EXTRACT_TYPES, containsCheck, judgeExtracted } from "./lib/checks.mjs";
import { referenceFor } from "./lib/references.mjs";
import { PLACE_OUTCOMES, placeOutcome, summarizeProbe } from "./lib/probe.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    questions: { type: "string", default: path.join(HERE, "questions.json") },
    only: { type: "string" },
    connector: { type: "string", default: "latest" },
    concurrency: { type: "string", default: "3" },
    pages: { type: "string", default: "5" },
    "max-calls": { type: "string", default: "6" },
    out: { type: "string", default: path.join(HERE, "results") },
    label: { type: "string" },
    compare: { type: "boolean", default: false },
    "probe-top": { type: "string", default: "0" },
    "fit-only": { type: "boolean", default: false },
  },
});

if (opt.compare) {
  compareRuns(positionals);
  process.exit(0);
}

const PAGE = 10;
const PAGES = Number(opt.pages);
const MAX_CALLS = Number(opt["max-calls"]);
const PROBE = Number(opt["probe-top"]);
/** Top-N check without calls: does each result fit the task at all? */
const FIT_ONLY = opt["fit-only"];
/** Tools tried per place in the top-N check. */
const PROBE_TOOLS = 2;
const MAX_CALLS_PER_SERVER = 3;
const OUTPUT_FOR_MODEL = 12_000;
const WALL_ANNOUNCED = /needs (a sign-in|a key or token|payment per call)/i;
const WRITE_WORDS = new Set("create delete remove update send post publish book buy purchase order pay checkout cancel complete submit transfer write insert upload register subscribe enrol enroll add set edit modify reset revoke invite charge refund approve comment reply vote follow like save store put patch move rename archive mint swap deploy execute run".split(" "));

const all = JSON.parse(readFileSync(opt.questions, "utf8")).questions;
const only = opt.only ? new Set(opt.only.split(",").map((s) => s.trim())) : null;
const questions = only ? all.filter((q) => only.has(q.id)) : all;
if (questions.length === 0) throw new Error("No questions selected");

const llm = llmFromEnv();
const conn = await startConnector(opt.connector);
const today = new Date().toISOString().slice(0, 10);
const callsPerServer = new Map();
const startedAt = new Date();
console.log(`toolconnector ${conn.version} (${conn.source}) · model ${llm.model} @ ${llm.host} · ${questions.length} questions`);

const results = [];
let next = 0;
await Promise.all(Array.from({ length: Math.min(Number(opt.concurrency), questions.length) }, async () => {
  while (next < questions.length) {
    const q = questions[next++];
    if (PROBE > 0) {
      const rec = await probeQuestion(q).catch((e) => ({ id: q.id, group: q.group, places: null, error: String(e?.stack ?? e), calls: [] }));
      results.push(rec);
      console.log(`${q.id.padEnd(26)} ${rec.skipped ? `skipped (${rec.skipped})` : rec.places ? rec.places.map((p) => `${p.place}:${p.outcome}`).join(" ") : `error ${String(rec.error).split("\n")[0]}`}`);
      continue;
    }
    const rec = await runQuestion(q).catch((e) => ({ id: q.id, group: q.group, worked: false, reason: "benchmark_error", error: String(e?.stack ?? e), calls: [] }));
    results.push(rec);
    console.log(`${rec.worked ? "yes" : "no "}  ${q.id.padEnd(26)} ${rec.place ? `place ${rec.place}${rec.extra ? "+" : ""}` : ""} ${rec.worked ? "" : rec.reason ?? ""}`);
  }
}));
await conn.close();

results.sort((a, b) => questions.findIndex((q) => q.id === a.id) - questions.findIndex((q) => q.id === b.id));
const summary = PROBE > 0 ? summarizeProbe(results, PROBE) : summarize(results, questions);
const meta = {
  started: startedAt.toISOString(),
  minutes: Math.round((Date.now() - startedAt) / 600) / 100,
  connector: { version: conn.version, source: conn.source },
  model: llm.model,
  model_host: llm.host,
  model_stats: llm.stats,
  settings: PROBE > 0
    ? { probe_top: PROBE, fit_only: FIT_ONLY, tools_per_place: PROBE_TOOLS, max_calls_per_server: MAX_CALLS_PER_SERVER }
    : { pages: PAGES, page_size: PAGE, max_calls: MAX_CALLS, max_calls_per_server: MAX_CALLS_PER_SERVER },
};
mkdirSync(opt.out, { recursive: true });
const file = path.join(opt.out, `${startedAt.toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${llm.model.replace(/[^\w.-]+/g, "_")}${PROBE > 0 ? `-top${PROBE}${FIT_ONLY ? "fit" : ""}` : ""}${opt.label ? `-${opt.label}` : ""}.json`);
writeFileSync(file, JSON.stringify({ meta, summary, results }, null, 2));
if (PROBE > 0) printProbe(summary, meta);
else printSummary(summary, meta);
console.log(`\nfull results: ${file}`);

// ---------------------------------------------------------------------------

async function runQuestion(q) {
  const rec = { id: q.id, group: q.group ?? null, task: q.task, query: q.query ?? null, domain: q.domain ?? null, check: q.check.type, worked: false, place: null, extra: false, first_try: null, reason: null, search: [], picks: [], calls: [] };
  const state = { picked: 0, okCalls: 0, walls: 0, attempts: 0 };

  if (q.domain) {
    const listed = await conn.list(q.domain);
    if (listed.isError) return finish(rec, state, `domain_${listed.body?.error_code ?? "failed"}`);
    const stated = listed.body.from_domain?.requirements_stated_by_domain ?? [];
    const entry = { n: 1, place: "domain", id: q.domain, server: q.domain, target: listed.body.target ?? q.domain, description: `the MCP server this website announces${stated.length ? ` (the website states: ${stated.join(" ")})` : ""}`, tools: toolsFromList(listed.body) };
    const picks = await pick(q.task, [entry]);
    rec.picks.push({ page: "domain", picks: picks.map((p) => p.tool) });
    for (const p of picks) {
      if (await tryTool(q, rec, state, entry, entry.tools.find((t) => t.name === p.tool))) return rec;
    }
    return finish(rec, state);
  }

  for (let page = 0; page < PAGES; page++) {
    const offset = page * PAGE;
    const s = await conn.search(q.query, offset, PAGE);
    if (s.isError || typeof s.body !== "object") {
      rec.search.push({ offset, error: s.body?.error_code ?? s.text.slice(0, 200) });
      return finish(rec, state, "search_failed");
    }
    const entries = entriesOf(s.body, offset);
    rec.search.push({ offset, bytes: s.text.length, ms: s.ms, ids: entries.map((e) => `${e.place}${e.extra ? "+" : ""} ${e.id}`) });
    if (entries.length === 0) break;

    const picks = await pick(q.task, entries);
    rec.picks.push({ page: page + 1, picks: picks.map((p) => `${entries[p.result - 1]?.id} ${p.tool ?? "(list tools)"}`) });

    if (q.check.type === "nothing") {
      rec.worked = picks.length === 0;
      rec.reason = rec.worked ? null : "picked_a_tool_for_nonsense";
      return rec;
    }

    for (const p of picks) {
      const entry = entries[p.result - 1];
      if (!entry) continue;
      let tools;
      const known = p.tool === null ? null : entry.tools.find((t) => t.name === p.tool);
      if (known) {
        tools = [known];
      } else {
        // No tools shown, or a tool name that was not in the shown list: look at
        // the server's full list and pick again, as an agent would.
        const listed = await conn.list(entry.target);
        if (listed.isError) { rec.calls.push({ place: entry.place, server: entry.id, outcome: "list_failed", error: listed.body?.error_code }); continue; }
        const full = { ...entry, tools: toolsFromList(listed.body) };
        const inner = await pick(q.task, [{ ...full, n: 1 }]);
        tools = inner.map((ip) => full.tools.find((t) => t.name === ip.tool)).filter(Boolean);
        rec.picks.push({ page: page + 1, server: entry.id, listed: true, picks: tools.map((t) => t.name) });
      }
      for (const tool of tools) {
        if (state.attempts >= MAX_CALLS) return finish(rec, state, "call_budget_used");
        if (await tryTool(q, rec, state, entry, tool)) return rec;
      }
    }
    if (!s.body.more_results) break;
  }
  if (q.check.type === "nothing") { rec.worked = true; return rec; }
  return finish(rec, state);
}

/**
 * Top-N check: each of the first N results on its own. The picking model sees
 * only that one result, so its order among the results plays no part; the
 * guards, the call limit per server and the checks are the normal run's.
 */
async function probeQuestion(q) {
  const rec = { id: q.id, group: q.group ?? null, task: q.task, query: q.query ?? null, check: q.check.type, places: null, search: [], picks: [], calls: [] };
  if (q.domain) return { ...rec, skipped: "domain question" };
  if (q.check.type === "nothing") return { ...rec, skipped: "nonsense question" };
  const s = await conn.search(q.query, 0, PAGE);
  if (s.isError || typeof s.body !== "object") {
    rec.search.push({ offset: 0, error: s.body?.error_code ?? s.text.slice(0, 200) });
    return { ...rec, error: "search_failed" };
  }
  const entries = entriesOf(s.body, 0).filter((e) => !e.extra).slice(0, PROBE);
  rec.search.push({ offset: 0, bytes: s.text.length, ms: s.ms, ids: entries.map((e) => `${e.place} ${e.id}`) });
  rec.places = [];
  for (const entry of entries) {
    const one = { ...entry, n: 1 };
    const sub = { calls: rec.calls, worked: false };
    const state = { picked: 0, okCalls: 0, walls: 0, attempts: 0, capped: false };
    const picks = await pick(q.task, [one], PROBE_PICK_SYSTEM);
    rec.picks.push({ place: entry.place, server: entry.id, picks: picks.map((p) => p.tool ?? "(list tools)") });
    let tools = picks.map((p) => (p.tool === null ? null : one.tools.find((t) => t.name === p.tool))).filter(Boolean);
    let listFailed = false;
    let openedList = false;
    if (picks.length > 0 && tools.length === 0) {
      openedList = true;
      // Tools not shown, or a name that was not in the shown list: look at the full list.
      const listed = await conn.list(entry.target);
      if (listed.isError) {
        listFailed = true;
        rec.calls.push({ place: entry.place, server: entry.id, outcome: "list_failed", error: listed.body?.error_code });
      } else {
        const full = { ...one, tools: toolsFromList(listed.body) };
        const inner = await pick(q.task, [full], PROBE_PICK_SYSTEM);
        tools = inner.map((ip) => full.tools.find((t) => t.name === ip.tool)).filter(Boolean);
        rec.picks.push({ place: entry.place, server: entry.id, listed: true, picks: tools.map((t) => t.name) });
      }
    }
    if (!FIT_ONLY) {
      for (const tool of tools.slice(0, PROBE_TOOLS)) {
        if (await tryTool(q, sub, state, entry, tool)) break;
      }
    }
    const outcome = listFailed ? "list_failed" : FIT_ONLY ? (tools.length ? "fits" : "does_not_fit") : placeOutcome(state, sub.worked);
    rec.places.push({ place: entry.place, server: entry.id, outcome, ...(openedList ? { from_full_list: true } : {}) });
  }
  return rec;
}

/** The picking step; returns valid picks only. */
async function pick(task, entries, system = PICK_SYSTEM) {
  const answer = await llm.json(system, pickUser(task, entries));
  const picks = Array.isArray(answer.picks) ? answer.picks : [];
  return picks
    .map((p) => ({ result: Number(p?.result), tool: p?.tool == null ? null : String(p.tool) }))
    .filter((p) => Number.isInteger(p.result) && p.result >= 1 && p.result <= entries.length)
    .slice(0, 3);
}

/** One tool: guards, arguments, call, check. Returns true when the task is solved. */
async function tryTool(q, rec, state, entry, tool) {
  if (!tool) return false;
  state.picked++;
  const base = { place: entry.place, extra: !!entry.extra, server: entry.id, target: entry.target, tool: tool.name };
  if (WALL_ANNOUNCED.test(tool.before ?? "")) { state.walls++; rec.calls.push({ ...base, outcome: "skipped_announced_wall", before: tool.before }); return false; }
  if (looksLikeWriting(tool.name)) { rec.calls.push({ ...base, outcome: "skipped_writing_tool" }); return false; }
  if ((callsPerServer.get(entry.target) ?? 0) >= MAX_CALLS_PER_SERVER) { state.capped = true; rec.calls.push({ ...base, outcome: "skipped_server_cap" }); return false; }

  let rejected;
  for (let round = 0; round < 2; round++) {
    const fill = await llm.json(fillSystem(today), fillUser(q.task, entry.description ? `${entry.server} — ${entry.description}` : entry.server, tool, rejected));
    if (!fill.arguments || typeof fill.arguments !== "object") {
      rec.calls.push({ ...base, outcome: "not_callable", why: String(fill.cannot ?? "no arguments").slice(0, 200) });
      return false;
    }
    callsPerServer.set(entry.target, (callsPerServer.get(entry.target) ?? 0) + 1);
    state.attempts++;
    const res = await conn.call(entry.target, tool.name, fill.arguments);
    const call = { ...base, arguments: fill.arguments, ms: res.ms };
    const b = typeof res.body === "object" && res.body ? res.body : {};
    const toolError = b.result?.isError === true;
    if (res.isError || b.error_code || toolError) {
      const code = b.error_code ?? (toolError ? "tool_error" : "error");
      const reason = String(b.reason ?? textOf(b.result) ?? res.text).slice(0, 300);
      const wall = /auth_required|payment_required/.test(code) || /\b402\b|payment required|x402/i.test(reason);
      if (wall) state.walls++;
      rec.calls.push({ ...call, outcome: wall ? "unannounced_wall" : "call_failed", error: code, reason, before: tool.before, raw: res.text.slice(0, 800) });
      const argsRejected = b.expected_input || /invalid_arguments|invalid_params|-32602/.test(code) || /invalid (argument|param)|required (property|parameter|field)|expected .* (received|got)|validation/i.test(reason);
      if (argsRejected && round === 0 && state.attempts < MAX_CALLS) {
        rejected = `${reason}${b.expected_input ? ` · expected input: ${JSON.stringify(b.expected_input).slice(0, 600)}` : ""}`;
        continue;
      }
      return false;
    }
    state.okCalls++;
    const raw = textOf(b.result) ?? res.text;
    const verdict = await judge(q, raw, JSON.stringify(fill.arguments));
    rec.calls.push({ ...call, outcome: verdict.ok ? "correct" : "wrong_answer", detail: verdict.detail, answer: raw.slice(0, 1500) });
    if (verdict.ok) {
      rec.worked = true;
      rec.place = entry.place;
      rec.extra = !!entry.extra;
      rec.first_try = state.attempts === 1;
      return true;
    }
    return false;
  }
  return false;
}

async function judge(q, raw, argsText) {
  const check = q.check;
  if (check.type === "contains") return containsCheck(raw, argsText, check.all);
  if (!EXTRACT_TYPES.has(check.type)) return { ok: false, detail: `unknown check ${check.type}` };
  const reference = await referenceFor(check);
  const extracted = await llm.json(EXTRACT_SYSTEM, extractUser(check.field, raw.slice(0, OUTPUT_FOR_MODEL)));
  const v = judgeExtracted(check, extracted, raw, reference);
  return { ...v, detail: `${v.detail}${extracted?.quote ? ` · quote: ${String(extracted.quote).slice(0, 120)}` : ""}` };
}

function finish(rec, state, reason) {
  if (rec.worked) return rec;
  rec.reason = reason
    ?? (state.picked === 0 ? "no_fitting_tool"
      : state.okCalls > 0 ? "wrong_answer"
      : state.walls > 0 && state.attempts === state.walls ? "walls_only"
      : state.attempts === 0 ? (state.walls > 0 ? "walls_only" : "nothing_callable")
      : "calls_failed");
  return rec;
}

/** Results and loose tool matches of one search page, numbered as the agent saw them. */
function entriesOf(body, offset) {
  const results = Array.isArray(body.results) ? body.results : [];
  const out = results.map((r, i) => ({
    n: i + 1,
    place: offset + i + 1,
    id: r.id ?? r.server,
    server: r.server ?? r.id,
    target: r.target,
    description: r.description ?? "",
    toolCount: r.tool_count,
    tools: (r.relevant_tools ?? []).map((t) => ({ name: t.name, description: t.description ?? "", before: t.before_call ?? r.before_call ?? "", input: t.input ?? "" })),
  }));
  for (const [j, t] of (Array.isArray(body.other_matching_tools) ? body.other_matching_tools : []).entries()) {
    out.push({
      n: out.length + 1,
      place: offset + results.length,
      extra: true,
      id: t.server ?? t.target,
      server: t.server ?? t.target,
      target: t.target,
      description: "",
      tools: [{ name: t.name, description: t.description ?? "", before: t.before_call ?? "", input: t.input ?? "" }],
    });
    void j;
  }
  return out.filter((e) => e.target);
}

/** Tools from a tools/list answer (full or summarized by the connector). */
function toolsFromList(body) {
  const tools = body?.result?.tools ?? [];
  return tools.map((t) => ({
    name: t.name,
    description: String(t.description ?? "").slice(0, 400),
    before: t.annotations?.readOnlyHint ? "reads only (publisher's word)" : "",
    input: t.inputSchema ? describeSchema(t.inputSchema) : t.param_hint ?? "",
  }));
}

function describeSchema(schema) {
  const props = schema?.properties ?? {};
  const required = new Set(schema?.required ?? []);
  const parts = Object.entries(props).map(([k, v]) => {
    const type = v?.type ?? (v?.enum ? "enum" : v?.anyOf ? "any" : "value");
    const extra = v?.enum ? ` one of ${v.enum.slice(0, 8).join("|")}` : v?.description ? ` (${String(v.description).slice(0, 80)})` : "";
    return `${k}: ${type}${required.has(k) ? "(required)" : ""}${extra}`;
  });
  return parts.length ? `{ ${parts.join(", ")} }` : "empty object";
}

function textOf(result) {
  if (!result || typeof result !== "object") return typeof result === "string" ? result : null;
  const texts = (result.content ?? []).map((c) => c?.text ?? (c?.type === "resource" ? c.resource?.text : "") ?? "").filter(Boolean);
  if (result.structuredContent) texts.push(JSON.stringify(result.structuredContent));
  return texts.length ? texts.join("\n") : JSON.stringify(result);
}

function looksLikeWriting(name) {
  const words = String(name).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
  return words.some((w) => WRITE_WORDS.has(w));
}

// ---------------------------------------------------------------------------

function summarize(results, qs) {
  const isNonsense = (r) => qs.find((q) => q.id === r.id)?.check.type === "nothing";
  const real = results.filter((r) => !isNonsense(r));
  const nonsense = results.filter(isNonsense);
  const count = (f) => real.filter(f).length;
  const calls = results.flatMap((r) => r.calls ?? []);
  const firstPages = results.map((r) => r.search?.[0]?.bytes).filter(Boolean);
  const groups = {};
  for (const r of results) if (r.group && r.search?.[0]?.ids) (groups[r.group] ??= []).push(new Set(r.search[0].ids.map((x) => x.split(" ")[1])));
  const overlaps = [];
  for (const sets of Object.values(groups)) {
    for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) {
      const inter = [...sets[i]].filter((x) => sets[j].has(x)).length;
      const union = new Set([...sets[i], ...sets[j]]).size;
      if (union) overlaps.push(inter / union);
    }
  }
  const reasons = {};
  for (const r of real) if (!r.worked) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
  return {
    tasks: real.length,
    worked: count((r) => r.worked),
    worked_place_1: count((r) => r.worked && r.place === 1 && !r.extra),
    worked_top_3: count((r) => r.worked && typeof r.place === "number" && r.place <= 3 && !r.extra),
    worked_top_10: count((r) => r.worked && typeof r.place === "number" && r.place <= 10),
    worked_by_domain: count((r) => r.worked && r.place === "domain"),
    worked_first_try: count((r) => r.worked && r.first_try),
    not_worked_because: reasons,
    nonsense_tasks: nonsense.length,
    nonsense_nothing_picked: nonsense.filter((r) => r.worked).length,
    calls_made: calls.filter((c) => c.arguments).length,
    unannounced_walls: calls.filter((c) => c.outcome === "unannounced_wall").length,
    announced_walls_skipped: calls.filter((c) => c.outcome === "skipped_announced_wall").length,
    wrong_answers: calls.filter((c) => c.outcome === "wrong_answer").length,
    search_page_bytes_avg: firstPages.length ? Math.round(firstPages.reduce((a, b) => a + b, 0) / firstPages.length) : null,
    rewording_overlap_top10: overlaps.length ? Math.round((overlaps.reduce((a, b) => a + b, 0) / overlaps.length) * 100) / 100 : null,
  };
}

function printSummary(s, meta) {
  console.log(`
Worked: ${s.worked} of ${s.tasks} tasks
  first working server at place 1: ${s.worked_place_1} · top 3: ${s.worked_top_3} · top 10: ${s.worked_top_10} · via the website's own server: ${s.worked_by_domain}
  worked with the first call: ${s.worked_first_try}
Not worked, because: ${Object.entries(s.not_worked_because).map(([k, v]) => `${k} ${v}`).join(" · ") || "-"}
Nonsense tasks where nothing was picked: ${s.nonsense_nothing_picked} of ${s.nonsense_tasks}
Calls: ${s.calls_made} · walls found only by calling: ${s.unannounced_walls} · walls skipped (announced): ${s.announced_walls_skipped} · wrong answers: ${s.wrong_answers}
Search page size (first page, average): ${s.search_page_bytes_avg} bytes · rewordings share ${s.rewording_overlap_top10 === null ? "-" : Math.round(s.rewording_overlap_top10 * 100) + "%"} of their top 10
Took ${meta.minutes} min · model requests ${meta.model_stats.requests} (retries ${meta.model_stats.retries}, failed ${meta.model_stats.failures})`);
}

function printProbe(s, meta) {
  const label = { fits: "fits", works: "works", does_not_fit: "does not fit", wall: "login/key/payment", call_failed: "call failed", wrong_answer: "wrong answer", needs_input: "needs input the task lacks", list_failed: "tool list failed", unknown_call_limit: "not tried (call limit)" };
  console.log(`
Top-${PROBE} check: ${s.tasks} tasks, each of the first ${PROBE} results tried on its own
  fits the task (the picking model's judgment): place 1 ${s.place_1_fits} · one of the top 3 ${s.top_3_has_one_that_fits}${PROBE > 3 ? ` · one of the top ${PROBE} ${s.top_n_has_one_that_fits}` : ""}${FIT_ONLY ? "" : `
  works (checked by code): place 1 ${s.place_1_works} · one of the top 3 ${s.top_3_has_one_that_works}${PROBE > 3 ? ` · one of the top ${PROBE} ${s.top_n_has_one_that_works}` : ""}`}
  first fitting result at place: ${Object.entries(s.first_fit_place).map(([k, v]) => `${k}: ${v}`).join(" · ")}`);
  for (const p of s.per_place) {
    console.log(`  place ${p.place}: ${PLACE_OUTCOMES.filter((o) => p[o]).map((o) => `${label[o]} ${p[o]}`).join(" · ")}`);
  }
  console.log(`Took ${meta.minutes} min · model requests ${meta.model_stats.requests} (retries ${meta.model_stats.retries}, failed ${meta.model_stats.failures})`);
}

function compareRuns(files) {
  if (files.length < 2) throw new Error("--compare needs two or more result files");
  const runs = files.map((f) => JSON.parse(readFileSync(f, "utf8")));
  const ids = runs[0].results.map((r) => r.id);
  let same = 0;
  const differ = [];
  for (const id of ids) {
    const v = runs.map((run) => run.results.find((r) => r.id === id)?.worked);
    if (v.every((x) => x === v[0])) same++;
    else differ.push(`${id}: ${v.map((x) => (x ? "yes" : "no")).join(" / ")}`);
  }
  for (const [i, run] of runs.entries()) console.log(`${path.basename(files[i])}: ${run.summary.worked} of ${run.summary.tasks} worked · nonsense ${run.summary.nonsense_nothing_picked}/${run.summary.nonsense_tasks} · model ${run.meta.model}`);
  console.log(`\nSame verdict in ${same} of ${ids.length} questions (${Math.round((same / ids.length) * 100)}%).`);
  if (differ.length) console.log(`Different:\n  ${differ.join("\n  ")}`);
}
