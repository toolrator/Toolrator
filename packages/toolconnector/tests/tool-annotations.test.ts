import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { registerAllTools } from "../src/tools.js";
import { ConnectorStateManager } from "../src/state.js";
import { ExternalMcpClient } from "../src/mcp-client.js";
import { Logger } from "../src/config.js";
import { SearchRegistry } from "../src/search-engines.js";

// App directories (Claude, OpenAI) show the title and require honest behaviour hints on every tool.

let dir: string;
let server: McpServer;
let client: Client;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "tc-annotations-"));
  const logger = new Logger("error");
  const state = new ConnectorStateManager(logger);
  await state.init(dir, "");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  server = new McpServer({ name: "tc-annotations", version: "0.0.0" });
  registerAllTools(server, state, new SearchRegistry(), new ExternalMcpClient(logger), dir, logger, undefined, async () => false, async () => true);
  await server.connect(serverT);
  client = new Client({ name: "tc-annotations-client", version: "0.0.0" });
  await client.connect(clientT);
});

after(async () => {
  await client.close();
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

test("every tool an app lists has a title and behaviour hints", async () => {
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(byName).sort(), ["manage_auth", "mcp_server", "search_mcp_ecosystem"]);

  for (const t of tools) {
    assert.ok(t.title, `${t.name}: title`);
    assert.equal(t.annotations?.title, t.title, `${t.name}: annotations.title`);
    assert.equal(typeof t.annotations?.readOnlyHint, "boolean", `${t.name}: readOnlyHint`);
    assert.equal(typeof t.annotations?.openWorldHint, "boolean", `${t.name}: openWorldHint`);
  }

  // Search only reads.
  assert.equal(byName.search_mcp_ecosystem.annotations?.readOnlyHint, true);
  // A call can reach any tool of any server, write tools included.
  assert.equal(byName.mcp_server.annotations?.readOnlyHint, false);
  assert.equal(byName.mcp_server.annotations?.destructiveHint, true);
  assert.equal(byName.mcp_server.annotations?.openWorldHint, true);
  // Sign-in changes the saved logins but deletes nothing a new login cannot restore.
  assert.equal(byName.manage_auth.annotations?.readOnlyHint, false);
  assert.equal(byName.manage_auth.annotations?.destructiveHint, false);
});
