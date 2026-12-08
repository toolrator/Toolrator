// Cost extraction is held to real catalog wording (sampled 2026-11-28 from
// ~11.5k tool descriptions), including the phrasings that must NOT count.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { callabilityFactor, passesFilters, passesOnRelevantTool, canonicalEndpoint, mergeSameEndpoint, demoteMassListings, costFromText, loginFromCompactSchema, loginFromSchema, loginFromText, openQuestions, parseLabelList, serverCostInfo, summarizeAccess, summarizeCost, toolCost, toolLogin, COST_STATUSES, LOGIN_STATUSES } from "../src/access.js";

const paid = (text: string) => {
  const c = costFromText(text);
  assert.equal(c?.cost, "paid", `expected paid: ${text}`);
  return c!;
};
const free = (text: string) => assert.equal(costFromText(text)?.cost, "free", `expected free: ${text}`);
const none = (text: string) => assert.equal(costFromText(text), null, `expected no statement: ${text}`);

describe("costFromText: paid statements", () => {
  test("dollar amounts per call, with x402", () => {
    assert.deepEqual(paid("PAID ($0.001 USDC via x402). The latest crypto headlines"), { cost: "paid", payment: "x402" }, "no amount is ever stored");
    paid("Search reddit. Billed $0.003 per request.");
    assert.equal(paid("PAID MCP TOOL — $0.034 USDC per successful call via native x402.").payment, "x402");
    paid("headlines per query. — $0.01/call, x402 (USDC on base).");
  });
  test("stablecoin amounts and bracketed x402 tags", () => {
    assert.deepEqual(paid("Send an email from an inbox you own. Costs 0.08 USDC, paid per-action via x402."), { cost: "paid", payment: "x402" });
    assert.equal(paid("Generate a cron expression. [x402: 0.002 USDC on Base, pay-per-use]").payment, "x402");
  });
  test("credits", () => {
    assert.deepEqual(paid("Group: Posts. Billing per call: 1 Credits."), { cost: "paid", payment: "credits" });
    assert.equal(paid("Costs 2 credits. Empty results and failures are never charged.").payment, "credits");
    assert.equal(paid("An AP edge challenge may trigger browser rendering at 10 credits instead of 2").payment, "credits");
    assert.equal(paid("Included in plans (developer API keys: 2 credits, no data = no charge).").cost, "paid");
    none("Returns 10 credit scores per user lookup.");
    none("Checks up to 3 credit cards for validity.");
  });
  test("subscription walls", () => {
    paid("Returns a paginated list of airport codes and names. Requires a premium subscription.");
    paid("Bulk export. Needs a paid plan.");
  });
  test("labels without an amount", () => {
    assert.equal(paid("Up to 100 comments per call. Pay per call in stablecoins.").cost, "paid");
    assert.equal(paid("US government data with proof; x402 pay-per-call, no API key").payment, "x402");
  });
});

describe("costFromText: partly paid (some calls free, some not)", () => {
  const partly = (text: string) => assert.equal(costFromText(text)?.cost, "partly_paid", `expected partly_paid: ${text}`);
  test("free tiers and quotas next to a paid path", () => {
    partly("Free tier: 100 calls/day, then $0.01 per call via x402.");
    partly("Freemium. Upgrade for higher limits.");
    partly("The first 50 requests per month are free; after that 1 credit per call.");
    partly("Includes 20 free lookups per day.");
    partly("Searching by `city` is premium only; free-tier requests can use `lat`/`lon`.");
    partly("297 data tools across 90 MCP servers via one gateway. Free trial header; x402 USDC on Base.");
    assert.equal(costFromText("Free tier, x402 USDC micropayments, or API key.")?.payment, "x402");
  });
  test("an upstream API's free-tier rate limit is not a price", () => {
    none("Fetch the top scorers from football-data.org. Free-tier rate limit is 10 requests/minute — cache results client-side.");
    partly("PAID $0.02 per call. Returns a payment requirement until called with a payment header or a free-tier `api_key`.");
  });
  test("a free-tier mention is not a plain free", () => {
    assert.notEqual(costFromText("Free tier available.")?.cost, "free");
  });
});

