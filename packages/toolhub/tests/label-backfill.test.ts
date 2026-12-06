import { test, describe } from "node:test";
import assert from "node:assert";
import { MemorySearchAdapter } from "../src/adapters/memory.js";
import type { LabelStore, SearchDocument, ToolDocument } from "../src/adapters/types.js";
import { LEASE_STALE_MS, runLabelBackfill } from "../src/label-backfill.js";
import { ToolLabeler } from "../src/labeling/index.js";
import { toolDocumentId } from "../src/tool-indexer.js";

const quiet = { info() {}, warn() {} };
const config = { url: "https://decider.test/v1", model: "m", apiKey: "k-test", timeoutMs: 5000 };

type Answer = { choice: string; p: number };
/** A model endpoint answering from the tool name, recording every request. */
function mockModel(answer: (tool: string) => { cost?: Answer; login?: Answer } | number) {
  const requests: Array<{ tool: string; questions: string[] }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const tool = JSON.parse(body.state).tool_name as string;
    requests.push({ tool, questions: Object.keys(body.questions) });
    const out = answer(tool);
    if (typeof out === "number") return new Response("denied", { status: out });
    const wire = (a?: Answer) => a ? { type: "choice", choice: a.choice, probabilities: { [a.choice]: a.p / 100 } } : { type: "choice", choice: "unknown", probabilities: { unknown: 0.9 } };
    return new Response(JSON.stringify({ answers: { cost: wire(out.cost), login: wire(out.login) }, usage: { input_tokens: 400 } }), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, requests };
}

const TOOLS = [
  { name: "settled", description: "Free. No API key needed." }, // rules settle both
  { name: "cost_stated", description: "Costs $0.01 per call via x402." }, // login open
  { name: "login_stated", description: "Requires an API key." }, // cost open
  { name: "open", description: "Looks things up." }, // both open
];

async function fixture() {
  const adapter = new MemorySearchAdapter();
  const server = {
    mcp_name: "acme/lookup", display_name: "Lookup", description: "Lookup service.", tags: [], content_hash: "hash-1",
    capabilities: { tools: TOOLS.map((t) => ({ ...t })) },
  } as unknown as SearchDocument;
  (server as any)._vectors = { default: [0.1, 0.2, 0.3] };
  await adapter.index([server]);
  const toolDocs = TOOLS.map((t, i) => ({
    id: toolDocumentId("acme/lookup", t.name), server_mcp_name: "acme/lookup", server_display_name: "Lookup", tool_name: t.name,
    tool_description: t.description, compact_schema: "", tags: [], _vectors: { default: [i, i + 1, i + 2] },
  })) as unknown as ToolDocument[];
  await adapter.indexTools(toolDocs);
  return { adapter, toolDocs };
}

const picked = async (adapter: MemorySearchAdapter) => Object.fromEntries((await adapter.listToolDocsForLabeling(["acme/lookup"])).map((t) => [t.tool_name, t.decided]));

