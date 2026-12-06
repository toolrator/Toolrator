/**
 * Search input is never guessed at or dropped: a mistake stops the search and the
 * answer says what is wrong and how to write it, all mistakes at once.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { checkSearchInput } from "../src/search-input.js";
import { registerAllTools } from "../src/tools.js";
import { ConnectorStateManager } from "../src/state.js";
import { ExternalMcpClient } from "../src/mcp-client.js";
import { Logger, DEFAULT_ENGINE_ID } from "../src/config.js";
import { createSearchEngine, SearchRegistry } from "../src/search-engines.js";
import { DEFAULT_SCHEMA, FALLBACK_SCHEMA } from "../src/schema-cache.js";

const own = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ inputSchema: { type: "object", properties, ...extra } });
const ENGINES = [
  { id: DEFAULT_ENGINE_ID, schema: DEFAULT_SCHEMA },
  { id: "declared", schema: own({ q: { type: "string" }, cost: { type: "number" } }) },
  { id: "open", schema: own({ q: { type: "string" } }, { additionalProperties: true }) },
  { id: "silent", schema: DEFAULT_SCHEMA },
  { id: "unloaded", schema: FALLBACK_SCHEMA },
];
const check = (input: Record<string, unknown>) => checkSearchInput(input, ENGINES);
const one = (input: Record<string, unknown>, expected: RegExp) => {
  const mistakes = check(input);
  assert.equal(mistakes.length, 1, `${JSON.stringify(input)} -> ${JSON.stringify(mistakes)}`);
  assert.match(mistakes[0], expected);
};

describe("checkSearchInput", () => {
  test("correct requests have no mistakes", () => {
    assert.deepEqual(check({ query: "weather" }), []);
    assert.deepEqual(check({ engine: DEFAULT_ENGINE_ID, arguments: { query: "weather", limit: 5, offset: 0, cost: ["free"] } }), []);
    assert.deepEqual(check({ query: "x", detail: "full", tools_per_server: 0, login: ["none"], where: { "tool.read_only": true } }), []);
    assert.deepEqual(check({ query: "x", arguments: { query: "x" } }), [], "the same value twice is not a conflict");
  });

  test("a wrong field name says what to write", () => {
    one({ q: "weather" }, /no field "q".*"query"/);
    one({ arguments: { q: "weather" } }, /no field "q".*"query"/);
    one({ query: "x", has: ["free"] }, /cannot filter by "has".*"cost"/);
    one({ query: "x", costs: ["free"] }, /no field "costs".*Fields you can use.*cost/);
    one({ query: "x", arguments: { toString: 1 } }, /no field "toString"/);
    one({ query: "x", arguments: { detail: "full" } }, /"detail" goes next to "arguments"/);
  });

  test("a wrong kind of value is not converted", () => {
    one({ query: "x", cost: "free" }, /"cost" must be a list, you wrote "free"\. Write \["free"\]/);
    one({ arguments: { query: "x", cost: "free" } }, /"cost" must be a list/);
    one({ query: "x", cost: ["cheap"] }, /does not know "cheap".*free, partly_paid/);
    one({ query: "x", login: [] }, /"login" is an empty list/);
    one({ query: "x", limit: "5" }, /"limit" must be a whole number.*Write 5/);
    one({ query: "x", exclude_paid: "true" }, /"exclude_paid" must be true or false/);
    one({ query: "x", no_login: true }, /no field "no_login" any more.*"login": \["none"\]/);
    one({ query: "x", auth: ["open"] }, /no field "auth" any more.*"login": \["none"\]/);
    one({ query: "x", detail: "everything" }, /"detail".*names, compact, full/);
    one({ query: "x", engine: "nope" }, /"engine"/);
    one({ query: "x", arguments: "query=x" }, /"arguments" must be an object/);
    one({ query: "x", where: { "tool.readonly": true } }, /unknown field "tool\.readonly"/);
    one({ query: "x", arguments: { query: "y" } }, /"query" is written twice/);
    one({}, /"query" is missing/);
    one({ query: "  " }, /"query" is missing/);
  });

  test("all mistakes are listed at once", () => {
    const mistakes = check({ q: "weather", cost: "free", has: ["free"], where: { "tool.readonly": true, "server.has": 1 } });
    for (const part of [/"q"/, /"cost" must be a list/, /"has"/, /tool\.readonly/, /server\.has/]) {
      assert.ok(mistakes.some((m) => part.test(m)), `${part} in ${JSON.stringify(mistakes)}`);
    }
  });

  test("another engine is checked against the fields it declares", () => {
    assert.deepEqual(check({ engine: "declared", arguments: { q: "x", cost: 3 } }), [], "its own fields, its own types");
    one({ engine: "declared", arguments: { quary: "x" } }, /no field "quary".*q/);
    assert.deepEqual(check({ engine: "declared", arguments: { q: "x", exclude_paid: true } }), [], "connector filters work everywhere");
    for (const engine of ["open", "silent", "unloaded"]) {
      assert.deepEqual(check({ engine, arguments: { anything: 1 } }), [], `${engine}: no field list to check against`);
    }
  });
});

describe("search_mcp_ecosystem with mistakes", () => {
  let upstream: Server;
  let dir: string;
  let server: McpServer;
  let client: Client;
  let searches = 0;

  const search = async (args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name: "search_mcp_ecosystem", arguments: args });
    return { res, body: JSON.parse(res.content[0].text) };
  };

  before(async () => {
    upstream = createServer((_req, res) => {
      searches++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ hits: [], total: 0 }));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    dir = await mkdtemp(path.join(tmpdir(), "tc-input-"));
    const logger = new Logger("error");
    const state = new ConnectorStateManager(logger);
    await state.init(dir, "");
    const registry = new SearchRegistry();
    registry.register(createSearchEngine({ id: DEFAULT_ENGINE_ID, label: "mock", transport: "http", endpoint: base, timeoutMs: 5000, enabled: true } as any, DEFAULT_SCHEMA, logger));
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    server = new McpServer({ name: "tc-input", version: "0.0.0" });
    registerAllTools(server, state, registry, new ExternalMcpClient(logger), dir, logger, undefined, async () => false, async () => true);
    await server.connect(serverT);
    client = new Client({ name: "tc-input-client", version: "0.0.0" });
    await client.connect(clientT);
  });

  after(async () => {
    await client.close();
    await server.close();
    upstream.close();
    await rm(dir, { recursive: true, force: true });
  });

  test("the agent still sees the typed schema", async () => {
    const { tools } = await client.listTools();
    const schema: any = tools.find((t) => t.name === "search_mcp_ecosystem")!.inputSchema;
    assert.equal(schema.properties.cost.type, "array");
    assert.deepEqual(schema.properties.cost.items.enum, ["free", "partly_paid", "paid", "unknown"]);
    assert.equal(schema.properties.query.type, "string");
    assert.equal(schema.additionalProperties, false);
  });

  test("nothing is searched, and every mistake is in the answer", async () => {
    const before = searches;
    const { res, body } = await search({ q: "weather", cost: "free" });
    assert.equal(res.isError, true);
    assert.equal(body.error_code, "invalid_arguments");
    assert.match(body.reason, /Nothing was searched/);
    assert.equal(body.mistakes.length, 2, JSON.stringify(body));
    assert.equal(searches, before);
  });

  test("a correct request is searched", async () => {
    const before = searches;
    const { res } = await search({ query: "weather", cost: ["free"] });
    assert.equal(res.isError, undefined);
    assert.equal(searches, before + 1);
  });
});