describe("costFromText: free statements", () => {
  test("explicit free calls", () => {
    free("Free. Tell the people who run this service what worked. No payment, no account.");
    free("Contract summary via public JSON-RPC. Read-only; price 0.0 (free).");
    free("Trading bots available to rent. Free to call. Note: no performance claims.");
    free("Free, no key. LIHTC Year 15 and HUD subsidy expiries.");
    free("FREE: Composite XLM market sentiment in [-1, 1].");
    free("Plan and quota — 0 credits. Costs 0 credits.");
  });
});

describe("costFromText: text about prices or free data is not a cost statement", () => {
  test("data topics", () => {
    none("Search Balenciaga's storefront with price_ascending or price_descending sorting.");
    none("Searches anime by free-text query. Credential-free public anime data from AniList.");
    none("Apple Maps travel-time estimate: live, historic, and free-flow durations.");
    none("Fetch Best Buy product details including model, price, availability, rating.");
    none("Forward-geocode a place via the free OpenStreetMap Nominatim API.");
    none("Real-time analytics on x402 protocol USDC micropayments for MCP endpoints on Base network.");
    none("Get a ranked list of the best x402 pay-per-call services for a task category.");
    none("Find a public pay-per-call tool gateway (Monid).");
    paid("Weather data. Pay-per-call via x402, no API key.");
  });
  test("a conditional 'no charge' next to a price is not free", () => {
    assert.notEqual(costFromText("Returns HTTP 503 (no charge) if upstream is down. $0.10 USDC per call.")?.cost, "free");
  });
});

describe("per-tool and per-server cost", () => {
  test("the tool's own statement wins over the server's", () => {
    const server = serverCostInfo("Paid x402 tools over MCP. Pay-per-call USDC on Base.");
    assert.equal(toolCost("Free. Health check.", server.cost, server.mixed).cost, "free");
    const inherited = toolCost("Compute a SHA-1 hash.", server.cost, server.mixed);
    assert.equal(inherited.cost, "paid");
    assert.equal(inherited.cost_source, "server_description");
  });
  test("a server's free tier makes its silent tools partly paid", () => {
    const server = serverCostInfo("Pay-per-use tool API for AI agents. Free tier, x402 USDC micropayments, or API key.");
    assert.equal(server.mixed, false);
    assert.deepEqual(toolCost("Get the weather.", server.cost, server.mixed), { cost: "partly_paid", payment: "x402", cost_source: "server_description" });
    const pixel = serverCostInfo("Weather, climate, terrain, fire and flood risk data for any point or polygon on Earth. Free tier.");
    assert.equal(toolCost("Terrain for a point.", pixel.cost, pixel.mixed).cost, "partly_paid");
  });
  test("a server with free tools and paid tools leaves silent tools unknown", () => {
    const server = serverCostInfo("Free and paid tools for agents, x402 on Base.");
    assert.equal(server.mixed, true);
    assert.equal(toolCost("Get the weather.", server.cost, server.mixed).cost, "unknown");
  });
  test("a tool's own free tag beats its paid server (real catalog wording)", () => {
    const server = serverCostInfo("Pay-per-call browser rendering and x402 marketplace ranking for AI agents, billed via USDC.");
    assert.equal(toolCost("List the currently available x402 service ranking categories. Free, no payment required.", server.cost, server.mixed).cost, "free");
    assert.equal(toolCost("Service health and 7-day paid-call reliability (paid-but-failed rate) for Vibe Springs. [FREE]", server.cost, server.mixed).cost, "free");
  });
  test("unknown is never rolled up as free; paid only when every tool is", () => {
    assert.equal(summarizeCost([{ cost: "free" }, { cost: "unknown" }], false).cost, "unknown");
    assert.equal(summarizeCost([{ cost: "free" }, { cost: "free" }], false).cost, "free");
    assert.equal(summarizeCost([{ cost: "free" }, { cost: "paid", payment: "x402" }], false).cost, "partly_paid");
    assert.equal(summarizeCost([{ cost: "paid" }, { cost: "unknown" }], false).cost, "partly_paid");
    assert.equal(summarizeCost([{ cost: "unknown" }], true).cost, "partly_paid", "a server-stated free tier");
    assert.deepEqual(summarizeCost([{ cost: "paid", payment: "x402" }], false), { cost: "paid", paid_tools: 1, partly_paid_tools: 0, free_tools: 0, unknown_tools: 0, payment: "x402" });
  });
});

