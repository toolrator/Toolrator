/**
 * Access filters and the agent-written `where` condition on search results:
 * filters narrow tools inside servers, every server says what kinds of tools
 * it has, and a malformed condition is rejected with a usable message.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { compactSearchResult, filterFullResult, HOW_TO_USE } from "../src/agent-output.js";
import { matchWhere, validateWhere, WhereError } from "../src/where.js";

const tool = (name: string, cost: string, login: string, description = `${name} tool`, extra: Record<string, unknown> = {}) =>
  ({ name, description, cost, login, compact_schema: "input: { q: string(required) }", ...extra });

const raw = {
  total: 3,
  hits: [
    {
      mcp_name: "reg/weather", display_name: "Weather", description: "Forecasts", base_url: "https://w.example/mcp",
      auth_status: "open", health_status: "healthy",
      cost: { cost: "partly_paid" },
      capabilities: { tools: [
        tool("forecast_free", "free", "none", "Free forecast", { annotations: { readOnlyHint: true } }),
        tool("forecast_pro", "paid", "none", "Paid forecast"),
        tool("alerts", "unknown", "none"),
        tool("history", "partly_paid", "api_key"),
        tool("admin", "unknown", "oauth"),
      ] },
    },
    {
      mcp_name: "reg/locked", display_name: "Locked", description: "Needs login", base_url: "https://l.example/mcp",
      auth_status: "required", health_status: "healthy",
      capabilities: { tools: [{ name: "secret_forecast", description: "forecast" }] }, // an engine without per-tool labels
    },
    {
      mcp_name: "reg/nolist", display_name: "No list", description: "Tools unknown", base_url: "https://n.example/mcp",
      auth_status: "open", health_status: "unhealthy", cost: { cost: "free" },
    },
  ],
  toolHits: [
    { ...tool("geo_free", "free", "none"), server_mcp_name: "reg/elsewhere", server_display_name: "Elsewhere", server_base_url: "https://e.example/mcp" },
    { ...tool("geo_paid", "paid", "none"), server_mcp_name: "reg/elsewhere2", server_display_name: "Elsewhere 2", server_base_url: "https://e2.example/mcp" },
  ],
};
const ids = (out: any) => out.results.map((r: any) => r.id);

describe("access summary on every server", () => {
  test("has = kinds of tools; counts when not all tools are listed", () => {
    const out: any = compactSearchResult(raw as any, "forecast", 0);
    const weather = out.results[0];
    assert.deepEqual(weather.has, ["free", "partly_paid", "paid", "no_login", "oauth", "api_key"]);
    assert.equal(weather.tool_count, 5);
    assert.match(weather.tools_by_access, /^5 tools — cost: 2 unknown, 1 free, 1 paid, 1 partly_paid · login: 3 none, 1 api_key, 1 oauth$/);
    const locked = out.results[1];
    assert.deepEqual(locked.has, ["login_required"], "an engine without per-tool login: the server probe applies to its tools");
    assert.match(locked.relevant_tools[0].before_call, /needs a sign-in of an unstated kind/);
  });
  test("the field guide comes once, on request", () => {
    assert.equal((compactSearchResult(raw as any, "x", 0) as any).how_to_use, HOW_TO_USE);
    assert.equal((compactSearchResult(raw as any, "x", 0, { includeHelp: false }) as any).how_to_use, undefined);
  });
  test("names view: servers only", () => {
    const out: any = compactSearchResult(raw as any, "forecast", 0, { view: "names", includeHelp: false });
    assert.equal(out.results[0].relevant_tools, undefined);
    assert.equal(out.results[0].tools_by_access, undefined);
    assert.equal(out.other_matching_tools, undefined);
    assert.ok(JSON.stringify(out).length < JSON.stringify(compactSearchResult(raw as any, "forecast", 0, { includeHelp: false })).length / 2);
  });
});

describe("cost / login / auth filters narrow tools inside servers", () => {
  test("cost: only free and partly paid tools are offered", () => {
    const out: any = compactSearchResult(raw as any, "forecast", 0, { cost: ["free", "partly_paid"], toolsPerServer: 10 });
    assert.deepEqual(ids(out), ["reg/weather", "reg/nolist"], "locked has only unknown-cost tools; nolist is judged by its own label");
    assert.deepEqual(out.results[0].relevant_tools.map((t: any) => t.name), ["forecast_free", "history"]);
    assert.equal(out.results[0].tools_matching_filter, 2);
    assert.deepEqual(out.other_matching_tools.map((t: any) => t.name), ["geo_free"]);
    assert.equal(out.filtered_out, 1);
  });
  test("login: only tools callable without credentials", () => {
    const out: any = compactSearchResult(raw as any, "forecast", 0, { login: ["none"], toolsPerServer: 10 });
    assert.deepEqual(out.results[0].relevant_tools.map((t: any) => t.name), ["forecast_free", "forecast_pro", "alerts"]);
    assert.ok(!ids(out).includes("reg/locked"));
  });
  test("a cost filter says that it matches single tools, not whole servers", () => {
    const note = /per tool.*at least one of its tools.*may cost money/;
    for (const opts of [{ cost: ["free"] }, { excludePaid: true }]) {
      assert.match((compactSearchResult(raw as any, "forecast", 0, opts) as any).cost_filter_note, note);
      assert.match((filterFullResult(raw as any, 0, opts) as any).cost_filter_note, note);
    }
  });
  test("no cost note without a cost filter, or without results", () => {
    for (const opts of [{}, { login: ["none"] }, { login: ["oauth"] }]) {
      assert.equal((compactSearchResult(raw as any, "forecast", 0, opts) as any).cost_filter_note, undefined, JSON.stringify(opts));
      assert.equal((filterFullResult(raw as any, 0, opts) as any).cost_filter_note, undefined, JSON.stringify(opts));
    }
  });
});

describe("where", () => {
  test("tool and server fields, operators, logic", () => {
    const run = (where: any) => compactSearchResult(raw as any, "forecast", 0, { where: validateWhere(where), toolsPerServer: 10, includeHelp: false }) as any;
    assert.deepEqual(run({ "tool.read_only": true }).results.map((r: any) => r.relevant_tools.map((t: any) => t.name)), [["forecast_free"]]);
    assert.deepEqual(ids(run({ "server.health": "unhealthy" })), ["reg/nolist"]);
    assert.deepEqual(ids(run({ "server.tags": "login_required" })), ["reg/locked"], "array fields match by membership");
    const regex = run({ "tool.name": { $regex: "^forecast_" }, "tool.cost": { $ne: "paid" } });
    assert.deepEqual(regex.results[0].relevant_tools.map((t: any) => t.name), ["forecast_free"]);
    const or = run({ $or: [{ "tool.login": "oauth" }, { "tool.cost": "free" }] });
    assert.deepEqual(or.results[0].relevant_tools.map((t: any) => t.name), ["forecast_free", "admin"]);
    assert.deepEqual(ids(run({ "server.tool_count": { $gte: 5 } })), ["reg/weather"]);
    assert.deepEqual(ids(run({ "server.description": { $contains: "LOGIN" } })), ["reg/locked"], "case-insensitive");
  });
  test("local filtering trims to limit and continues after the last result looked at", () => {
    const out: any = compactSearchResult(raw as any, "f", 0, { where: validateWhere({ "server.health": "healthy" }), limit: 1, includeHelp: false });
    assert.deepEqual(ids(out), ["reg/weather"]);
    assert.equal(out.next_offset, 1);
  });
  test("malformed conditions are rejected with what to write instead", () => {
    const bad = (w: unknown, re: RegExp) => assert.throws(() => validateWhere(w), (e: unknown) => e instanceof WhereError && re.test(e.message));
    bad("free", /JSON object/);
    bad({ cost: "free" }, /unknown field "cost": use server\.<.*> or tool\.</);
    bad({ "tool.cost": { $like: "f" } }, /unknown operator \$like/);
    bad({ "tool.cost": { $in: "free" } }, /\$in takes an array/);
    bad({ "tool.name": { $regex: "(a+)+$" } }, /nested quantifiers/);
    bad({ "tool.name": { $regex: "(" } }, /invalid \$regex/);
    bad({ $or: [] }, /non-empty array/);
    let deep: any = { "tool.cost": "free" };
    for (let i = 0; i < 12; i++) deep = { $and: [deep] };
    bad(deep, /nested too deeply/);
  });
  test("matchWhere: comparisons only between like types", () => {
    assert.equal(matchWhere({ "server.tool_count": { $gt: "3" } }, { server: { tool_count: 5 } }), false);
    assert.equal(matchWhere({ "tool.cost": { $exists: false } }, { server: {} }), true);
    assert.equal(matchWhere({ "server.tags": { $size: 2 } }, { server: { tags: ["a", "b"] } }), true);
    assert.equal(matchWhere({ "tool.cost": { $not: { $in: ["paid"] } } }, { server: {}, tool: { cost: "free" } }), true);
  });
});

import { argumentProblems, connectionProblem, plainUpstreamText, tidyPassthroughResult } from "../src/agent-output.js";

describe("token savings and plain errors in passthrough results", () => {
  test("structuredContent equal to the text is sent once", () => {
    const data = { city: "Berlin", temp: 3.5, tags: ["a"] };
    const out: any = tidyPassthroughResult({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data });
    assert.deepEqual(out.structuredContent, data);
    assert.equal(out.content[0].text, "(same data as structuredContent)");
    const differs: any = tidyPassthroughResult({ content: [{ type: "text", text: "It is 3.5°C in Berlin" }], structuredContent: data });
    assert.equal(differs.content[0].text, "It is 3.5°C in Berlin", "prose is kept");
  });
  test("unknown and missing arguments are flagged", () => {
    const schema = { type: "object", properties: { q: { type: "string" }, limit: { type: "number" } }, required: ["q"] };
    assert.deepEqual(argumentProblems(schema, { address: "1600 Pennsylvania Ave" }), { unknown_arguments: ["address"], missing_arguments: ["q"] });
    assert.equal(argumentProblems(schema, { q: "x", limit: 2 }), null);
    assert.equal(argumentProblems({ ...schema, additionalProperties: true }, { q: "x", extra: 1 }), null);
    assert.equal(argumentProblems({ type: "object" }, { anything: 1 }), null, "no properties declared: nothing to compare");
  });
  test("a CDN's HTML 429 page is rate limiting, not a TLS error", () => {
    const page = '<!DOCTYPE html><!--[if lt IE 7]> <html class="no-js ie6 oldie"> <![endif]--><head><title>Access denied | site used Cloudflare to restrict access</title><link href="/cdn-cgi/styles/cf.errors.css"><style>.ssl{}</style></head><body><h1>Error 1015</h1><p>You are being rate limited</p></body></html>';
    assert.match(connectionProblem(`Streamable HTTP error: Error POSTing to endpoint (HTTP 429): ${page}`, "https://x.workers.dev/mcp")!, /rate limiting requests \(HTTP 429\)/);
    assert.match(plainUpstreamText(page), /^HTML error page "Access denied \| site used Cloudflare to restrict access": .*Error 1015 You are being rate limited/);
    assert.ok(!/<|IE 7/.test(plainUpstreamText(page)));
    assert.match(connectionProblem("unable to verify the first certificate; code UNABLE_TO_VERIFY_LEAF_SIGNATURE", "https://a.b/mcp")!, /TLS\/certificate/);
    assert.match(connectionProblem("Error POSTing to endpoint (HTTP 502): Bad Gateway", "https://a.b/mcp")!, /server error/);
  });
});

describe("match quality", () => {
  test("results that mention no query word are flagged as a weak match", () => {
    const out: any = compactSearchResult(raw as any, "xqzv blorp", 0, { includeHelp: false });
    assert.match(out.match_quality, /^weak/);
    assert.equal((compactSearchResult(raw as any, "forecasts", 0, { includeHelp: false }) as any).match_quality, undefined);
    assert.equal((compactSearchResult(raw as any, "secret forecasting", 0, { includeHelp: false }) as any).match_quality, undefined, "stems match forecasting/forecast");
  });
  test("a filter met only by unrelated tools is flagged per server and, when it is every result, overall", () => {
    const marked = { ...raw, hits: raw.hits.slice(0, 1).map((h) => ({ ...h, filter_match: "other_tools" })) };
    const out: any = compactSearchResult(marked as any, "forecasts", 0, { includeHelp: false, cost: ["free"] });
    assert.equal(out.results[0].filter_match, "other_tools");
    assert.match(out.match_quality, /only with unrelated tools/);
    const mixed = { ...raw, hits: [marked.hits[0], { ...raw.hits[1] }] };
    const some: any = compactSearchResult(mixed as any, "forecasts", 0, { includeHelp: false, cost: ["free", "unknown"] });
    assert.equal(some.match_quality, undefined, "one real match is enough");
    const unfiltered: any = compactSearchResult(marked as any, "forecasts", 0, { includeHelp: false });
    assert.equal(unfiltered.results[0].filter_match, undefined, "no filter, no marker");
  });
});

describe("paging under local filters: more results yes/no, never a count", () => {
  test("a where filter that trims the page still says there is more, and explains short pages", () => {
    const big = { ...raw, total: 359 };
    const out: any = compactSearchResult(big as any, "forecast", 0, { where: validateWhere({ "server.health": "unhealthy" }), limit: 3 });
    assert.deepEqual(ids(out), ["reg/nolist"]);
    assert.equal(out.total, undefined);
    assert.equal(out.total_before_local_filter, undefined);
    assert.equal(out.more_results, true);
    assert.equal(out.next_offset, 3);
    assert.match(out.paging_note, /short or empty/);
  });
  test("without local drops: no count either, no paging note", () => {
    const out: any = compactSearchResult({ ...raw, total: 359 } as any, "forecast", 0, { limit: 3 });
    assert.equal(out.total, undefined);
    assert.equal(out.more_results, true);
    assert.equal(out.paging_note, undefined);
  });
  test("the last page says there is nothing more", () => {
    const out: any = compactSearchResult({ ...raw, total: raw.hits.length } as any, "forecast", 0, {});
    assert.equal(out.more_results, false);
    assert.equal(out.next_offset, undefined);
  });
});

describe("where on tool fields marks off-topic servers", () => {
  test("a server that passes only with tools unrelated to the query is marked other_tools", () => {
    const fx = {
      total: 2,
      hits: [
        { mcp_name: "reg/news", display_name: "Live Finance", description: "Markets", base_url: "https://n.example/mcp", auth_status: "open",
          capabilities: { tools: [tool("web_news_headlines", "free", "none", "Latest news headlines"), tool("fx_convert", "paid", "none", "Convert currency at the exchange rate")] } },
        { mcp_name: "reg/fx", display_name: "Rates", description: "FX", base_url: "https://f.example/mcp", auth_status: "open",
          capabilities: { tools: [tool("get_exchange_rate", "free", "none", "Exchange rate between two currencies")] } },
      ],
    };
    const out: any = compactSearchResult(fx as any, "exchange rate", 0, { where: validateWhere({ "tool.cost": "free" }) });
    assert.equal(out.results[0].filter_match, "other_tools");
    assert.equal(out.results[1].filter_match, undefined);
  });
});

test("$regex takes MongoDB habits: (?i) and $options", () => {
  const w = validateWhere({ "tool.name": { $regex: "(?i)GEOCOD|search_location", $options: "i" } });
  assert.equal(matchWhere(w, { tool: { name: "geocode_address" } } as any), true);
  assert.throws(() => validateWhere({ "tool.name": { $regex: "x", $options: "g" } }), /\$options/);
});

describe("where applies to detail 'full' too", () => {
  const readOnly = { where: validateWhere({ "tool.read_only": true }) };

  test("only matching servers and tools remain, each in its original full form", () => {
    const out: any = filterFullResult(raw as any, 0, readOnly);
    assert.deepEqual(out.hits.map((h: any) => h.mcp_name), ["reg/weather"]);
    assert.deepEqual(out.hits[0].capabilities.tools, [raw.hits[0].capabilities!.tools[0]]);
    assert.deepEqual(out.toolHits, [], "tool matches that are not read-only are dropped as well");
    assert.equal(out.filtered_out, 2);
    assert.equal(out.total, undefined);
    assert.equal(out.total_before_local_filter, 3);
    assert.equal(raw.hits[0].capabilities!.tools.length, 5, "the engine's answer is not modified");
  });

  test("trims to limit and says where to continue", () => {
    const out: any = filterFullResult(raw as any, 0, { where: validateWhere({ "server.health": "healthy" }), limit: 1 });
    assert.deepEqual(out.hits.map((h: any) => h.mcp_name), ["reg/weather"]);
    assert.equal(out.next_offset, 1);
  });

  test("an empty answer says the filter caused it", () => {
    const out: any = filterFullResult(raw as any, 0, { where: validateWhere({ "tool.name": "nope" }) });
    assert.deepEqual(out.hits, []);
    assert.match(out.no_results, /nothing passed where/);
  });
});

describe("misspelled where fields", () => {
  test("are rejected with the list of real fields instead of matching nothing", () => {
    for (const key of ["tool.readonly", "server.has", "tool.input.city", "server.toString", "tool."]) {
      assert.throws(
        () => validateWhere({ [key]: true }),
        (e: unknown) => e instanceof WhereError && e.message.includes(`unknown field "${key}"`) && e.message.includes("read_only"),
        key,
      );
    }
    assert.throws(() => validateWhere({ $or: [{ "tool.cost": "free" }, { "tool.readonly": true }] }), WhereError, "also inside $or");
  });
});

describe("tools_per_server applies to detail 'full' too", () => {
  test("keeps the tools most relevant to the query, in their full form", () => {
    const out: any = filterFullResult(raw as any, 0, { toolsPerServer: 1, query: "alerts" });
    assert.deepEqual(out.hits[0].capabilities.tools, [raw.hits[0].capabilities!.tools[2]]);
    assert.equal(out.hits.length, 3, "no server is dropped by it");
    assert.equal(out.filtered_out, undefined);
  });
  test("0 lists no tools, also not as single tool matches of a listed server", () => {
    const withMatch = { ...raw, toolHits: [{ name: "alerts", server_mcp_name: "reg/weather" }] };
    const out: any = filterFullResult(withMatch as any, 0, { toolsPerServer: 0 });
    assert.deepEqual(out.hits[0].capabilities.tools, []);
    assert.deepEqual(out.toolHits, []);
  });
});

describe("a filter about the server also covers single tool matches of other servers", () => {
  const extra = (health?: string) => ({ ...tool("geo", "free", "none"), server_mcp_name: `reg/${health ?? "unchecked"}`, server_display_name: "Other", server_base_url: "https://o.example/mcp", ...(health ? { server_health_status: health } : {}) });
  const fx = { ...raw, toolHits: [extra("healthy"), extra("unhealthy"), extra()] };
  const names = (where: unknown) => ((compactSearchResult(fx as any, "geo", 0, { where: validateWhere(where) }) as any).other_matching_tools ?? []).map((t: any) => t.server);
  const targets = (where: unknown) => (filterFullResult(fx as any, 0, { where: validateWhere(where) }) as any).toolHits.map((t: any) => t.server_mcp_name);

  test("a known server fact is checked", () => {
    assert.deepEqual(targets({ "server.health": "healthy" }), ["reg/healthy"], "unknown health does not count as healthy");
    assert.equal(names({ "server.health": "healthy" }).length, 1);
  });
  test("a server fact nobody told us removes the match instead of assuming it", () => {
    for (const where of [{ "server.auth": "open" }, { "server.tool_count": { $lte: 30 } }]) {
      assert.deepEqual(targets(where), [], JSON.stringify(where));
      assert.deepEqual(names(where), [], JSON.stringify(where));
    }
  });
  test("conditions on the tool or the server's name still work", () => {
    assert.equal(targets({ "tool.name": "geo" }).length, 3);
    assert.equal(targets({ "server.name": "Other" }).length, 3);
  });
});

describe("where says how far it looked", () => {
  const big = { ...raw, total: 3273 };
  const none = { where: validateWhere({ "tool.name": "nope" }), limit: 10 };
  for (const [view, run] of [["compact", compactSearchResult.bind(null, big as any, "forecast", 0)], ["full", filterFullResult.bind(null, big as any, 0)]] as const) {
    test(`${view}: nothing found names the checked range and where to continue`, () => {
      const out: any = (run as any)(none);
      assert.match(out.no_results, /results 1-3 of about 3273/);
      assert.match(out.no_results, /offset: 3/);
      assert.doesNotMatch(out.no_results, /without the strictest/);
      assert.equal(out.next_offset, 3);
    });
    test(`${view}: a short page names the checked range`, () => {
      const out: any = (run as any)({ where: validateWhere({ "tool.name": "forecast_free" }), limit: 10 });
      assert.match(out.where_checked, /only results 1-3 of about 3273/);
    });
    test(`${view}: a full page, or a search seen to the end, needs no note`, () => {
      assert.equal((run as any)({ where: validateWhere({ "server.id": "reg/weather" }), limit: 1 }).where_checked, undefined);
      assert.equal((run as any)({ cost: ["free"], limit: 10 }).where_checked, undefined);
    });
  }
  test("a later page counts from its offset; the whole result set seen says so plainly", () => {
    assert.match((compactSearchResult(big as any, "f", 30, none) as any).no_results, /results 31-33 of about 3273/);
    assert.match((compactSearchResult(raw as any, "f", 0, none) as any).no_results, /^nothing passed where/);
  });
});

describe("the short view shows what a filter can match on", () => {
  const tools = (out: any, id = "reg/weather") => Object.fromEntries(out.results.find((r: any) => r.id === id).relevant_tools.map((t: any) => [t.name, t]));
  const all = { toolsPerServer: 5, includeHelp: false };

  test("reads only, only when the publisher says yes", () => {
    const t = tools(compactSearchResult(raw as any, "forecast", 0, all));
    assert.match(t.forecast_free.before_call, /reads only \(publisher's word\)/);
    assert.doesNotMatch(t.forecast_pro.before_call, /reads only/);
  });

  test("no sign-in is stated; an unknown login is said to be unknown", () => {
    const t = tools(compactSearchResult(raw as any, "forecast", 0, all));
    assert.match(t.forecast_free.before_call, /^needs nothing known|no sign-in found/);
    assert.match(t.history.before_call, /needs a key or token from the user/);
    const partial = { total: 1, hits: [{ mcp_name: "reg/p", base_url: "https://p.example/mcp", auth_status: "partial", capabilities: { tools: [{ name: "x" }] } }] };
    assert.match(tools(compactSearchResult(partial as any, "x", 0, all), "reg/p").x.before_call, /^login and cost not stated/);
  });

  test("never 'no sign-in' for a tool seen asking for a login", () => {
    const seenHere = compactSearchResult(raw as any, "forecast", 0, { ...all, observations: () => [{ tool: "forecast_free", outcome: "auth_required", at: "2026-12-05T10:00:00Z" }] } as any);
    assert.match(tools(seenHere).forecast_free.before_call, /^needs a sign-in \(a call from here was refused\).*your last call: auth_required 2026-12-05/);
    const seenByOthers = { ...raw, hits: [{ ...raw.hits[0], observed: { login_required: ["alerts"] } }] };
    const t = tools(compactSearchResult(seenByOthers as any, "forecast", 0, all));
    assert.match(t.alerts.before_call, /needs a sign-in \(a call from here was refused\)/);
    assert.doesNotMatch(t.forecast_pro.before_call, /sign-in not known|needs a sign-in/);
  });

  test("kept when the engine's own tool match lacks the field", () => {
    const matched = { ...raw, toolHits: [{ name: "forecast_free", server_mcp_name: "reg/weather" }] };
    assert.match(tools(compactSearchResult(matched as any, "forecast", 0, all)).forecast_free.before_call, /reads only/);
  });

  test("also for tool matches from servers not listed", () => {
    const lone = { ...raw, toolHits: [{ ...raw.toolHits[0], annotations: { readOnlyHint: true } }] };
    const other: any = (compactSearchResult(lone as any, "forecast", 0, all) as any).other_matching_tools[0];
    assert.match(other.before_call, /^needs nothing known · reads only/);
  });

  test("a stored login shows: signed in here", () => {
    const out: any = compactSearchResult(raw as any, "forecast", 0, { ...all, signedIn: (t: string) => t === "https://w.example/mcp" } as any);
    assert.equal(out.results.find((r: any) => r.id === "reg/weather").signed_in_here, true);
    assert.match(tools(out).history.before_call, /a key or token \(a login is stored here\)/);
    assert.equal(out.results.filter((r: any) => r.signed_in_here).length, 1);
  });
});
