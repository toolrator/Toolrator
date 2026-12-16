import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { synthesizeProbeArgs } from "../src/crawl/probe-args.js";
import {
  classifyProbeResponse,
  isSafeToProbe,
  needsLegacySession,
} from "../src/crawl/lifecycle.js";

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