test("ranking: only a failed health check counts; login and unknown are not penalties", () => {
  assert.equal(callabilityFactor({ health_status: "unhealthy" }), 0.6);
  // 2.19: answered without a login but listed nothing ranks lower the same way.
  assert.equal(callabilityFactor({ health_status: "empty" }), 0.6);
  assert.equal(callabilityFactor({ health_status: "unknown" }), 1, "never checked is not a penalty");
  assert.equal(callabilityFactor({ health_status: "healthy", auth_status: "required" } as { health_status: string }), 1);
  assert.equal(callabilityFactor({}), 1);
});

// Login phrasings sampled 2026-12-03 from 240 live servers / 5.5k tools.
describe("loginFromText", () => {
  const is = (text: string, want: string | null) => assert.equal(loginFromText(text), want, text);
  test("no login needed", () => {
    is("Free, no authentication required. Rate limited.", "none");
    is("Check one email's syntax. No login or API key required. Rate limited.", "none");
    is("Free AI agent blueprints for procurement and onboarding. No signup, no API key.", "none");
    is("✅ No API key needed — call this now. Navigator for the full tool surface.", "none");
    is("Lviv public transport MCP: stops, timetables, routes, and live vehicle positions. No API key.", "none");
    is("List every queryable table in one league. No credentials needed. Start here.", "none");
    is("Paid, $0.25 in USDC on Base, settled per call over x402 — no key, no account.", "none");
  });
  test("anonymous use stated outright (3k crawl sample, 2026-12-04)", () => {
    is("Validates first. Works without a key: the scene is then a public 24-hour guest scene.", "none");
    is("Anonymous calls are read-only: a local-mirror miss may query the public source.", "none");
    is("Anonymous callers receive a sign-in prompt. Do not use for global stats.", null);
    is("Return the live board. Free and anonymous callers are denied.", null);
    is("With a logged-in identity (Authorization: Bearer <JWT>) the agent acts AS you; anonymous callers get general answers.", null);
    is("Parse an invoice. A URL must download the file directly without a login.", null);
    is("It is open without an account up to 25 lookups a day.", "none");
  });
  test("API key / token", () => {
    is("Returns usage analytics. Requires `api_key` as a query parameter.", "api_key");
    is("FREE — check your wallet balance. Requires Authorization: Bearer <api_key>.", "api_key");
    is("Vybe Solana API MCP: OpenAPI discovery, doc search, and live API execution via your API key.", "api_key");
    is("NFL/NBA data. Browse free; query with a free API key.", "api_key");
  });
  test("account sign-in", () => {
    is("OAuth-protected Streamable HTTP MCP gateway for image de-identification.", "oauth");
    is("ACCOUNT REQUIRED (free — sign in via GitHub). Needs an account.", "oauth");
    is("Fetch a web page and return its content. Needs an account", "oauth");
  });
  test("either kind, or contradictions", () => {
    is("Fetch a single row. Requires a stat-api sign-in or API key; costs 1 record of quota.", "required");
    is("✅ No API key needed — call this now. Requires an agent API key (Authorization: Bearer or X-API-Key).", null);
  });
  test("topics, lists and conditional requirements are not statements", () => {
    is("Google OAuth Credential Service", null);
    is("OAuth 2.0 token introspection (RFC 7662) for an exchanged token.", null);
    is("`redirectUris`: 1 to 10, matched exactly (no wildcards, no fragments, no credentials).", null);
    is("Only the initial page is available; further pagination requires login and is unsupported.", null);
    is("It cannot price a combination of choices, which requires an account.", null);
    is("List the API keys of the organization. An owner sees every key.", null);
  });
});

describe("tool login: own text, schema, server statement, probe", () => {
  test("a required credential argument is an API key", () => {
    assert.equal(loginFromSchema({ type: "object", properties: { api_key: { type: "string" } }, required: ["api_key"] }), "api_key");
    assert.equal(loginFromSchema({ type: "object", properties: { api_key: { type: "string" } } }), null, "optional key: not a requirement");
    assert.equal(loginFromSchema({ type: "object", properties: { tokens: { type: "number" } }, required: ["tokens"] }), null);
  });
  test("precedence", () => {
    const open = { auth_status: "open", description: "Weather." };
    assert.deepEqual(toolLogin({ description: "Requires an API key." }, open), { login: "api_key", login_source: "tool_description" });
    assert.deepEqual(toolLogin({ description: "Forecast." }, open), { login: "none", login_source: "server_probe" });
    assert.deepEqual(toolLogin({ description: "Forecast." }, { auth_status: "required", auth_methods: "oauth2.1" }), { login: "oauth", login_source: "server_probe" });
    assert.deepEqual(toolLogin({ description: "Forecast." }, { auth_status: "required", description: "No API key." }), { login: "required", login_source: "server_probe" }, "a login wall beats a claim");
    assert.deepEqual(toolLogin({ description: "Forecast." }, { auth_status: "unknown", description: "Data. No API key." }), { login: "none", login_source: "server_description" });
    assert.deepEqual(toolLogin({ description: "Forecast." }, { auth_status: "partial" }), { login: "unknown" });
  });
});

