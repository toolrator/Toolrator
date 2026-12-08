import { test, describe } from "node:test";
import assert from "node:assert";
import { MemorySearchAdapter } from "../src/adapters/memory.js";
import { SearchService } from "../src/search-service.js";
import { loadConfig } from "../src/config.js";
import type { EmbeddingProvider } from "../src/embedder.js";
import { limitSpans, nameAliases, nameMatch, nameSpans, pickNamed, restFits, uncoveredSpans } from "../src/name-rule.js";

describe("Name rule (13.5): parts of a question that are a name", () => {
  test("spans skip filler, generic verbs and numbers at their edges; the rest keeps only task words", () => {
    const spans = nameSpans("stripe create invoice");
    assert.deepStrictEqual(spans.map((s) => s.span), ["stripe", "invoice"], "no 'create', no whole question");
    assert.deepStrictEqual(spans.find((s) => s.span === "stripe")!.rest, ["invoice"]);
    assert.deepStrictEqual(nameSpans("use stripe").map((s) => [s.span, s.rest]), [["stripe", []]], "a rest of filler is the name alone");
    assert.ok(!nameSpans("notion of time in physics").some((s) => /^(of|in) | (of|in)$/.test(s.span)), "a name does not start or end with filler");
    assert.deepStrictEqual(nameSpans("hugging face models").map((s) => s.span), ["hugging face", "face models", "hugging", "face", "models"], "longest first");
    assert.deepStrictEqual(nameSpans("stripe"), [], "one word: the whole-question name pass covers it");
    assert.deepStrictEqual(nameSpans("a b c d e f g h i j k l"), [], "a long sentence is not name + task");
  });

  test("a server's names: its display name, without a trailing 'MCP'/'server'; a bare registry name by its namespace", () => {
    assert.ok(nameAliases("Canva MCP").includes("canva"));
    assert.ok(nameAliases("Atlassian Rovo MCP Server").includes("atlassian rovo"));
    assert.ok(!nameAliases("Weather API").includes("weather"), "'X API' is a kind of service, not the name X");
    assert.ok(nameAliases("com.webflow/mcp").includes("webflow"), "a registry entry without a title");
    assert.ok(nameAliases("com.cloudflare.mcp/mcp").includes("cloudflare"));
    assert.ok(!nameAliases("io.github.someone/mcp-time").includes("time"), "the server part is often a plain word");
    assert.ok(!nameAliases("io.github.physics-star-cat/databutler").includes("physics"), "only the whole label");
    assert.strictEqual(nameMatch("Stripe", "stripe"), "exact");
    assert.strictEqual(nameMatch("Stripe MCP by usefulapi", "stripe"), "prefix");
    assert.strictEqual(nameMatch("Stripe_connect", "stripe"), "prefix");
    assert.strictEqual(nameMatch("InvoiceBloom", "invoice"), null, "whole words only");
    assert.strictEqual(nameMatch("com.webflow/mcp", "com webflow mcp"), "exact", "the registry name itself still names it");
    assert.strictEqual(nameMatch("ai.acme/tool", "ai"), null, "a namespace label is not the start of a name");
    assert.strictEqual(nameMatch("app.vercel.site/tool", "app"), null);
  });

  test("the rest must fit the server: at least half of its words in name, description, tags or tool names", () => {
    const stripe = { display_name: "Stripe", description: "Payments, customers and invoices in your Stripe account.", tags: ["payments"] };
    assert.ok(restFits(stripe, ["invoice"]), "plural counts");
    assert.ok(!restFits(stripe, ["safe"]), "'is stripe safe' does not bring Stripe");
    assert.ok(restFits(stripe, []), "no rest: the name alone");
    const linear = { display_name: "Linear", description: "Issues, projects and cycles for your team." };
    assert.ok(!restFits(linear, ["regression", "calculator"]), "'linear regression calculator'");
    assert.ok(restFits({ display_name: "Neon", capabilities: { tools: [{ name: "run_sql" }, { name: "createPostgresBranch" }] } }, ["postgres"]), "tool names count, camelCase split");
    const github = { display_name: "GitHub", description: "Repositories, issues and pull requests.", tags: ["repos"] };
    assert.ok(!restFits(github, ["repo", "stars", "modelcontextprotocol"]), "one of three is not enough");
  });

  test("a name page 1 already shows exactly needs no lookup; names that only contain the word do not count", () => {
    const spans = nameSpans("weather forecast tomorrow");
    const served = uncoveredSpans(spans, [{ display_name: "Weather" }, { display_name: "Open Meteo" }]).map((s) => s.span);
    assert.ok(!served.includes("weather"), "a server named exactly 'Weather' is on page 1");
    assert.ok(served.includes("tomorrow"));
    // Found live 2026-12-08: two listings that contain the name hid the server named Notion.
    const notionPage = [{ display_name: "Notion_connect" }, { display_name: "Notion URL Shape" }, { display_name: "CarlNotes" }];
    assert.ok(uncoveredSpans(nameSpans("notion search pages"), notionPage).some((s) => s.span === "notion"),
      "'Notion_connect' and 'Notion URL Shape' are not the server named Notion");
    assert.ok(uncoveredSpans(nameSpans("stripe create invoice"), [{ display_name: "Invoice Bloom", description: "Bill through Stripe." }]).some((s) => s.span === "stripe"),
      "a description that mentions the name does not count: only names");
    const githubPage = [{ display_name: "io.github.someone/blobpedia" }, { display_name: "Sidetrip GitHub" }, { display_name: "TaScan" }];
    assert.ok(uncoveredSpans(nameSpans("github list issues"), githubPage).some((s) => s.span === "github"),
      "a registry namespace (io.github.…) is not the name GitHub");
    const vercelPage = [{ display_name: "app.vercel.someone/site" }, { display_name: "app.vercel.other/tool" }, { display_name: "Vercel API (unofficial)" }];
    assert.ok(uncoveredSpans(nameSpans("vercel deployments"), vercelPage).some((s) => s.span === "vercel"),
      "a site hosted on vercel.app does not carry the name Vercel");
    assert.ok(!uncoveredSpans(nameSpans("webflow cms"), [{ display_name: "com.webflow/mcp" }]).some((s) => s.span === "webflow"),
      "a bare registry name counts by its namespace's own label");
  });

  test("pick: whole names only, a longer name hides the words inside it, at most N", () => {
    const spans = nameSpans("hugging face models");
    const hf = { mcp_name: "r/hf", display_name: "Hugging Face", description: "Models, datasets and spaces." };
    const face = { mcp_name: "r/face", display_name: "Face", description: "Face detection models." };
    const prefix = { mcp_name: "r/hfx", display_name: "Hugging Face Blog Watch", description: "Models news." };
    const picked = pickNamed(spans, new Map([["hugging face", [prefix, hf]], ["face", [face]]]), 3);
    assert.deepStrictEqual(picked.map((p) => p.hit.mcp_name), ["r/hf"], "'face' is part of 'hugging face'; a name that only starts with it does not count");
    const many = Array.from({ length: 5 }, (_, i) => ({ mcp_name: `r/s${i}`, display_name: "Stripe", description: "Invoices." }));
    assert.strictEqual(pickNamed(nameSpans("stripe invoices"), new Map([["stripe", many]]), 2).length, 2);
  });

  test("lookups are capped; one-word parts are kept first", () => {
    const spans = nameSpans("alpha beta gamma delta epsilon");
    const kept = limitSpans(spans, 6);
    assert.strictEqual(kept.length, 6);
    assert.ok(["alpha", "beta", "gamma", "delta", "epsilon"].every((w) => kept.some((s) => s.span === w)));
  });
});

