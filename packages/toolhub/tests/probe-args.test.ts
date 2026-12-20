import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { synthesizeProbeArgs } from "../src/crawl/probe-args.js";
import {
  classifyProbeResponse,
  isSafeToProbe,
  needsLegacySession,
} from "../src/crawl/lifecycle.js";
import { SiteChecker } from "../src/crawl/site-checker.js";
import { CatalogStore } from "../src/catalog/store.js";
import { siteToSearchDocument } from "../src/catalog/sync-to-index.js";

describe("synthesizeProbeArgs", () => {
  const fixedNow = new Date("2026-12-16T12:00:00Z");

  test("returns {} when schema has no required fields", () => {
    assert.deepEqual(synthesizeProbeArgs(undefined, fixedNow), {});
    assert.deepEqual(synthesizeProbeArgs({ type: "object", properties: { q: { type: "string" } } }, fixedNow), {});
  });

  test("fills required fields using const, enum, default, examples, formats, and name hints", () => {
    const args = synthesizeProbeArgs(
      {
        type: "object",
        required: [
          "mode",
          "email",
          "url",
          "from",
          "ip_address",
          "query",
          "limit",
          "flag",
          "tags",
          "nested",
          "json_payload",
        ],
        properties: {
          mode: { type: "string", enum: ["fast", "slow"] },
          email: { type: "string", format: "email" },
          url: { type: "string", format: "uri" },
          from: { type: "string", format: "date" },
          ip_address: { type: "string" },
          query: { type: "string" },
          limit: { type: "integer", minimum: 5, maximum: 50 },
          flag: { type: "boolean" },
          tags: { type: "array", items: { type: "string" } },
          nested: {
            type: "object",
            required: ["city"],
            properties: { city: { type: "string" } },
          },
          json_payload: { type: "string" },
          optional_field: { type: "string" },
        },
      },
      fixedNow,
    );

    assert.equal(args.mode, "fast");
    assert.equal(args.email, "example@example.com");
    assert.equal(args.url, "https://example.com");
    assert.equal(args.from, "2026-12-17"); // tomorrow — never in the past
    assert.equal(args.ip_address, "93.184.216.34");
    assert.equal(args.query, "weather");
    assert.equal(args.limit, 5);
    assert.equal(args.flag, false);
    assert.deepEqual(args.tags, ["test"]);
    assert.deepEqual(args.nested, { city: "Berlin" });
    assert.equal(args.json_payload, "{}");
    assert.equal("optional_field" in args, false);
  });

  test("respects minLength, maxLength, and anyOf non-null branches", () => {
    const args = synthesizeProbeArgs(
      {
        type: "object",
        required: ["code", "nullable_num"],
        properties: {
          code: { type: "string", minLength: 10, maxLength: 12 },
          nullable_num: { anyOf: [{ type: "null" }, { type: "number", minimum: 3 }] },
        },
      },
      fixedNow,
    );
    assert.equal(typeof args.code, "string");
    assert.equal((args.code as string).length, 10);
    assert.equal(args.nullable_num, 3);
  });
});

describe("strict isSafeToProbe", () => {
  test("requires explicit readOnlyHint: true and blocks write verbs / destructiveHint", () => {
    assert.equal(
      isSafeToProbe({ name: "get_weather", annotations: { readOnlyHint: true } }),
      true,
    );
    assert.equal(
      isSafeToProbe({
        name: "get_weather",
        inputSchema: { type: "object", required: ["city"] },
      }),
      false,
      "tools without readOnlyHint: true must not be probed",
    );
    assert.equal(
      isSafeToProbe({
        name: "create_item",
        annotations: { readOnlyHint: true },
      }),
      false,
      "write verbs are rejected even when readOnlyHint is true",
    );
    assert.equal(
      isSafeToProbe({
        name: "lookup",
        annotations: { readOnlyHint: true, destructiveHint: true },
      }),
      false,
    );
  });
});

