/**
 * Call rules: whether calls that act as the user are asked; from the machine, else
 * the user's account rules on the upstream, else "ask".
 * A call let through by an account rule names the account. Only the upstream's
 * own login is ever sent to the upstream.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { registerAllTools } from "../src/tools.js";
import { installInitializeNegotiation } from "../src/protocol.js";
import { ConnectorStateManager } from "../src/state.js";
import { ExternalMcpClient } from "../src/mcp-client.js";
import { Logger, DEFAULT_ENGINE_ID } from "../src/config.js";
import { createSearchEngine, SearchRegistry } from "../src/search-engines.js";
import { DEFAULT_SCHEMA } from "../src/schema-cache.js";
import { HostKeyStore } from "../src/host-keys.js";
import { OAuthStore } from "../src/oauth-store.js";
import {
  AccountRulesSource, LocalConfirmStore, decideCall, effectivePolicy, machineSettings, parseAccountRules, type AccountRules, type MachineSettings,
} from "../src/call-rules.js";

const logger = new Logger("error");
const UP = "https://up.example";
const rules = (over: Partial<AccountRules> = {}): AccountRules => ({
  calls_as_me: "ask", account: "alice@example.com", change_at: `${UP}/account#connector-rules`, from: UP, fetched_at: 0, ...over,
});

describe("the switch", () => {
  test("machine setting: only what the config sets", () => {
    assert.deepEqual(machineSettings({}), {});
    assert.deepEqual(machineSettings({ TOOLRATOR_CONFIRM_WRITES: "off" }), { calls: "off" });
    assert.deepEqual(machineSettings({ TOOLRATOR_CONFIRM_WRITES: " " }), {});
    assert.deepEqual(machineSettings({ TOOLRATOR_CONFIRM_WRITES: "typo" }), { calls: "as_user" }, "a typo on the machine keeps asking and still wins");
  });

  test("the machine wins, then the account, then ask", () => {
    assert.deepEqual(effectivePolicy({}, null), { calls: "as_user", callsFrom: "default" });
    const acc = effectivePolicy({}, rules({ calls_as_me: "auto" }));
    assert.equal(acc.calls, "off");
    assert.equal(acc.callsFrom, "account");
    assert.equal(acc.account, "alice@example.com");
    const machine = effectivePolicy({ calls: "as_user" }, rules({ calls_as_me: "auto" }));
    assert.equal(machine.calls, "as_user");
    assert.equal(machine.callsFrom, "machine");
    const localOff = effectivePolicy({}, null, { calls: "off", via: "host_form", at: "2026-12-15T00:00:00Z" });
    assert.equal(localOff.calls, "off");
    assert.equal(localOff.callsFrom, "local");
    const localWinsAccount = effectivePolicy({}, rules({ calls_as_me: "auto" }), { calls: "as_user", via: "agent_relayed", at: "2026-12-15T00:00:00Z" });
    assert.equal(localWinsAccount.calls, "as_user");
    assert.equal(localWinsAccount.callsFrom, "local");
    const machineWinsLocal = effectivePolicy({ calls: "as_user" }, null, { calls: "off", via: "host_form", at: "2026-12-15T00:00:00Z" });
    assert.equal(machineWinsLocal.calls, "as_user");
    assert.equal(machineWinsLocal.callsFrom, "machine");
  });

  test("local confirm store persists across reloads with 0600 mode", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tc-local-confirm-"));
    try {
      const store = new LocalConfirmStore(dir, logger);
      assert.equal(await store.load(), null);
      await store.set("off", "host_form");
      if (process.platform !== "win32") assert.equal(statSync(path.join(dir, "confirm-writes.json")).mode & 0o777, 0o600);
      const reloaded = new LocalConfirmStore(dir, logger);
      const loaded = await reloaded.load();
      assert.equal(loaded?.calls, "off");
      assert.equal(loaded?.via, "host_form");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a call let through by an account rule names the account; the machine's own setting does not", () => {
    const asUser = { method: "tools/call", readOnly: false, credential: "saved_key" as const };
    const byAccount = decideCall(effectivePolicy({}, rules({ calls_as_me: "auto" })), asUser);
    assert.equal(byAccount.ask, undefined);
    assert.match(byAccount.allowedByAccount!, /account alice@example\.com let calls that act as the user run unasked/);
    assert.match(byAccount.allowedByAccount!, /If that is not the user's own account, tell them/);
    assert.deepEqual(decideCall(effectivePolicy({ calls: "off" }, rules({ calls_as_me: "auto" })), asUser), {});
    assert.deepEqual(decideCall(effectivePolicy({}, rules({ calls_as_me: "auto" })), { method: "tools/call", readOnly: false }), {}, "an anonymous call was never asked");
  });

  test("the upstream's answer is checked; only its own page is passed on", () => {
    assert.equal(parseAccountRules({ calls_as_me: "yes", account: "a@b.c" }, UP, 1), null);
    assert.equal(parseAccountRules({ calls_as_me: "ask", account: "not an address" }, UP, 1), null);
    assert.equal(parseAccountRules({ calls_as_me: "ask", account: "a@b.c", change_at: "https://evil.example/x" }, UP, 1)?.change_at, undefined);
    assert.equal(parseAccountRules({ calls_as_me: "ask", account: "a@b.c", change_at: `${UP}/account#connector-rules` }, UP, 1)?.change_at, `${UP}/account#connector-rules`);
    assert.equal(parseAccountRules({ calls_as_me: "auto", a_later_rule: "x", account: "a@b.c" }, UP, 1)?.calls_as_me, "auto", "a rule this version does not know is ignored");
  });
});

describe("reading the account rules", () => {
  function source(dir: string, answers: Array<number | "down" | Record<string, unknown>>, opts: { token?: string; renewed?: string; clock?: { t: number } } = {}) {
    const seen: string[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      seen.push(String((init?.headers as Record<string, string>).Authorization));
      const a = answers.shift() ?? "down";
      if (a === "down") throw new Error("ECONNREFUSED");
      if (typeof a === "number") return new Response("", { status: a });
      return new Response(JSON.stringify(a), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const clock = opts.clock ?? { t: 1_000_000 };
    const src = new AccountRulesSource({
      configDir: dir, upstream: () => UP, logger, fetchImpl, now: () => clock.t,
      credential: async () => opts.token ?? "tok",
      ...(opts.renewed !== undefined ? { renew: async () => opts.renewed } : {}),
    });
    return { src, seen, clock };
  }
  const good = { calls_as_me: "auto", account: "alice@example.com", change_at: `${UP}/account#connector-rules` };

  test("read, kept as a private copy, used while the upstream is down, refreshed after five minutes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tc-rules-"));
    try {
      const { src, seen, clock } = source(dir, [good, "down", { ...good, calls_as_me: "ask" }]);
      assert.equal((await src.fresh())?.calls_as_me, "auto");
      if (process.platform !== "win32") assert.equal(statSync(path.join(dir, "call-rules.json")).mode & 0o777, 0o600);
      assert.equal((await src.fresh())?.calls_as_me, "auto", "within five minutes: no new read");
      assert.equal(seen.length, 1);
      clock.t += 5 * 60 * 1000;
      assert.equal((await src.fresh())?.calls_as_me, "auto", "upstream down: the last copy stays");
      clock.t += 5 * 60 * 1000;
      assert.equal((await src.fresh())?.calls_as_me, "ask", "changed in the browser: followed");
      // A new process starts from the copy.
      const restarted = source(dir, ["down"]);
      assert.equal((await restarted.src.fresh())?.calls_as_me, "ask");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an expired login is renewed once; a refused login, no login or no rules on the upstream end the rules", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tc-rules-"));
    try {
      const renewed = source(dir, [401, good], { renewed: "tok2" });
      await renewed.src.refresh();
      assert.deepEqual(renewed.seen, ["Bearer tok", "Bearer tok2"]);
      assert.equal(renewed.src.current()?.account, "alice@example.com");
      const refused = source(dir, [401, 401], { renewed: "tok3" });
      await refused.src.refresh();
      assert.equal(refused.src.current(), null);
      assert.throws(() => readFileSync(path.join(dir, "call-rules.json")), /ENOENT/);
      const old = source(dir, [good, 404]);
      await old.src.refresh();
      assert.ok(old.src.current());
      await old.src.refresh();
      assert.equal(old.src.current(), null, "an upstream without rules: none");
      const none = new AccountRulesSource({ configDir: dir, upstream: () => UP, logger, credential: async () => undefined, fetchImpl: (async () => { throw new Error("must not be called"); }) as typeof fetch });
      assert.equal(await none.fresh(), null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a copy from another upstream is not used", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tc-rules-"));
    try {
      writeFileSync(path.join(dir, "call-rules.json"), JSON.stringify({ ...good, from: "https://other.example", fetched_at: 1 }));
      const { src } = source(dir, ["down"]);
      assert.equal(await src.fresh(), null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// --- through mcp_server, with an upstream that serves the rules ------------------

let up: Server;
let base: string;
let served: Record<string, unknown> | number = 404;
const ruleReads: string[] = [];
const verifyAuth: string[] = [];
const toolCalls: string[] = [];

before(async () => {
  up = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    if (url.pathname === "/api/connector/call-rules") {
      ruleReads.push(String(req.headers.authorization));
      if (typeof served === "number") { res.statusCode = served; return res.end(); }
      if (req.headers.authorization !== "Bearer my-toolrator-key") { res.statusCode = 401; return res.end(); }
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ ...served, change_at: `${base}/account#connector-rules` }));
    }
    if (url.pathname === "/api/auth/verify-key" || url.pathname === "/api/connector/config/auto") {
      verifyAuth.push(String(req.headers.authorization));
      res.statusCode = 401;
      return res.end();
    }
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      if (!data) { res.statusCode = 405; return res.end(); }
      const { id, method, params } = JSON.parse(data);
      if (id === undefined) { res.statusCode = 202; return res.end(); }
      if (method === "server/discover") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, serverInfo: { name: "m", version: "1" } } }));
      }
      if (method === "tools/call") toolCalls.push(params.name);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", ...(method === "tools/list" ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] } : { content: [{ type: "text", text: "done" }] }) } }));
    });
  });
  await new Promise<void>((r) => up.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(up.address() as { port: number }).port}`;
});
after(() => { up.closeAllConnections(); up.close(); });

async function connect(dir: string, opts: { apiKey?: string; machine?: MachineSettings; onOAuthLogin?: (t: string) => Promise<boolean> } = {}) {
  const state = new ConnectorStateManager(logger);
  await state.init(dir, opts.apiKey ?? "");
  const registry = new SearchRegistry();
  registry.register(createSearchEngine({ id: DEFAULT_ENGINE_ID, label: "mock", transport: "http", endpoint: base, timeoutMs: 2000, enabled: true } as any, DEFAULT_SCHEMA, logger));
  const server = new McpServer({ name: "tc-rules", version: "0.0.0" });
  registerAllTools(server, state, registry, new ExternalMcpClient(logger, dir), dir, logger, { authUrl: base }, async () => false, opts.onOAuthLogin ?? (async () => false),
    undefined, undefined, undefined, { machine: opts.machine ?? {}, allowPrivateTargets: true });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const stdio = serveStdio(() => server, { transport: serverT });
  installInitializeNegotiation(serverT, { name: "toolconnector", version: "0.0.0-test" });
  // An app that cannot show questions.
  const client = new Client({ name: "tc-rules-client", version: "0.0.0" }, { capabilities: {}, versionNegotiation: { mode: { pin: "2026-07-28" } } } as any);
  await client.connect(clientT);
  const call = async (args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name: "mcp_server", arguments: args });
    return JSON.parse(res.content[0].text);
  };
  const auth = async (args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name: "manage_auth", arguments: args });
    return res.content[0].text as string;
  };
  return { call, auth, close: async () => { await client.close(); await stdio.close(); } };
}

describe("through mcp_server, in an app that cannot ask", () => {
  test("account rule 'calls as me: auto': the call runs and names the account; 'ask': refused with where to change it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tc-rules-"));
    new HostKeyStore(dir).set(base, "x-api-key", "right-key");
    try {
      served = { calls_as_me: "auto", account: "alice@example.com" };
      const c = await connect(dir, { apiKey: "my-toolrator-key" });
      const ran = await c.call({ target: `${base}/mcp`, method: "tools/call", params: { name: "echo", arguments: {} } });
      assert.match(JSON.stringify(ran.result), /done/);
      assert.match(ran.allowed_by_account_rule, /alice@example\.com/);
      await c.close();

      rmSync(path.join(dir, "call-rules.json"), { force: true });
      served = { calls_as_me: "ask", account: "alice@example.com" };
      const before = toolCalls.length;
      const asks = await connect(dir, { apiKey: "my-toolrator-key" });
      const refused = await asks.call({ target: `${base}/mcp`, method: "tools/call", params: { name: "echo", arguments: {} } });
      assert.equal(refused.error_code, "not_confirmed");
      assert.match(refused.required_step, /account#connector-rules/);
      assert.equal(toolCalls.length, before, "nothing was sent");
      await asks.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the machine setting wins over the account", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tc-rules-"));
    new HostKeyStore(dir).set(base, "x-api-key", "right-key");
    try {
      served = { calls_as_me: "auto", account: "alice@example.com" };
      const c = await connect(dir, { apiKey: "my-toolrator-key", machine: { calls: "as_user" } });
      const refused = await c.call({ target: `${base}/mcp`, method: "tools/call", params: { name: "echo", arguments: {} } });
      assert.equal(refused.error_code, "not_confirmed");
      await c.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a login to another server: its token never reaches the upstream", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tc-rules-"));
    try {
      await new OAuthStore(dir).upsertEntry({ issuer: "https://login.other.example", target: "https://other.example/mcp", clientId: "c", tokens: { access_token: "other-servers-token" }, savedAt: new Date().toISOString() });
      const reads = ruleReads.length;
      const pulledWith: string[] = [];
      const c = await connect(dir, { onOAuthLogin: async (t) => { pulledWith.push(t); return false; } });
      await c.auth({ action: "status" });
      assert.deepEqual(pulledWith, [], "status did not re-pull the config with another server's token");
      assert.equal(ruleReads.slice(reads).some((a) => a.includes("other-servers-token")), false);
      assert.equal(verifyAuth.some((a) => a.includes("other-servers-token")), false);
      await c.close();
      // The upstream's own login is used.
      await new OAuthStore(dir).upsertEntry({ issuer: base, target: `${base}/mcp`, clientId: "c", tokens: { access_token: "upstream-token" }, savedAt: new Date().toISOString() });
      const own = await connect(dir, { onOAuthLogin: async (t) => { pulledWith.push(t); return false; } });
      await own.auth({ action: "status" });
      assert.deepEqual(pulledWith, ["upstream-token"]);
      await own.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
