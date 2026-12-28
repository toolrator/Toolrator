import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { isPrivateHost, isPrivateIp, isBlockedPrivateTarget } from "../src/public-target.js";
import { ExternalMcpClient, sameOriginFetch } from "../src/mcp-client.js";
import { registerAllTools } from "../src/tools.js";
import { ConnectorStateManager } from "../src/state.js";
import { SearchRegistry } from "../src/search-engines.js";
import { Logger } from "../src/config.js";

describe("private and local target restrictions", () => {
  test("classifies local, private, link-local, CGNAT, unspecified, multicast, and IPv4-mapped IPv6 addresses", () => {
    for (const ip of [
      "127.0.0.1", "127.99.1.2", "10.0.0.1", "172.16.0.1", "172.31.255.255",
      "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "224.0.0.1",
      "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1",
      "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:7f00:1",
    ]) {
      assert.equal(isPrivateIp(ip), true, `expected private: ${ip}`);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "2606:2800:220:1:248:1893:25c8:1946"]) {
      assert.equal(isPrivateIp(ip), false, `expected public: ${ip}`);
    }
  });

  test("isPrivateHost blocks localhost, .local, metadata, and literal private URLs", () => {
    for (const url of [
      "http://localhost:8080/mcp",
      "http://sub.localhost/mcp",
      "http://printer.local/mcp",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://127.0.0.1:3000/mcp",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/mcp",
      "http://192.168.0.10/mcp",
      "http://[::1]:8080/mcp",
      "http://[::ffff:127.0.0.1]:8080/mcp",
      "not-a-url",
    ]) {
      assert.equal(isPrivateHost(url), true, `expected blocked: ${url}`);
    }
    assert.equal(isPrivateHost("https://example.com/mcp"), false);
  });

  test("mcp_server and start_oauth block direct private/local targets by default", async () => {
    let hit = false;
    const srv = createServer((_req, res) => { hit = true; res.end("secret"); });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    const dir = mkdtempSync(path.join(tmpdir(), "tc-priv-"));
    const logger = new Logger("error");
    const state = new ConnectorStateManager(logger);
    await state.init(dir, "");
    const server = new McpServer({ name: "tc-priv", version: "0.0.0" });
    registerAllTools(server, state, new SearchRegistry(), new ExternalMcpClient(logger, dir, { blockPrivateTargets: true }), dir, logger, { authUrl: "https://toolrator.org" });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "tc-priv-client", version: "0.0.0" });
    await client.connect(clientT);
    try {
      for (const target of [
        `http://127.0.0.1:${port}/mcp`,
        `127.0.0.1:${port}/mcp`,
        `http://localhost:${port}/mcp`,
        `localhost:${port}/mcp`,
        `http://[::1]:${port}/mcp`,
        "http://169.254.169.254/latest/meta-data/",
        "http://192.168.1.1/mcp",
        "http://10.0.0.1/mcp",
      ]) {
        const res: any = await client.callTool({ name: "mcp_server", arguments: { target, method: "tools/list" } });
        assert.equal(res.isError, true, `expected error for ${target}`);
        const body = JSON.parse(res.content[0].text);
        assert.equal(body.error_code, "invalid_arguments", `unexpected code for ${target}`);
        assert.match(body.reason, /private network/i);
      }

      const oauthRes: any = await client.callTool({ name: "manage_auth", arguments: { action: "start_oauth", target: `http://127.0.0.1:${port}/mcp` } });
      assert.equal(oauthRes.isError, true);
      assert.match(JSON.parse(oauthRes.content[0].text).reason, /private network/i);
      assert.equal(hit, false, "nothing must reach the local server");
    } finally {
      await client.close();
      await server.close();
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("redirect to a private target is blocked when blockPrivateTargets is enabled", async () => {
    const f = sameOriginFetch(
      (async () => new Response("", { status: 302, headers: { Location: "http://169.254.169.254/latest/meta-data/" } })) as typeof fetch,
      { sameOriginOnly: false, blockPrivateTargets: true },
    );
    await assert.rejects(f("https://example.com/start"), /private or local address/i);
    assert.equal(await isBlockedPrivateTarget("http://127.0.0.1:8080/mcp"), true);
  });
});