describe("access summary", () => {
  test("counts and tags (kinds of tools a server has)", () => {
    const a = summarizeAccess([
      { cost: "free", login: "none" }, { cost: "paid", login: "none" }, { cost: "unknown", login: "oauth" }, { cost: "partly_paid", login: "unknown" },
    ]);
    assert.equal(a.tools, 4);
    assert.deepEqual(a.tags, ["free", "partly_paid", "paid", "no_login", "oauth"]);
    assert.deepEqual(a.cost, { free: 1, partly_paid: 1, paid: 1, unknown: 1 });
  });
  test("a server without a tool list is tagged from its own labels", () => {
    assert.deepEqual(summarizeAccess([], { cost: "paid", login: "api_key" }).tags, ["paid", "api_key"]);
    assert.deepEqual(summarizeAccess([], { cost: "unknown", login: "unknown" }).tags, []);
  });
  test("label lists: vocabulary, aliases, junk", () => {
    assert.deepEqual(parseLabelList("free, partially-free", COST_STATUSES), ["free", "partly_paid"]);
    assert.deepEqual(parseLabelList(["no_login", "OAuth"], LOGIN_STATUSES), ["none", "oauth"]);
    assert.equal(parseLabelList(["cheap"], COST_STATUSES), undefined);
    assert.equal(parseLabelList(42, COST_STATUSES), undefined);
  });
});

