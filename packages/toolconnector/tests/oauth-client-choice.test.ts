/**
 * Which client a login runs as (3.11), against the mock login server:
 *
 *   the user's own app (saved with `toolconnector oauth-app set`) first;
 *   else the metadata document, when the login server accepts those;
 *   else a registration kept from an earlier login there;
 *   else the connector registers itself (RFC 7591) once, native, with the
 *   paste-back address, a secret only when the server wants one;
 *   else a clear answer before any page is opened.
 *
 * Plus: tokens stay with the client they were issued to (refresh, the SDK's
 * silent refresh), a registration the server forgot is dropped and made anew,
 * and the SDK adapter can never register by itself.
 */
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";
import { serve } from "@hono/node-server";

import { Logger } from "../src/config.js";
import { OAuthStore, TOOLCONNECTOR_CLIENT_ID, PASTE_BACK_REDIRECT_URI } from "../src/oauth-store.js";
import { OAuthClient, OAuthFlowError, buildSdkProvider } from "../src/oauth-client.js";
import { runOauthAppCli } from "../src/oauth-app-cli.js";
import { connectMcpClient } from "../src/mcp-client.js";
import { startMockOauthAs, type MockOauthAs } from "./mock-oauth-as.js";

const AS_PORT = 29361;
const MCP_PORT = 29362;
const AS_URL = `http://127.0.0.1:${AS_PORT}`;
const TARGET_URL = `${AS_URL}/mcp`;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

const logger = new Logger("error");
let as: MockOauthAs;
const dirs: string[] = [];

before(async () => {
  as = await startMockOauthAs(AS_PORT);
});

after(async () => {
  await as.close().catch(() => {});
  for (const d of dirs) await rm(d, { recursive: true, force: true }).catch(() => {});
});

beforeEach(() => {
  as.reset();
  as.setDeviceEndpointEnabled(false);
});

/** A fresh config dir: nothing saved, nothing registered. */
async function fresh(): Promise<{ store: OAuthStore; client: OAuthClient; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "tc-oauth-choice-"));
  dirs.push(dir);
  const store = new OAuthStore(dir);
  return { store, client: new OAuthClient(store, logger), dir };
}

function authorizeUrlOf(instructions: string): URL {
  const m = instructions.match(/https?:\/\/\S+/);
  assert.ok(m, "instructions carry the authorize URL");
  return new URL(m![0]);
}

/** Stand in for the browser: approve the paste-back login and return the redirect the user would paste. */
function approve(url: URL): string {
  const code = as.issueTestAuthCode({
    redirectUri: PASTE_BACK_REDIRECT_URI,
    codeChallenge: url.searchParams.get("code_challenge")!,
    clientId: url.searchParams.get("client_id")!,
  });
  return `${PASTE_BACK_REDIRECT_URI}?code=${code}&state=${url.searchParams.get("state")}&iss=${encodeURIComponent(AS_URL)}`;
}

