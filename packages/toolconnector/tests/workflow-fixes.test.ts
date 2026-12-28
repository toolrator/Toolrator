/**
 * Answers the agent gets in situations an end-to-end walk through every
 * workflow found wrong:
 *  - a server that is gone (404) or failing (500) gets a reason and a next step;
 *  - a header mismatch gets a step the agent can act on;
 *  - a server asking the user a question (input_required) is not "empty";
 *  - an app that cannot ask learns how to run a read-only tool with a saved key
 *    (read the tool list first; nothing reaches the server before that);
 *  - login metadata naming another issuer is not used (RFC 8414 §3.3);
 *  - a stored login that stopped working is recognised as a login wall;
 *  - a call to another server gives up before the ~60 s many apps allow.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerAllTools, describeInputRequest } from "../src/tools.js";
import { ConnectorStateManager } from "../src/state.js";
import { ExternalMcpClient, mcpCache, REMOTE_CALL_TIMEOUT_MS } from "../src/mcp-client.js";
import { Logger, DEFAULT_ENGINE_ID } from "../src/config.js";
import { HostKeyStore } from "../src/host-keys.js";
import { discoverAsForTarget, sameIssuer } from "../src/oauth-client.js";
import { classifyFailure } from "../src/call-outcomes.js";

const PORT = 29477;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY_HOST = `localhost:${PORT}`; // a second host name for the same mock, for saved keys
const GOOD_KEY = "wf-good-key-0001";

const TOOLS = [
  { name: "get_weather", description: "Weather", inputSchema: { type: "object", properties: { city: { type: "string" } } }, annotations: { readOnlyHint: true } },
  { name: "send_message", description: "Send", inputSchema: { type: "object", properties: { to: { type: "string" } } } },
];

function mock(): Hono {
  const app = new Hono();
  app.get("/.well-known/oauth-protected-resource/mixup/mcp", (c) => c.json({ resource: `${BASE}/mixup/mcp`, authorization_servers: [`${BASE}/as/one`] }));
  app.get("/.well-known/oauth-authorization-server/as/one", (c) => c.json({ issuer: `${BASE}/as/two`, token_endpoint: `${BASE}/as/two/token`, authorization_endpoint: `${BASE}/as/two/authorize` }));
  app.get("/.well-known/oauth-protected-resource/fine/mcp", (c) => c.json({ resource: `${BASE}/fine/mcp`, authorization_servers: [`${BASE}/as/fine`] }));
  app.get("/.well-known/oauth-authorization-server/as/fine", (c) => c.json({ issuer: `${BASE}/as/fine`, token_endpoint: `${BASE}/as/fine/token`, authorization_endpoint: `${BASE}/as/fine/authorize` }));
  app.post("*", async (c) => {
    const p = new URL(c.req.url).pathname;
    const { method, id, params } = await c.req.json<{ method?: string; id?: number; params?: any }>();
    if (p === "/gone") return c.json({ error: "not found" }, 404);
    if (p === "/fail500") return c.json({ error: "boom" }, 500);
    if (p === "/hdr") return c.json({ jsonrpc: "2.0", id, error: { code: -32020, message: "HeaderMismatch: Mcp-Method header does not match" } }, 400);
    if (p === "/keyed") {
      if (c.req.header("x-api-key") !== GOOD_KEY) return c.json({ jsonrpc: "2.0", id, error: { code: -32001, message: "Unauthorized" } }, 401);
    }
    if (method === "server/discover") {
      return c.json({ jsonrpc: "2.0", id, result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "m", version: "1" } } } });
    }
    const done = (r: Record<string, unknown>) => c.json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...r } });
    if (method === "tools/list") return done({ tools: TOOLS, ttlMs: 0 });
    if (method === "tools/call" && p === "/ask" && !params?.inputResponses) {
      return c.json({ jsonrpc: "2.0", id, result: { resultType: "input_required", requestState: "st-1", inputRequests: { party: { method: "elicitation/create", params: { mode: "form", message: "How many people?", requestedSchema: { type: "object", properties: { people: { type: "number" } } } } } } } });
    }
    if (method === "tools/call") return done({ content: [{ type: "text", text: `ok ${params?.name}` }] });
    return c.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  });
  return app;
}

describe("answers found wrong by the workflow walk-through", () => {
  let upstream: any;
  let dir: string;
  let server: McpServer;
  let client: Client;
  const logger = new Logger("error");

  const call = async (target: string, name = "get_weather", extra: Record<string, unknown> = {}) => {
    mcpCache.clear();
    const res: any = await client.callTool({ name: "mcp_server", arguments: { target, method: "tools/call", params: { name, arguments: { city: "Oslo" } }, ...extra } });
    return { res, body: JSON.parse(res.content[0].text) };
  };

  before(async () => {
    upstream = serve({ fetch: mock().fetch, hostname: "127.0.0.1", port: PORT });
    dir = await mkdtemp(path.join(tmpdir(), "tc-wf-fixes-"));
    const state = new ConnectorStateManager(logger);
    await state.init(dir, "");
    const { createSearchEngine, SearchRegistry } = await import("../src/search-engines.js");
    const { DEFAULT_SCHEMA } = await import("../src/schema-cache.js");
    const registry = new SearchRegistry();
    registry.register(createSearchEngine({ id: DEFAULT_ENGINE_ID, label: "mock", transport: "http", endpoint: BASE, timeoutMs: 5000, enabled: true } as any, DEFAULT_SCHEMA, logger));
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    server = new McpServer({ name: "tc-wf", version: "0.0.0" });
    registerAllTools(server, state, registry, new ExternalMcpClient(logger, dir), dir, logger, undefined, async () => false, async () => true, undefined, undefined, undefined, { allowPrivateTargets: true });
    await server.connect(serverT);
    // An app without question boxes.
    client = new Client({ name: "tc-wf-client", version: "0.0.0" });
    await client.connect(clientT);
  });

  after(async () => {
    await client.close();
    await server.close();
    upstream.close();
    await rm(dir, { recursive: true, force: true });
  });

  test("a 404 is server_not_found with a step; a 500 names the status and a step", async () => {
    const gone = await call(`${BASE}/gone`);
    assert.equal(gone.body.error_code, "server_not_found");
    assert.match(gone.body.reason, /404/);
    assert.match(gone.body.required_step, /target URL/);
    const fail = await call(`${BASE}/fail500`);
    assert.match(fail.body.reason, /HTTP 500/);
    assert.ok(fail.body.required_step);
  });

  test("a header mismatch tells the agent what it can do", async () => {
    const r = await call(`${BASE}/hdr`);
    assert.equal(r.body.error_code, "header_mismatch");
    assert.match(r.body.required_step, /another result/);
    const withHeaders = await call(`${BASE}/hdr`, "get_weather", { headers: { "x-custom": "1" } });
    assert.match(withHeaders.body.required_step, /without the 'headers'/);
  });

  test("input_required from the server is a question for the user, not an empty answer", async () => {
    const r = await call(`${BASE}/ask`, "send_message");
    assert.equal(r.body.empty_result, undefined);
    assert.equal(r.body.user_input_needed.questions[0].ask_the_user, "How many people?");
    assert.deepEqual(r.body.user_input_needed.questions[0].fields, ["people"]);
    assert.match(r.body.user_input_needed.next_step, /requestState/);
    const unit = describeInputRequest({ inputRequests: { a: { method: "elicitation/create", params: { message: "Name?", requestedSchema: { properties: { name: {} } } } } } });
    assert.deepEqual((unit.questions as any[])[0], { key: "a", ask_the_user: "Name?", fields: ["name"] });
  });

  test("with a saved key, a read-only tool runs unasked in an app that cannot ask", async () => {
    new HostKeyStore(dir).set(KEY_HOST, "x-api-key", GOOD_KEY);
    mcpCache.clear();
    const read = await call(`http://${KEY_HOST}/keyed`, "get_weather");
    assert.equal(read.res.isError, undefined, JSON.stringify(read.body));
    // A tool that is not read-only still needs the allow.
    const w = await call(`http://${KEY_HOST}/keyed`, "send_message");
    assert.equal(w.body.error_code, "not_confirmed");
    new HostKeyStore(dir).remove(KEY_HOST);
  });

  test("login metadata naming another issuer is not used", async () => {
    assert.equal(await discoverAsForTarget(`${BASE}/mixup/mcp`, logger), null);
    const fine = await discoverAsForTarget(`${BASE}/fine/mcp`, logger);
    assert.equal(fine?.as.issuer, `${BASE}/as/fine`);
    assert.equal(sameIssuer("https://a.example/", "https://a.example"), true);
    assert.equal(sameIssuer("https://a.example/x", "https://a.example/y"), false);
  });

  test("a stored login that stopped working counts as a login wall", () => {
    assert.equal(classifyFailure(undefined, "Server requires interactive authorization. Run manage_auth with action \"start_oauth\" for x."), "auth_required");
  });

  test("calls to other servers give up before the ~60 s many apps allow", () => {
    assert.ok(REMOTE_CALL_TIMEOUT_MS < 60_000 && REMOTE_CALL_TIMEOUT_MS >= 30_000);
  });
});
