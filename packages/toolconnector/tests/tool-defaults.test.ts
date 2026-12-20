import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { DEFAULT_MAX_CHARS } from "../src/agent-output.js";
import { DEFAULT_ENGINE_ID, Logger } from "../src/config.js";
import { describeManageAuth, describeMcpServer, describeSearchMcpEcosystem } from "../src/descriptions.js";
import { ExternalMcpClient } from "../src/mcp-client.js";
import { SearchRegistry } from "../src/search-engines.js";
import type { SearchEngine } from "../src/search-engines.js";
import { DEFAULT_SCHEMA, type EngineSchema } from "../src/schema-cache.js";
import { ConnectorStateManager } from "../src/state.js";
import { registerAllTools } from "../src/tools.js";

class MockEngine implements SearchEngine {
  readonly id: string;
  readonly label: string;
  readonly schema: EngineSchema;
  readonly notes?: string;
  lastArgs: Record<string, unknown>[] = [];
  constructor(id: string, label: string, schema: EngineSchema = DEFAULT_SCHEMA, notes?: string) {
    this.id = id;
    this.label = label;
    this.schema = schema;
    this.notes = notes;
  }
  async search(args: Record<string, unknown>) {
    this.lastArgs.push(args);
    return {
      hits: [
        {
          mcp_name: "test/demo",
          display_name: "Demo Server",
          description: "Demo server",
          base_url: "https://demo.example/mcp",
          health: "healthy",
          capabilities: { tools: [{ name: "ping_demo", description: "demo", inputSchema: { type: "object", properties: {} } }] },
        },
      ],
      total: 1,
    };
  }
  async close() {}
}

describe("toolconnector defaults, single-engine mode, and description cleanup", () => {
  test("DEFAULT_MAX_CHARS is 15000", () => {
    assert.equal(DEFAULT_MAX_CHARS, 15_000);
  });

  test("single-engine description omits multi-engine text even when notes are set", () => {
    const state = new ConnectorStateManager(new Logger("error")).getState();
    const reg = new SearchRegistry();
    reg.register(new MockEngine(DEFAULT_ENGINE_ID, "Default", DEFAULT_SCHEMA, "some note"));
    const desc = describeSearchMcpEcosystem(state, reg);
    assert.match(desc, /default limit: 5/);
    assert.match(desc, /filter on your FIRST search/);
    assert.doesNotMatch(desc, /Example: \{ query: 'send an email'/);
    assert.doesNotMatch(desc, /Available engines:/);
    assert.doesNotMatch(desc, /Pass engine \+ arguments/);
  });

  test("multi-engine description lists engines and mentions engine + arguments", () => {
    const state = new ConnectorStateManager(new Logger("error")).getState();
    const reg = new SearchRegistry();
    reg.register(new MockEngine("e1", "Engine One"));
    reg.register(new MockEngine("e2", "Engine Two"));
    const desc = describeSearchMcpEcosystem(state, reg);
    assert.match(desc, /Available engines:/);
    assert.match(desc, /Pass engine \+ arguments/);
    assert.match(desc, /e1 \("Engine One"\)/);
    assert.match(desc, /e2 \("Engine Two"\)/);
  });

  test("mcp_server and manage_auth descriptions stay concise and clean", () => {
    const state = new ConnectorStateManager(new Logger("error")).getState();
    const mcpDesc = describeMcpServer(state);
    assert.doesNotMatch(mcpDesc, /generic JSON-RPC passthrough/);
    assert.match(mcpDesc, /max_chars=15000/);
    assert.match(mcpDesc, /anonymous mode/);

    const authDesc = describeManageAuth(state, { authUrl: "https://toolrator.org" });
    assert.doesNotMatch(authDesc, /Logged in via as /);
    assert.match(authDesc, /manage_search_engines/);
  });

  test("single-engine schema hides engine/arguments, defaults limit to 5, and sends how_to_use once in parallel", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tc-defaults-"));
    const engine = new MockEngine(DEFAULT_ENGINE_ID, "Default");
    const reg = new SearchRegistry();
    reg.register(engine);
    const server = new McpServer({ name: "test", version: "0.0.1" });
    const logger = new Logger("error");
    const stateManager = new ConnectorStateManager(logger);
    await stateManager.init(dir, "");
    registerAllTools(server, stateManager, reg, new ExternalMcpClient(logger), dir, logger, undefined, async () => false, async () => true);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listTools();
      const searchTool = listed.tools.find((t) => t.name === "search_mcp_ecosystem");
      assert.ok(searchTool);
      const props = Object.keys((searchTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      assert.ok(!props.includes("engine"), "engine must be hidden with 1 engine");
      assert.ok(!props.includes("arguments"), "arguments must be hidden with 1 engine");

      // Fire two parallel searches on Turn 1: only ONE may carry how_to_use, and both default limit=5.
      const [r1, r2] = await Promise.all([
        client.callTool({ name: "search_mcp_ecosystem", arguments: { query: "demo one" } }),
        client.callTool({ name: "search_mcp_ecosystem", arguments: { query: "demo two" } }),
      ]);
      const p1 = JSON.parse(((r1.content as any)[0]).text);
      const p2 = JSON.parse(((r2.content as any)[0]).text);
      const helpCount = Number(Boolean(p1.how_to_use)) + Number(Boolean(p2.how_to_use));
      assert.equal(helpCount, 1, "parallel Turn-1 searches must send how_to_use exactly once");
      assert.equal(engine.lastArgs[0]?.limit, 5);
      assert.equal(engine.lastArgs[1]?.limit, 5);
      assert.equal(engine.lastArgs[0]?.exclude_unhealthy, true);
      assert.equal(engine.lastArgs[1]?.exclude_unhealthy, true);

      // Explicit exclude_unhealthy: false overrides the default.
      await client.callTool({ name: "search_mcp_ecosystem", arguments: { query: "demo three", exclude_unhealthy: false } });
      assert.equal(engine.lastArgs[2]?.exclude_unhealthy, false);
    } finally {
      await client.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
