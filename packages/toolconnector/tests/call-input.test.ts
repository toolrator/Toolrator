/**
 * mcp_server input is never guessed at or dropped: a mistake means nothing is
 * sent, and the answer says what is wrong and how to write it, all at once.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { checkCallInput } from "../src/call-input.js";
import { registerAllTools } from "../src/tools.js";
import { ConnectorStateManager } from "../src/state.js";
import { ExternalMcpClient } from "../src/mcp-client.js";
import { Logger } from "../src/config.js";
import { SearchRegistry } from "../src/search-engines.js";

const TARGET = "https://example.com/mcp";
const call = (params: unknown, extra: Record<string, unknown> = {}) =>
  ({ target: TARGET, method: "tools/call", params, ...extra });
const one = (input: Record<string, unknown>, expected: RegExp) => {
  const mistakes = checkCallInput(input);
  assert.equal(mistakes.length, 1, `${JSON.stringify(input)} -> ${JSON.stringify(mistakes)}`);
  assert.match(mistakes[0], expected);
};
const none = (input: Record<string, unknown>) =>
  assert.deepEqual(checkCallInput(input), [], JSON.stringify(input));

describe("checkCallInput", () => {
  test("correct requests have no mistakes", () => {
    none(call({ name: "weather", arguments: { city: "Berlin" } }));
    none(call({ name: "ping_me" }));
    none(call({ name: "w", arguments: {}, requestState: "abc", inputResponses: { a: { action: "accept" } } }));
    none(call({ name: "w" }, { headers: { Authorization: "Bearer x" }, max_chars: 200 }));
    none({ target: TARGET, method: "tools/list" });
    none({ target: TARGET, method: "tools/list", params: {}, match: "weather city" });
    none({ target: TARGET, method: "resources/list" });
    none({ target: TARGET, method: "resources/read", params: { uri: "file:///a" } });
    none({ target: TARGET, method: "prompts/get", params: { name: "p", arguments: { a: "1" } } });
  });

  test("the tool's own input names and pass-through methods are not checked", () => {
    none(call({ name: "w", arguments: { anything: 1, cty: "x" } }));
    none({ target: TARGET, method: "tasks/get", params: { taskId: "t1" } });
    none({ target: TARGET, method: "custom/echo", params: { value: 42 } });
    none({ target: TARGET, method: "resources/templates/list", params: { cursor: "2" } });
  });

  test("a missing basic field is named", () => {
    one({ method: "tools/list" }, /"target" is missing/);
    one({ target: TARGET }, /"method" is missing/);
    one({ url: TARGET, method: "tools/list" }, /no field "url".*"target"/);
  });

  test("an unknown field outside params says where it belongs", () => {
    one(call({ name: "w" }, { arguments: { city: "x" } }), /"arguments".*"params\.arguments"/);
    one(call(undefined, { name: "w" }), /"name".*"params\.name"/);
    one(call({ name: "w" }, { header: { a: "b" } }), /no field "header".*"headers"/);
    one(call({ name: "w" }, { timeout: 5 }), /no field "timeout".*Fields you can use/);
  });

  test("an unknown field inside params says where it belongs", () => {
    one(call({ name: "w", city: "Berlin" }), /no field "params\.city".*"params\.arguments"/);
    one(call({ name: "w", args: { city: "Berlin" } }), /no field "params\.args".*"params\.arguments"/);
    one(call({ tool: "w" }), /no field "params\.tool".*"params\.name"/);
    one(call({ name: "w", headers: {} }), /"headers" goes next to "params"/);
    one({ target: TARGET, method: "tools/list", params: { match: "x" } }, /"match" goes next to "params"/);
    one({ target: TARGET, method: "tools/list", params: { cursor: "2" } }, /whole list/);
    one({ target: TARGET, method: "resources/read", params: { uri: "a:b", url: "x" } }, /no field "params\.url"/);
  });

  test("tool inputs as text are not converted", () => {
    one(call({ name: "w", arguments: '{"city":"Berlin"}' }), /"params\.arguments" must be an object.*not.*text/i);
    one(call({ name: "w", arguments: ["Berlin"] }), /"params\.arguments" must be an object/);
    one(call({ name: "w", arguments: null }), /"params\.arguments" must be an object/);
    one(call('{"name":"w"}'), /"params" must be an object/);
  });

  test("a missing name or uri is named", () => {
    one(call({ arguments: {} }), /"params\.name" is missing.*tools\/list/);
    one(call(undefined), /"params\.name" is missing/);
    one(call({ name: "  " }), /"params\.name" is missing/);
    one(call({ name: 5 }), /"params\.name" must be text/);
    one({ target: TARGET, method: "prompts/get" }, /"params\.name" is missing.*prompts\/list/);
    one({ target: TARGET, method: "resources/read", params: {} }, /"params\.uri" is missing.*resources\/list/);
  });

  test("match, max_chars and headers are checked", () => {
    one(call({ name: "w" }, { match: "x" }), /"match" only works with method "tools\/list"/);
    one({ target: TARGET, method: "tools/list", match: ["x"] }, /"match" must be text/);
    one({ target: TARGET, method: "tools/list", match: "x".repeat(201) }, /"match".*200/);
    one(call({ name: "w" }, { max_chars: "500" }), /"max_chars" must be a whole number.*Write 500/);
    one(call({ name: "w" }, { max_chars: 10 }), /"max_chars"/);
    one(call({ name: "w" }, { headers: "Authorization: x" }), /"headers" must be an object/);
    const secret = checkCallInput(call({ name: "w" }, { headers: { "x-api-key": ["sk-123"] } }));
    assert.equal(secret.length, 1);
    assert.match(secret[0], /"headers\.x-api-key" must be text/);
    assert.doesNotMatch(secret[0], /sk-123/, "header values are not echoed");
    assert.doesNotMatch(checkCallInput(call({ name: "w" }, { headers: "Bearer sk-123" }))[0], /sk-123/);
  });

  test("all mistakes are listed at once", () => {
    const mistakes = checkCallInput({ method: "tools/call", params: { city: "x" }, match: "y", max_chars: 1 });
    for (const part of [/"target"/, /params\.city/, /params\.name/, /"match"/, /"max_chars"/]) {
      assert.ok(mistakes.some((m) => part.test(m)), `${part} in ${JSON.stringify(mistakes)}`);
    }
  });
});

describe("mcp_server with mistakes", () => {
  let upstream: Server;
  let dir: string;
  let server: McpServer;
  let client: Client;
  let url: string;
  let requests: string[] = [];

  const run = async (args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name: "mcp_server", arguments: args });
    return { res, body: JSON.parse(res.content[0].text) };
  };

  before(async () => {
    upstream = createServer((req, res) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        const { id, method, params } = JSON.parse(data || "{}");
        requests.push(method);
        const result = method === "server/discover"
          ? { supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, serverInfo: { name: "m", version: "1" } }
          : method === "tools/call"
            ? { resultType: "complete", content: [{ type: "text", text: `got ${JSON.stringify(params.arguments)}` }] }
            : { resultType: "complete", tools: [] };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/mcp`;
    dir = await mkdtemp(path.join(tmpdir(), "tc-call-"));
    const logger = new Logger("error");
    const state = new ConnectorStateManager(logger);
    await state.init(dir, "");
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    server = new McpServer({ name: "tc-call", version: "0.0.0" });
    registerAllTools(server, state, new SearchRegistry(), new ExternalMcpClient(logger), dir, logger, undefined, async () => false, async () => true, undefined, undefined, undefined, { allowPrivateTargets: true });
    await server.connect(serverT);
    client = new Client({ name: "tc-call-client", version: "0.0.0" });
    await client.connect(clientT);
  });

  after(async () => {
    await client.close();
    await server.close();
    upstream.closeAllConnections();
    upstream.close();
    await rm(dir, { recursive: true, force: true });
  });

  test("the agent still sees the typed schema", async () => {
    const { tools } = await client.listTools();
    const schema: any = tools.find((t) => t.name === "mcp_server")!.inputSchema;
    assert.deepEqual(schema.required, ["target", "method"]);
    assert.equal(schema.properties.params.type, "object");
    assert.equal(schema.properties.max_chars.type, "integer");
    assert.equal(schema.additionalProperties, false);
  });

  test("nothing is sent, and every mistake is in the answer", async () => {
    requests = [];
    const { res, body } = await run({ target: url, method: "tools/call", params: { name: "w", city: "x" }, arguments: {} });
    assert.equal(res.isError, true);
    assert.equal(body.error_code, "invalid_arguments");
    assert.match(body.reason, /Nothing was sent: 2 mistakes/);
    assert.equal(body.mistakes.length, 2, JSON.stringify(body));
    assert.deepEqual(requests, []);
  });

  test("a correct call reaches the server", async () => {
    requests = [];
    const { res, body } = await run({ target: url, method: "tools/call", params: { name: "w", arguments: { city: "x" } } });
    assert.equal(res.isError, undefined, JSON.stringify(body));
    assert.match(body.result.content[0].text, /"city":"x"/);
    assert.ok(requests.includes("tools/call"));
  });
});
