/**
 * Agent-facing output shaping: what the model actually reads. Search results
 * must stay small and call-ready; passthrough results drop transport
 * bookkeeping; connection failures read as plain causes.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compactSearchResult,
  connectionProblem,
  describeInputSchema,
  isToolhubSearchResult,
  tidyPassthroughResult,
} from "../src/agent-output.js";

function manyTools(prefix: string, n: number) {
  return Array.from({ length: n }, (_, i) => ({
    name: `${prefix}_${i}`,
    description: `Does ${prefix} thing number ${i} `.repeat(8),
    compact_schema: `input: { id: string(required), note_${i}: string }`,
  }));
}

const raw = {
  hits: [
    {
      mcp_name: "registry/mail", display_name: "Mail Co", description: "Email for agents", base_url: "https://mail.example/mcp",
      auth_status: "open", health_status: "healthy", verified: true,
      capabilities: { tools: [...manyTools("archive", 40), { name: "send_email", description: "Send an email", compact_schema: "input: { to: string(required) }" }] },
      content_hash: "x".repeat(64), _rankingScore: 0.99,
    },
    {
      mcp_name: "registry/crm", display_name: "CRM", description: "d".repeat(900), base_url: "https://crm.example/mcp",
      auth_status: "required", health_status: "unhealthy",
      capabilities: { tools: manyTools("lead", 30) },
    },
  ],
  toolHits: [
    { name: "send_email", description: "Send an email", compactSchema: "input: { to: string(required) }", server_mcp_name: "registry/mail", server_display_name: "Mail Co", server_base_url: "https://mail.example/mcp" },
    { name: "notify", description: "Send a notification email", compactSchema: "input: { msg: string }", server_mcp_name: "registry/other", server_display_name: "Other", server_base_url: "https://other.example/mcp" },
  ],
  total: 12,
  facets: { provider: { registry: 12 } },
};

describe("compactSearchResult", () => {
  test("recognises only toolhub-shaped results", () => {
    assert.equal(isToolhubSearchResult(raw), true);
    assert.equal(isToolhubSearchResult({ results: [] }), false);
    assert.equal(isToolhubSearchResult({ hits: [{ title: "x" }] }), false);
  });

  test("is call-ready and a fraction of the raw size", () => {
    const out = compactSearchResult(raw, "send an email", 0) as any;
    assert.ok(JSON.stringify(out).length < JSON.stringify(raw).length / 4, "compact output must be far smaller");
    const [mail, crm] = out.results;
    assert.equal(mail.target, "https://mail.example/mcp");
    assert.equal(mail.auth, "open");
    assert.equal(mail.tool_count, 41);
    assert.equal(mail.relevant_tools[0].name, "send_email", "the engine's own tool match comes first");
    assert.equal(mail.relevant_tools[0].input, "{ to: string(required) }");
    assert.equal(mail.relevant_tools.length, 3);
    assert.equal(crm.auth, "required");
    assert.ok(crm.description.length <= 300);
    assert.equal("content_hash" in mail || "_rankingScore" in mail, false);
    assert.equal(out.other_matching_tools.length, 1);
    assert.equal(out.other_matching_tools[0].target, "https://other.example/mcp");
    assert.equal(out.next_offset, 2);
    assert.match(out.how_to_use, /tools\/call/);
  });

  test("no next_offset on the last page", () => {
    const out = compactSearchResult({ ...raw, total: 2 }, "x", 0) as any;
    assert.equal("next_offset" in out, false);
  });
});

describe("describeInputSchema", () => {
  test("lists names, types and required markers", () => {
    assert.equal(
      describeInputSchema({ type: "object", properties: { name: { type: "string" }, count: { type: "integer" }, unit: { enum: ["c", "f"] } }, required: ["name"] }),
      "{ name: string(required), count: integer, unit: enum[c|f] }",
    );
    assert.equal(describeInputSchema({ type: "object", properties: {} }), "empty object");
  });
});

describe("tidyPassthroughResult", () => {
  test("drops server identity meta and cache hints, keeps everything else", () => {
    const out = tidyPassthroughResult({
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "s" }, task_id: "t1" },
      ttlMs: 0, cacheScope: "private", content: [{ type: "text", text: "ok" }],
    }) as any;
    assert.deepEqual(out, { _meta: { task_id: "t1" }, content: [{ type: "text", text: "ok" }] });
    assert.deepEqual(tidyPassthroughResult({ _meta: { "io.modelcontextprotocol/serverInfo": {} }, tools: [] }), { tools: [] });
  });
});

describe("connectionProblem", () => {
  test("names the cause in plain words", () => {
    assert.match(connectionProblem("fetch failed: getaddrinfo ENOTFOUND x.invalid", "https://x.invalid/mcp")!, /does not resolve/);
    assert.match(connectionProblem("connect ECONNREFUSED 127.0.0.1:1", "http://127.0.0.1:1/mcp")!, /refused/);
    assert.equal(connectionProblem("HTTP 500", "https://a.example/mcp"), undefined);
  });
});

test("the stdio server exits when the host closes stdin", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "tc-eof-"));
  try {
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      env: {
        ...process.env,
        CONNECTOR_CONFIG_DIR: dir,
        CONNECTOR_SEARCH_CONFIG_MODE: "file",
        CONNECTOR_UPSTREAM_URL: "http://127.0.0.1:9",
        CONNECTOR_LOG_LEVEL: "error",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdout.resume();
    child.stderr.resume();
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    // Give it time to boot and bind stdin, then hang up like a host does.
    await new Promise((r) => setTimeout(r, 4000));
    child.stdin.end();
    const code = await Promise.race([exited, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 8000))]);
    if (code === "timeout") child.kill();
    assert.equal(code, 0, "connector must exit cleanly after stdin EOF");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