describe("label backfill", () => {
  test("a dry run counts and estimates; it asks nothing and writes nothing", async () => {
    const { adapter } = await fixture();
    const model = mockModel(() => 500);
    const report = await runLabelBackfill(adapter, new ToolLabeler(config, { fetch: model.fetchImpl, logger: quiet }), { dryRun: true, logger: quiet });
    assert.strictEqual(model.requests.length, 0);
    assert.deepStrictEqual({ servers: report.servers, tools: report.tools, settled: report.settled, asked: report.asked, both: report.askedBoth, costOnly: report.askedCostOnly, loginOnly: report.askedLoginOnly }, { servers: 1, tools: 4, settled: 1, asked: 3, both: 1, costOnly: 1, loginOnly: 1 });
    assert.ok(report.inputTokens > 0 && report.usd > 0);
    assert.deepStrictEqual(Object.values(await picked(adapter)), [undefined, undefined, undefined, undefined]);
  });

  test("a run writes picks to the tool documents and the server card, asks only what is open, and leaves vectors and other fields alone", async () => {
    const { adapter, toolDocs } = await fixture();
    const model = mockModel((tool) => ({ cost: { choice: "paid", p: 95 }, login: { choice: "oauth", p: 95 } }));
    const report = await runLabelBackfill(adapter, new ToolLabeler(config, { fetch: model.fetchImpl, logger: quiet }), { logger: quiet });

    assert.deepStrictEqual(model.requests.map((r) => `${r.tool}:${r.questions.join("+")}`).sort(), ["cost_stated:login", "login_stated:cost", "open:cost+login"]);
    const docs = await picked(adapter);
    assert.strictEqual(docs.settled, undefined, "rules settle it: no pick");
    assert.deepStrictEqual({ c: (docs.cost_stated as any).cost, l: (docs.cost_stated as any).login }, { c: undefined, l: "oauth" });
    assert.deepStrictEqual({ c: (docs.login_stated as any).cost, l: (docs.login_stated as any).login }, { c: "paid", l: undefined });
    assert.deepStrictEqual({ c: (docs.open as any).cost, l: (docs.open as any).login }, { c: "paid", l: "oauth" });

    const card = (await adapter.getByName("acme/lookup"))!.capabilities as { tools: Array<{ name: string; decided?: { h: string } }> };
    assert.strictEqual(card.tools.find((t) => t.name === "settled")!.decided, undefined);
    assert.strictEqual(card.tools.find((t) => t.name === "open")!.decided!.h, (docs.open as any).h, "the card carries the same pick as the tool document");

    assert.strictEqual(report.toolDocsWritten, 3);
    assert.strictEqual(report.serverCardsWritten, 1);
    assert.strictEqual(report.vectorsChecked, 5);
    assert.strictEqual(report.vectorsChanged, 0, "no vector changed");
    assert.deepStrictEqual((await adapter.readVectors("tools", [toolDocs[3].id])).get(toolDocs[3].id), [3, 4, 5]);
    assert.deepStrictEqual((await adapter.readVectors("servers", ["acme/lookup"])).get("acme/lookup"), [0.1, 0.2, 0.3]);
    assert.strictEqual(await adapter.labelServerCount(), 1, "no document was created");
    assert.strictEqual((await adapter.listToolDocsForLabeling(["acme/lookup"])).length, 4);
    assert.ok(report.usd > 0 && report.inputTokens === 1200);
  });

  test("running it again reuses the stored picks and asks nothing", async () => {
    const { adapter } = await fixture();
    const first = mockModel(() => ({ cost: { choice: "paid", p: 95 }, login: { choice: "oauth", p: 95 } }));
    await runLabelBackfill(adapter, new ToolLabeler(config, { fetch: first.fetchImpl, logger: quiet }), { logger: quiet });
    const second = mockModel(() => 500);
    const report = await runLabelBackfill(adapter, new ToolLabeler(config, { fetch: second.fetchImpl, logger: quiet }), { logger: quiet });
    assert.strictEqual(second.requests.length, 0);
    assert.strictEqual(report.reused, 3);
    assert.strictEqual(report.toolDocsWritten, 0, "nothing to write");
  });

  test("a tool the model could not answer keeps its old pick; a tool the rules now settle loses it", async () => {
    const { adapter } = await fixture();
    const model = mockModel(() => ({ cost: { choice: "paid", p: 95 }, login: { choice: "oauth", p: 95 } }));
    await runLabelBackfill(adapter, new ToolLabeler(config, { fetch: model.fetchImpl, logger: quiet }), { logger: quiet });

    // The text of "open" changes (new fingerprint) and the model is down; "settled" gets an old pick from an earlier run.
    const toolDocs = await adapter.listToolDocsForLabeling(["acme/lookup"]);
    const open = toolDocs.find((t) => t.tool_name === "open")!;
    const before = JSON.stringify(open.decided);
    await adapter.indexTools([{ ...open, tool_description: "Looks things up, now with a changed text." } as unknown as ToolDocument]);
    await adapter.patchToolDecided([{ id: toolDocs.find((t) => t.tool_name === "settled")!.id, decided: { h: "abc12345", cost: "paid", cost_p: 99 } }]);

    const down = mockModel(() => 500);
    const report = await runLabelBackfill(adapter, new ToolLabeler(config, { fetch: down.fetchImpl, concurrency: 1, logger: quiet }), { logger: quiet });
    const after = await picked(adapter);
    assert.strictEqual(report.unanswered, 1);
    assert.strictEqual(JSON.stringify(after.open), before, "an unanswered tool keeps its old pick");
    assert.strictEqual(after.settled, undefined, "the rules settle it: the old pick is cleared");
  });

  test("the budget stops the run and says so; what was answered is written", async () => {
    const { adapter } = await fixture();
    const model = mockModel(() => ({ cost: { choice: "paid", p: 95 }, login: { choice: "oauth", p: 95 } }));
    // 400 tokens per request, 0.04 USD per million: 0.000016 USD per request. Two requests' worth of budget.
    const report = await runLabelBackfill(adapter, new ToolLabeler(config, { fetch: model.fetchImpl, concurrency: 1, logger: quiet }), { maxUsd: 0.000016 * 2, logger: quiet });
    assert.match(report.stopped ?? "", /budget/);
    assert.strictEqual(report.asked, 2);
    assert.strictEqual(report.unanswered, 1);
    assert.strictEqual(report.toolDocsWritten, 2);
  });

  test("a server re-indexed while its page was labeled is skipped, not overwritten with the old snapshot", async () => {
    const { adapter } = await fixture();
    const racing: LabelStore = new Proxy(adapter, {
      get(target, prop, receiver) {
        if (prop === "listToolDocsForLabeling") {
          return async (names: string[]) => {
            const out = await target.listToolDocsForLabeling(names);
            const doc = await target.getByName("acme/lookup");
            await target.index([{ ...doc!, content_hash: "hash-2" }]); // a sync lands between our read and our write
            return out;
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as unknown as LabelStore;
    const model = mockModel(() => ({ cost: { choice: "paid", p: 95 }, login: { choice: "oauth", p: 95 } }));
    const report = await runLabelBackfill(racing, new ToolLabeler(config, { fetch: model.fetchImpl, logger: quiet }), { logger: quiet });
    assert.strictEqual(report.serversSkippedChanged, 1);
    assert.strictEqual(report.serverCardsWritten, 0);
    const card = (await adapter.getByName("acme/lookup"))!.capabilities as { tools: Array<{ decided?: unknown }> };
    assert.ok(card.tools.every((t) => t.decided === undefined), "the card of the re-indexed server was left alone");
    assert.strictEqual(report.toolDocsWritten, 3, "tool documents carry their own, content-addressed picks");
  });

  test("a rate limit that does not clear is waited out and the remaining tools are asked again", async () => {
    const { adapter } = await fixture();
    let calls = 0;
    const requests: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      requests.push(JSON.parse(body.state).tool_name);
      if (++calls <= 6) return new Response("slow down", { status: 429 });
      const wire = { type: "choice", choice: "oauth", probabilities: { oauth: 0.95 } };
      return new Response(JSON.stringify({ answers: { cost: { type: "choice", choice: "paid", probabilities: { paid: 0.95 } }, login: wire }, usage: { input_tokens: 400 } }), { status: 200 });
    }) as unknown as typeof fetch;
    const pauses: number[] = [];
    const labeler = new ToolLabeler(config, { fetch: fetchImpl, concurrency: 1, sleep: async () => {}, logger: quiet });
    const report = await runLabelBackfill(adapter, labeler, { logger: quiet, rateLimitPauseMs: 60_000, sleep: async (ms) => { pauses.push(ms); } });
    assert.deepStrictEqual(pauses, [60_000], "one pause of a rate window");
    assert.strictEqual(report.stopped, undefined, "the run did not stop");
    assert.strictEqual(report.unanswered, 0);
    assert.strictEqual(report.toolDocsWritten, 3, "every open tool got its pick");
    assert.ok(report.throttled >= 6);
  });

  test("an unreachable model leaves the index untouched and the run reports why", async () => {
    const { adapter } = await fixture();
    const model = mockModel(() => 402);
    const report = await runLabelBackfill(adapter, new ToolLabeler(config, { fetch: model.fetchImpl, concurrency: 1, logger: quiet }), { logger: quiet });
    assert.match(report.stopped ?? "", /402/);
    assert.strictEqual(report.toolDocsWritten, 0);
    assert.strictEqual(report.serverCardsWritten, 0);
  });
});

describe("label backfill: one run per index", () => {
  const paid = () => mockModel(() => ({ cost: { choice: "paid", p: 95 }, login: { choice: "oauth", p: 95 } }));
  const labelerFor = (model: ReturnType<typeof mockModel>) => new ToolLabeler(config, { fetch: model.fetchImpl, concurrency: 1, logger: quiet });
  const NOW = Date.parse("2026-12-04T20:51:00Z");
  const otherRun = (seenAgoMs: number) => ({
    owner: "the-first-run", startedAt: "2026-12-04T19:52:00.000Z", seenAt: new Date(NOW - seenAgoMs).toISOString(), done: 3500, total: 26313,
  });

  test("a second run is refused while the first is alive: nothing is asked or written, the first keeps its lease", async () => {
    const { adapter } = await fixture();
    await adapter.writeBackfillLease(otherRun(10_000));
    const model = paid();
    await assert.rejects(runLabelBackfill(adapter, labelerFor(model), { startOffset: 0, now: () => NOW, logger: quiet }), /another label backfill is running.*server 3500 of 26313/);
    assert.strictEqual(model.requests.length, 0);
    assert.deepStrictEqual(Object.values(await picked(adapter)).filter(Boolean), []);
    assert.strictEqual((await adapter.readBackfillLease())?.owner, "the-first-run");
  });

  test("a lease that stopped being refreshed is a dead run and is taken over", async () => {
    const { adapter } = await fixture();
    await adapter.writeBackfillLease(otherRun(LEASE_STALE_MS + 1));
    const report = await runLabelBackfill(adapter, labelerFor(paid()), { now: () => NOW, logger: quiet });
    assert.strictEqual(report.toolDocsWritten, 3);
    assert.strictEqual(await adapter.readBackfillLease(), null, "released after the run");
  });

  test("--force starts anyway; the run that lost the lease stops before its next page and leaves it alone", async () => {
    const { adapter } = await fixture();
    await adapter.writeBackfillLease(otherRun(10_000));
    assert.strictEqual((await runLabelBackfill(adapter, labelerFor(paid()), { force: true, now: () => NOW, logger: quiet })).toolDocsWritten, 3);

    const second = await fixture();
    await second.adapter.index([{ mcp_name: "acme/second", display_name: "Second", description: "Second.", tags: [], capabilities: { tools: [{ name: "open", description: "Looks things up." }] } } as unknown as SearchDocument]);
    const model = mockModel(() => ({ cost: { choice: "paid", p: 95 } }));
    const takeover = { ...otherRun(0), owner: "someone-else" };
    const fetchImpl = (async (url: string, init: RequestInit) => {
      await second.adapter.writeBackfillLease(takeover); // another run takes the lease while page 1 is being asked
      return model.fetchImpl(url, init);
    }) as unknown as typeof fetch;
    const report = await runLabelBackfill(second.adapter, new ToolLabeler(config, { fetch: fetchImpl, concurrency: 1, logger: quiet }), { pageSize: 1, logger: quiet });
    assert.match(report.stopped ?? "", /took over/);
    assert.strictEqual(report.servers, 1, "the second page was not started");
    assert.strictEqual((await second.adapter.readBackfillLease())?.owner, "someone-else");
  });

  test("a run that fails releases the lease, so the next one is not blocked", async () => {
    const { adapter } = await fixture();
    const broken: LabelStore = new Proxy(adapter, {
      get(target, prop, receiver) {
        if (prop === "listServersForLabeling") return async () => { throw new Error("index unreachable"); };
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as unknown as LabelStore;
    await assert.rejects(runLabelBackfill(broken, labelerFor(paid()), { logger: quiet }), /index unreachable/);
    assert.strictEqual(await adapter.readBackfillLease(), null);
  });

  test("a dry run takes no lease and says that a run is active", async () => {
    const { adapter } = await fixture();
    await adapter.writeBackfillLease(otherRun(10_000));
    const warnings: string[] = [];
    await runLabelBackfill(adapter, null, { now: () => NOW, logger: { info() {}, warn: (m: string) => warnings.push(m) } });
    assert.ok(warnings.some((w) => /labeling run is active/.test(w)));
    assert.strictEqual((await adapter.readBackfillLease())?.owner, "the-first-run");
  });
});

