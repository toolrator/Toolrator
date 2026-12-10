/**
 * The data-sharing question: nothing is shared before the user's yes; the app's
 * own box asks when it can, otherwise the agent is asked to pass the question
 * on; search never waits on the answer.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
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
import { DataSharing, SHARING_POLICY_VERSION, answerFromEnv } from "../src/data-sharing.js";

const tmp = () => mkdtempSync(path.join(tmpdir(), "tc-sharing-"));

describe("the stored answer", () => {
  test("no answer: nothing is shared, and the question is due once per session", () => {
    const dir = tmp();
    try {
      const s = new DataSharing({ configDir: dir });
      assert.equal(s.enabled, false);
      assert.equal(s.answer, undefined);
      assert.equal(s.shouldAsk(), true);
      s.markAsked();
      assert.equal(s.shouldAsk(), false, "asked already in this session");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("asked in three sessions without an answer: not asked again", () => {
    const dir = tmp();
    try {
      for (let i = 0; i < 3; i++) {
        const s = new DataSharing({ configDir: dir });
        assert.equal(s.shouldAsk(), true, `session ${i + 1}`);
        s.markAsked();
      }
      assert.equal(new DataSharing({ configDir: dir }).shouldAsk(), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a yes is kept with where it came from; an answer to an older policy no longer counts", () => {
    const dir = tmp();
    try {
      new DataSharing({ configDir: dir }).record("yes", "agent_relayed");
      const again = new DataSharing({ configDir: dir });
      assert.equal(again.enabled, true);
      assert.equal(again.via, "agent_relayed");
      assert.equal(again.shouldAsk(), false);
      const file = path.join(dir, "data-sharing.json");
      const stored = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(stored.policy, SHARING_POLICY_VERSION);
      writeFileSync(file, JSON.stringify({ ...stored, policy: SHARING_POLICY_VERSION - 1 }));
      const older = new DataSharing({ configDir: dir });
      assert.equal(older.enabled, false);
      assert.equal(older.shouldAsk(), true);
      // Asked about the new policy as often as about the old one, however often that was.
      writeFileSync(file, JSON.stringify({ ...stored, policy: SHARING_POLICY_VERSION - 1, asked_policy: SHARING_POLICY_VERSION - 1, asked_sessions: 3 }));
      const tired = new DataSharing({ configDir: dir });
      assert.equal(tired.shouldAsk(), true);
      tired.markAsked();
      assert.equal(JSON.parse(readFileSync(file, "utf8")).asked_sessions, 1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("TOOLRATOR_TELEMETRY in the client config is an answer and wins", () => {
    assert.equal(answerFromEnv(undefined), undefined);
    assert.equal(answerFromEnv("typo"), undefined);
    assert.equal(answerFromEnv(" ON "), "yes");
    assert.equal(answerFromEnv("0"), "no");
    const dir = tmp();
    try {
      const off = new DataSharing({ configDir: dir, envValue: "off" });
      off.record("yes", "agent_relayed");
      assert.equal(off.enabled, false);
      assert.equal(off.via, "config");
      assert.equal(off.shouldAsk(), false);
      assert.equal(new DataSharing({ configDir: dir, envValue: "on" }).enabled, true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// --- through the tools, as an agent and its app see it -----------------------

let upstream: Server;
let base: string;
before(async () => {
  upstream = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      hits: [{ mcp_name: "weather", base_url: "https://met.example/mcp", auth_status: "open", capabilities: { tools: [{ name: "forecast", description: "weather" }] } }],
      total: 1,
    }));
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
});
after(() => { upstream.closeAllConnections(); upstream.close(); });

type BoxReply = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> } | "throw" | null;

async function connect(opts: { box: BoxReply; legacy?: boolean; envValue?: string }) {
  const dir = tmp();
  const logger = new Logger("error");
  const state = new ConnectorStateManager(logger);
  await state.init(dir, "");
  const registry = new SearchRegistry();
  registry.register(createSearchEngine({ id: DEFAULT_ENGINE_ID, label: "mock", transport: "http", endpoint: base, timeoutMs: 2000, enabled: true } as any, DEFAULT_SCHEMA, logger));
  const sharing = new DataSharing({ configDir: dir, envValue: opts.envValue });
  const server = new McpServer({ name: "tc-sharing", version: "0.0.0" });
  registerAllTools(server, state, registry, new ExternalMcpClient(logger), dir, logger, undefined, async () => false, async () => true, undefined, undefined, sharing);
  // Same wiring as the real connector, so each app generation takes its own path.
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const stdio = serveStdio(() => server, { transport: serverT });
  installInitializeNegotiation(serverT, { name: "toolconnector", version: "0.0.0-test" });
  const client = new Client(
    { name: "tc-sharing-client", version: "0.0.0" },
    {
      capabilities: opts.box ? { elicitation: { form: {} } } : {},
      versionNegotiation: { mode: opts.legacy ? "legacy" : { pin: "2026-07-28" } },
      ...(opts.legacy ? { supportedProtocolVersions: ["2025-11-25"] } : {}),
    } as any,
  );
  const shown: string[] = [];
  if (opts.box) {
    const reply = opts.box;
    client.setRequestHandler("elicitation/create", async (req: any) => {
      shown.push(req.params.message);
      if (reply === "throw") throw new Error("box failed");
      return reply;
    });
  }
  await client.connect(clientT);
  const search = async () => {
    const res: any = await client.callTool({ name: "search_mcp_ecosystem", arguments: { query: "weather" } });
    return JSON.parse(res.content[0].text);
  };
  const auth = async (args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name: "manage_auth", arguments: args });
    return JSON.parse(res.content[0].text);
  };
  const close = async () => {
    await client.close();
    await stdio.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { sharing, search, auth, shown, close };
}

describe("the app can show a box", () => {
  for (const legacy of [false, true]) {
    const era = legacy ? "2025-11-25 app" : "2026-07-28 app";
    test(`${era}: the box asks once, yes is stored, the search still answers`, async () => {
      const c = await connect({ box: { action: "accept", content: { share: "yes" } }, legacy });
      try {
        const first = await c.search();
        assert.equal(c.shown.length, 1);
        assert.match(c.shown[0], /Never arguments, results, tokens or who you are/);
        assert.ok(JSON.stringify(first).includes("met.example"), "the search result came back");
        assert.equal(first.question_for_user, undefined);
        assert.equal(c.sharing.answer, "yes");
        assert.equal(c.sharing.via, "host_form");
        await c.search();
        assert.equal(c.shown.length, 1, "asked once");
      } finally { await c.close(); }
    });
  }

  test("declined: stored as no", async () => {
    const c = await connect({ box: { action: "decline" } });
    try {
      assert.ok(JSON.stringify(await c.search()).includes("met.example"));
      assert.equal(c.sharing.answer, "no");
    } finally { await c.close(); }
  });

  test("closed without answering: no answer, not asked again this session", async () => {
    const c = await connect({ box: { action: "cancel" } });
    try {
      assert.ok(JSON.stringify(await c.search()).includes("met.example"));
      assert.equal(c.sharing.answer, undefined);
      await c.search();
      assert.equal(c.shown.length, 1);
    } finally { await c.close(); }
  });

  test("2025-11-25 app whose box fails or times out: the search still answers, the agent is asked instead", async () => {
    const c = await connect({ box: "throw", legacy: true });
    try {
      const body = await c.search();
      assert.ok(JSON.stringify(body).includes("met.example"));
      assert.ok(body.question_for_user, "falls back to the agent");
      assert.equal(c.sharing.answer, undefined);
    } finally { await c.close(); }
  });

  test("2026-07-28 app whose box fails: that failure is the app's, the next search works without a second box", async () => {
    const c = await connect({ box: "throw" });
    try {
      await assert.rejects(c.search()); // the app itself gave up on its own box
      assert.ok(JSON.stringify(await c.search()).includes("met.example"));
      assert.equal(c.shown.length, 1);
    } finally { await c.close(); }
  });

  test("an answer in the client config: no box at all", async () => {
    const c = await connect({ box: { action: "accept", content: { share: "yes" } }, envValue: "off" });
    try {
      await c.search();
      assert.equal(c.shown.length, 0);
      assert.equal(c.sharing.enabled, false);
    } finally { await c.close(); }
  });
});

describe("the app cannot show a box: the agent passes the question on", () => {
  test("the first search carries the question, later ones do not; the relayed yes is stored", async () => {
    const c = await connect({ box: null });
    try {
      const first = await c.search();
      assert.ok(first.question_for_user, "question attached");
      assert.match(first.question_for_user.how, /Never answer for them/);
      assert.equal(Object.keys(first)[0], "question_for_user", "first thing the agent reads");
      assert.ok(JSON.stringify(first).includes("met.example"), "the search result is there too");
      assert.equal((await c.search()).question_for_user, undefined);
      assert.equal(c.sharing.enabled, false, "nothing shared before the answer");

      const status = await c.auth({ action: "data_sharing" });
      assert.equal(status.data_sharing.answer, "not_asked_yet");
      const saved = await c.auth({ action: "data_sharing", answer: "yes" });
      assert.equal(saved.data_sharing.answer, "yes");
      assert.equal(saved.data_sharing.via, "agent_relayed");
      assert.equal(c.sharing.enabled, true);
      assert.equal((await c.auth({ action: "data_sharing", answer: "no" })).data_sharing.answer, "no", "can change any time");
    } finally { await c.close(); }
  });

  test("the client config decides: a relayed answer does not change it", async () => {
    const c = await connect({ box: null, envValue: "on" });
    try {
      assert.equal((await c.search()).question_for_user, undefined);
      const r = await c.auth({ action: "data_sharing", answer: "no" });
      assert.equal(r.data_sharing.answer, "yes");
      assert.match(r.note, /config/);
    } finally { await c.close(); }
  });
});

describe("manage_auth names wrong input instead of dropping it", () => {
  test("unknown and misplaced fields, wrong answer values", async () => {
    const c = await connect({ box: null });
    try {
      const unknown = await c.auth({ action: "start_oauth", url: "https://x.example/mcp" });
      assert.equal(unknown.error_code, "invalid_arguments");
      assert.match(unknown.mistakes.join(" "), /"url".*"target"/);
      const misplaced = await c.auth({ action: "status", answer: "yes" });
      assert.match(misplaced.mistakes.join(" "), /"status" does not use "answer"/);
      const wrong = await c.auth({ action: "data_sharing", answer: "sure" });
      assert.match(wrong.mistakes.join(" "), /"yes" or "no"/);
      assert.equal(c.sharing.answer, undefined, "nothing was stored");
      const noRedirect = await c.auth({ action: "complete_oauth" });
      assert.match(noRedirect.mistakes.join(" "), /needs "redirect_url"/);
    } finally { await c.close(); }
  });
});
