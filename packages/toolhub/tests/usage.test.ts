import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MIN_INSTALLS,
  UsageLimiter,
  classifyObservedCost,
  classifyObservedLogin,
  classifyObservedServerAuth,
  flagsFor,
  isObservedWall,
  mergeServerAuthStatus,
  mergeUsage,
  normalizeQuery,
  normalizeTarget,
  rerankByUsage,
  usageFactor,
  validateEvent,
  wilsonLower,
  type ServerUsage,
} from "../src/usage.js";
import { loadConfig } from "../src/config.js";
import { MemorySearchAdapter } from "../src/adapters/memory.js";
import { SearchService } from "../src/search-service.js";
import { createToolhubRuntime } from "../src/runtime.js";
import { createApp } from "../src/server.js";

type Hit = { mcp_name: string; usage?: ServerUsage };

describe("usage validation & normalization", () => {
  test("valid event, normalised", () => {
    assert.deepEqual(
      validateEvent({
        target: "https://API.example.com/mcp/?k=1",
        tool: "get_forecast",
        outcome: "ok",
        rank: 2,
        query: "Weather 2026 in Wien!",
      }),
      {
        target: "https://api.example.com/mcp",
        tool: "get_forecast",
        outcome: "ok",
        rank: 2,
        query: "weather in wien",
      },
    );
  });

  test("search words keep every language and drop what looks like a key", () => {
    assert.equal(normalizeQuery("Wetter in München 天气"), "wetter in münchen 天气");
    const fakeKey = ["sk", "live", "AbCdEfGhIjKlMnOp"].join("-");
    assert.equal(normalizeQuery(`weather ${fakeKey} a1b2c3d4e5f6 today`), "weather today");
    assert.equal(normalizeQuery("password is correcthorse AbCdEfGhIjKlMnOpQrSt"), "password is");
  });

  test("bad shapes are dropped", () => {
    assert.equal(validateEvent({ target: "https://u:p@x.example/mcp", tool: "t", outcome: "ok" }), null);
    assert.equal(validateEvent({ target: "https://x.example/mcp", tool: "drop table;", outcome: "ok" }), null);
    assert.equal(validateEvent({ target: "https://x.example/mcp", tool: "t", outcome: "great" }), null);
    assert.equal(validateEvent({ target: "https://x.example/mcp", tool: "t", outcome: "ok", rank: 99999 })?.rank, null);
    assert.equal(normalizeTarget("ftp://x.example"), null);
  });

  test("agent mistakes and walls set their own flags", () => {
    assert.equal(flagsFor("invalid_arguments").agentError, true);
    assert.equal(flagsFor("tool_not_found").agentError, true);
    assert.equal(flagsFor("payment_required").paymentWall, true);
    assert.equal(flagsFor("ok").ok, true);
  });
});

