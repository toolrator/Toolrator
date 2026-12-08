// Drives a real toolconnector over stdio, the way an AI app does. By default
// the version on npm ("latest"), so the benchmark measures what users get.
// Data sharing is off and the config folder is fresh: no stored logins or
// keys of this machine are used, and nothing is reported to toolrator.org.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PACKAGE_DIR = fileURLToPath(new URL("../../", import.meta.url));

/** Installs `@toolrator/toolconnector@<spec>` into a cache folder and returns its folder. */
function installFromNpm(spec) {
  const dir = path.join(tmpdir(), "toolconnector-benchmark", spec.replace(/[^\w.-]/g, "_"));
  mkdirSync(dir, { recursive: true });
  // Own package.json, or npm walks up and installs into some parent project.
  if (!existsSync(path.join(dir, "package.json"))) writeFileSync(path.join(dir, "package.json"), '{ "private": true }\n');
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error", `@toolrator/toolconnector@${spec}`], {
    cwd: dir,
    stdio: ["ignore", "ignore", "inherit"],
    shell: process.platform === "win32",
  });
  return path.join(dir, "node_modules", "@toolrator", "toolconnector");
}

/**
 * Starts the connector. `source` is "latest" (npm), an npm version like "0.5.0",
 * or "local" (this checkout's built dist/: run `npm run build` first).
 */
export async function startConnector(source = "latest") {
  const pkgDir = source === "local" ? PACKAGE_DIR : installFromNpm(source);
  const entry = path.join(pkgDir, "dist", "index.js");
  if (!existsSync(entry)) throw new Error(`No connector at ${entry}${source === "local" ? " (run npm run build)" : ""}`);
  const version = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")).version;
  // The MCP client library comes with the connector itself (it is one of its dependencies).
  // npm hoists it next to the connector; a nested copy wins if there is one.
  const candidates = [
    path.join(pkgDir, "node_modules", "@modelcontextprotocol", "client", "dist"),
    path.join(source === "local" ? path.join(PACKAGE_DIR, "node_modules") : path.dirname(path.dirname(pkgDir)), "@modelcontextprotocol", "client", "dist"),
  ];
  const sdkDir = candidates.find((d) => existsSync(d));
  if (!sdkDir) throw new Error("The MCP client library was not found next to the connector");
  const sdkUrl = (p) => pathToFileURL(path.join(sdkDir, p)).href;
  const { Client } = await import(sdkUrl("index.mjs"));
  const { StdioClientTransport } = await import(sdkUrl("stdio.mjs"));

  const configDir = mkdtempSync(path.join(tmpdir(), "toolconnector-benchmark-config-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...process.env, CONNECTOR_CONFIG_DIR: configDir, TOOLRATOR_TELEMETRY: "off", CONNECTOR_LOG_LEVEL: "error" },
    stderr: "pipe",
  });
  const client = new Client({ name: "toolconnector-benchmark", version: "1" }, { capabilities: {} });
  await client.connect(transport);

  async function tool(name, args, timeout = 120_000) {
    const started = Date.now();
    try {
      const r = await client.callTool({ name, arguments: args }, { timeout });
      const text = (r.content ?? []).map((c) => c.text ?? "").join("\n");
      let body;
      try { body = JSON.parse(text); } catch { body = text; }
      return { isError: !!r.isError, body, text, ms: Date.now() - started };
    } catch (e) {
      return { isError: true, body: { error_code: "client_error", reason: String(e?.message ?? e) }, text: String(e?.message ?? e), ms: Date.now() - started };
    }
  }

  return {
    version,
    source,
    search: (query, offset = 0, limit = 10) => tool("search_mcp_ecosystem", { query, limit, ...(offset ? { offset } : {}) }),
    list: (target) => tool("mcp_server", { target, method: "tools/list" }),
    call: (target, name, args) => tool("mcp_server", { target, method: "tools/call", params: { name, arguments: args } }, 90_000),
    async close() {
      await client.close().catch(() => {});
      rmSync(configDir, { recursive: true, force: true });
    },
  };
}