function fakeEmbedder(): EmbeddingProvider {
  return {
    provider: "local", model: "fake-model", dimensions: 384, maxInputChars: 2048,
    async embedDocument(text: string) { return [text.length]; },
    async embedQuery(text: string) { return [text.length]; },
    async embedMany(texts: string[]) { return texts.map((t) => [t.length]); },
  };
}

function makeService() {
  const adapter = new MemorySearchAdapter();
  const config = loadConfig({ SEARCH_BACKEND: "memory", PORT: "7600", SEARCH_ADMIN_TOKEN: "t", SEARCH_DEFAULT_LIMIT: "10", SEARCH_MAX_LIMIT: "50" });
  return { adapter, service: new SearchService(adapter, config, console, fakeEmbedder()) };
}

const invoiceServers = Array.from({ length: 12 }, (_, i) => ({
  mcp_name: `registry/io.example${i}/invoices`, display_name: `Invoice Desk ${i}`,
  description: "Create an invoice and get paid by card or Stripe.", base_url: `https://invoices${i}.example.com/mcp`, health_status: "healthy",
  capabilities: { tools: [{ name: "create_invoice", description: "Create an invoice", inputSchema: { type: "object", properties: {} } }] },
}));
const stripe = {
  mcp_name: "registry/stripe", display_name: "Stripe", tags: ["payments"], base_url: "https://mcp.stripe.example/mcp", health_status: "auth_required",
  description: "Payments, customers, invoices and subscriptions in your Stripe account. Sign in with Stripe.",
};

