/**
 * Toolpanel server test suite.
 *
 * Exercises every route via Hono's app.request() plus live loopback mock servers
 * for MCP 2026-07-28 / 2025-11-25 probing and engine connectivity testing.
 * config.ts snapshots process.env at import time, so env vars are set before
 * dynamically importing server.js.
 */
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// Isolated environment — set BEFORE importing any toolpanel module.
// ---------------------------------------------------------------------------
const testRoot = await mkdtemp(path.join(tmpdir(), "toolpanel-test-"));
const configDir = path.join(testRoot, "config");

process.env.TOOLPANEL_CONFIG_DIR = configDir;
process.env.TOOLPANEL_PUBLIC_URL = "http://127.0.0.1:7800";
process.env.HOST = "127.0.0.1";
process.env.PORT = "7800";
process.env.SEARCH_ENGINE_BASE_URL = "http://127.0.0.1:1"; // deliberately dead port
process.env.SEARCH_ADMIN_TOKEN = "test-admin-token";
process.env.CONNECTOR_API_KEY = "trtr_test_panel_key";

after(async () => {
  await rm(testRoot, { recursive: true, force: true });
});

const { createApp, isDirectEntry } = await import("../src/server.js");
const app = createApp();

function jsonReq(pathname: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...(init.headers ?? {}) };
  return app.request(pathname, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

// ---------------------------------------------------------------------------
// Liveness + status contract
// ---------------------------------------------------------------------------

describe("well-known + status", () => {
  test("GET /.well-known/toolpanel-alive returns 204 with no-store", async () => {
    const res = await app.request("/.well-known/toolpanel-alive");
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
  });

  test("GET /api/status reports panel info and unreachable search engine", async () => {
    const res = await jsonReq("/api/status");
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      toolpanel: { publicUrl: string; apiKeyConfigured: boolean; usingDefaultEngine: boolean };
      searchEngine: { reachable: boolean };
    };
    assert.equal(body.toolpanel.publicUrl, "http://127.0.0.1:7800");
    assert.equal(body.toolpanel.apiKeyConfigured, true);
    assert.equal(typeof body.toolpanel.usingDefaultEngine, "boolean");
    assert.equal(body.searchEngine.reachable, false);
  });
});

// ---------------------------------------------------------------------------
// verify-key
// ---------------------------------------------------------------------------

