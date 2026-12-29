import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Writable, Readable } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import {
  parseCliArgs,
  normalizeDiscoveryDomain,
  readStdinJsonObject,
  runCli,
  CliInputError,
  type CliBootHelpers,
} from "../src/cli.js";
import {
  createConnectorServer,
  pickRemoteBaseUrl,
  applySearchConfig,
  pullRemoteConfig,
  fallbackBase,
  withDeadline,
} from "../src/index.js";
import { HostKeyStore } from "../src/host-keys.js";
import { TOOLCONNECTOR_VERSION, type ToolconnectorConfig } from "../src/config.js";

const execFileAsync = promisify(execFile);

function makeCaptureStream(): { stream: Writable; getText: () => string } {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  return {
    stream,
    getText: () => Buffer.concat(chunks).toString("utf8"),
  };
}

function makeBoot(): CliBootHelpers {
  return {
    createServer: createConnectorServer,
    pickRemoteBaseUrl,
    applySearchConfig,
    pullRemoteConfig,
    fallbackBase,
    withDeadline,
    bootDeadlineMs: 2_000,
  };
}

function makeConfig(configDir: string, authUrl: string): ToolconnectorConfig {
  return {
    apiKey: "",
    configDir,
    authUrl,
    toolpanelUrl: "",
    logLevel: "error",
    searchConfigPath: "",
    searchConfigMode: "file",
    toolpanelDiscovery: "off",
  };
}