describe("Name rule (13.5) in search results", () => {
  test("'stripe create invoice': the server named Stripe comes first, though its tools need a login and its text lacks 'create'", async () => {
    const { service } = makeService();
    await service.indexer.indexBatch([...invoiceServers, stripe] as any);
    const r = await service.search("stripe create invoice", { limit: 10 });
    assert.strictEqual(r.hits[0]?.mcp_name, "registry/stripe", r.hits.map((h) => h.mcp_name).join(", "));
    assert.strictEqual(r.diagnostics?.namedFirst, 1);
    assert.strictEqual(r.hits.length, 10);
    const next = await service.search("stripe create invoice", { limit: 10, offset: 10 });
    assert.ok(!next.hits.some((h) => h.mcp_name === "registry/stripe"), "named once, not again on page 2");
    assert.strictEqual(new Set([...r.hits, ...next.hits].map((h) => h.mcp_name)).size, r.hits.length + next.hits.length, "pages do not repeat");
  });

  test("traps: an ordinary word that is also a name brings nothing when the rest does not fit", async () => {
    const { service } = makeService();
    const calculators = Array.from({ length: 3 }, (_, i) => ({
      mcp_name: `registry/io.calc${i}/regression`, display_name: `Stats Lab ${i}`, description: "Linear regression calculator and curve fitting.",
      base_url: `https://calc${i}.example.org/mcp`, health_status: "healthy",
    }));
    const linear = { mcp_name: "registry/linear", display_name: "Linear", description: "Issues, projects and cycles for your team.", base_url: "https://mcp.linear.example/mcp", health_status: "healthy" };
    await service.indexer.indexBatch([...calculators, linear, stripe] as any);
    const r = await service.search("linear regression calculator", { limit: 10 });
    assert.notStrictEqual(r.hits[0]?.mcp_name, "registry/linear");
    assert.strictEqual(r.diagnostics?.namedFirst, undefined);
    const safe = await service.search("is stripe safe", { limit: 10 });
    assert.strictEqual(safe.diagnostics?.namedFirst, undefined, "'safe' is not in Stripe's own texts");
  });

  test("a word page 1 already carries in its names is the topic: the page stays as it is", async () => {
    const { service } = makeService();
    const weather = ["Weather Now", "Weather Pro", "Weather Hint"].map((n, i) => ({
      mcp_name: `registry/io.w${i}/weather`, display_name: n, description: "Weather forecast for tomorrow and today.", base_url: `https://w${i}.example.net/mcp`, health_status: "healthy",
    }));
    const exact = { mcp_name: "registry/io.plain/weather", display_name: "Weather", description: "Weather forecast for tomorrow.", base_url: "https://plain.example.net/mcp", health_status: "healthy" };
    await service.indexer.indexBatch([...weather, exact] as any);
    const r = await service.search("weather forecast tomorrow", { limit: 10 });
    assert.strictEqual(r.diagnostics?.namedFirst, undefined);
  });

  test("the named server passes the same filters, and a dead one is never put first", async () => {
    const { service, adapter } = makeService();
    await service.indexer.indexBatch([...invoiceServers, stripe] as any);
    const open = await service.search("stripe create invoice", { limit: 10, noLogin: true });
    assert.ok(!open.hits.some((h) => h.mcp_name === "registry/stripe"), "no_login: a server that needs a sign-in stays out");
    await adapter.index([{ ...(await adapter.getByName("registry/stripe"))!, health_status: "unhealthy" }]);
    service.clearCache();
    const dead = await service.search("stripe create invoice", { limit: 10 });
    assert.notStrictEqual(dead.hits[0]?.mcp_name, "registry/stripe");
  });

  test("a registry entry shown by its bare name is found by its namespace's name ('webflow' → com.webflow/mcp)", async () => {
    const { service } = makeService();
    const others = Array.from({ length: 12 }, (_, i) => ({
      // Better text matches for "webflow" than the server below (on the live site it stood at place 16).
      mcp_name: `webflow-seo/audit${i}`, display_name: `SEO Audit ${i}`, description: "Audit Webflow and WordPress sites for SEO.", base_url: `https://seo${i}.example.com/mcp`, health_status: "healthy",
    }));
    const webflow = { mcp_name: "toolrator-registry/com.webflow/mcp", display_name: "com.webflow/mcp", description: "AI-powered design and management for sites.", base_url: "https://mcp.webflow.example/mcp", health_status: "auth_required" };
    await service.indexer.indexBatch([...others, webflow] as any);
    const r = await service.search("webflow", { limit: 10 });
    assert.strictEqual(r.hits[0]?.mcp_name, "toolrator-registry/com.webflow/mcp", r.hits.map((h) => h.mcp_name).join(", "));
  });
});