describe("classifyProbeResponse improvements", () => {
  test("classifies clean not-found replies inside JSON-RPC as empty (open, not crashed)", () => {
    const r1 = classifyProbeResponse(
      {
        success: true,
        data: {
          jsonrpc: "2.0",
          id: 1,
          result: { isError: true, content: [{ type: "text", text: 'No product "test". Call list_products.' }] },
        },
      },
      true,
    );
    assert.equal(r1.outcome, "empty");

    const r2 = classifyProbeResponse(
      {
        success: true,
        data: {
          jsonrpc: "2.0",
          id: 1,
          result: { isError: true, content: [{ type: "text", text: "NOT_FOUND: Product not found" }] },
        },
      },
      true,
    );
    assert.equal(r2.outcome, "empty");
  });

  test("keeps HTTP 404 on the MCP endpoint itself as server_error (not empty)", () => {
    const r = classifyProbeResponse({ success: false, status: 404, error: "HTTP 404" }, true);
    assert.equal(r.outcome, "server_error");
  });

  test("detects key/quota auth walls and validation messages cleanly", () => {
    const auth = classifyProbeResponse(
      {
        success: true,
        data: {
          jsonrpc: "2.0",
          id: 1,
          result: {
            isError: true,
            content: [{ type: "text", text: "This tool needs a Conecto key. Sign up with POST /v1/signup" }],
          },
        },
      },
      true,
    );
    assert.equal(auth.outcome, "auth_required");

    const val = classifyProbeResponse(
      {
        success: true,
        data: {
          jsonrpc: "2.0",
          id: 1,
          result: {
            isError: true,
            content: [{ type: "text", text: "Not a valid IPv4 or IPv6 address: test" }],
          },
        },
      },
      true,
    );
    assert.equal(val.outcome, "invalid_arguments");
  });

  test("a well-formed tool refusal we cannot read stays unclear, not server_error", () => {
    const unavailable = classifyProbeResponse(
      {
        success: true,
        data: {
          jsonrpc: "2.0",
          id: 1,
          result: { isError: true, content: [{ type: "text", text: "A requested product or quantity is unavailable. Please review the basket." }] },
        },
      },
      true,
    );
    assert.equal(unavailable.outcome, "unclear");

    const invalidCode = classifyProbeResponse(
      {
        success: true,
        data: {
          jsonrpc: "2.0",
          id: 1,
          result: { isError: true, content: [{ type: "text", text: "A discount code is invalid or inactive." }] },
        },
      },
      true,
    );
    assert.equal(invalidCode.outcome, "unclear");
  });

  test("real failures stay server_error; invalid params stays invalid_arguments", () => {
    assert.equal(classifyProbeResponse({ success: false, status: 500, error: "HTTP 500" }, true).outcome, "server_error");
    assert.equal(
      classifyProbeResponse(
        { success: true, data: { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "boom" } } },
        true,
      ).outcome,
      "server_error",
    );
    assert.equal(
      classifyProbeResponse(
        {
          success: true,
          data: {
            jsonrpc: "2.0",
            id: 1,
            result: { isError: true, content: [{ type: "text", text: "TypeError: cannot read properties of undefined" }] },
          },
        },
        true,
      ).outcome,
      "server_error",
    );
    assert.equal(
      classifyProbeResponse(
        {
          success: true,
          data: { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid arguments for quote_cart: $.items: required" } },
        },
        true,
      ).outcome,
      "invalid_arguments",
    );
  });

  test("detects legacy stateful MCP missing-session errors", () => {
    assert.equal(
      needsLegacySession({
        success: false,
        status: 400,
        data: { error: { code: -32600, message: "Bad Request: Missing session ID" } },
      }),
      true,
    );
    assert.equal(
      needsLegacySession({ success: true, data: { jsonrpc: "2.0", id: 1, result: { tools: [] } } }),
      false,
    );
  });
});