describe("client choice", () => {
  test("a login server that accepts the metadata document: no registration", async () => {
    as.setRegistrationEnabled(true);
    const { client } = await fresh();
    const start = await client.startLogin(TARGET_URL);
    assert.equal(start.clientSource, "metadata_document");
    assert.equal(authorizeUrlOf(start.instructions).searchParams.get("client_id"), TOOLCONNECTOR_CLIENT_ID);
    assert.equal(as.registrationCount(), 0, "registering is only the fallback");
  });

  test("registration only: registers once (native, paste-back address), logs in, refreshes as that client", async () => {
    as.setCimdSupported(false);
    as.setRegistrationEnabled(true);
    const { store, client, dir } = await fresh();

    const start = await client.startLogin(TARGET_URL);
    assert.equal(start.kind, "paste-back");
    assert.equal(start.clientSource, "registered");
    const reg = as.lastRegistration()!;
    assert.equal(reg.application_type, "native", "MCP: a local client registers as native");
    assert.deepEqual(reg.redirect_uris, [PASTE_BACK_REDIRECT_URI]);
    assert.equal(reg.token_endpoint_auth_method, "none", "a public client when the server allows it");
    assert.deepEqual(reg.grant_types, ["authorization_code", "refresh_token"], "no device grant: the server offers none");

    const url = authorizeUrlOf(start.instructions);
    const registeredId = url.searchParams.get("client_id")!;
    assert.match(registeredId, /^reg_/);
    const entry = await client.completePasteBack(approve(url));
    assert.equal(entry.clientId, registeredId);
    assert.equal(entry.clientInformation?.client_id, registeredId);
    assert.ok(entry.tokens?.access_token);

    // Kept per issuer and reused: a second login does not register again.
    const again = await client.startLogin(TARGET_URL);
    assert.equal(authorizeUrlOf(again.instructions).searchParams.get("client_id"), registeredId);
    assert.equal(as.registrationCount(), 1);
    await store.clearPendingGrant();

    // The refresh runs as the registered client (the mock checks it).
    const refreshed = await client.refresh(AS_URL, TARGET_URL);
    assert.ok(refreshed?.tokens?.access_token && refreshed.tokens.access_token !== entry.tokens!.access_token);

    if (process.platform !== "win32") {
      const mode = (await stat(join(dir, "oauth-clients.json"))).mode & 0o777;
      assert.equal(mode, 0o600, "registrations are stored like tokens");
    }
  });

  test("a login server that wants a secret: the secret goes in the Basic header, never in a URL", async () => {
    as.setCimdSupported(false);
    as.setRegistrationEnabled(true);
    as.setTokenAuthMethods(["client_secret_basic"]);
    const { client, store } = await fresh();

    const start = await client.startLogin(TARGET_URL);
    assert.equal(as.lastRegistration()!.token_endpoint_auth_method, "client_secret_basic");
    const kept = await store.getClient(AS_URL, "registered");
    assert.ok(kept?.client_secret, "the secret is kept");
    assert.doesNotMatch(start.instructions, new RegExp(kept!.client_secret!), "the secret is never in the page the user opens");

    await client.completePasteBack(approve(authorizeUrlOf(start.instructions)));
    assert.match(as.lastTokenAuth()!.header, /^Basic /);
    assert.equal(as.lastTokenAuth()!.bodySecret, "");

    assert.ok(await client.refresh(AS_URL, TARGET_URL), "the refresh proves the client the same way");
  });

  test("the device grant is registered when offered; refused → registered again without it", async () => {
    as.setCimdSupported(false);
    as.setRegistrationEnabled(true);
    as.setDeviceEndpointEnabled(true);

    const a = await fresh();
    const device = await a.client.startLogin(TARGET_URL);
    assert.equal(device.kind, "device");
    assert.ok((as.lastRegistration()!.grant_types as string[]).includes(DEVICE_GRANT));
    assert.ok(as.approveDeviceGrant("MOCK-CODE"));
    const entry = await a.client.pollDeviceGrantOnce();
    assert.ok(entry && typeof entry === "object");
    assert.match(entry.clientId, /^reg_/);

    as.setRefuseDeviceGrantRegistration(true);
    const b = await fresh();
    const start = await b.client.startLogin(TARGET_URL);
    assert.equal(start.kind, "paste-back", "registered without the device grant, so the browser flow");
    assert.deepEqual(as.lastRegistration()!.grant_types, ["authorization_code", "refresh_token"]);
  });

  test("a registration the login server forgot is dropped, and the next login registers anew", async () => {
    as.setCimdSupported(false);
    as.setRegistrationEnabled(true);
    const { client, store } = await fresh();

    // Paste-back: the exchange is refused as invalid_client.
    const start = await client.startLogin(TARGET_URL);
    const url = authorizeUrlOf(start.instructions);
    const firstId = url.searchParams.get("client_id")!;
    as.forgetClient(firstId);
    await assert.rejects(client.completePasteBack(approve(url)), (err: unknown) =>
      err instanceof OAuthFlowError && err.kind === "exchange_failed" && /registers anew/.test(err.step ?? ""));
    assert.equal(await store.getClient(AS_URL, "registered"), undefined);
    const next = await client.startLogin(TARGET_URL);
    assert.notEqual(authorizeUrlOf(next.instructions).searchParams.get("client_id"), firstId);
    assert.equal(as.registrationCount(), 2);
    await store.clearPendingGrant();

    // Device flow: refused at the start → registered again in the same call.
    as.setDeviceEndpointEnabled(true);
    await store.removeClient(AS_URL);
    await client.startLogin(TARGET_URL);
    const devId = (await store.getClient(AS_URL, "registered"))!.client_id;
    as.forgetClient(devId);
    const retried = await client.startLogin(TARGET_URL);
    assert.equal(retried.kind, "device");
    assert.notEqual((await store.getClient(AS_URL, "registered"))!.client_id, devId);
  });

  test("neither accepted: fails before any page is opened and names the user's own app", async () => {
    as.setCimdSupported(false);
    const { client } = await fresh();
    await assert.rejects(client.startLogin(TARGET_URL), (err: unknown) =>
      err instanceof OAuthFlowError && err.kind === "no_client_for_login"
      && err.step!.includes(`oauth-app set ${TARGET_URL} <client-id>`) && err.step!.includes(PASTE_BACK_REDIRECT_URI));
    assert.equal(await client.canSignIn({ issuer: AS_URL, token_endpoint: `${AS_URL}/api/oauth/token` }), false);
  });

  test("the login server's own registration endpoint must be HTTPS (plain HTTP only on this machine)", async () => {
    const { registrationEndpoint } = await import("../src/oauth-client.js");
    assert.equal(registrationEndpoint({ issuer: "https://login.example", token_endpoint: "x", registration_endpoint: "http://login.example/register" }), undefined);
    assert.equal(registrationEndpoint({ issuer: "https://login.example", token_endpoint: "x", registration_endpoint: "http://127.0.0.1/register" }), undefined, "no hop from a public login server to this machine");
    assert.equal(registrationEndpoint({ issuer: "https://login.example", token_endpoint: "x", registration_endpoint: "https://login.example/register" }), "https://login.example/register");
  });
});