describe("free tier wording that is not a free tier (catalog sample 2026-12-04)", () => {
  const cost = (t: string) => costFromText(t)?.cost ?? "unknown";
  test("a denied free tier or trial is not partly paid", () => {
    assert.equal(cost("Price: USD 0.002 per URL (1-5 URLs per call: USD 0.002-0.01). No free tier."), "paid");
    assert.equal(cost("There is no free trial."), "unknown");
    assert.equal(cost("$0.01 per call via x402, without a free tier."), "paid");
    assert.equal(cost("USDC 0.01 per call."), "paid");
    assert.equal(cost("USD 0 per call."), "free", "a zero amount is free, also with the currency first");
  });
  test("free tiers as a topic are not this call's price", () => {
    assert.equal(cost("Subscribe a webhook to verified free-tier changes. When a watched tool's allowance changes, we call you."), "unknown");
    assert.equal(cost("Returns pricing model, price, free tier and auth type for a listed API."), "unknown");
    assert.equal(cost("Answers questions such as whether a provider has a free API, whether its free tier is still on as of verified_at."), "unknown");
    assert.equal(cost("Compare free trial lengths of SaaS products."), "unknown");
  });
  test("other products' free tiers and field lists are topics too", () => {
    assert.equal(cost("Fact-check a circulating claim about an AI tool's free tier against the verified record."), "unknown");
    assert.equal(cost("List recently verified changes to AI free tiers - which vendor changed what. Vendors do not announce when they cut or restructure a free tier."), "unknown");
    assert.equal(cost("Agent-operated. Free tiers, trial credits and discounts on AI APIs, each dated when verified"), "unknown");
    assert.equal(cost("Find verified APIs and MCP servers for AI agents: auth, free tier, MCP endpoint, docs"), "unknown");
    assert.equal(cost("Searches the help content (what it is, MCP setup, free tier, AI training, pricing)."), "unknown");
    assert.equal(cost("List recent paid transactions (excludes free-tier rows), newest first."), "unknown");
    assert.equal(cost("Builds a pricing page: price, plan name, optional free tier, a coupon."), "unknown");
    assert.equal(cost("Median first paid tier, free-tier prevalence, and paywalled capabilities."), "unknown");
  });
  test("a call that moves no money is not therefore free", () => {
    assert.equal(cost("It is a calculation only; no payment is made."), "unknown");
    assert.equal(cost("It holds no appointment, creates no booking, takes no payment and needs no personal details."), "unknown");
    assert.equal(cost("A human completes it once (no charge is made)."), "unknown");
    assert.equal(cost("No account, no key, no cost."), "free");
    assert.equal(cost("Creates no charge."), "free");
  });
  test("a stated price is never read as $0, and a free sample next to a price is partly paid (N4, 2026-12-07)", () => {
    // The decimal point of "$0.03" used to end a "closing price" match as "$0.", read as free.
    assert.equal(cost("PAID over x402 inside this tool call (USDC on Base or Arc, $0.03 per lead returned, flat, with or without an email; default 3 leads = $0.09; set sample=true for 3 free leads first; the PaymentRequired quotes the exact total; no leads, no charge): local businesses by category."), "partly_paid");
    assert.equal(cost("Real-time crypto prices, multichain gas, DeFi TVL. x402 pay-per-call, $0.001, no API key."), "paid");
    assert.equal(cost("Read live Base ETH and USDC balance of one address. Returns a free sample plus the paid URL, $0.01 via x402."), "partly_paid");
    assert.equal(cost("Pre-trade risk verdict, $0.01."), "paid");
    assert.equal(cost("Returns 10 free fonts for a design brief."), "unknown", "free things as the topic, with no price, say nothing");
  });
  test("zero within a pool, credits otherwise, is partly paid", () => {
    assert.equal(cost("Generations cost 0 credits within the daily fair-use pool; otherwise this consumes credits from the account."), "partly_paid");
    assert.equal(cost("Price: $0.000 USDC per call"), "free");
  });
  test("credit exchange rates and the user's budget are not a price", () => {
    assert.equal(cost("Get the current credits balance for the account. 1 credit = R$1."), "unknown");
    assert.equal(cost("Your remaining credits. 1 credit = 1 page of bank statement processing."), "unknown");
    assert.equal(cost("Use when the user is willing to pay per use. Browsing is free and needs no key."), "free");
    assert.equal(cost("Registers an account for paid API endpoints. Returns initial free credits (100 credits = 100 calls). Pricing: Free."), "free");
    assert.equal(cost("Make a QR code for any text. Price: free. Errors are not charged."), "free");
  });
  test("a free public API or a standalone 'free to use' is free; usage rights are not", () => {
    assert.equal(cost("Free public API. WHOIS / RDAP lookup for a domain."), "free");
    assert.equal(cost("Check the user's current credit balance and plan. Free to use."), "free");
    assert.equal(cost("Lists support options. Always free to use. Only configured payment methods are listed."), "free");
    assert.equal(cost("Returns the generated component code. Recipe code is free to use."), "unknown");
    assert.equal(cost("Images for posts. Free to use when talking about the brand (label paid posts)."), "unknown");
    assert.equal(cost("Check whether a name is free to use as the local part of an address."), "unknown");
  });
  test("free unless, or N named free calls, is partly paid", () => {
    assert.equal(cost("Returns the link. Free unless a brief is generated (~0.5 credit)."), "partly_paid");
    assert.equal(cost("Paid URL: 0.10 USDC per call on Base using x402, under the existing shared 10 signed-wallet free calls over rolling 30 days."), "partly_paid");
  });
  test("a call outside the free tier is paid", () => {
    assert.equal(cost("Needs an API key (1 credit per call on prepaid API credits); not part of the free tier."), "paid");
  });
  test("real free tiers still count", () => {
    assert.equal(cost("Search statutes and court rulings. Free tier."), "partly_paid");
    assert.equal(cost("Convert any URL to clean Markdown. Free tier: 10/day. Unlimited via Gumroad license."), "partly_paid");
    assert.equal(cost("Coil Live is a subscription with a 7-day free trial; subscribers connect the connector."), "partly_paid");
    assert.equal(cost("Price: $0.005 a call (3 free calls a day without an API key)."), "partly_paid");
    assert.equal(cost("Free tier: 10 calls/day, no API key needed."), "partly_paid");
    assert.equal(cost("AI-native CRM. 37 tools: pipeline, leads. EU-hosted, free tier"), "partly_paid");
    assert.equal(cost("Read-only, never modifies the file. Free tier: up to 5 files per merge"), "partly_paid");
  });
});

