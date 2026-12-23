import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { publicFetch } from "../src/crawl/public-fetch.js";
import { classifyListResponse, classifyProbeResponse } from "../src/crawl/lifecycle.js";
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
});