describe("the user's own app", () => {
  test("saved in a terminal, used first, its secret sent as the login server wants", async () => {
    as.setCimdSupported(false);
    as.setTokenAuthMethods(["client_secret_post"]);
    as.addStaticClient("own-app", "own-secret", "client_secret_post");
    const { client, store, dir } = await fresh();

    const lines: string[] = [];
    const code = await runOauthAppCli(["set", TARGET_URL, "own-app", "--secret"], dir, (l) => lines.push(l), async () => "own-secret");
    assert.equal(code, 0);
    assert.match(lines.join("\n"), new RegExp(`callback URL must be ${PASTE_BACK_REDIRECT_URI.replace(/[.]/g, "\\.")}`));
    assert.equal(await client.canSignIn({ issuer: AS_URL, token_endpoint: `${AS_URL}/api/oauth/token` }), true);

    const start = await client.startLogin(TARGET_URL);
    assert.equal(start.clientSource, "user");
    const url = authorizeUrlOf(start.instructions);
    assert.equal(url.searchParams.get("client_id"), "own-app");
    const entry = await client.completePasteBack(approve(url));
    assert.equal(entry.clientId, "own-app");
    assert.equal(as.lastTokenAuth()!.bodySecret, "own-secret");
    assert.equal(as.registrationCount(), 0);

    const listed: string[] = [];
    await runOauthAppCli(["list"], dir, (l) => listed.push(l));
    assert.match(listed.join("\n"), /your app\s+client id own-app\s+secret: saved/);
    assert.doesNotMatch(listed.join("\n"), /own-secret/, "the secret is never printed");

    const removed: string[] = [];
    await runOauthAppCli(["remove", TARGET_URL], dir, (l) => removed.push(l));
    assert.equal(await store.getClient(AS_URL, "user"), undefined);
  });

  test("GitHub style: device flow with a client id only, 'still waiting' answered with HTTP 200", async () => {
    as.setCimdSupported(false);
    as.setDeviceEndpointEnabled(true);
    as.setDevicePendingStatus(200);
    as.addStaticClient("gh-app");
    const { client, dir } = await fresh();
    assert.equal(await runOauthAppCli(["set", TARGET_URL, "gh-app"], dir, () => {}), 0);

    const start = await client.startLogin(TARGET_URL);
    assert.equal(start.kind, "device");
    assert.equal(await client.pollDeviceGrantOnce(), "pending", "a 200 without a token is not a login");
    assert.ok(as.approveDeviceGrant("MOCK-CODE"));
    const entry = await client.pollDeviceGrantOnce();
    assert.ok(entry && typeof entry === "object" && entry.clientId === "gh-app");
  });

  test("a wrong secret in the user's own app: the agent is told to have the user check and save it again", async () => {
    as.setCimdSupported(false);
    as.addStaticClient("own-app", "right-secret");
    const { client, dir } = await fresh();
    await runOauthAppCli(["set", TARGET_URL, "own-app", "--secret"], dir, () => {}, async () => "wrong-secret");
    const start = await client.startLogin(TARGET_URL);
    await assert.rejects(client.completePasteBack(approve(authorizeUrlOf(start.instructions))), (err: unknown) =>
      err instanceof OAuthFlowError && err.kind === "exchange_failed" && /refused the app the user saved/.test(err.step ?? ""));
  });

  test("the command refuses what is not a server URL or a client id, and a server without a login", async () => {
    const { dir } = await fresh();
    const out: string[] = [];
    assert.equal(await runOauthAppCli(["set", "not a url", "id"], dir, (l) => out.push(l)), 1);
    assert.equal(await runOauthAppCli(["set", TARGET_URL, "two words"], dir, (l) => out.push(l)), 1);
    assert.equal(await runOauthAppCli(["set", "http://127.0.0.1:1/mcp", "id"], dir, (l) => out.push(l)), 1);
    assert.equal(await runOauthAppCli(["frobnicate"], dir, (l) => out.push(l)), 1);
  });
});