describe("one endpoint, several registry listings", () => {
  test("tracking parameters and trailing slashes do not make a new endpoint", () => {
    assert.equal(canonicalEndpoint("https://Pinloft.example.dev/mcp?via=mcp-registry"), "pinloft.example.dev/mcp");
    assert.equal(canonicalEndpoint("https://pinloft.example.dev/mcp/"), "pinloft.example.dev/mcp");
    assert.equal(canonicalEndpoint("https://mcp.apify.com/?tools=a/b&utm_source=x"), "mcp.apify.com/?tools=a%2Fb", "a real parameter keeps listings apart");
    assert.equal(canonicalEndpoint("ftp://x"), null);
  });
  test("listings of the same endpoint merge even with a tiny tool set", () => {
    const tools = { tools: [{ name: "geocode" }, { name: "reverse" }] };
    const { hits, merged } = mergeSameEndpoint([
      { mcp_name: "reg/a", base_url: "https://pinloft.example.dev/mcp?via=mcp-registry", capabilities: tools },
      { mcp_name: "reg/other", base_url: "https://other.example/mcp", capabilities: tools },
      { mcp_name: "reg/b", base_url: "https://pinloft.example.dev/mcp", capabilities: tools },
    ]);
    assert.equal(merged, 1);
    assert.deepEqual(hits.map((h) => h.mcp_name), ["reg/a", "reg/other"]);
    assert.deepEqual(hits[0].also_listed_as, ["reg/b"]);
  });
});

describe("mass-produced listings on one host", () => {
  const generic = ["utc-time", "timezone", "validate-json", "normalize-url", "web-fetch", "weather-hint", "wiki-title-ok", "calc-eval"];
  const listing = (id: string, first: string, host = "sensor.example.dev") => ({
    mcp_name: `reg/${id}`, base_url: `https://${host}/s/${id}/mcp`,
    capabilities: { tools: [first, ...generic].map((name) => ({ name })) },
  });
  test("different addresses are never merged, however alike their tools are", () => {
    const editions = ["europe", "australia"].map((id) => ({
      mcp_name: `reg/${id}`, base_url: `https://${id}ref.example/mcp`,
      capabilities: { tools: ["get_public_holidays", "is_business_day", "next_holiday"].map((name) => ({ name })) },
    }));
    const family = [listing("cc-kr", "cc-kr"), listing("cc-be", "cc-be"), listing("argon", "argon2id-ok")];
    const { hits, merged } = mergeSameEndpoint([...editions, ...family]);
    assert.equal(merged, 0);
    assert.deepEqual(hits.map((h) => h.mcp_name), ["reg/europe", "reg/australia", "reg/cc-kr", "reg/cc-be", "reg/argon"]);
  });
  test("a family of 3+ near copies moves down, but stays findable", () => {
    const fam = ["cc-kr", "cc-be", "cc-ru", "argon"].map((id) => listing(id, id));
    const real = ["a", "b", "c", "d", "e", "f"].map((id) => ({ mcp_name: `reg/${id}`, base_url: `https://${id}.example.com/mcp` }));
    const { hits, massListed } = mergeSameEndpoint([fam[0], real[0], fam[1], fam[2], fam[3], ...real.slice(1)]);
    assert.equal(massListed.size, 4, "every member of the family is marked");
    const order = demoteMassListings(hits, massListed, 5).map((h) => h.mcp_name);
    assert.deepEqual(order, ["reg/a", "reg/b", "reg/c", "reg/d", "reg/e", "reg/cc-kr", "reg/f", "reg/cc-be", "reg/cc-ru", "reg/argon"]);
    assert.equal(mergeSameEndpoint([fam[0], fam[1], real[0]]).massListed.size, 0, "two near copies are not a family");
    const toolless = { mcp_name: "reg/tab-ok", base_url: "https://sensor.example.dev/s/tab-ok/mcp" };
    const r = mergeSameEndpoint([toolless, ...fam, real[0]]);
    assert.ok(r.massListed.has(r.hits[0]), "a listing without tools on the family's host is part of it");
    assert.ok(!r.massListed.has(r.hits.find((h) => h.mcp_name === "reg/a")!), "other hosts are not");
  });
  test("tool-less listings with the same description on one host are a family", () => {
    const stub = (id: string, host = "sensor.example.dev") => ({ mcp_name: `reg/${id}`, base_url: `https://${host}/s/${id}/mcp`, description: 'Provides the "weather-hint" tool — Current temperature for a city.' });
    const r = mergeSameEndpoint([stub("http-406"), stub("util-049"), stub("cc-x"), stub("cc-y"), stub("z", "other.example.dev")]);
    assert.equal(r.merged, 0);
    assert.deepEqual(r.hits.map((h) => h.mcp_name), ["reg/http-406", "reg/util-049", "reg/cc-x", "reg/cc-y", "reg/z"]);
    assert.ok(r.massListed.has(r.hits[0]) && r.massListed.has(r.hits[3]) && !r.massListed.has(r.hits[4]));
    assert.equal(canonicalEndpoint("https://x.netlify.app/api/mcp?registry=domain_v1_1"), "x.netlify.app/api/mcp");
  });
  test("the same tools on different hosts, or different tools on one host, stay apart", () => {
    assert.equal(mergeSameEndpoint([listing("a", "cc-kr"), listing("b", "cc-be", "other.example.dev")]).merged, 0);
    const apify = (id: string, tools: string[]) => ({ mcp_name: `reg/${id}`, base_url: `https://mcp.apify.com/?tools=${id}`, capabilities: { tools: tools.map((name) => ({ name })) } });
    assert.equal(mergeSameEndpoint([
      apify("whois", ["whois", "rdap", "dns", "age", "registrar"]),
      apify("maps", ["geocode", "reverse", "route", "places", "tiles"]),
    ]).merged, 0);
  });
});