describe("verify-key", () => {
  test("missing bearer → 401 { valid:false, reason:'missing' }", async () => {
    const res = await jsonReq("/api/auth/verify-key", { method: "POST", body: {} });
    assert.equal(res.status, 401);
    const body = (await res.json()) as { valid: boolean; reason: string };
    assert.equal(body.valid, false);
    assert.equal(body.reason, "missing");
  });

  test("any bearer accepted in open mode → 200 with user payload", async () => {
    const res = await jsonReq("/api/auth/verify-key", {
      method: "POST",
      body: {},
      headers: { Authorization: "Bearer whatever-connector-holds" },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { valid: boolean; user: { role: string } };
    assert.equal(body.valid, true);
    assert.equal(body.user.role, "admin");
  });
});

// ---------------------------------------------------------------------------
// OAuth bearer compatibility
// ---------------------------------------------------------------------------

describe("oauth bearer compatibility", () => {
  const oauthShapedToken = `mockat_${"A".repeat(43)}`;

  test("verify-key accepts an OAuth-shaped opaque bearer", async () => {
    const res = await jsonReq("/api/auth/verify-key", {
      method: "POST",
      body: {},
      headers: { Authorization: `Bearer ${oauthShapedToken}` },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { valid: boolean };
    assert.equal(body.valid, true);
  });

  test("config/auto accepts an OAuth-shaped opaque bearer", async () => {
    const res = await jsonReq("/api/connector/config/auto", {
      headers: { Authorization: `Bearer ${oauthShapedToken}` },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { searchEngines: unknown[] };
    assert.ok(Array.isArray(body.searchEngines));
  });
});

// ---------------------------------------------------------------------------
// Connector config — CRUD, toolconnector schema parity, reset, 304
// ---------------------------------------------------------------------------

describe("connector config", () => {
  const validEngine = {
    id: "test-engine",
    label: "Test Engine",
    transport: "http" as const,
    endpoint: "http://127.0.0.1:7600",
    timeoutMs: 10_000,
    enabled: true,
  };

  test("a panel nobody configured yet serves its own search as the default engine", async () => {
    await rm(path.join(configDir, "search-engines.json"), { force: true });
    const res = await jsonReq("/api/connector/config/auto", { headers: { Authorization: "Bearer x" } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { searchEngines: Array<{ id: string; endpoint: string; transport: string }> };
    assert.equal(body.searchEngines.length, 1);
    assert.equal(body.searchEngines[0]!.id, "toolconnector-default");
    assert.equal(body.searchEngines[0]!.transport, "http");
    // An empty list the operator saves on purpose is served as it is.
    const put = await jsonReq("/api/connector/config", { method: "PUT", body: { searchEngines: [] } });
    assert.equal(put.status, 200);
    const after = (await (await jsonReq("/api/connector/config/auto", { headers: { Authorization: "Bearer x" } })).json()) as { searchEngines: unknown[] };
    assert.deepEqual(after.searchEngines, []);
  });

  test("DELETE /api/connector/config resets back to built-in default engine", async () => {
    const del = await jsonReq("/api/connector/config", { method: "DELETE" });
    assert.equal(del.status, 200);
    const cfg = (await (await jsonReq("/api/connector/config")).json()) as { usingDefault: boolean };
    assert.equal(cfg.usingDefault, true);
    const auto = (await (await jsonReq("/api/connector/config/auto", { headers: { Authorization: "Bearer x" } })).json()) as { searchEngines: Array<{ id: string }> };
    assert.equal(auto.searchEngines.length, 1);
    assert.equal(auto.searchEngines[0]!.id, "toolconnector-default");
  });

  test("config/auto requires a bearer", async () => {
    const res = await jsonReq("/api/connector/config/auto");
    assert.equal(res.status, 401);
  });

  test("PUT stores valid engines; auto returns them with Last-Modified", async () => {
    const put = await jsonReq("/api/connector/config", {
      method: "PUT",
      body: { searchEngines: [validEngine] },
    });
    assert.equal(put.status, 200);
    assert.equal(((await put.json()) as { success: boolean }).success, true);

    const auto = await jsonReq("/api/connector/config/auto", {
      headers: { Authorization: "Bearer trtr_test_panel_key" },
    });
    assert.equal(auto.status, 200);
    const lastModified = auto.headers.get("Last-Modified");
    assert.ok(lastModified, "auto response must carry Last-Modified");
    const body = (await auto.json()) as { searchEngines: Array<{ id: string }> };
    assert.equal(body.searchEngines.length, 1);
    assert.equal(body.searchEngines[0]!.id, "test-engine");
  });

  test("auto honors If-Modified-Since with 304 + Last-Modified", async () => {
    const enginesPath = path.join(configDir, "search-engines.json");
    const t = new Date(Date.now() - 60_000);
    await utimes(enginesPath, t, t);

    const res = await jsonReq("/api/connector/config/auto", {
      headers: {
        Authorization: "Bearer trtr_test_panel_key",
        "If-Modified-Since": t.toUTCString(),
      },
    });
    assert.equal(res.status, 304);
    assert.ok(res.headers.get("Last-Modified"));
  });

  test("PUT validates toolconnector schema parity (id, mcp-stdio args, headerName, schemaUrl, duplicates)", async () => {
    const cases = [
      { engine: { ...validEngine, id: "Bad_Id_With_Underscores" }, expectField: "id" },
      { engine: { ...validEngine, id: "stdio-no-args", transport: "mcp-stdio", endpoint: "npx" }, expectField: "args" },
      { engine: { ...validEngine, id: "hdr-no-name", auth: { type: "header", tokenEnv: "TOK" } }, expectField: "auth.headerName" },
      { engine: { ...validEngine, id: "rel-schema", schemaUrl: "/api/search/schema" }, expectField: "schemaUrl" },
    ];
    for (const tc of cases) {
      const put = await jsonReq("/api/connector/config", { method: "PUT", body: { searchEngines: [tc.engine] } });
      assert.equal(put.status, 400, `expected 400 for ${tc.expectField}`);
      const body = (await put.json()) as { error: string; invalid: Array<{ field: string }> };
      assert.equal(body.error, "invalid_input");
      assert.ok(body.invalid.some((i) => i.field === tc.expectField), `expected invalid field ${tc.expectField}, got ${JSON.stringify(body.invalid)}`);
    }

    // Duplicate IDs
    const dup = await jsonReq("/api/connector/config", {
      method: "PUT",
      body: { searchEngines: [validEngine, { ...validEngine, label: "Second copy" }] },
    });
    assert.equal(dup.status, 400);
    const dupBody = (await dup.json()) as { invalid: Array<{ index: number; field: string }> };
    assert.ok(dupBody.invalid.some((i) => i.index === 1 && i.field === "id"));

    // Invalid payloads must NOT clobber previously stored engines.
    const readBack = await jsonReq("/api/connector/config");
    const body2 = (await readBack.json()) as { searchEngines: Array<{ id: string }> };
    assert.equal(body2.searchEngines.length, 1);
    assert.equal(body2.searchEngines[0]!.id, "test-engine");
  });

  test("PUT rejects a non-array searchEngines", async () => {
    const put = await jsonReq("/api/connector/config", { method: "PUT", body: { searchEngines: "nope" } });
    assert.equal(put.status, 400);
  });
});

// ---------------------------------------------------------------------------
// Search proxy & inspector endpoints
// ---------------------------------------------------------------------------

describe("search proxy", () => {
  test("GET /api/search/schema serves the canonical schema with CORS and current filters", async () => {
    const res = await app.request("/api/search/schema");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    const body = (await res.json()) as { inputSchema: { required: string[]; properties: Record<string, unknown> } };
    assert.deepEqual(body.inputSchema.required, ["query"]);
    assert.ok("exclude_paid" in body.inputSchema.properties);
    assert.ok("no_login" in body.inputSchema.properties);
  });

  test("OPTIONS preflight on proxied paths returns 204 with CORS headers", async () => {
    const res = await app.request("/api/search", { method: "OPTIONS" });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.match(res.headers.get("Access-Control-Allow-Methods") ?? "", /POST/);
  });

  test("dead upstream → 503 upstream_unreachable envelope (no token leak)", async () => {
    const res = await app.request("/api/search?q=echo");
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error: string; upstreamStatus: number | null; upstreamUrl: string };
    assert.equal(body.error, "upstream_unreachable");
    assert.equal(body.upstreamStatus, null);
    assert.ok(body.upstreamUrl.startsWith("http://127.0.0.1:1/"));
    assert.ok(!body.upstreamUrl.includes("test-admin-token"));
  });

  test("GET /api/search forwards allowed params only", async () => {
    const res = await app.request("/api/search?q=echo&limit=5&injected=1");
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { error: string }).error, "upstream_unreachable");
  });

  test("GET /api/search passes the connector's filters on to toolhub", async () => {
    const res = await app.request("/api/search?q=echo&exclude_paid=1&no_login=1&exclude_unhealthy=1&cost=free&login=none&auth=oauth&view=summary&injected=1");
    const body = (await res.json()) as { upstreamUrl: string };
    const sent = new URL(body.upstreamUrl).searchParams;
    for (const [k, v] of [["exclude_paid", "1"], ["no_login", "1"], ["exclude_unhealthy", "1"], ["cost", "free"], ["login", "none"], ["auth", "oauth"], ["view", "summary"]]) {
      assert.equal(sent.get(k), v, `${k} was not forwarded`);
    }
    assert.equal(sent.get("injected"), null);
  });

  test("POST /api/search proxies the JSON body", async () => {
    const res = await jsonReq("/api/search", { method: "POST", body: { query: "echo", limit: 3 } });
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { error: string }).error, "upstream_unreachable");
  });

  test("GET /api/mcp/* and /api/explain/* proxy to toolhub without leaking admin token", async () => {
    for (const p of ["/api/mcp/acme/weather", "/api/explain/acme/weather"]) {
      const res = await app.request(p);
      assert.equal(res.status, 503);
      const body = (await res.json()) as { error: string; upstreamUrl: string };
      assert.equal(body.error, "upstream_unreachable");
      assert.ok(!body.upstreamUrl.includes("test-admin-token"));
    }
  });
});

// ---------------------------------------------------------------------------
// MCP 2026-07-28 + 2025-11-25 probe & engine connection test
// ---------------------------------------------------------------------------

describe("MCP probe & engine test", () => {
  test("probes a live MCP 2026-07-28 stateless server and extracts serverInfo + tools", async () => {
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string };
      res.setHeader("Content-Type", "application/json");
      if (body.method === "server/discover") {
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            resultType: "complete",
            capabilities: { tools: {} },
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "weather-2026", title: "Weather 2026", version: "1.0.0" } },
          },
        }));
      } else if (body.method === "tools/list") {
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            resultType: "complete",
            tools: [{ name: "search", description: "Search weather stations" }],
          },
        }));
      } else {
        res.statusCode = 400;
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown" } }));
      }
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const addr = srv.address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}/mcp`;

    try {
      const probeRes = await jsonReq("/api/search/admin/probe", { method: "POST", body: { url } });
      assert.equal(probeRes.status, 200);
      const probe = (await probeRes.json()) as {
        ok: boolean;
        protocolVersion: string;
        transportMode: string;
        serverInfo: { title: string };
        tools: Array<{ name: string }>;
      };
      assert.equal(probe.ok, true);
      assert.equal(probe.protocolVersion, "2026-07-28");
      assert.equal(probe.transportMode, "stateless-2026-07-28");
      assert.equal(probe.serverInfo.title, "Weather 2026");
      assert.equal(probe.tools.length, 1);
      assert.equal(probe.tools[0]!.name, "search");

      const testRes = await jsonReq("/api/connector/test-engine", {
        method: "POST",
        body: { id: "w", transport: "mcp-http", endpoint: url },
      });
      assert.equal(testRes.status, 200);
      const eng = (await testRes.json()) as { ok: boolean; summary: string };
      assert.equal(eng.ok, true);
      assert.match(eng.summary, /2026-07-28/);
      assert.match(eng.summary, /has search/);
    } finally {
      srv.close();
    }
  });

  test("falls back cleanly to legacy MCP 2025-11-25 initialize", async () => {
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string };
      res.setHeader("Content-Type", "application/json");
      if (body.method === "server/discover") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } }));
      } else if (body.method === "initialize") {
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-11-25", serverInfo: { name: "legacy-srv", version: "0.9" }, capabilities: {} },
        }));
      } else if (body.method === "tools/list") {
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { tools: [{ name: "ping_legacy", description: "Legacy tool" }] },
        }));
      }
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const addr = srv.address() as { port: number };
    try {
      const probeRes = await jsonReq("/api/search/admin/probe", { method: "POST", body: { url: `http://127.0.0.1:${addr.port}/mcp` } });
      const probe = (await probeRes.json()) as { ok: boolean; protocolVersion: string; transportMode: string; tools: Array<{ name: string }> };
      assert.equal(probe.ok, true);
      assert.equal(probe.protocolVersion, "2025-11-25");
      assert.equal(probe.transportMode, "legacy-2025-11-25");
      assert.equal(probe.tools[0]!.name, "ping_legacy");
    } finally {
      srv.close();
    }
  });

  test("rejects non-http(s) probe URLs", async () => {
    const probeRes = await jsonReq("/api/search/admin/probe", { method: "POST", body: { url: "file:///etc/passwd" } });
    assert.equal(probeRes.status, 200);
    const probe = (await probeRes.json()) as { ok: boolean; error: string };
    assert.equal(probe.ok, false);
    assert.match(probe.error, /http/i);
  });
});