describe("stored logins and the SDK adapter", () => {
  test("findEntry prefers this server's own entry when one login server serves several", async () => {
    const { store } = await fresh();
    const base = { issuer: AS_URL, clientId: "c", savedAt: new Date().toISOString() };
    await store.upsertEntry({ ...base, target: `${AS_URL}/a`, tokens: { access_token: "token-a-xxxx" } });
    await store.upsertEntry({ ...base, target: `${AS_URL}/b`, tokens: { access_token: "token-b-xxxx" } });
    assert.equal((await store.findEntry(AS_URL, `${AS_URL}/b`))?.tokens?.access_token, "token-b-xxxx");
    assert.equal((await store.findEntry(AS_URL, `${AS_URL}/a`))?.tokens?.access_token, "token-a-xxxx");
  });

  test("the adapter names the client the tokens belong to, and never lets the SDK register", async () => {
    const { store } = await fresh();
    await store.upsertEntry({
      issuer: AS_URL, target: TARGET_URL, clientId: "reg_x", savedAt: new Date().toISOString(),
      clientInformation: { client_id: "reg_x", client_secret: "s", token_endpoint_auth_method: "client_secret_basic" },
      tokens: { access_token: "at-xxxxxxxx" },
    });
    const provider = buildSdkProvider({ store, logger, target: TARGET_URL });
    assert.equal("saveClientInformation" in provider, false, "the SDK cannot store a registration of its own");
    const info = await provider.clientInformation({ issuer: AS_URL });
    assert.deepEqual(info, { client_id: "reg_x", client_secret: "s", token_endpoint_auth_method: "client_secret_basic", issuer: AS_URL });
    await assert.rejects(provider.clientInformation({ issuer: "https://other-login.example" }), (err: unknown) =>
      err instanceof OAuthFlowError && err.kind === "interactive_required");
  });

  test("the SDK's silent refresh runs as the registered client, secret included", async () => {
    as.setCimdSupported(false);
    as.setRegistrationEnabled(true);
    as.setTokenAuthMethods(["client_secret_basic"]);
    const { client, store } = await fresh();
    const target = `http://127.0.0.1:${MCP_PORT}/mcp`;

    // A minimal MCP server whose login is the mock AS; one token is refused.
    const denied = new Set<string>();
    const app = new Hono();
    const prm = () => ({ resource: target, authorization_servers: [AS_URL] });
    app.get("/.well-known/oauth-protected-resource/mcp", (c) => c.json(prm()));
    app.get("/.well-known/oauth-protected-resource", (c) => c.json(prm()));
    app.get("/mcp", (c) => c.body(null, 405));
    app.post("/mcp", async (c) => {
      const auth = (c.req.header("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
      if (!auth || denied.has(auth)) return c.json({ error: "unauthorized" }, 401, { "WWW-Authenticate": `Bearer realm="mcp"` });
      const payload = await c.req.json().catch(() => ({}) as any);
      if (payload.method === "initialize") {
        return c.json({ jsonrpc: "2.0", id: payload.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } } });
      }
      if (payload.method === "notifications/initialized") return c.body(null, 202);
      if (payload.method === "tools/list") return c.json({ jsonrpc: "2.0", id: payload.id, result: { tools: [{ name: "ping", inputSchema: { type: "object" } }] } });
      return c.json({ jsonrpc: "2.0", id: payload.id, error: { code: -32601, message: "not found" } });
    });
    const srv = await new Promise<{ close: (cb: () => void) => void }>((resolve) => {
      const s = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: MCP_PORT }, () => resolve(s));
    });
    try {
      const start = await client.startLogin(target);
      assert.equal(start.clientSource, "registered");
      const entry = await client.completePasteBack(approve(authorizeUrlOf(start.instructions)));
      denied.add(entry.tokens!.access_token);
      const refreshesBefore = as.refreshedCount();

      const conn = await connectMcpClient(target, logger, { authProvider: buildSdkProvider({ store, logger, target }) });
      try {
        const tools = await conn.client.listTools();
        assert.equal((tools as any).tools[0].name, "ping");
      } finally {
        await conn.close();
      }
      assert.ok(as.refreshedCount() > refreshesBefore, "the SDK refreshed");
      assert.match(as.lastTokenAuth()!.header, /^Basic /, "as the registered client, with its secret");
      assert.equal(as.registrationCount(), 1, "and registered nothing by itself");
      const after = await store.findEntry(AS_URL, target);
      assert.notEqual(after!.tokens!.access_token, entry.tokens!.access_token);
    } finally {
      await new Promise<void>((res) => srv.close(() => res()));
    }
  });
});
