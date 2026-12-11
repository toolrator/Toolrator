#!/usr/bin/env node
// Builds build/toolrator.mcpb: the one-file Claude Desktop install of Toolconnector.
//
// An .mcpb is a zip with a manifest.json and the server's code, node_modules
// included. Claude Desktop runs it with its own bundled Node.js, so the person
// installing it needs neither Node.js nor npx. Spec:
// https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md
//
// Run `npm run build` first. The release workflow (.github/workflows/connector-mcpb.yml)
// runs this for every toolconnector-v* release and attaches the file to it.
//
//   node scripts/build-mcpb.mjs            stage, validate and pack
//   node scripts/build-mcpb.mjs --stage    stage only (build/mcpb/), no pack

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MCPB_CLI = "@anthropic-ai/mcpb@2.1.2";

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(pkgDir, "..", "..");
const buildDir = join(pkgDir, "build");
const stageDir = join(buildDir, "mcpb");
const outFile = join(buildDir, "toolrator.mcpb");
const iconSrc = join(repoRoot, "plugins", "toolrator", "assets", "logo.png");

const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
const isWin = process.platform === "win32";

function run(cmd, args, cwd) {
  // npm and npx are .cmd shims on Windows, which execFile only starts through a shell.
  execFileSync(cmd, args, { cwd, stdio: "inherit", shell: isWin });
}

if (!existsSync(join(pkgDir, "dist", "index.js"))) {
  console.error("dist/index.js is missing: run `npm run build` first.");
  process.exit(1);
}
if (!existsSync(iconSrc)) {
  console.error(`Icon not found at ${iconSrc}.`);
  process.exit(1);
}

rmSync(stageDir, { recursive: true, force: true });
rmSync(outFile, { force: true });
mkdirSync(stageDir, { recursive: true });

// The compiled server only: type declarations and source maps are not run.
cpSync(join(pkgDir, "dist"), join(stageDir, "dist"), {
  recursive: true,
  filter: (src) => statSync(src).isDirectory() || src.endsWith(".js"),
});
cpSync(join(pkgDir, "LICENSE"), join(stageDir, "LICENSE"));
cpSync(iconSrc, join(stageDir, "icon.png"));

// Install the runtime dependencies from the package's own lockfile, so the
// file runs the same versions the npm release was tested with.
cpSync(join(pkgDir, "package.json"), join(stageDir, "package.json"));
cpSync(join(pkgDir, "package-lock.json"), join(stageDir, "package-lock.json"));
run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], stageDir);

// What the server needs at run time: ESM, its name and version.
writeFileSync(
  join(stageDir, "package.json"),
  JSON.stringify(
    { name: pkg.name, version: pkg.version, type: pkg.type, license: pkg.license, dependencies: pkg.dependencies },
    null,
    2,
  ) + "\n",
);
rmSync(join(stageDir, "package-lock.json"));

const manifest = {
  manifest_version: "0.3",
  name: "toolrator",
  display_name: "Toolrator",
  version: pkg.version,
  description: "Your agent finds the right MCP server and calls it directly, without setting it up first.",
  long_description:
    "Toolrator helps an AI agent find the MCP server it needs and call it directly, without adding it to a configuration first. " +
    "The connector runs on your own machine and gives your agent three tools: search, call a server, and sign in. " +
    "Calls go straight from your machine to the server. Toolrator is not a gateway and never sees them. " +
    "Search and most calls work without an account. Open source (Apache-2.0).",
  author: { name: "Toolrator", url: "https://toolrator.org" },
  homepage: "https://toolrator.org",
  documentation: "https://toolrator.org/docs/toolconnector",
  support: "https://github.com/toolrator/Toolrator/issues",
  repository: { type: "git", url: "https://github.com/toolrator/Toolrator" },
  icon: "icon.png",
  license: pkg.license,
  keywords: ["mcp", "mcp-servers", "search", "discovery", "agents"],
  privacy_policies: ["https://toolrator.org/privacy"],
  server: {
    type: "node",
    entry_point: "dist/index.js",
    mcp_config: {
      command: "node",
      args: ["${__dirname}/dist/index.js"],
    },
  },
  tools: [
    { name: "search_mcp_ecosystem", description: "Search the Toolrator catalog for MCP servers and their tools." },
    { name: "mcp_server", description: "Read a server's tools and call them, straight from your machine." },
    { name: "manage_auth", description: "Sign in to a server that needs a login. The login stays on your machine." },
  ],
  compatibility: {
    platforms: ["darwin", "win32", "linux"],
    runtimes: { node: (pkg.engines && pkg.engines.node) || ">=20" },
  },
};
writeFileSync(join(stageDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

function sizeOf(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    total += entry.isDirectory() ? sizeOf(p) : statSync(p).size;
  }
  return total;
}
console.log(`Staged ${(sizeOf(stageDir) / 1048576).toFixed(1)} MiB in ${stageDir}`);

if (process.argv.includes("--stage")) process.exit(0);

run("npx", ["-y", MCPB_CLI, "validate", join(stageDir, "manifest.json")], pkgDir);
run("npx", ["-y", MCPB_CLI, "pack", stageDir, outFile], pkgDir);
console.log(`Built ${outFile} (${(statSync(outFile).size / 1048576).toFixed(1)} MiB) for version ${pkg.version}`);