describe("probe retry with empty arguments", () => {
  test("an unreadable refusal is asked again empty and the readable answer is stored", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const itemSchema = {
      type: "object",
      required: ["items"],
      properties: {
        items: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["id", "quantity"],
            properties: { id: { type: "string" }, quantity: { type: "integer", minimum: 1 } },
          },
        },
      },
    };
    const toolOf = (name: string, inputSchema: unknown) => ({
      name,
      description: `${name} read tool`,
      inputSchema,
      annotations: { readOnlyHint: true },
    });
    const tools = [
      toolOf("quote_cart", itemSchema),
      toolOf("mystery", { type: "object", required: ["x"], properties: { x: { type: "string" } } }),
      toolOf("broken_http", { type: "object", required: ["x"], properties: { x: { type: "string" } } }),
      toolOf("plain", { type: "object", properties: {} }),
    ];

    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          id?: unknown;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        res.setHeader("Content-Type", "application/json");
        if (rpc.method === "tools/list") {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools } }));
          return;
        }
        if (rpc.method === "tools/call") {
          const name = rpc.params?.name ?? "";
          const args = rpc.params?.arguments ?? {};
          calls.push({ name, args });
          if (name === "quote_cart") {
            if (args.items) {
              res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "A requested product or quantity is unavailable. Please review the basket." }] } }));
            } else {
              res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32602, message: "Invalid arguments for quote_cart: $.items: required" } }));
            }
            return;
          }
          if (name === "mystery") {
            res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "Wibble wobble." }] } }));
            return;
          }
          if (name === "broken_http") {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: "boom" }));
            return;
          }
          if (name === "plain") {
            res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "all good" }] } }));
            return;
          }
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const { port } = srv.address() as AddressInfo;
    const store = new CatalogStore(":memory:");
    const checker = new SiteChecker(store, null, { probeTools: true, allowLoopback: true });
    try {
      store.upsertSite({
        name: "retry-site",
        displayName: "Retry Site",
        baseUrl: `http://127.0.0.1:${port}/mcp`,
        source: "manual",
        managed: true,
      });
      const res = await checker.checkSiteByName("retry-site", {
        allowLoopback: true,
        pauseBetweenCallsMs: 0,
        retryPauseMs: 0,
      });
      assert.equal(res?.outcome, "reachable");
      const checks = new Map(store.getToolChecks("retry-site").map((c) => [c.toolName, c.probeOutcome]));
      assert.equal(checks.get("quote_cart"), "invalid_arguments");
      assert.equal(checks.get("mystery"), "unclear");
      assert.equal(checks.get("broken_http"), "server_error");
      assert.equal(checks.get("plain"), "ok");

      // Made-up args first, then one empty call for the two unclear/failed tools.
      const quoteCalls = calls.filter((c) => c.name === "quote_cart");
      assert.equal(quoteCalls.length, 2);
      assert.ok(Array.isArray(quoteCalls[0].args.items));
      assert.deepEqual(quoteCalls[1].args, {});
      assert.equal(calls.filter((c) => c.name === "mystery").length, 2);
      assert.equal(calls.filter((c) => c.name === "broken_http").length, 2);
      assert.equal(calls.filter((c) => c.name === "plain").length, 1, "an empty call is not repeated");

      // Index: invalid_arguments is attached; unclear stays out of the tool card entirely.
      const site = store.getSite("retry-site")!;
      const doc = siteToSearchDocument(site, store.getToolChecks("retry-site"));
      const indexed = (doc.capabilities?.tools as Array<{ name: string; checked_call?: { outcome: string } }>) ?? [];
      assert.equal(indexed.find((t) => t.name === "quote_cart")?.checked_call?.outcome, "invalid_arguments");
      assert.equal(indexed.find((t) => t.name === "mystery")?.checked_call, undefined);
      assert.equal(indexed.find((t) => t.name === "broken_http")?.checked_call?.outcome, "server_error");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