describe("ranking and wall ratios", () => {
  test("Wilson lower bound is conservative for small samples", () => {
    assert.ok(wilsonLower(3, 3) < wilsonLower(30, 30));
    assert.equal(wilsonLower(0, 0), 0);
  });

  test("neutral until MIN_INSTALLS; bounded either way", () => {
    assert.equal(usageFactor(2, MIN_INSTALLS - 1), 1);
    assert.ok(usageFactor(50, 50) <= 1.1 && usageFactor(50, 50) > 1.05);
    assert.ok(usageFactor(0, 50) >= 0.9 && usageFactor(0, 50) < 0.92);
  });

  test("a proven server moves up slightly; relevance still dominates", () => {
    const proven = { agents_ok_30d: 40, agents_tried_30d: 40, login_walls_30d: 0, payment_walls_30d: 0 };
    const hits: Hit[] = [{ mcp_name: "a" }, { mcp_name: "b" }, { mcp_name: "c" }, { mcp_name: "d" }, { mcp_name: "e", usage: proven }];
    assert.deepEqual(rerankByUsage(hits).map((h) => h.mcp_name), ["a", "b", "c", "e", "d"]);
    const top: Hit[] = [{ mcp_name: "a" }, { mcp_name: "b", usage: proven }];
    assert.deepEqual(rerankByUsage(top).map((h) => h.mcp_name), ["a", "b"]);
  });

  test("observed walls require MIN_INSTALLS and >= 50% share", () => {
    assert.equal(isObservedWall(2, 2), false);
    assert.equal(isObservedWall(3, 500), false);
    assert.equal(isObservedWall(3, 7), false);
    assert.equal(isObservedWall(3, 6), true);
    assert.equal(isObservedWall(4, 5), true);
  });

  test("classifyObservedLogin separates oauth, api_key, required, and none", () => {
    assert.equal(classifyObservedLogin({ authWall: 3, authOauth: 3, authApiKey: 0, anonOk: 0 }), "oauth");
    assert.equal(classifyObservedLogin({ authWall: 3, authOauth: 0, authApiKey: 2, anonOk: 0 }), "api_key");
    assert.equal(classifyObservedLogin({ authWall: 3, authOauth: 1, authApiKey: 1, anonOk: 0 }), "required");
    assert.equal(classifyObservedLogin({ authWall: 0, authOauth: 0, authApiKey: 0, anonOk: 3 }), "none");
    assert.equal(classifyObservedLogin({ authWall: 0, authOauth: 0, authApiKey: 0, anonOk: 0 }), undefined, "credentialed ok never counts as none");
    assert.equal(classifyObservedLogin({ authWall: 3, authOauth: 3, authApiKey: 0, anonOk: 5 }), undefined, "mixed without majority stays unsettled");
  });

  test("classifyObservedCost handles 80/20 partly_paid, outlier resistance, behind-login pay, and 7-day flip guard", () => {
    assert.equal(classifyObservedCost({ anonOk: 20, payTotal: 80, recentAnonOk: 1, recentPayTotal: 4 }), "partly_paid");
    assert.equal(classifyObservedCost({ anonOk: 80, payTotal: 20, recentAnonOk: 4, recentPayTotal: 1 }), "partly_paid");
    assert.equal(classifyObservedCost({ anonOk: 3, payTotal: 500, recentAnonOk: 0, recentPayTotal: 20 }), "paid", "3 outliers out of 503 stay paid");
    assert.equal(classifyObservedCost({ anonOk: 20, payTotal: 80, recentAnonOk: 0, recentPayTotal: 4 }), "partly_paid", "small 0/4 recent streak must not flip-flop");
    assert.equal(classifyObservedCost({ anonOk: 20, payTotal: 80, recentAnonOk: 0, recentPayTotal: 10 }), "paid", "clear 10/0 7-day streak flips to paid");
    assert.equal(classifyObservedCost({ anonOk: 0, payTotal: 3, recentAnonOk: 0, recentPayTotal: 3 }), "paid", "cred_pay behind login wall proves paid");
    assert.equal(classifyObservedCost({ anonOk: 0, payTotal: 0, recentAnonOk: 0, recentPayTotal: 0 }), undefined, "credentialed ok alone never proves free");
  });

  test("classifyObservedServerAuth and mergeServerAuthStatus never downgrade declared partial", () => {
    assert.equal(classifyObservedServerAuth(["none", "oauth"]), "partial");
    assert.equal(classifyObservedServerAuth(["oauth", "api_key"]), "required");
    assert.equal(classifyObservedServerAuth(["none"]), "open");
    assert.equal(mergeServerAuthStatus("partial", "required"), "partial");
    assert.equal(mergeServerAuthStatus("partial", "open"), "partial");
    assert.equal(mergeServerAuthStatus("required", "open"), "partial");
    assert.equal(mergeServerAuthStatus("unknown", "open"), "open");
    assert.equal(mergeServerAuthStatus("open", "required"), "required");
  });

  test("validateEvent and flagsFor guard auth_kind and credentialed", () => {
    assert.deepEqual(
      validateEvent({ target: "https://a.example/mcp", tool: "t", outcome: "auth_required", auth_kind: "oauth", credentialed: false }),
      { target: "https://a.example/mcp", tool: "t", outcome: "auth_required", rank: null, query: "", auth_kind: "oauth", credentialed: false },
    );
    assert.equal(
      validateEvent({ target: "https://a.example/mcp", tool: "t", outcome: "ok", auth_kind: "oauth" })?.auth_kind,
      undefined,
      "auth_kind ignored when outcome is not auth_required",
    );
    assert.equal(flagsFor("ok", undefined, true).anonOk, false, "credentialed ok never sets anonOk");
    assert.equal(flagsFor("ok", undefined, false).anonOk, true);
    assert.equal(flagsFor("ok", undefined, undefined).anonOk, false, "legacy unknown credentialed stays neutral");
    assert.equal(flagsFor("payment_required", undefined, true).credPay, true);
    assert.equal(flagsFor("payment_required", undefined, false).anonPay, true);
    assert.equal(flagsFor("auth_required", "api_key", false).authApiKey, true);
  });

  test("mergeUsage leaves hits untouched without evidence and attaches observed walls", () => {
    const empty = { hits: [{ mcp_name: "a" }] };
    assert.equal(mergeUsage(empty, { servers: new Map(), paymentWalls: new Map(), loginWalls: new Map() }), empty);
    const out = mergeUsage(
      { hits: [{ mcp_name: "a" }] },
      {
        servers: new Map([["a", { agents_ok_30d: 1, agents_tried_30d: 2, login_walls_30d: 0, payment_walls_30d: 3 }]]),
        paymentWalls: new Map([["a", new Set(["buy"])]]),
        loginWalls: new Map(),
      },
    );
    assert.deepEqual((out.hits[0] as Record<string, unknown>).observed, { payment_required: ["buy"] });
  });
});

