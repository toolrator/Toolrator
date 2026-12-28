import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { publicFetch } from "../src/crawl/public-fetch.js";
import { classifyListResponse, classifyProbeResponse, rejectsModernProtocol } from "../src/crawl/lifecycle.js";
import { executeMcpRequest } from "../src/crawl/mcp-probe.js";
import { CatalogStore } from "../src/catalog/store.js";
import { SiteChecker } from "../src/crawl/site-checker.js";

describe("crawler fixes (redirects, 402 health, auth text, 429/4xx)", () => {
  test("publicFetch keeps default maxRedirects=0 and follows SSRF-checked hops when opted in", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/old") {
        res.writeHead(301, { Location: "/new" });
        res.end();
        return;
      }
      if (req.url === "/new") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}/old`;
      await assert.rejects(() => publicFetch(base, { allowLoopback: true }), /redirects are not allowed/i);
      const res = await publicFetch(base, { allowLoopback: true, maxRedirects: 3 });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
    } finally {
      server.close();
    }
  });

  test("classifyListResponse and SiteChecker treat 402 as healthy + payment_required", async () => {
    assert.deepEqual(
      classifyListResponse({ success: false, status: 402, error: "HTTP 402" }),
      { kind: "payment_required" },
    );
    assert.deepEqual(
      classifyListResponse({ success: false, status: 200, data: { error: { code: 402, message: "Payment required" } } }),
      { kind: "payment_required" },
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toolhub-402-"));
    const store = new CatalogStore(path.join(tmpDir, "catalog.sqlite"));
    try {
      store.upsertSite({
        name: "acme/paid",
        displayName: "Paid API",
        baseUrl: "https://paid.acme.example/mcp",
        status: "active",
        source: "manual",
      });
      const checker = new SiteChecker(store, null, { probeTools: false });
      const res = await checker.checkSiteByName("acme/paid", {
        syncAfter: false,
        fetcher: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}"));
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: 402, message: "Payment required" } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      });
      assert.equal(res?.outcome, "payment_required");
      assert.equal(res?.site?.healthStatus, "healthy");
      assert.equal(res?.site?.toolsCrawlStatus, "payment_required");
      assert.equal(res?.site?.toolsCrawlError, null);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("classifyProbeResponse recognizes agent keys, avoids calling 4xx/429 server_error", () => {
    assert.equal(
      classifyProbeResponse(
        {
          success: true,
          status: 200,
          data: { result: { content: [{ type: "text", text: "No agent key was presented." }] } },
        },
        false,
      ).outcome,
      "auth_required",
    );
    assert.equal(
      classifyProbeResponse(
        { success: false, status: 401, data: { error: "authentication_required" } },
        false,
      ).outcome,
      "auth_required",
    );
    assert.equal(
      classifyProbeResponse({ success: false, status: 429, error: "HTTP 429" }, false).outcome,
      "unclear",
    );
    assert.equal(
      classifyProbeResponse({ success: false, status: 400, error: "HTTP 400" }, false).outcome,
      "unclear",
    );
    assert.equal(
      classifyProbeResponse({ success: false, status: 404, error: "HTTP 404" }, false).outcome,
      "server_error",
    );
  });

  test("SiteChecker skips saving tool_checks when a probe hits HTTP 429", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toolhub-429-"));
    const store = new CatalogStore(path.join(tmpDir, "catalog.sqlite"));
    try {
      store.upsertSite({
        name: "acme/rl",
        displayName: "RateLimited",
        baseUrl: "https://rl.acme.example/mcp",
        status: "active",
        source: "manual",
      });
      const checker = new SiteChecker(store, null, { probeTools: true });
      await checker.checkSiteByName("acme/rl", {
        syncAfter: false,
        pauseBetweenCallsMs: 0,
        fetcher: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}"));
          if (body.method === "tools/list") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { tools: [{ name: "read_data", annotations: { readOnlyHint: true } }] },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("too many requests", { status: 429 });
        },
      });
      assert.equal(store.getToolChecks("acme/rl").length, 0);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("rejectsModernProtocol recognizes header, underscore, string-error, and detail forms", () => {
    assert.equal(
      rejectsModernProtocol({
        success: false,
        status: 400,
        data: { error: "Unsupported MCP-Protocol-Version: 2026-07-28" },
      }),
      true,
    );
    assert.equal(
      rejectsModernProtocol({
        success: false,
        status: 400,
        data: { error: "Unsupported MCP protocol version" },
      }),
      true,
    );
    assert.equal(
      rejectsModernProtocol({
        success: false,
        status: 400,
        data: { error: "unsupported_protocol_version" },
      }),
      true,
    );
    assert.equal(
      rejectsModernProtocol({
        success: false,
        status: 400,
        data: { detail: "MCP-Protocol-Version" },
      }),
      true,
    );
    assert.equal(
      rejectsModernProtocol({
        success: false,
        status: 400,
        data: { error: { code: -32600, message: "Bad header" } },
      }),
      false,
    );
  });

  test("SiteChecker keeps legacy protocol and session from tools/list when probing tools", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toolhub-leg-"));
    const store = new CatalogStore(path.join(tmpDir, "catalog.sqlite"));
    const calls: Array<{ method: string; hasModern: boolean; session: string | null }> = [];
    try {
      store.upsertSite({
        name: "acme/legacy",
        displayName: "Legacy",
        baseUrl: "https://legacy.acme.example/mcp",
        status: "active",
        source: "manual",
      });
      const checker = new SiteChecker(store, null, { probeTools: true });
      await checker.checkSiteByName("acme/legacy", {
        syncAfter: false,
        pauseBetweenCallsMs: 0,
        retryPauseMs: 0,
        fetcher: async (_url, init) => {
          const headers = new Headers(init?.headers);
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            id: string;
            method: string;
            params?: { _meta?: unknown };
          };
          const hasModern = Boolean(headers.get("MCP-Protocol-Version")) || Boolean(body.params?._meta);
          const session = headers.get("Mcp-Session-Id");
          calls.push({ method: body.method, hasModern, session });
          if (body.method === "tools/list" && hasModern) {
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32600, message: "Missing session ID" } }),
              { status: 400, headers: { "Content-Type": "application/json" } },
            );
          }
          if (body.method === "initialize") {
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } }),
              { status: 200, headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-1" } },
            );
          }
          if (body.method === "tools/list") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { tools: [{ name: "get_status", annotations: { readOnlyHint: true } }] },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (body.method === "tools/call") {
            if (hasModern) {
              return new Response(
                JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32603, message: "Internal server error" } }),
                { status: 500, headers: { "Content-Type": "application/json" } },
              );
            }
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("{}", { status: 404 });
        },
      });
      const toolCalls = calls.filter((c) => c.method === "tools/call");
      assert.equal(toolCalls.length, 1);
      assert.equal(toolCalls[0].hasModern, false);
      assert.equal(toolCalls[0].session, "sess-1");
      assert.equal(store.getToolChecks("acme/legacy")[0]?.probeOutcome, "ok");
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("classifyProbeResponse catches auth phrasings, unknown input values, and 404 JSON-RPC replies", () => {
    const authSamples = [
      '{"error":{"code":"SESSION_REQUIRED","message":"Tool requires authentication."}}',
      "No ExampleAPI key available for this call.",
      "Connect a ServiceName account before reading private jobs.",
      '{"ok":false,"error":"sign_in","message":"Needs a Demo App account. Sign in to open."}',
      "This connector requires an ExampleCo API key.",
    ];
    for (const text of authSamples) {
      assert.equal(
        classifyProbeResponse(
          { success: true, status: 200, data: { result: { isError: true, content: [{ type: "text", text }] } } },
          false,
        ).outcome,
        "auth_required",
        `expected auth_required for: ${text}`,
      );
    }

    assert.equal(
      classifyProbeResponse(
        {
          success: true,
          status: 200,
          data: { result: { isError: true, content: [{ type: "text", text: 'Unknown component "test".' }] } },
        },
        true,
      ).outcome,
      "invalid_arguments",
    );

    assert.equal(
      classifyProbeResponse(
        {
          success: false,
          status: 404,
          data: { result: { isError: true, content: [{ type: "text", text: "Introuvable." }] } },
          error: "HTTP 404",
        },
        true,
      ).outcome,
      "unclear",
    );

    assert.equal(
      classifyProbeResponse(
        {
          success: false,
          status: 404,
          data: { error: "not_found", message: "Partiet hittades inte." },
          error: "HTTP 404",
        },
        true,
      ).outcome,
      "empty",
    );

    assert.equal(
      classifyProbeResponse({ success: false, status: 404, error: "HTTP 404" }, true).outcome,
      "server_error",
    );
  });

  test("executeMcpRequest keeps status on non-JSON 200 and parses SSE error responses", async () => {
    const html200 = await executeMcpRequest(
      "https://html.acme.example/mcp",
      { jsonrpc: "2.0", id: "1", method: "tools/call", params: { name: "x", arguments: {} } },
      {
        fetcher: async () => new Response("<html>oops</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
      },
    );
    assert.equal(html200.success, false);
    assert.equal(html200.status, 200);

    const sse400 = await executeMcpRequest(
      "https://sse.acme.example/mcp",
      { jsonrpc: "2.0", id: "2", method: "tools/call", params: { name: "x", arguments: {} } },
      {
        fetcher: async () =>
          new Response(
            'event: message\ndata: {"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Unsupported MCP-Protocol-Version"}}\n\n',
            { status: 400, headers: { "Content-Type": "text/event-stream" } },
          ),
      },
    );
    assert.equal(sse400.success, false);
    assert.equal(sse400.status, 400);
    assert.equal(rejectsModernProtocol(sse400), true);
  });
});