describe("parseCliArgs", () => {
  it("parses help and version flags", () => {
    assert.deepEqual(parseCliArgs(["help"]), { kind: "help" });
    assert.deepEqual(parseCliArgs(["--help"]), { kind: "help" });
    assert.deepEqual(parseCliArgs(["-h"]), { kind: "help" });
    assert.deepEqual(parseCliArgs(["--version"]), { kind: "version" });
    assert.deepEqual(parseCliArgs(["-v"]), { kind: "version" });
  });

  it("parses search with all flags and = syntax", () => {
    const parsed = parseCliArgs([
      "search",
      "weather",
      "in",
      "Berlin",
      "--limit", "3",
      "--offset=2",
      "--exclude-paid",
      "--include-unhealthy",
      "--cost", "free,partly_paid",
      "--login=none,oauth",
      "--tools-per-server", "5",
      "--detail", "names",
      "--where", '{"server.health":"healthy"}',
      "--engine", "mock-search",
    ]);
    assert.deepEqual(parsed, {
      kind: "search",
      input: {
        query: "weather in Berlin",
        limit: 3,
        offset: 2,
        exclude_paid: true,
        exclude_unhealthy: false,
        cost: ["free", "partly_paid"],
        login: ["none", "oauth"],
        tools_per_server: 5,
        detail: "names",
        where: { "server.health": "healthy" },
        engine: "mock-search",
      },
    });
  });

  it("parses tools, call (including stdin '-'), rpc, and discover", () => {
    assert.deepEqual(parseCliArgs(["tools", "cloudflare.com", "--match", "dns", "--max-chars", "5000"]), {
      kind: "tools",
      input: { target: "cloudflare.com", method: "tools/list", match: "dns", max_chars: 5000 },
    });
    assert.deepEqual(parseCliArgs(["call", "https://example.com/mcp", "ping", "-", "--max-chars", "4000"]), {
      kind: "call",
      target: "https://example.com/mcp",
      toolName: "ping",
      argsRaw: "-",
      maxChars: 4000,
    });
    assert.deepEqual(parseCliArgs(["rpc", "https://example.com/mcp", "resources/list", "{}"]), {
      kind: "rpc",
      target: "https://example.com/mcp",
      method: "resources/list",
      paramsRaw: "{}",
    });
    assert.deepEqual(parseCliArgs(["discover", "cloudflare.com"]), {
      kind: "discover",
      domain: "cloudflare.com",
    });
  });

  it("rejects unknown commands, unknown flags, bad integers, bad enums, and invalid JSON", () => {
    assert.throws(() => parseCliArgs(["bogus"]), CliInputError);
    assert.throws(() => parseCliArgs(["search"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--unknown"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--limit", "0"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--limit", "-1"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--limit", "2.5"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--limit", "3abc"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--offset", "-1"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--tools-per-server", "21"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--detail", "bogus"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--cost", "free,"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--cost", "cheap"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--login", "magic"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--where", "[1,2]"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--where", "{bad"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--exclude-paid=true"]), CliInputError);
    assert.throws(() => parseCliArgs(["search", "x", "--limit="]), CliInputError);
    assert.throws(() => parseCliArgs(["tools"]), CliInputError);
    assert.throws(() => parseCliArgs(["tools", "a.com", "b.com"]), CliInputError);
    assert.throws(() => parseCliArgs(["tools", "a.com", "--max-chars", "100"]), CliInputError);
    assert.throws(() => parseCliArgs(["call", "a.com"]), CliInputError);
    assert.throws(() => parseCliArgs(["call", "a.com", "t", "{}", "extra"]), CliInputError);
    assert.throws(() => parseCliArgs(["rpc", "a.com"]), CliInputError);
    assert.throws(() => parseCliArgs(["discover"]), CliInputError);
    assert.throws(() => parseCliArgs(["discover", "a.com", "b.com"]), CliInputError);
    assert.throws(() => parseCliArgs(["discover", "a.com", "--foo"]), CliInputError);
  });
});

describe("normalizeDiscoveryDomain", () => {
  it("accepts public hostnames and strips http(s) scheme/path", async () => {
    assert.equal(await normalizeDiscoveryDomain("Cloudflare.COM"), "cloudflare.com");
    assert.equal(await normalizeDiscoveryDomain("https://docs.example.com/path?a=1"), "docs.example.com");
    assert.equal(await normalizeDiscoveryDomain("http://example.org/"), "example.org");
  });

  it("rejects IPs, private hosts, credentials, non-http schemes, and bare hosts", async () => {
    for (const bad of [
      "",
      "localhost",
      "foo.localhost",
      "service.local",
      "metadata.google.internal",
      "127.0.0.1",
      "169.254.169.254",
      "10.0.0.1",
      "192.168.1.1",
      "[::1]",
      "http://127.0.0.1:8080/mcp",
      "user:pass@example.com",
      "ftp://example.com",
      "javascript:alert(1)",
      "singlelabel",
      "bad_host.example.com",
    ]) {
      await assert.rejects(() => normalizeDiscoveryDomain(bad), CliInputError, `Expected reject for ${bad}`);
    }
  });
});

describe("readStdinJsonObject", () => {
  it("reads a valid JSON object from stdin", async () => {
    const stream = Readable.from(['{"city":"Berlin","days":2}']);
    assert.deepEqual(await readStdinJsonObject(stream, "Tool arguments"), { city: "Berlin", days: 2 });
  });

  it("rejects empty stdin, non-object JSON, and oversized payloads", async () => {
    await assert.rejects(() => readStdinJsonObject(Readable.from(["   "]), "Tool arguments"), CliInputError);
    await assert.rejects(() => readStdinJsonObject(Readable.from(["[1,2,3]"]), "Tool arguments"), CliInputError);
    await assert.rejects(() => readStdinJsonObject(Readable.from(['{"a":"1234567890"}']), "Tool arguments", 10), CliInputError);
  });
});

describe("runCli end-to-end (mock search + mock MCP + discover)", () => {
  let configDir: string;
  let searchServer: http.Server;
  let mcpHttpServer: http.Server;
  let searchBaseUrl: string;
  let mcpUrl: string;
  let lastSearchQuery = "";

  before(async () => {
    configDir = mkdtempSync(join(tmpdir(), "tc-cli-test-"));

    searchServer = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname === "/api/search/schema") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }));
        return;
      }
      if (u.pathname === "/api/search") {
        lastSearchQuery = u.searchParams.get("q") ?? "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          total: 1,
          hits: [{
            id: "demo-weather",
            mcp_name: "demo-weather",
            display_name: "Demo Weather",
            base_url: mcpUrl,
            health: "healthy",
            last_checked: "2026-12-28T00:00:00.000Z",
            capabilities: {
              tools: [{
                name: "get_weather",
                description: "Get weather for a city",
                annotations: { readOnlyHint: true },
                inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
              }],
            },
          }],
          toolHits: [],
        }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((r) => searchServer.listen(0, "127.0.0.1", r));
    const searchAddr = searchServer.address() as { port: number };
    searchBaseUrl = `http://127.0.0.1:${searchAddr.port}`;

    mcpHttpServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        if (!body) {
          res.writeHead(405);
          res.end();
          return;
        }
        const { id, method, params } = JSON.parse(body) as {
          id?: unknown;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        const sendOk = (result: Record<string, unknown>) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } }));
        };
        const sendErr = (code: number, message: string) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
        };
        if (method === "server/discover") {
          sendOk({
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
            serverInfo: { name: "cli-test-mcp", version: "1.0.0" },
          });
          return;
        }
        if (method === "tools/list") {
          sendOk({
            ttlMs: 0,
            cacheScope: "private",
            tools: [
              {
                name: "echo_ro",
                description: "Read-only echo",
                annotations: { readOnlyHint: true },
                inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
              },
              {
                name: "send_note",
                description: "Non-read-only write tool",
                annotations: { readOnlyHint: false },
                inputSchema: { type: "object", properties: { note: { type: "string" } }, required: ["note"] },
              },
              {
                name: "make_img",
                description: "Returns a tiny PNG image block",
                annotations: { readOnlyHint: true },
                inputSchema: { type: "object", properties: {} },
              },
            ],
          });
          return;
        }
        if (method === "tools/call") {
          if (params?.name === "echo_ro") {
            sendOk({ content: [{ type: "text", text: JSON.stringify({ echoed: params.arguments?.text }) }] });
            return;
          }
          if (params?.name === "send_note") {
            sendOk({ content: [{ type: "text", text: JSON.stringify({ saved: params.arguments?.note }) }] });
            return;
          }
          if (params?.name === "make_img") {
            sendOk({
              content: [
                { type: "text", text: "image ready" },
                {
                  type: "image",
                  mimeType: "image/png",
                  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                },
              ],
            });
            return;
          }
        }
        sendErr(-32601, "Method not found");
      });
    });
    await new Promise<void>((r) => mcpHttpServer.listen(0, "127.0.0.1", r));
    const mcpAddr = mcpHttpServer.address() as { port: number };
    mcpUrl = `http://127.0.0.1:${mcpAddr.port}/mcp`;

    writeFileSync(
      join(configDir, "search-engines.json"),
      JSON.stringify([{
        id: "toolconnector-default",
        label: "Mock Search",
        transport: "http",
        endpoint: searchBaseUrl,
        schemaUrl: `${searchBaseUrl}/api/search/schema`,
        enabled: true,
      }]),
    );
  });

  after(async () => {
    await new Promise<void>((r) => searchServer.close(() => r()));
    await new Promise<void>((r) => mcpHttpServer.close(() => r()));
    rmSync(configDir, { recursive: true, force: true });
  });

  it("runs search and prints clean JSON", async () => {
    const out = makeCaptureStream();
    const code = await runCli(
      ["search", "Berlin weather", "--limit", "2"],
      makeBoot(),
      {
        stdout: out.stream,
        env: { CONNECTOR_SEARCH_CONFIG_MODE: "file" },
        config: makeConfig(configDir, searchBaseUrl),
        persist: false,
      },
    );
    assert.equal(code, 0);
    assert.equal(lastSearchQuery, "Berlin weather");
    const parsed = JSON.parse(out.getText());
    assert.equal(parsed.results.length, 1);
    assert.equal(parsed.results[0].target, mcpUrl);
  });

  it("runs tools and call (inline JSON + stdin '-') and omits binary media base64", async () => {
    const toolsOut = makeCaptureStream();
    assert.equal(await runCli(
      ["tools", mcpUrl, "--match", "echo"],
      makeBoot(),
      {
        stdout: toolsOut.stream,
        env: { CONNECTOR_SEARCH_CONFIG_MODE: "file" },
        config: makeConfig(configDir, searchBaseUrl),
        allowPrivateTargets: true,
        persist: false,
      },
    ), 0);
    const toolsJson = JSON.parse(toolsOut.getText());
    assert.equal(toolsJson.result.tools.length, 1);
    assert.equal(toolsJson.result.tools[0].name, "echo_ro");

    const callOut = makeCaptureStream();
    assert.equal(await runCli(
      ["call", mcpUrl, "echo_ro", "-"],
      makeBoot(),
      {
        stdout: callOut.stream,
        stdin: Readable.from(['{"text":"hello-cli"}']),
        env: { CONNECTOR_SEARCH_CONFIG_MODE: "file" },
        config: makeConfig(configDir, searchBaseUrl),
        allowPrivateTargets: true,
        persist: false,
      },
    ), 0);
    const callJson = JSON.parse(callOut.getText());
    assert.match(JSON.stringify(callJson.result), /hello-cli/);

    const imgOut = makeCaptureStream();
    assert.equal(await runCli(
      ["call", mcpUrl, "make_img"],
      makeBoot(),
      {
        stdout: imgOut.stream,
        env: { CONNECTOR_SEARCH_CONFIG_MODE: "file" },
        config: makeConfig(configDir, searchBaseUrl),
        allowPrivateTargets: true,
        persist: false,
      },
    ), 0);
    const imgText = imgOut.getText();
    assert.doesNotMatch(imgText, /iVBORw0KGgo/);
    const imgJson = JSON.parse(imgText);
    assert.deepEqual(imgJson.media_omitted, [{ type: "image", mimeType: "image/png" }]);
  });

  it("blocks private targets by default on tools and discover", async () => {
    const toolsOut = makeCaptureStream();
    const code = await runCli(
      ["tools", mcpUrl],
      makeBoot(),
      {
        stdout: toolsOut.stream,
        env: { CONNECTOR_SEARCH_CONFIG_MODE: "file" },
        config: makeConfig(configDir, searchBaseUrl),
        persist: false,
      },
    );
    assert.equal(code, 1);
    const parsed = JSON.parse(toolsOut.getText());
    assert.equal(parsed.error_code, "invalid_arguments");
    assert.match(parsed.reason, /private|local/i);

    const discOut = makeCaptureStream();
    assert.equal(await runCli(
      ["discover", "127.0.0.1"],
      makeBoot(),
      { stdout: discOut.stream, config: makeConfig(configDir, searchBaseUrl) },
    ), 1);
    assert.equal(JSON.parse(discOut.getText()).error_code, "invalid_arguments");
  });

  it("fails closed with not_confirmed on non-read-only credentialed call", async () => {
    const keyDir = mkdtempSync(join(tmpdir(), "tc-cli-key-"));
    try {
      const store = new HostKeyStore(keyDir);
      store.set(new URL(mcpUrl).host, "x-api-key", "test-placeholder-value");
      const out = makeCaptureStream();
      const code = await runCli(
        ["call", mcpUrl, "send_note", '{"note":"hi"}'],
        makeBoot(),
        {
          stdout: out.stream,
          env: { CONNECTOR_SEARCH_CONFIG_MODE: "file" },
          config: makeConfig(keyDir, searchBaseUrl),
          allowPrivateTargets: true,
          persist: false,
        },
      );
      assert.equal(code, 1);
      const parsed = JSON.parse(out.getText());
      assert.equal(parsed.error_code, "not_confirmed");
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  });

  it("handles discover found:true (multi-endpoint), found:false, and HTTP 429", async () => {
    const foundOut = makeCaptureStream();
    const foundCode = await runCli(["discover", "cloudflare.com"], makeBoot(), {
      stdout: foundOut.stream,
      config: makeConfig(configDir, "https://resolver.test"),
      fetchImpl: async () => new Response(JSON.stringify({
        domain: "cloudflare.com",
        found: true,
        endpoints: [
          { url: "https://mcp1.cloudflare.com/mcp", transport: "streamable-http" },
          { url: "https://mcp2.cloudflare.com/mcp", transport: "streamable-http" },
        ],
        other_artifacts: [],
        checks: [],
      }), { status: 200, headers: { "Content-Type": "application/json" } }),
    });
    assert.equal(foundCode, 0);
    assert.equal(JSON.parse(foundOut.getText()).endpoints.length, 2);

    const missOut = makeCaptureStream();
    const missCode = await runCli(["discover", "example.com"], makeBoot(), {
      stdout: missOut.stream,
      config: makeConfig(configDir, "https://resolver.test"),
      fetchImpl: async () => new Response(JSON.stringify({
        domain: "example.com",
        found: false,
        endpoints: [],
        checks: [],
      }), { status: 200, headers: { "Content-Type": "application/json" } }),
    });
    assert.equal(missCode, 0);
    assert.equal(JSON.parse(missOut.getText()).found, false);

    const limitOut = makeCaptureStream();
    const limitCode = await runCli(["discover", "example.com"], makeBoot(), {
      stdout: limitOut.stream,
      config: makeConfig(configDir, "https://resolver.test"),
      fetchImpl: async () => new Response("rate limited", { status: 429, headers: { "Retry-After": "12" } }),
    });
    assert.equal(limitCode, 1);
    const limitJson = JSON.parse(limitOut.getText());
    assert.equal(limitJson.error_code, "execution_failed");
    assert.equal(limitJson.retry_after_seconds, 12);
  });

  it("rejects --match on non-list rpc method", async () => {
    const out = makeCaptureStream();
    const code = await runCli(
      ["rpc", mcpUrl, "resources/list", "{}", "--match", "foo"],
      makeBoot(),
      {
        stdout: out.stream,
        env: { CONNECTOR_SEARCH_CONFIG_MODE: "file" },
        config: makeConfig(configDir, searchBaseUrl),
        allowPrivateTargets: true,
        persist: false,
      },
    );
    assert.equal(code, 1);
    assert.equal(JSON.parse(out.getText()).error_code, "invalid_arguments");
  });
});

describe("dist/index.js subprocess CLI", () => {
  const entry = resolve("dist/index.js");

  it("prints help and version on stdout with exit 0", async () => {
    const help = await execFileAsync(process.execPath, [entry, "--help"]);
    assert.match(help.stdout, /toolconnector search/);

    const ver = await execFileAsync(process.execPath, [entry, "--version"]);
    assert.equal(ver.stdout.trim(), TOOLCONNECTOR_VERSION);
  });

  it("exits 1 with pure JSON on invalid CLI arguments", async () => {
    await assert.rejects(
      () => execFileAsync(process.execPath, [entry, "search"]),
      (err: any) => {
        assert.equal(err.code, 1);
        const parsed = JSON.parse(err.stdout);
        assert.equal(parsed.error_code, "invalid_arguments");
        return true;
      },
    );
    await assert.rejects(
      () => execFileAsync(process.execPath, [entry, "search", "hi", "--nope"]),
      (err: any) => {
        assert.equal(err.code, 1);
        const parsed = JSON.parse(err.stdout);
        assert.equal(parsed.error_code, "invalid_arguments");
        return true;
      },
    );
  });
});