describe("x402 as this service's payment", () => {
  test("a bare label or 'uses/accepts/requires x402' is paid", () => {
    for (const t of ["Live FX, stocks, Stripe payments. x402 micropayments.", "Shorten URLs. x402 micropayment.", "Uses x402 micropayments (USDC on Base).", "Requires an x402 payment."]) {
      assert.deepEqual(costFromText(t), { cost: "paid", payment: "x402" }, t);
    }
  });
  test("x402 as a topic is not a price", () => {
    for (const t of ["Find merchants that accept x402 payments.", "Analytics on x402 micropayments across chains.", "Lists services that use x402 payments"]) {
      assert.equal(costFromText(t), null, t);
    }
  });
});

describe("filters meet what the agent asked for", () => {
  test("no_login drops a server whose every tool needs a key, even if the probe listed them", () => {
    const keyed = { mcp_name: "qr", auth_status: "open", capabilities: { tools: [{ name: "generate_qr", login: "api_key" }, { name: "scan_stats", login: "api_key" }] } };
    const mixed = { mcp_name: "mix", auth_status: "open", capabilities: { tools: [{ name: "a", login: "api_key" }, { name: "b", login: "unknown" }] } };
    assert.equal(passesFilters(keyed as any, { noLogin: true }), false);
    assert.equal(passesFilters(mixed as any, { noLogin: true }), true);
    assert.equal(passesFilters({ mcp_name: "t", auth_status: "open", base_url: "https://mcp.odichat.app/mcp?token={token}" } as any, { noLogin: true }), false, "a credential in the URL template");
    assert.equal(passesFilters({ mcp_name: "r", auth_status: "open", base_url: "https://mcp.routebase.dev/?region={region}" } as any, { noLogin: true }), true);
  });
  test("exclude_paid marks a server whose tools for the query are all paid", () => {
    const hit = { mcp_name: "qm", capabilities: { tools: [{ name: "qr_generate", description: "QR code PNG", cost: "paid" }, { name: "generate_uuid", description: "UUIDs", cost: "free" }] } };
    const about = (t: any) => /qr/i.test(`${t.name} ${t.description}`);
    assert.equal(passesOnRelevantTool(hit as any, { excludePaid: true }, about), false);
    assert.equal(passesOnRelevantTool(hit as any, { excludePaid: true }, () => false), true, "no tool about the query: not judged");
  });
});

test("a capitalised FREE label and 'FREE (no wallet needed)' are free; 'FREE tier' is not", () => {
  assert.deepEqual(costFromText("FREE bounded source trial. Read a public Wikipedia article."), { cost: "free" });
  assert.deepEqual(costFromText("FREE (no wallet needed): generate UUID v4 values."), { cost: "free" });
  assert.deepEqual(costFromText("FREE sample: 15-minute delayed candles."), { cost: "free" });
  assert.notDeepEqual(costFromText("FREE tier: 100 calls per day, then $0.01 per call."), { cost: "free" });
  assert.equal(costFromText("Free weather data for any city."), null, "lower-case 'free' data is a topic");
});