describe("UsageLimiter", () => {
  test("caps installs per IP per day and cooldown per site", () => {
    const limiter = new UsageLimiter();
    for (let i = 0; i < 5; i++) assert.equal(limiter.allowInstall("1.2.3.4", `h${i}`, 1000), true);
    assert.equal(limiter.allowInstall("1.2.3.4", "h5", 1000), false);
    assert.equal(limiter.allowInstall("1.2.3.4", "h0", 1000), true, "existing install stays allowed");
    assert.equal(limiter.allowWallRecheck("site/a", 1000), true);
    assert.equal(limiter.allowWallRecheck("site/a", 2000), false);
    assert.equal(limiter.allowWallRecheck("site/a", 1000 + 24 * 60 * 60 * 1000 + 1), true);
  });
});

describe("toolhub SQLite + HTTP usage integration", () => {
  test("stores outcomes, ignores unknown URLs, attaches dynamic usage after search cache, and serves admin summary", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toolhub-usage-test-"));
    const dbPath = path.join(tmpDir, "catalog.sqlite");
    const config = loadConfig({
      SEARCH_ADMIN_TOKEN: "secret-admin-token",
      TOOLHUB_STATE_DB_PATH: dbPath,
      TOOLHUB_REGISTRY_CRAWL_ENABLED: "false",
      TOOLHUB_HEALTH_CHECKS_ENABLED: "false",
      TOOLHUB_TOOL_PROBES_ENABLED: "false",
    });
    const adapter = new MemorySearchAdapter({ toolIndexEnabled: true });
    const service = new SearchService(adapter, config);
    const runtime = createToolhubRuntime(service, config, { dbPath });
    const rechecked: string[] = [];
    runtime.siteChecker.checkSiteByName = async (name) => {
      rechecked.push(name);
      return null;
    };
    const app = createApp(service, config, null, undefined, runtime);

    try {
      runtime.store.upsertSite({
        name: "acme/weather",
        displayName: "Acme Weather",
        description: "Weather forecast API",
        baseUrl: "https://weather.acme.example/mcp/",
        provider: "acme",
        tags: ["weather"],
        status: "active",
        source: "manual",
      });
      await runtime.syncer.sync({ full: true });

      // Warm search cache BEFORE any outcomes arrive.
      const beforeRes = await app.request("/search?q=weather&limit=5");
      assert.equal(beforeRes.status, 200);
      const beforeJson = (await beforeRes.json()) as { hits: Array<Record<string, unknown>> };
      assert.equal(beforeJson.hits.length, 1);
      assert.equal(beforeJson.hits[0].usage, undefined);

      // Post 3 independent installs hitting payment_required via trusted proxy IP headers + 1 unknown URL.
      for (let i = 1; i <= 3; i++) {
        const res = await app.request("/usage/outcomes", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer secret-admin-token",
            "x-toolrator-client-ip": `198.51.100.${i}`,
          },
          body: JSON.stringify({
            install: `00000000-0000-4000-8000-00000000000${i}`,
            events: [
              { target: "https://weather.acme.example/mcp", tool: "forecast", outcome: "payment_required", rank: 1, query: "weather" },
              { target: "https://unknown.example/mcp", tool: "foo", outcome: "ok", rank: 1, query: "weather" },
            ],
          }),
        });
        assert.equal(res.status, 204);
      }
      // Recheck cooldown ensures site checker was triggered at most once for acme/weather.
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(rechecked, ["acme/weather"]);

      // Old cached search query now reflects live usage and observed payment wall immediately!
      const afterRes = await app.request("/search?q=weather&limit=5");
      assert.equal(afterRes.status, 200);
      const afterJson = (await afterRes.json()) as { hits: Array<Record<string, unknown>> };
      assert.deepEqual(afterJson.hits[0].usage, {
        agents_ok_30d: 0,
        agents_tried_30d: 0,
        login_walls_30d: 0,
        payment_walls_30d: 3,
      });
      assert.deepEqual(afterJson.hits[0].observed, {
        payment_required: ["forecast"],
        cost_observed: { forecast: "paid" },
      });

      // Admin summary requires bearer token and excludes unknown URLs.
      const unauth = await app.request("/admin/usage/summary", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ names: ["acme/weather"] }),
      });
      assert.equal(unauth.status, 401);

      const summaryRes = await app.request("/admin/usage/summary", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer secret-admin-token" },
        body: JSON.stringify({ names: ["acme/weather"] }),
      });
      assert.equal(summaryRes.status, 200);
      const summary = (await summaryRes.json()) as { paymentWalls: Record<string, string[]>; servers: Record<string, ServerUsage> };
      assert.deepEqual(summary.paymentWalls, { "acme/weather": ["forecast"] });
      assert.equal(summary.servers["acme/weather"].payment_walls_30d, 3);

      // Expired rows (>35 days) are pruned cleanly.
      runtime.store.recordUsageOutcomes("oldhash", [
        { target: "https://weather.acme.example/mcp", tool: "forecast", outcome: "ok", rank: 1, query: "weather", mcpName: "acme/weather" },
      ], "2020-01-01");
      assert.equal(runtime.store.deleteExpiredUsageOutcomes(), 1);

      // Idempotent bulk import (requires admin token) merges cleanly on re-import.
      const importUnauth = await app.request("/admin/usage/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rows: [] }),
      });
      assert.equal(importUnauth.status, 401);

      const today = new Date().toISOString().slice(0, 10);
      const importRow = {
        day: today,
        install_hash: "legacy-install-1",
        mcp_name: "acme/weather",
        tool: "forecast",
        query: "weather",
        best_rank: 2,
        ok: true,
        empty: false,
        agent_error: false,
        auth_wall: false,
        payment_wall: false,
        unreachable: false,
        server_error: false,
      };
      for (let pass = 0; pass < 2; pass++) {
        const importRes = await app.request("/admin/usage/import", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer secret-admin-token" },
          body: JSON.stringify({ rows: [importRow] }),
        });
        assert.equal(importRes.status, 200);
        assert.equal(((await importRes.json()) as { imported: number }).imported, 1);
      }
      assert.equal(runtime.store.getUsageEvidence(["acme/weather"]).servers.get("acme/weather")?.agents_ok_30d, 1);

      // renameSite moves tool_usage_daily rows to the new name (claim rename parity).
      runtime.store.renameSite("acme/weather", "acme/weather-v2");
      assert.equal(runtime.store.getUsageEvidence(["acme/weather"]).servers.size, 0);
      const moved = runtime.store.getUsageEvidence(["acme/weather-v2"]);
      assert.equal(moved.servers.get("acme/weather-v2")?.agents_ok_30d, 1);
      assert.equal(moved.servers.get("acme/weather-v2")?.payment_walls_30d, 3);
      assert.deepEqual([...(moved.paymentWalls.get("acme/weather-v2") ?? [])], ["forecast"]);

      // Behind-login payment_required (cred_pay) marks tool paid even when login users succeeded before,
      // while credentialed ok alone never marks login=none or cost=free.
      for (let i = 1; i <= 3; i++) {
        await app.request("/usage/outcomes", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer secret-admin-token", "x-toolrator-client-ip": `198.51.101.${i}` },
          body: JSON.stringify({
            install: `00000000-0000-4000-8000-00000000010${i}`,
            events: [
              { target: "https://weather.acme.example/mcp", tool: "pro_forecast", outcome: "auth_required", auth_kind: "oauth", credentialed: false },
              { target: "https://weather.acme.example/mcp", tool: "pro_forecast", outcome: "payment_required", credentialed: true },
              { target: "https://weather.acme.example/mcp", tool: "member_status", outcome: "ok", credentialed: true },
            ],
          }),
        });
      }
      const rich = runtime.store.getUsageEvidence(["acme/weather-v2"]);
      assert.equal(rich.toolLogin?.get("acme/weather-v2")?.get("pro_forecast"), "oauth");
      assert.equal(rich.toolCost?.get("acme/weather-v2")?.get("pro_forecast"), "paid");
      assert.equal(rich.toolLogin?.get("acme/weather-v2")?.get("member_status"), undefined, "credentialed ok never sets none");
      assert.equal(rich.toolCost?.get("acme/weather-v2")?.get("member_status"), undefined, "credentialed ok never sets free");
      assert.equal(rich.serverAuth?.get("acme/weather-v2"), "required");
    } finally {
      runtime.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("upgrades a legacy tool_usage_daily SQLite table without losing existing rows", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { CatalogStore } = await import("../src/catalog/store.js");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toolhub-usage-upgrade-"));
    const dbPath = path.join(tmpDir, "catalog.sqlite");
    try {
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE tool_usage_daily (
          day TEXT NOT NULL,
          install_hash TEXT NOT NULL,
          mcp_name TEXT NOT NULL,
          tool TEXT NOT NULL,
          query TEXT NOT NULL,
          best_rank INTEGER,
          ok INTEGER NOT NULL DEFAULT 0,
          empty INTEGER NOT NULL DEFAULT 0,
          agent_error INTEGER NOT NULL DEFAULT 0,
          auth_wall INTEGER NOT NULL DEFAULT 0,
          payment_wall INTEGER NOT NULL DEFAULT 0,
          unreachable INTEGER NOT NULL DEFAULT 0,
          server_error INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (day, install_hash, mcp_name, tool, query)
        );
        INSERT INTO tool_usage_daily (day, install_hash, mcp_name, tool, query, ok)
        VALUES (date('now'), 'h1', 'legacy/site', 'ping', 'test', 1);
      `);
      legacy.close();

      const store = new CatalogStore(dbPath);
      try {
        const ev = store.getUsageEvidence(["legacy/site"]);
        assert.equal(ev.servers.get("legacy/site")?.agents_ok_30d, 1);
        assert.equal(ev.toolLogin?.get("legacy/site"), undefined, "legacy row without credentialed flag stays neutral");
        assert.equal(ev.toolCost?.get("legacy/site"), undefined, "legacy row without credentialed flag stays neutral");
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
