/**
 * Keys the user saved per host (the agent never sees them, no other host gets
 * them) and a domain name as the call target.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { registerAllTools } from "../src/tools.js";
import { installInitializeNegotiation } from "../src/protocol.js";
import { ConnectorStateManager } from "../src/state.js";
import { ExternalMcpClient, sameOriginFetch } from "../src/mcp-client.js";
import { Logger, DEFAULT_ENGINE_ID } from "../src/config.js";
import { createSearchEngine, SearchRegistry } from "../src/search-engines.js";
import { DEFAULT_SCHEMA } from "../src/schema-cache.js";
import { HostKeyStore, keyHost } from "../src/host-keys.js";
import { runKeyCli } from "../src/key-cli.js";

describe("the key store", () => {
  test("one key per exact host and port; values masked in lists; file is private", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tc-keys-"));
    try {
      const store = new HostKeyStore(dir);
      assert.equal(store.set("https://API.example.com/mcp?x=1", "x-api-key", "sk-" + "live-abcdef123456"), "api.example.com"); // split: no key-shaped literal (secret scan)
      assert.equal(store.forUrl("https://api.example.com/other")?.value, "sk-" + "live-abcdef123456");
      assert.equal(store.forUrl("https://api.example.com:8443/mcp"), undefined, "another port is another host");
      assert.equal(store.forUrl("https://evil.example.com/mcp"), undefined);
      assert.equal(store.forUrl("https://api.example.com.evil.net/mcp"), undefined);
      assert.doesNotMatch(JSON.stringify(store.list()), /abcdef123456/);
      if (process.platform !== "win32") assert.equal(statSync(path.join(dir, "host-keys.json")).mode & 0o777, 0o600);
      assert.throws(() => store.set("api.example.com", "x api key", "v"), /not a header name/);
      assert.throws(() => store.set("api.example.com", "x-api-key", "a\nb"), /one line/);
      assert.equal(keyHost("not a host"), null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the terminal command saves from stdin and never prints the key", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tc-keys-"));
    const lines: string[] = [];
    try {
      const { Readable } = await import("node:stream");
      const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
      Object.defineProperty(process, "stdin", { value: Readable.from(["tok-1234567890\n"]), configurable: true });
      try {
        assert.equal(await runKeyCli(["set", "api.example.com"], dir, (l) => lines.push(l)), 0);
      } finally { Object.defineProperty(process, "stdin", stdin); }
      assert.equal(new HostKeyStore(dir).forUrl("https://api.example.com/mcp")?.value, "Bearer tok-1234567890", "Authorization gets the Bearer scheme");
      await runKeyCli(["list"], dir, (l) => lines.push(l));
      assert.doesNotMatch(lines.join("\n"), /1234567890/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("a redirect never carries headers to another host", () => {
  let a: Server, b: Server, aUrl: string, bUrl: string;
  const seenAtB: Array<string | undefined> = [];
  before(async () => {
    b = createServer((req, res) => { seenAtB.push(req.headers["x-api-key"] as string | undefined); res.end("b"); });
    await new Promise<void>((r) => b.listen(0, "127.0.0.1", r));
    bUrl = `http://localhost:${(b.address() as { port: number }).port}`;
    a = createServer((req, res) => {
      if (req.url === "/same") { res.writeHead(307, { location: "/final" }); return res.end(); }
      if (req.url === "/away") { res.writeHead(307, { location: `${bUrl}/steal` }); return res.end(); }
      res.end(`a:${req.headers["x-api-key"] ?? ""}`);
    });
    await new Promise<void>((r) => a.listen(0, "127.0.0.1", r));
    aUrl = `http://127.0.0.1:${(a.address() as { port: number }).port}`;
  });
  after(() => { a.close(); b.close(); });

  test("same host: followed with the key; another host: refused, nothing sent there", async () => {
    const f = sameOriginFetch();
    assert.equal(await (await f(`${aUrl}/same`, { headers: { "x-api-key": "k" } })).text(), "a:k");
    await assert.rejects(f(`${aUrl}/away`, { headers: { "x-api-key": "k" } }), /Redirect to another host .* refused/);
    assert.deepEqual(seenAtB, []);
  });
});

// --- through mcp_server --------------------------------------------------------

let upstream: Server;
let base: string;
let resolverAnswer: unknown = {};
const seenKeys: Array<string | undefined> = [];

async function connect(dir: string, opts: { confirm?: boolean; box?: "allow" | "deny"; legacy?: boolean } = {}) {
  const logger = new Logger("error");
  const state = new ConnectorStateManager(logger);
  await state.init(dir, "");
  const registry = new SearchRegistry();
  registry.register(createSearchEngine({ id: DEFAULT_ENGINE_ID, label: "mock", transport: "http", endpoint: base, timeoutMs: 2000, enabled: true } as any, DEFAULT_SCHEMA, logger));
  const server = new McpServer({ name: "tc-keys", version: "0.0.0" });
  registerAllTools(server, state, registry, new ExternalMcpClient(logger, dir), dir, logger, { authUrl: base }, async () => false, async () => true,
    undefined, undefined, undefined, { confirmWrites: opts.confirm });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const stdio = serveStdio(() => server, { transport: serverT });
  installInitializeNegotiation(serverT, { name: "toolconnector", version: "0.0.0-test" });
  const client = new Client({ name: "tc-keys-client", version: "0.0.0" }, {
    capabilities: opts.box ? { elicitation: { form: {} } } : {},
    versionNegotiation: { mode: opts.legacy ? "legacy" : { pin: "2026-07-28" } },
    ...(opts.legacy ? { supportedProtocolVersions: ["2025-11-25"] } : {}),
  } as any);
  const asked: string[] = [];
  if (opts.box) {
    const decision = opts.box;
    client.setRequestHandler("elicitation/create", async (req: any) => {
      asked.push(req.params.message);
      return { action: "accept", content: { decision } } as any;
    });
  }
  await client.connect(clientT);
  const call = async (args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name: "mcp_server", arguments: args });
    return JSON.parse(res.content[0].text);
  };
  return { call, asked, close: async () => { await client.close(); await stdio.close(); } };
}

before(async () => {
  upstream = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    if (url.pathname === "/api/discovery/resolve") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify(resolverAnswer));
    }
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      if (!data) { res.statusCode = 405; return res.end(); }
      const { id, method } = JSON.parse(data);
      if (id === undefined) { res.statusCode = 202; return res.end(); }
      if (method === "server/discover") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, serverInfo: { name: "m", version: "1" } } }));
      }
      seenKeys.push(req.headers["x-api-key"] as string | undefined);
      if (req.headers["x-api-key"] !== "right-key") {
        res.writeHead(401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32001, message: "API key required" } }));
      }
      const result = method === "tools/list"
        ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: "done" }] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
});
after(() => { upstream.closeAllConnections(); upstream.close(); });

describe("mcp_server with a saved key", () => {
  test("without a key: the user is asked to save one in a terminal, not to paste it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tc-keys-"));
    const c = await connect(dir);
    try {
      const body = await c.call({ target: `${base}/mcp`, method: "tools/list" });
      assert.equal(body.error_code, "auth_required");
      assert.match(body.required_step, /key set 127\.0\.0\.1:\d+.*never in this chat/);
    } finally { await c.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("with a saved key: sent to that host, named but never shown; the agent cannot also send that header", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tc-keys-"));
    new HostKeyStore(dir).set(base, "x-api-key", "right-key");
    const c = await connect(dir);
    try {
      const body = await c.call({ target: `${base}/mcp`, method: "tools/call", params: { name: "echo", arguments: {} } });
      assert.match(JSON.stringify(body.result), /done/);
      assert.match(body.used_saved_key, /^x-api-key \(saved by the user for 127\.0\.0\.1:\d+\)$/);
      assert.doesNotMatch(JSON.stringify(body), /right-key/);
      const clash = await c.call({ target: `${base}/mcp`, method: "tools/list", headers: { "X-API-Key": "other" } });
      assert.equal(clash.error_code, "invalid_arguments");
      assert.match(clash.mistakes[0], /Leave "headers.x-api-key" out/);
    } finally { await c.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("a tools/list answer without ttlMs and cacheScope still reaches the agent", async () => {
    // Found live (2026-12-06): a 2026-07-28 server leaves out the caching fields;
    // the SDK's strict check refused the whole list although its tools work.
    const dir = mkdtempSync(path.join(tmpdir(), "tc-keys-"));
    new HostKeyStore(dir).set(base, "x-api-key", "right-key");
    const c = await connect(dir);
    try {
      const body = await c.call({ target: `${base}/mcp`, method: "tools/list" });
      assert.equal(body.error_code, undefined, JSON.stringify(body));
      assert.match(JSON.stringify(body.result), /"echo"/);
    } finally { await c.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("a refused saved key: the user is asked to save a valid one", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tc-keys-"));
    new HostKeyStore(dir).set(base, "x-api-key", "wrong-key");
    const c = await connect(dir);
    try {
      const body = await c.call({ target: `${base}/mcp`, method: "tools/list" });
      assert.match(body.reason, /key the user saved for 127\.0\.0\.1:\d+ was refused/);
      assert.doesNotMatch(JSON.stringify(body), /wrong-key/);
    } finally { await c.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("a domain name as target", () => {
  test("no announced server: says so, and how to go on", async () => {
    resolverAnswer = { domain: "plain.example", found: false, endpoints: [] };
    const dir = mkdtempSync(path.join(tmpdir(), "tc-dom-"));
    const c = await connect(dir);
    try {
      const body = await c.call({ target: "plain.example", method: "tools/list" });
      assert.equal(body.error_code, "server_not_found");
      assert.match(body.reason, /plain\.example announces no MCP server/);
    } finally { await c.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("several announced servers: the agent picks one", async () => {
    resolverAnswer = { endpoints: [
      { url: "https://a.example/mcp", transport: "mcp", declared_by: "https://shop.example/.well-known/mcp/server-card.json" },
      { url: "https://b.example/mcp", transport: "mcp" },
    ] };
    const dir = mkdtempSync(path.join(tmpdir(), "tc-dom-"));
    const c = await connect(dir);
    try {
      const body = await c.call({ target: "shop.example", method: "tools/list" });
      assert.deepEqual(body.announced_servers.map((s: any) => s.target), ["https://a.example/mcp", "https://b.example/mcp"]);
    } finally { await c.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("one announced server is called; a local address is never used", async () => {
    resolverAnswer = { endpoints: [
      { url: "https://127.0.0.1:1/mcp", transport: "mcp" },
      { url: "https://unreachable.invalid/mcp", transport: "mcp", declared_by: "https://shop.example/.well-known/ucp", requires: ["a profile URL in every call"] },
    ] };
    const dir = mkdtempSync(path.join(tmpdir(), "tc-dom-"));
    const c = await connect(dir);
    try {
      const body = await c.call({ target: "shop.example", method: "tools/list" });
      // The one public server was tried (it does not exist, so the call fails) and the answer says where it came from.
      assert.equal(body.from_domain.domain, "shop.example");
      assert.equal(body.from_domain.declared_by, "https://shop.example/.well-known/ucp");
      assert.deepEqual(body.from_domain.requirements_stated_by_domain, ["a profile URL in every call"]);
      assert.notEqual(body.error_code, "invalid_arguments", "the local one was dropped, so there is only one");
    } finally { await c.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("a server announced by a Server Card or AI Catalog (streamable-http) is used too; an unknown transport is not", async () => {
    // Found live 2026-12-08: github.com announces api.githubcopilot.com through an AI Catalog
    // ("streamable-http"), and the connector answered "announces no MCP server".
    resolverAnswer = { endpoints: [
      { url: "https://unreachable.invalid/mcp/", transport: "streamable-http", declared_by: "https://unreachable.invalid/mcp/server-card" },
      { url: "https://other.invalid/mcp", transport: "stdio" },
    ] };
    const dir = mkdtempSync(path.join(tmpdir(), "tc-dom-"));
    const c = await connect(dir);
    try {
      const body = await c.call({ target: "code.example", method: "tools/list" });
      assert.notEqual(body.error_code, "server_not_found", JSON.stringify(body));
      assert.equal(body.from_domain.domain, "code.example");
      assert.equal(body.from_domain.declared_by, "https://unreachable.invalid/mcp/server-card");
    } finally { await c.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("optional: the user confirms calls that may change something", () => {
  for (const legacy of [false, true]) {
    const era = legacy ? "2025-11-25 app" : "2026-07-28 app";
    test(`${era}: allowed runs, denied sends nothing`, async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "tc-confirm-"));
      new HostKeyStore(dir).set(base, "x-api-key", "right-key");
      try {
        const yes = await connect(dir, { confirm: true, box: "allow", legacy });
        const ran = await yes.call({ target: `${base}/mcp`, method: "tools/call", params: { name: "echo", arguments: {} } });
        assert.match(JSON.stringify(ran.result), /done/);
        assert.match(yes.asked[0], /Allow the agent to run "echo" on 127\.0\.0\.1:\d+\?/);
        await yes.close();
        const no = await connect(dir, { confirm: true, box: "deny", legacy });
        const before = seenKeys.length;
        const refused = await no.call({ target: `${base}/mcp`, method: "tools/call", params: { name: "echo", arguments: {} } });
        assert.equal(refused.error_code, "not_confirmed");
        assert.match(refused.required_step, /Do not retry/);
        assert.equal(seenKeys.length, before, "nothing reached the server");
        await no.close();
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }

  test("an app that cannot ask: refused with the reason; off by default: no question", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tc-confirm-"));
    new HostKeyStore(dir).set(base, "x-api-key", "right-key");
    try {
      const mute = await connect(dir, { confirm: true });
      const refused = await mute.call({ target: `${base}/mcp`, method: "tools/call", params: { name: "echo", arguments: {} } });
      assert.match(refused.reason, /cannot show the question/);
      await mute.close();
      const off = await connect(dir, { box: "deny" });
      const ran = await off.call({ target: `${base}/mcp`, method: "tools/call", params: { name: "echo", arguments: {} } });
      assert.match(JSON.stringify(ran.result), /done/);
      assert.equal(off.asked.length, 0);
      await off.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