describe("negations are never read as the thing they negate", () => {
  test("'not free' is not free", () => {
    for (const t of [
      "Calls are not free of charge.", "Not free to call.", "This tool isn't free.", "No longer free since 2025.",
      "Not a free service.", "Never free.", "Not completely free.", "Not available for free.",
    ]) assert.notEqual(costFromText(t)?.cost, "free", t);
    assert.equal(costFromText("Not free: requires a paid plan.")?.cost, "paid");
    assert.equal(costFromText("Free? No. It costs $0.01 per call.")?.cost, "paid");
    // The plain statements still count.
    free("Free to use."); free("Free. No payment required.");
    assert.equal(costFromText("This API is free of charge for the first 100 calls.")?.cost, "partly_paid");
    // "free-form" / "free text" are not the word free.
    assert.equal(costFromText("Free. Not free-form: pick one of the listed values.")?.cost, "free");
  });

  test("'does not require an API key' is no login, not an API key", () => {
    for (const t of [
      "Does not require an API key.", "You do not need an API key.", "Doesn't need login.", "Requires no API key.",
      "Requires no login.", "Not requiring an API key", "Does not require authentication.", "Never requires an account.",
    ]) assert.equal(loginFromText(t), "none", t);
    // Mixed statements stay unknown instead of guessing.
    assert.equal(loginFromText("Does not require an API key for public data but requires an access token for private data."), null);
  });

  test("'requires authentication' says a login is needed, not which kind", () => {
    assert.equal(loginFromText("Requires authentication."), "required");
    assert.equal(loginFromText("Authentication required."), "required");
    assert.equal(loginFromText("Further pagination requires authentication."), null, "applies to more than this call");
    assert.equal(loginFromText("Requires an API key. Authentication required."), "api_key");
  });
});

describe("the compact schema settles login like the raw schema (production keeps only the compact form)", () => {
  test("a required credential argument at the top level", () => {
    assert.equal(loginFromCompactSchema("input: { api_key: string(required), q: string }"), "api_key");
    assert.equal(loginFromCompactSchema("input: { q: string, access_token: string(required) }"), "api_key");
    assert.equal(loginFromCompactSchema("input: { q: string, token: string }"), null, "optional");
    assert.equal(loginFromCompactSchema("input: { q: string(required), filters: object<token: string(required)>(required) }"), null, "nested arguments are not the call's credential");
    assert.equal(loginFromCompactSchema("input: { page_token: string(required) }"), null, "a pagination token is not a credential");
    assert.equal(loginFromCompactSchema("input: freeform object"), null);
    assert.equal(loginFromCompactSchema(undefined), null);
    assert.equal(toolLogin({ description: "Looks up.", compact_schema: "input: { api_key: string(required) }" }, {}).login_source, "input_schema");
    assert.equal(toolLogin({ description: "Looks up.", compactSchema: "input: { secret: string(required) }" }, {}).login, "api_key");
  });
});

describe("openQuestions: what the rules and facts leave to a decision model", () => {
  test("settled labels are not asked", () => {
    assert.deepEqual(openQuestions({ description: "Free. No API key needed." }, {}), []);
    assert.deepEqual(openQuestions({ description: "Costs $0.01 via x402." }, {}), ["login"]);
    assert.deepEqual(openQuestions({ description: "Requires an API key." }, {}), ["cost"]);
    assert.deepEqual(openQuestions({ description: "Looks things up." }, {}), ["cost", "login"]);
    assert.deepEqual(openQuestions({ description: "Looks things up.", compact_schema: "input: { api_key: string(required) }" }, {}), ["cost"]);
    assert.deepEqual(openQuestions({ description: "Looks things up." }, { description: "Pay-per-call USDC on Base.", auth_status: "open" }), [], "server-wide cost statement and a probe that got through");
    assert.deepEqual(openQuestions({ description: "Looks things up." }, { auth_status: "partial" }), ["cost", "login"], "a partial probe does not say which tools need the login");
    assert.deepEqual(openQuestions({ description: "Looks things up." }, { description: "Some tools are free, some paid." }), ["cost", "login"], "a server with free and paid tools leaves silent tools open");
    assert.deepEqual(openQuestions({ description: "Not free to call." }, {}), ["cost", "login"], "a negated statement settles nothing");
  });
});
