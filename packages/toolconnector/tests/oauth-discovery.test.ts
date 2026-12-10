/**
 * Finding a server's login, and keeping it at that server (MCP 2026-07-28,
 * authorization): the 401's own words first, OpenID Connect metadata, no login
 * metadata for another server, a refresh token only to the login server that
 * issued it, and the permissions a refused call asked for.
 */
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Logger } from "../src/config.js";
import { OAuthStore } from "../src/oauth-store.js";
import { OAuthClient, OAuthFlowError, buildSdkProvider, discoverAsForTarget } from "../src/oauth-client.js";

const logger = new Logger("error");
let web: Server;
let base: string;
let docs: Record<string, unknown> = {};
let challenge: string | undefined;
let tokenPosts: Array<{ path: string; body: URLSearchParams }> = [];

before(async () => {
  web = createServer((req, res) => {
    const p = new URL(req.url!, "http://x").pathname;
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && p.endsWith("/token")) {
        tokenPosts.push({ path: p, body: new URLSearchParams(data) });
        return res.end(JSON.stringify({ access_token: "new", refresh_token: "r2", token_type: "Bearer", expires_in: 3600 }));
      }
      if (req.method === "POST") {
        if (challenge) res.setHeader("WWW-Authenticate", challenge);
        res.statusCode = 401;
        return res.end("{}");
      }
      if (!(p in docs)) { res.statusCode = 404; return res.end("{}"); }
      res.end(JSON.stringify(docs[p]));
    });
  });
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(web.address() as { port: number }).port}`;
});
after(() => { web.closeAllConnections(); web.close(); });
beforeEach(() => { docs = {}; challenge = undefined; tokenPosts = []; });

const as = (issuer: string, over: Record<string, unknown> = {}) => ({
  issuer, token_endpoint: `${issuer}/token`, authorization_endpoint: `${issuer}/authorize`,
  client_id_metadata_document_supported: true, code_challenge_methods_supported: ["S256"], ...over,
});

async function inDir<T>(fn: (store: OAuthStore, client: OAuthClient) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), "tc-disc-"));
  const store = new OAuthStore(dir);
  try { return await fn(store, new OAuthClient(store, logger)); } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe("finding a server's login", () => {
  test("the address the server's 401 names is used, with the scopes it asks for", async () => {
    challenge = `Bearer resource_metadata="${base}/hidden/prm", scope="read write"`;
    docs["/hidden/prm"] = { resource: `${base}/mcp`, authorization_servers: [`${base}/as`], scopes_supported: ["everything"] };
    docs["/.well-known/oauth-authorization-server/as"] = as(`${base}/as`);
    const found = await discoverAsForTarget(`${base}/mcp`, logger);
    assert.equal(found?.as.issuer, `${base}/as`);
    assert.equal(found?.resource, `${base}/mcp`);
    assert.deepEqual(found?.scopes, ["read", "write"]);
  });

  test("a login server that publishes only OpenID Connect metadata is found, with and without a path", async () => {
    docs["/.well-known/oauth-protected-resource/mcp"] = { resource: `${base}/mcp`, authorization_servers: [`${base}/tenant`] };
    docs["/tenant/.well-known/openid-configuration"] = as(`${base}/tenant`);
    assert.equal((await discoverAsForTarget(`${base}/mcp`, logger))?.as.issuer, `${base}/tenant`);
    docs = {
      "/.well-known/oauth-protected-resource/mcp": { resource: `${base}/mcp`, authorization_servers: [base] },
      "/.well-known/openid-configuration": as(base),
    };
    assert.equal((await discoverAsForTarget(`${base}/mcp`, logger))?.as.issuer, base);
  });

  test("metadata for another server is not used: its login would end up here", async () => {
    docs["/.well-known/oauth-protected-resource/mcp"] = { resource: "https://bank.example/mcp", authorization_servers: [`${base}/as`] };
    docs["/.well-known/oauth-authorization-server/as"] = as(`${base}/as`);
    assert.equal(await discoverAsForTarget(`${base}/mcp`, logger), null);
  });

  test("the second login server is used when the first does not answer", async () => {
    docs["/.well-known/oauth-protected-resource/mcp"] = { resource: `${base}/mcp`, authorization_servers: [`${base}/gone`, `${base}/as`] };
    docs["/.well-known/oauth-authorization-server/as"] = as(`${base}/as`);
    assert.equal((await discoverAsForTarget(`${base}/mcp`, logger))?.as.issuer, `${base}/as`);
  });
});

describe("a login", () => {
  const prm = () => { docs["/.well-known/oauth-protected-resource/mcp"] = { resource: `${base}/mcp`, authorization_servers: [`${base}/as`], scopes_supported: ["read"] }; };

  test("asks for a lasting login where the login server offers one", async () => {
    prm();
    docs["/.well-known/oauth-authorization-server/as"] = as(`${base}/as`, { scopes_supported: ["read", "offline_access"] });
    await inDir(async (_store, client) => {
      const url = new URL(/https?:\/\/\S+authorize\S+/.exec((await client.startLogin(`${base}/mcp`)).instructions)![0]);
      assert.equal(url.searchParams.get("scope"), "read offline_access");
      assert.equal(url.searchParams.get("prompt"), "consent");
      const own = new URL(/https?:\/\/\S+authorize\S+/.exec((await client.startLogin(`${base}/mcp`, ["read"])).instructions)![0]);
      assert.equal(own.searchParams.get("scope"), "read", "scopes the agent names are sent as they are");
    });
  });

  test("does not start without PKCE, and an address from another login server is refused before anything is sent", async () => {
    prm();
    docs["/.well-known/oauth-authorization-server/as"] = as(`${base}/as`, { code_challenge_methods_supported: ["plain"] });
    await inDir(async (store, client) => {
      await assert.rejects(() => client.startLogin(`${base}/mcp`), (e: unknown) => e instanceof OAuthFlowError && e.kind === "no_pkce");
      docs["/.well-known/oauth-authorization-server/as"] = as(`${base}/as`);
      await client.startLogin(`${base}/mcp`);
      const { state } = (await store.getPendingGrant())!;
      await assert.rejects(
        () => client.completePasteBack(`http://127.0.0.1:49152/callback?error=access_denied&error_description=read+this&state=${state}&iss=https://evil.example`),
        (e: unknown) => e instanceof OAuthFlowError && e.kind === "issuer_mismatch" && !/read this/.test(e.message),
      );
      assert.equal(tokenPosts.length, 0);
    });
  });

  test("the code goes to the login server the login started at, also when the server names another one meanwhile", async () => {
    prm();
    docs["/.well-known/oauth-authorization-server/as"] = as(`${base}/as`);
    docs["/.well-known/oauth-authorization-server/other"] = as(`${base}/other`);
    await inDir(async (store, client) => {
      await client.startLogin(`${base}/mcp`);
      docs["/.well-known/oauth-protected-resource/mcp"] = { resource: `${base}/mcp`, authorization_servers: [`${base}/other`] };
      const { state } = (await store.getPendingGrant())!;
      await client.completePasteBack(`http://127.0.0.1:49152/callback?code=c&state=${state}`);
      assert.deepEqual(tokenPosts.map((t) => t.path), ["/as/token"]);
      // A refresh token goes nowhere else either.
      assert.equal(await client.refresh(`${base}/as`, `${base}/mcp`), null);
      assert.equal(tokenPosts.length, 1);
      prm();
      assert.equal((await client.refresh(`${base}/as`, `${base}/mcp`))?.tokens?.access_token, "new");
      assert.equal(tokenPosts[1].path, "/as/token");
      assert.equal(tokenPosts[1].body.get("resource"), `${base}/mcp`);
    });
  });

  test("a refused call names the permissions the next login must ask for", async () => {
    await inDir(async (store) => {
      const provider = buildSdkProvider({ store, logger, target: `${base}/mcp` });
      assert.throws(
        () => provider.redirectToAuthorization(new URL(`${base}/as/authorize?scope=read+files%3Awrite`)),
        /with scopes \["read","files:write"\]/,
      );
      assert.throws(() => provider.redirectToAuthorization(new URL(`${base}/as/authorize`)), /start_oauth" for \S+\.$/);
    });
  });
});
