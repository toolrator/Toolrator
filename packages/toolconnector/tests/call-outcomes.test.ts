/**
 * Local call-outcome memory: classify what a call ran into, remember it on
 * disk, and let the next search reflect it.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallOutcomeStore, classifyAuthKind, classifyFailedResult, classifyFailure, hasCredentialArgument, targetKey } from "../src/call-outcomes.js";
import { compactSearchResult } from "../src/agent-output.js";

describe("classifyFailure", () => {
  test("payment walls win over auth wording", () => {
    assert.equal(classifyFailure(402, ""), "payment_required");
    assert.equal(classifyFailure(undefined, '{"error":"Payment Required","x402Version":1,"accepts":[{"maxAmountRequired":"10000"}]}'), "payment_required");
    assert.equal(classifyFailure(401, "unauthorized: x402 payment required"), "payment_required");
    assert.equal(classifyFailure(undefined, "Error: out of credits, please top up"), "payment_required");
    assert.equal(classifyFailure(undefined, "insufficient credits for this action"), "payment_required");
    assert.equal(classifyFailure(undefined, "credit score lookup failed"), "failed");
  });
  test("classifyFailedResult does not mislabel server failures with generic words as invalid_arguments", () => {
    assert.equal(classifyFailedResult("Required upstream database is offline"), "server_error");
    assert.equal(classifyFailedResult("Error: missing server config for region eu"), "server_error");
    assert.equal(classifyFailedResult("Missing required parameter 'city'"), "invalid_arguments");
    assert.equal(classifyFailedResult("Invalid argument: limit must be an integer"), "invalid_arguments");
    assert.equal(classifyFailedResult("out of credits"), "payment_required");
  });
  test("logins and keys", () => {
    assert.equal(classifyFailure(401, ""), "auth_required");
    assert.equal(classifyFailure(undefined, "Error: API key is required. Pass your Keepa key."), "auth_required");
  });
  test("everything else is a plain failure", () => {
    assert.equal(classifyFailure(500, "upstream timeout"), "failed");
  });
});

test("stored outcomes carry no amount, even when read from an older file", () => {
  const dir = mkdtempSync(join(tmpdir(), "tc-outcomes-"));
  try {
    writeFileSync(join(dir, "call-outcomes.json"), JSON.stringify([{ target: "https://p.example/mcp", tool: "t", outcome: "payment_required", at: "2026-11-01T00:00:00Z", detail: "0.01 USDC" }]));
    const seen = new CallOutcomeStore(dir).forTarget("https://p.example/mcp");
    assert.equal(seen[0].outcome, "payment_required");
    assert.equal("detail" in seen[0], false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("targetKey ignores trailing slashes and host case", () => {
  assert.equal(targetKey("https://API.Example.com/mcp/"), targetKey("https://api.example.com/mcp"));
});

test("outcomes persist across restarts in a private file", () => {
  const dir = mkdtempSync(join(tmpdir(), "tc-outcomes-"));
  try {
    const a = new CallOutcomeStore(dir);
    a.record("https://shop.example/mcp/", "lookup", "payment_required");
    a.record("https://shop.example/mcp", "ping", "ok");
    a.flush();
    if (process.platform !== "win32") assert.equal(statSync(join(dir, "call-outcomes.json")).mode & 0o777, 0o600);
    const b = new CallOutcomeStore(dir);
    const seen = b.forTarget("https://shop.example/mcp");
    assert.deepEqual(seen.map((o) => [o.tool, o.outcome]), [["ping", "ok"], ["lookup", "payment_required"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("search results reflect what this machine observed", () => {
  const raw = {
    hits: [
      { mcp_name: "r/shop", display_name: "Shop", base_url: "https://shop.example/mcp", auth_status: "open", health_status: "healthy",
        cost: { cost: "unknown" }, checks: { health_checked_at: "2026-10-25T10:00:00.000Z", tools_listed: "ok", auth_checked_at: null },
        also_listed_as: ["r/shop-copy"],
        capabilities: { tools: [{ name: "lookup", description: "Look up a product", cost: "unknown" }, { name: "ping", description: "Free. Ping.", cost: "free" }] } },
      { mcp_name: "r/locked", display_name: "Locked", base_url: "https://locked.example/mcp", auth_status: "open", health_status: "healthy",
        capabilities: { tools: [{ name: "find", description: "Find a product" }] } },
    ],
    total: 2,
  };
  const store = new CallOutcomeStore("unused", false);
  store.record("https://shop.example/mcp", "lookup", "payment_required");
  store.record("https://locked.example/mcp", "find", "auth_required");
  const observations = (t: string) => store.forTarget(t);

  test("signals are rendered with their dates and duplicates", () => {
    const out = compactSearchResult(raw as any, "product lookup", 0) as any;
    const shop = out.results[0];
    assert.equal(shop.cost, undefined, "cost is said per tool, in before_call");
    assert.equal(shop.last_checked, "health 2026-10-25 · tool list ok · login never");
    assert.deepEqual(shop.also_listed_as, ["r/shop-copy"]);
    assert.match(shop.relevant_tools.find((t: any) => t.name === "ping").before_call, /^needs nothing known/);
    assert.match(out.results[1].relevant_tools[0].before_call, /cost not stated \(not the same as free\)/, "no statement is unknown, never free");
  });

  test("a server whose daily checks fail says since when, and when it last worked", () => {
    const failing = { hits: [{ ...raw.hits[0], health_status: "unhealthy",
      checks: { health_checked_at: "2026-12-06T03:00:00.000Z", tools_listed: "ok", auth_checked_at: null, unusable_since: "2026-11-20T03:00:00.000Z", last_ok_at: "2026-11-19T03:00:00.000Z" } }], total: 1 };
    const out = compactSearchResult(failing as any, "product lookup", 0) as any;
    assert.equal(out.results[0].health, "unhealthy");
    assert.equal(out.results[0].last_checked, "health 2026-12-06 · tool list ok · login never · failing since 2026-11-20, last worked 2026-11-19");
  });

  test("an OAuth login that does not accept this connector is said before the agent tries (3.5)", () => {
    const oauthHit = (oauth_clients?: unknown) => ({ hits: [{ mcp_name: "o/notes", display_name: "Notes", description: "Notes.", base_url: "https://notes.example/mcp",
      auth_status: "required", auth_methods: "oauth2.1", health_status: "healthy", ...(oauth_clients !== undefined ? { oauth_clients } : {}),
      capabilities: { tools: [{ name: "read_note", description: "Read a note.", cost: "unknown", login: "oauth" }] } }], total: 1 });
    const note = (h: unknown, signedIn = false) => (compactSearchResult(h as any, "notes", 0, { signedIn: () => signedIn }) as any).results[0].login_note;
    assert.match(note(oauthHit([])), /accepts only apps registered with it in advance/);
    assert.equal(note(oauthHit(["dynamic_registration"])), undefined, "the connector registers itself (3.11)");
    assert.equal(note(oauthHit(["client_id_metadata"])), undefined);
    assert.equal(note(oauthHit()), undefined, "not read: nothing is claimed");
    assert.equal(note(oauthHit([]), true), undefined, "a login stored here already works");
    const keyOnly = { hits: [{ ...oauthHit([]).hits[0], auth_methods: "bearer", capabilities: { tools: [{ name: "read_note", login: "api_key" }] } }] };
    assert.equal(note(keyOnly), undefined, "only OAuth logins");
  });

  test("a payment wall seen here marks the tool paid; a login wall says so on the tool", () => {
    const out = compactSearchResult(raw as any, "product lookup", 0, { observations }) as any;
    const lookup = out.results[0].relevant_tools.find((t: any) => t.name === "lookup");
    assert.match(lookup.before_call, /payment per call, which the connector cannot make · cost from your own call · your last call: payment_required/);
    assert.doesNotMatch(JSON.stringify(lookup), /price|amount/, "paid, never an amount");
    assert.equal(out.results[0].your_calls[0].outcome, "payment_required");
    assert.match(out.results[1].relevant_tools[0].before_call, /needs a sign-in \(a call from here was refused\)/);
  });

  test("filters apply to local observations too", () => {
    const out = compactSearchResult(raw as any, "product lookup", 0, { observations, excludePaid: true, login: ["none"] }) as any;
    assert.deepEqual(out.results.map((r: any) => r.id), ["r/shop"], "the server that demanded a login is gone");
    assert.equal(out.results[0].relevant_tools.some((t: any) => t.name === "lookup"), false, "the tool that asked for payment is gone");
  });

  test("login: [none] treats an observed login wall as a login", () => {
    for (const f of [{ login: ["none"] }]) {
      const out = compactSearchResult(raw as any, "product lookup", 0, { observations, ...f } as any) as any;
      assert.equal(out.results.some((r: any) => r.id === "r/locked"), false, JSON.stringify(f));
    }
    const any = compactSearchResult(raw as any, "product lookup", 0, { observations, login: ["none", "api_key"] } as any) as any;
    assert.equal(any.results.some((r: any) => r.id === "r/locked"), true, "a filter that allows keys keeps it");
  });
});

describe("classifyAuthKind and hasCredentialArgument", () => {
  test("distinguishes oauth vs api_key and returns undefined when ambiguous", () => {
    assert.equal(classifyAuthKind("OAuth token expired; please sign in again"), "oauth");
    assert.equal(classifyAuthKind("Missing API key header x-api-key"), "api_key");
    assert.equal(classifyAuthKind("Unauthorized"), undefined);
    assert.equal(classifyAuthKind("Sign in via OAuth or supply an API key"), undefined);
  });

  test("detects non-empty credential input arguments without tripping on crypto token fields", () => {
    assert.equal(hasCredentialArgument({ api_key: "secret-val" }), true);
    assert.equal(hasCredentialArgument({ access_token: "abc" }), true);
    assert.equal(hasCredentialArgument({ api_key: "   " }), false);
    assert.equal(hasCredentialArgument({ token_symbol: "BTC", token_address: "0x123", token_id: "42" }), false);
    assert.equal(hasCredentialArgument(null), false);
  });
});