// ---------------------------------------------------------------------------
// SSR HTML views, static assets & CLI entrypoint
// ---------------------------------------------------------------------------

describe("HTML views & static assets", () => {
  test("all panel pages render 200 HTML without stale copy or broken schema", async () => {
    for (const p of ["/", "/panel/toolconnector", "/panel/search", "/panel/search/admin"]) {
      const res = await app.request(p);
      assert.equal(res.status, 200, `${p} did not return 200`);
      const html = await res.text();
      assert.ok(!html.includes("mcp-search-engine"), `${p} still mentions stale mcp-search-engine`);
      assert.ok(!html.includes("start_oauth"), `${p} still mentions inaccurate start_oauth`);
      assert.ok(!html.includes("Schema unavailable"), `${p} rendered broken fallback schema`);
    }

    const adminHtml = await (await app.request("/panel/search/admin")).text();
    assert.ok(adminHtml.includes('name="base_url"'), "admin form must include base_url input");
    assert.ok(adminHtml.includes('name="auth_status"'), "admin form must include auth_status select");
  });

  test("static assets serve CSS/JS and block path traversal", async () => {
    const css = await app.request("/static/styles.css");
    assert.equal(css.status, 200);
    assert.match(css.headers.get("Content-Type") ?? "", /text\/css/);

    const js = await app.request("/static/app.js");
    assert.equal(js.status, 200);
    assert.match(js.headers.get("Content-Type") ?? "", /javascript/);

    const traversal = await app.request("/static/..%2Fpackage.json");
    assert.equal(traversal.status, 404);
  });

  test("isDirectEntry handles symlinks (npx bin execution)", () => {
    const target = path.resolve("/opt/pkg/dist/server.js");
    const other = path.resolve("/opt/other/index.js");
    assert.equal(
      isDirectEntry(pathToFileURL(target).href, "/opt/bin/toolpanel", () => target),
      true,
    );
    assert.equal(
      isDirectEntry(pathToFileURL(target).href, "/opt/bin/other", () => other),
      false,
    );
  });
});
