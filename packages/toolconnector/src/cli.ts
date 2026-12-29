// ---------------------------------------------------------------------------
// One-shot CLI mode for @toolrator/toolconnector
// ---------------------------------------------------------------------------
// Commands:
//   toolconnector search <query> [flags]
//   toolconnector tools <target-or-domain> [--match <words>] [--max-chars <n>]
//   toolconnector call <target-or-domain> <tool-name> [<json-args> | -] [--max-chars <n>]
//   toolconnector rpc <target-or-domain> <method> [<json-params> | -] [--max-chars <n>] [--match <words>]
//   toolconnector discover <domain>
//   toolconnector help | --help | -h
//   toolconnector --version | -v
//
// Tool commands reuse `registerAllTools` directly so every security boundary
// (private-target blocking, saved-key host binding and collision checks,
// consequential-call fail-closed confirmation, argument checks, origin tags,
// error classification, result capping, and opt-in telemetry) stays identical
// to stdio MCP mode with zero duplication.
//
// Output contract:
//   - Search, tools, call, rpc, discover: exactly one JSON document on stdout.
//   - Logs and warnings stay on stderr.
//   - Exit 0 on success (including `discover` with `found: false`), 1 on error.
// ---------------------------------------------------------------------------

import { isIP } from "node:net";
import type { McpServer } from "@modelcontextprotocol/server";
import { loadConfig, Logger, TOOLCONNECTOR_VERSION, type ToolconnectorConfig } from "./config.js";
import { ConnectorStateManager } from "./state.js";
import { ExternalMcpClient } from "./mcp-client.js";
import { TelemetryClient } from "./telemetry.js";
import { UsageReporter } from "./usage-reporter.js";
import { DataSharing } from "./data-sharing.js";
import { registerAllTools } from "./tools.js";
import { loadSearchConfig, type EffectiveSearchConfig, type SearchEngineConfig } from "./search-config.js";
import { SearchRegistry } from "./search-engines.js";
import { OAuthStore } from "./oauth-store.js";
import { OAuthClient } from "./oauth-client.js";
import { machineSettings } from "./call-rules.js";
import { isBlockedPrivateTarget, isPrivateHost } from "./public-target.js";
import { COST_VALUES, DETAIL_VALUES, LOGIN_VALUES } from "./search-input.js";
import { retryAfterSeconds } from "./call-outcomes.js";

const MAX_STDIN_BYTES = 1024 * 1024; // 1 MiB
const DISCOVERY_TIMEOUT_MS = 20_000;

export const CLI_USAGE = [
  `toolconnector ${TOOLCONNECTOR_VERSION} — search indexed MCP sites, resolve domains via .well-known, and call remote MCP servers.`,
  "",
  "Usage:",
  "  toolconnector                                              Run as a stdio MCP server (default)",
  "  toolconnector search <query> [options]                     Search for remote MCP sites and tools",
  "  toolconnector tools <target-or-domain> [options]           List tools on a remote MCP server",
  "  toolconnector call <target-or-domain> <tool> [json|-]      Call a tool (pass '-' to read JSON from stdin)",
  "  toolconnector rpc <target-or-domain> <method> [json|-]     Send any app-level MCP method",
  "  toolconnector discover <domain>                            Look up /.well-known agent discovery files",
  "  toolconnector key <set|list|remove> ...                    Save or manage host API keys locally",
  "  toolconnector oauth-app <set|list|remove> ...              Save or manage pre-registered OAuth apps",
  "  toolconnector --help | -h | help                           Show this help",
  "  toolconnector --version | -v                               Show version",
  "",
  "Search options:",
  "  --limit <n>              Max sites to return (integer >= 1)",
  "  --offset <n>             Result offset (integer >= 0)",
  "  --exclude-paid           Drop tools stated or seen as paid",
  "  --include-unhealthy      Include endpoints that did not answer at last check",
  `  --cost <list>            Comma-separated: ${COST_VALUES.join(", ")}`,
  `  --login <list>           Comma-separated: ${LOGIN_VALUES.join(", ")}`,
  "  --tools-per-server <n>   Tools shown per site (integer 0..20)",
  `  --detail <mode>          ${DETAIL_VALUES.join(" | ")} (default: compact)`,
  "  --where <json>           JSON filter object over server.* and tool.* fields",
  "  --engine <id>            Configured search engine ID",
  "",
  "Tools / call / rpc options:",
  "  --match <words>          tools / rpc tools/list only: filter by space-separated words",
  "  --max-chars <n>          Cap returned result size (integer 200..500000)",
  "",
  "Notes:",
  "  - Every data command prints exactly one JSON object to stdout (logs go to stderr).",
  "  - Exit code is 0 on success (including discover with found: false), 1 on error.",
  "  - Non-read-only calls using saved keys or logins fail closed with not_confirmed",
  "    unless allowed by TOOLRATOR_CONFIRM_WRITES=off or your account's connector rules.",
  "  - Uses the same env vars as MCP mode (CONNECTOR_CONFIG_DIR, CONNECTOR_UPSTREAM_URL,",
  "    TOOLPANEL_URL, CONNECTOR_SEARCH_CONFIG, CONNECTOR_SEARCH_CONFIG_MODE,",
  "    TOOLRATOR_TELEMETRY, TOOLRATOR_CONFIRM_WRITES, CONNECTOR_LOG_LEVEL).",
].join("\n");

export type ParsedCliCommand =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "search"; input: Record<string, unknown> }
  | { kind: "tools"; input: Record<string, unknown> }
  | { kind: "call"; target: string; toolName: string; argsRaw?: string; maxChars?: number }
  | { kind: "rpc"; target: string; method: string; paramsRaw?: string; maxChars?: number; match?: string }
  | { kind: "discover"; domain: string };

export class CliInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliInputError";
  }
}

function takeFlagValue(argv: string[], idx: number, flag: string, inlineValue?: string): { value: string; nextIdx: number } {
  if (inlineValue !== undefined) {
    if (inlineValue === "") throw new CliInputError(`Option "${flag}" requires a value.`);
    return { value: inlineValue, nextIdx: idx };
  }
  const next = argv[idx + 1];
  if (next === undefined) throw new CliInputError(`Option "${flag}" requires a value.`);
  return { value: next, nextIdx: idx + 1 };
}

function parseIntFlag(flag: string, raw: string, min: number, max?: number): number {
  if (!/^-?\d+$/.test(raw.trim())) {
    const range = max === undefined ? `>= ${min}` : `between ${min} and ${max}`;
    throw new CliInputError(`Option "${flag}" must be a whole number ${range}, got ${JSON.stringify(raw)}.`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min || (max !== undefined && n > max)) {
    const range = max === undefined ? `>= ${min}` : `between ${min} and ${max}`;
    throw new CliInputError(`Option "${flag}" must be a whole number ${range}, got ${JSON.stringify(raw)}.`);
  }
  return n;
}

function parseCsvFlag(flag: string, raw: string, allowed: readonly string[]): string[] {
  const parts = raw.split(",").map((p) => p.trim());
  if (parts.length === 0 || parts.some((p) => p === "")) {
    throw new CliInputError(`Option "${flag}" must be a comma-separated list of values (${allowed.join(", ")}), got ${JSON.stringify(raw)}.`);
  }
  const unknown = parts.filter((p) => !allowed.includes(p));
  if (unknown.length > 0) {
    throw new CliInputError(`Option "${flag}" does not recognize ${unknown.map((u) => JSON.stringify(u)).join(", ")}. Allowed values: ${allowed.join(", ")}.`);
  }
  return [...new Set(parts)];
}

function parseJsonObject(label: string, raw: string): Record<string, unknown> {
  if (!raw.trim()) {
    throw new CliInputError(`${label} cannot be empty. Pass a JSON object such as '{}'.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CliInputError(`${label} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliInputError(`${label} must be a JSON object (e.g. '{"city":"Berlin"}').`);
  }
  return parsed as Record<string, unknown>;
}

function splitFlag(token: string): { name: string; inlineValue?: string } {
  const eq = token.indexOf("=");
  if (eq === -1) return { name: token };
  return { name: token.slice(0, eq), inlineValue: token.slice(eq + 1) };
}

/** Parse arguments after the binary name (`process.argv.slice(2)`). */
export function parseCliArgs(argv: string[]): ParsedCliCommand {
  const command = argv[0];
  if (!command || command === "help" || command === "--help" || command === "-h") {
    return { kind: "help" };
  }
  if (command === "--version" || command === "-v") {
    return { kind: "version" };
  }
  const rest = argv.slice(1);

  if (command === "search") {
    const input: Record<string, unknown> = {};
    const queryParts: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const token = rest[i];
      if (token.startsWith("-") && token !== "-") {
        const { name, inlineValue } = splitFlag(token);
        switch (name) {
          case "--help":
          case "-h":
            return { kind: "help" };
          case "--limit": {
            const { value, nextIdx } = takeFlagValue(rest, i, name, inlineValue);
            input.limit = parseIntFlag(name, value, 1);
            i = nextIdx;
            break;
          }
          case "--offset": {
            const { value, nextIdx } = takeFlagValue(rest, i, name, inlineValue);
            input.offset = parseIntFlag(name, value, 0);
            i = nextIdx;
            break;
          }
          case "--tools-per-server": {
            const { value, nextIdx } = takeFlagValue(rest, i, name, inlineValue);
            input.tools_per_server = parseIntFlag(name, value, 0, 20);
            i = nextIdx;
            break;
          }
          case "--exclude-paid":
            if (inlineValue !== undefined) throw new CliInputError(`Option "${name}" does not take a value.`);
            input.exclude_paid = true;
            break;
          case "--include-unhealthy":
            if (inlineValue !== undefined) throw new CliInputError(`Option "${name}" does not take a value.`);
            input.exclude_unhealthy = false;
            break;
          case "--cost": {
            const { value, nextIdx } = takeFlagValue(rest, i, name, inlineValue);
            input.cost = parseCsvFlag(name, value, COST_VALUES);
            i = nextIdx;
            break;
          }
          case "--login": {
            const { value, nextIdx } = takeFlagValue(rest, i, name, inlineValue);
            input.login = parseCsvFlag(name, value, LOGIN_VALUES);
            i = nextIdx;
            break;
          }
          case "--detail": {
            const { value, nextIdx } = takeFlagValue(rest, i, name, inlineValue);
            if (!DETAIL_VALUES.includes(value as (typeof DETAIL_VALUES)[number])) {
              throw new CliInputError(`Option "--detail" cannot be ${JSON.stringify(value)}. Allowed values: ${DETAIL_VALUES.join(", ")}.`);
            }
            input.detail = value;
            i = nextIdx;
            break;
          }
          case "--where": {
            const { value, nextIdx } = takeFlagValue(rest, i, name, inlineValue);
            input.where = parseJsonObject('Option "--where"', value);
            i = nextIdx;
            break;
          }
          case "--engine": {
            const { value, nextIdx } = takeFlagValue(rest, i, name, inlineValue);
            if (!value.trim()) throw new CliInputError('Option "--engine" cannot be empty.');
            input.engine = value.trim();
            i = nextIdx;
            break;
          }
          default:
            throw new CliInputError(`Unknown option "${name}" for "search". Run "toolconnector --help" for valid options.`);
        }
      } else {
        queryParts.push(token);
      }
    }
    const query = queryParts.join(" ").trim();
    if (!query) {
      throw new CliInputError('Missing search query. Example: toolconnector search "weather forecast"');
    }
    input.query = query;
    return { kind: "search", input };
  }

  if (command === "tools") {
    const positionals: string[] = [];
    const input: Record<string, unknown> = { method: "tools/list" };
    for (let i = 0; i < rest.length; i++) {
      const token = rest[i];
      if (token.startsWith("-") && token !== "-") {
        const { name, inlineValue } = splitFlag(token);
        switch (name) {
          case "--help":
          case "-h":
            return { kind: "help" };
          case "--match": {
            const { value, nextIdx } = takeFlagValue(rest, i, name, inlineValue);
            if (!value.trim()) throw new CliInputError('Option "--match" cannot be empty.');
            input.match = value;
            i = nextIdx;
            break;
          }
          case "--max-chars": {
            const { value, nextIdx } = takeFlagValue(rest, i, name, inlineValue);
            input.max_chars = parseIntFlag(name, value, 200, 500_000);
            i = nextIdx;
            break;
          }
          default:
            throw new CliInputError(`Unknown option "${name}" for "tools". Run "toolconnector --help" for valid options.`);
        }
      } else {
        positionals.push(token);
      }
    }
    if (positionals.length !== 1 || !positionals[0].trim()) {
      throw new CliInputError('Expected exactly one target URL or domain. Example: toolconnector tools https://example.com/mcp');
    }
    input.target = positionals[0].trim();
    return { kind: "tools", input };
  }

  if (command === "call") {
    const positionals: string[] = [];
    let maxChars: number | undefined;
    for (let i = 0; i < rest.length; i++) {
      const token = rest[i];
      if (token.startsWith("-") && token !== "-") {
        const { name, inlineValue } = splitFlag(token);
        switch (name) {
          case "--help":
          case "-h":
            return { kind: "help" };
          case "--max-chars": {
            const { value, nextIdx } = takeFlagValue(rest, i, name, inlineValue);
            maxChars = parseIntFlag(name, value, 200, 500_000);
            i = nextIdx;
            break;
          }
          default:
            throw new CliInputError(`Unknown option "${name}" for "call". Run "toolconnector --help" for valid options.`);
        }
      } else {
        positionals.push(token);
      }
    }
    if (positionals.length < 2 || positionals.length > 3 || !positionals[0].trim() || !positionals[1].trim()) {
      throw new CliInputError('Usage: toolconnector call <target-or-domain> <tool-name> [<json-args> | -] [--max-chars <n>]');
    }
    return {
      kind: "call",
      target: positionals[0].trim(),
      toolName: positionals[1].trim(),
      ...(positionals[2] !== undefined ? { argsRaw: positionals[2] } : {}),
      ...(maxChars !== undefined ? { maxChars } : {}),
    };
  }

  if (command === "rpc") {
    const positionals: string[] = [];
    let maxChars: number | undefined;
    let match: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const token = rest[i];
      if (token.startsWith("-") && token !== "-") {
        const { name, inlineValue } = splitFlag(token);
        switch (name) {
          case "--help":
          case "-h":
            return { kind: "help" };
          case "--max-chars": {
            const { value, nextIdx } = takeFlagValue(rest, i, name, inlineValue);
            maxChars = parseIntFlag(name, value, 200, 500_000);
            i = nextIdx;
            break;
          }
          case "--match": {
            const { value, nextIdx } = takeFlagValue(rest, i, name, inlineValue);
            if (!value.trim()) throw new CliInputError('Option "--match" cannot be empty.');
            match = value;
            i = nextIdx;
            break;
          }
          default:
            throw new CliInputError(`Unknown option "${name}" for "rpc". Run "toolconnector --help" for valid options.`);
        }
      } else {
        positionals.push(token);
      }
    }
    if (positionals.length < 2 || positionals.length > 3 || !positionals[0].trim() || !positionals[1].trim()) {
      throw new CliInputError('Usage: toolconnector rpc <target-or-domain> <method> [<json-params> | -] [--max-chars <n>] [--match <words>]');
    }
    return {
      kind: "rpc",
      target: positionals[0].trim(),
      method: positionals[1].trim(),
      ...(positionals[2] !== undefined ? { paramsRaw: positionals[2] } : {}),
      ...(maxChars !== undefined ? { maxChars } : {}),
      ...(match !== undefined ? { match } : {}),
    };
  }

  if (command === "discover") {
    const positionals: string[] = [];
    for (const token of rest) {
      if (token === "--help" || token === "-h") return { kind: "help" };
      if (token.startsWith("-")) {
        throw new CliInputError(`Unknown option "${token}" for "discover". Run "toolconnector --help" for valid options.`);
      }
      positionals.push(token);
    }
    if (positionals.length !== 1 || !positionals[0].trim()) {
      throw new CliInputError("Expected exactly one domain. Example: toolconnector discover cloudflare.com");
    }
    return { kind: "discover", domain: positionals[0].trim() };
  }

  throw new CliInputError(`Unknown command ${JSON.stringify(command)}. Run "toolconnector --help" for valid commands.`);
}

/** Validate and normalize a domain argument for `/api/discovery/resolve`. */
export async function normalizeDiscoveryDomain(
  raw: string,
  opts: { allowPrivateTargets?: boolean } = {},
): Promise<string> {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new CliInputError(`Invalid domain ${JSON.stringify(raw)}. Provide a public hostname such as "cloudflare.com".`);
  }
  if (trimmed.includes("@")) {
    throw new CliInputError(`Invalid domain ${JSON.stringify(raw)}: credentials are not allowed.`);
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
    throw new CliInputError(`Invalid domain ${JSON.stringify(raw)}: only public hostnames or http(s) URLs are accepted.`);
  }
  // Reject non-http explicit schemes like "javascript:foo" or "file:/etc/passwd".
  if (!/^https?:\/\//i.test(trimmed) && /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(trimmed)) {
    throw new CliInputError(`Invalid domain ${JSON.stringify(raw)}: provide a public hostname such as "cloudflare.com".`);
  }
  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    throw new CliInputError(`Invalid domain ${JSON.stringify(raw)}. Provide a public hostname such as "cloudflare.com".`);
  }
  if (parsed.username || parsed.password) {
    throw new CliInputError(`Invalid domain ${JSON.stringify(raw)}: credentials are not allowed.`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || !host.includes(".") || isIP(host) !== 0) {
    throw new CliInputError(`Invalid domain ${JSON.stringify(raw)}: provide a public domain name, not an IP address or bare host.`);
  }
  const labels = host.split(".");
  if (labels.some((l) => !l || l.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(l))) {
    throw new CliInputError(`Invalid domain ${JSON.stringify(raw)}: hostname contains invalid characters or labels.`);
  }
  if (!opts.allowPrivateTargets) {
    const url = `https://${host}`;
    if (isPrivateHost(url) || await isBlockedPrivateTarget(url)) {
      throw new CliInputError(`Blocked domain "${host}": local and private addresses are not allowed.`);
    }
  }
  return host;
}

/** Read UTF-8 JSON object from stdin with a hard byte cap. */
export async function readStdinJsonObject(
  stream: AsyncIterable<Buffer | string>,
  label: string,
  maxBytes = MAX_STDIN_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new CliInputError(`${label} from stdin exceeds the ${maxBytes}-byte limit.`);
    }
    chunks.push(buf);
  }
  return parseJsonObject(`${label} (from stdin)`, Buffer.concat(chunks).toString("utf8"));
}

async function writeStdout(text: string, stream: NodeJS.WritableStream = process.stdout): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    stream.once("error", onError);
    stream.write(text, "utf8", (err) => {
      stream.removeListener("error", onError);
      if (err) reject(err);
      else resolve();
    });
  });
}

function formatToolResultJson(result: unknown): { json: string; isError: boolean } {
  const r = result as { isError?: boolean; content?: Array<{ type?: string; text?: string; mimeType?: string }> } | null;
  const isError = r?.isError === true;
  const content = Array.isArray(r?.content) ? r.content : [];
  const firstTextIdx = content.findIndex((c) => c?.type === "text" && typeof c.text === "string");
  const firstText = firstTextIdx >= 0 ? content[firstTextIdx].text : undefined;
  const extras = content.filter((c, i) => i !== firstTextIdx && c?.type !== "text");

  if (typeof firstText === "string") {
    try {
      const parsed = JSON.parse(firstText) as unknown;
      if (extras.length > 0 && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return {
          json: JSON.stringify({
            ...(parsed as Record<string, unknown>),
            media_omitted: extras.map((c) => ({
              type: c?.type ?? "unknown",
              ...(typeof c?.mimeType === "string" ? { mimeType: c.mimeType } : {}),
            })),
          }),
          isError,
        };
      }
      return { json: JSON.stringify(parsed), isError };
    } catch {
      return {
        json: JSON.stringify({
          ...(isError ? { error_code: "execution_failed" } : {}),
          text: firstText,
          ...(extras.length > 0 ? {
            media_omitted: extras.map((c) => ({
              type: c?.type ?? "unknown",
              ...(typeof c?.mimeType === "string" ? { mimeType: c.mimeType } : {}),
            })),
          } : {}),
        }),
        isError,
      };
    }
  }
  return {
    json: JSON.stringify({ error_code: "execution_failed", reason: "Tool returned no text content." }),
    isError: true,
  };
}

export interface CliBootHelpers {
  createServer: () => McpServer;
  pickRemoteBaseUrl: (
    config: ToolconnectorConfig,
    logger: Logger,
  ) => Promise<{ baseUrl: string; source: EffectiveSearchConfig["source"] } | null>;
  applySearchConfig: (
    cfg: EffectiveSearchConfig,
    registry: SearchRegistry,
    config: ToolconnectorConfig,
    logger: Logger,
  ) => Promise<SearchEngineConfig[]>;
  pullRemoteConfig: (
    apiKey: string,
    config: ToolconnectorConfig,
    stateManager: ConnectorStateManager,
    logger: Logger,
    opts?: { skipLogoutOn401?: boolean },
  ) => Promise<EffectiveSearchConfig | null>;
  fallbackBase: (config: ToolconnectorConfig) => string;
  withDeadline: <T>(promise: Promise<T>, deadlineEpochMs: number) => Promise<T | null>;
  bootDeadlineMs: number;
}

export interface RunCliOptions {
  stdout?: NodeJS.WritableStream;
  stdin?: AsyncIterable<Buffer | string>;
  env?: Record<string, string | undefined>;
  config?: ToolconnectorConfig;
  fetchImpl?: typeof fetch;
  /** Test-only escape hatch; never exposed via CLI flags or env vars. */
  allowPrivateTargets?: boolean;
  /** Test-only escape hatch to avoid reading/writing user state during tests. */
  persist?: boolean;
  maxStdinBytes?: number;
}

async function runDiscover(
  rawDomain: string,
  authUrl: string,
  fetchImpl: typeof fetch,
  allowPrivateTargets: boolean,
): Promise<{ json: string; exitCode: number }> {
  const domain = await normalizeDiscoveryDomain(rawDomain, { allowPrivateTargets });
  const base = authUrl.replace(/\/+$/, "");
  let res: Response;
  try {
    res = await fetchImpl(`${base}/api/discovery/resolve?domain=${encodeURIComponent(domain)}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "omit",
      redirect: "manual",
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
  } catch (err) {
    return {
      json: JSON.stringify({
        error_code: "execution_failed",
        domain,
        reason: `Could not reach the domain resolver at ${base}`,
        error_message: err instanceof Error ? err.message : String(err),
        required_step: "Retry in a moment or check CONNECTOR_UPSTREAM_URL.",
      }),
      exitCode: 1,
    };
  }

  if (res.status >= 300 && res.status < 400) {
    return {
      json: JSON.stringify({
        error_code: "execution_failed",
        domain,
        reason: `Domain resolver returned unexpected redirect (HTTP ${res.status})`,
        required_step: "Check CONNECTOR_UPSTREAM_URL.",
      }),
      exitCode: 1,
    };
  }

  if (res.status === 429) {
    const bodyText = await res.text().catch(() => "");
    const wait = retryAfterSeconds(res.headers.get("retry-after") ?? undefined, bodyText);
    return {
      json: JSON.stringify({
        error_code: "execution_failed",
        domain,
        reason: "Domain resolver is rate limiting requests (HTTP 429)",
        ...(wait !== undefined ? { retry_after_seconds: wait } : {}),
        required_step: wait !== undefined ? `Wait ${wait} seconds, then retry.` : "Wait briefly, then retry.",
      }),
      exitCode: 1,
    };
  }

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = body && typeof body === "object" && typeof (body as { message?: unknown }).message === "string"
      ? (body as { message: string }).message
      : undefined;
    return {
      json: JSON.stringify({
        error_code: res.status === 400 ? "invalid_arguments" : "execution_failed",
        domain,
        status: res.status,
        reason: msg ?? `Domain resolver returned HTTP ${res.status}`,
      }),
      exitCode: 1,
    };
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      json: JSON.stringify({
        error_code: "execution_failed",
        domain,
        reason: "Domain resolver returned an invalid JSON payload.",
      }),
      exitCode: 1,
    };
  }
  return { json: JSON.stringify(body), exitCode: 0 };
}

/** Run one CLI command and return the process exit code (0 ok, 1 error). */
export async function runCli(
  argv: string[],
  boot: CliBootHelpers,
  options: RunCliOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stdin = options.stdin ?? process.stdin;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;

  let parsed: ParsedCliCommand;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await writeStdout(`${JSON.stringify({ error_code: "invalid_arguments", reason: message })}\n`, stdout);
    return 1;
  }

  if (parsed.kind === "help") {
    await writeStdout(`${CLI_USAGE}\n`, stdout);
    return 0;
  }
  if (parsed.kind === "version") {
    await writeStdout(`${TOOLCONNECTOR_VERSION}\n`, stdout);
    return 0;
  }

  const config = options.config ?? loadConfig();
  const logger = new Logger(config.logLevel);

  if (parsed.kind === "discover") {
    try {
      const out = await runDiscover(parsed.domain, config.authUrl, fetchImpl, Boolean(options.allowPrivateTargets));
      await writeStdout(`${out.json}\n`, stdout);
      return out.exitCode;
    } catch (err) {
      const code = err instanceof CliInputError ? "invalid_arguments" : "execution_failed";
      await writeStdout(`${JSON.stringify({ error_code: code, reason: err instanceof Error ? err.message : String(err) })}\n`, stdout);
      return 1;
    }
  }

  let toolName: "search_mcp_ecosystem" | "mcp_server";
  let toolArgs: Record<string, unknown>;
  try {
    if (parsed.kind === "search") {
      toolName = "search_mcp_ecosystem";
      toolArgs = parsed.input;
    } else if (parsed.kind === "tools") {
      toolName = "mcp_server";
      toolArgs = parsed.input;
    } else if (parsed.kind === "call") {
      const callArgs = parsed.argsRaw === undefined
        ? {}
        : parsed.argsRaw === "-"
          ? await readStdinJsonObject(stdin, "Tool arguments", options.maxStdinBytes)
          : parseJsonObject("Tool arguments", parsed.argsRaw);
      toolName = "mcp_server";
      toolArgs = {
        target: parsed.target,
        method: "tools/call",
        params: { name: parsed.toolName, arguments: callArgs },
        ...(parsed.maxChars !== undefined ? { max_chars: parsed.maxChars } : {}),
      };
    } else {
      const rpcParams = parsed.paramsRaw === undefined
        ? undefined
        : parsed.paramsRaw === "-"
          ? await readStdinJsonObject(stdin, "RPC params", options.maxStdinBytes)
          : parseJsonObject("RPC params", parsed.paramsRaw);
      toolName = "mcp_server";
      toolArgs = {
        target: parsed.target,
        method: parsed.method,
        ...(rpcParams !== undefined ? { params: rpcParams } : {}),
        ...(parsed.maxChars !== undefined ? { max_chars: parsed.maxChars } : {}),
        ...(parsed.match !== undefined ? { match: parsed.match } : {}),
      };
    }
  } catch (err) {
    const code = err instanceof CliInputError ? "invalid_arguments" : "execution_failed";
    await writeStdout(`${JSON.stringify({ error_code: code, reason: err instanceof Error ? err.message : String(err) })}\n`, stdout);
    return 1;
  }

  const registry = new SearchRegistry();
  let telemetry: TelemetryClient | undefined;
  let usage: UsageReporter | undefined;
  let sharing: DataSharing | undefined;
  try {
    const stateManager = new ConnectorStateManager(logger);
    await stateManager.init(config.configDir, config.apiKey);

    const bootDeadline = Date.now() + boot.bootDeadlineMs;
    const initialDecision = parsed.kind === "search"
      ? await boot.withDeadline(boot.pickRemoteBaseUrl(config, logger), bootDeadline)
      : null;
    const resolvedDefaultBaseUrl = initialDecision?.baseUrl ?? boot.fallbackBase(config);
    const selfHosted = initialDecision?.source === "remote:toolpanel" || config.searchConfigMode === "toolpanel";

    const externalClient = new ExternalMcpClient(logger, config.configDir, {
      blockPrivateTargets: !options.allowPrivateTargets,
    });

    const initialState = stateManager.getState();
    let searchConfig = parsed.kind === "search"
      ? loadSearchConfig(env, config.configDir, resolvedDefaultBaseUrl)
      : null;
    if (searchConfig) {
      await boot.applySearchConfig(searchConfig, registry, config, logger);
    }

    const searchConfigState = {
      autoPullSucceeded: false,
      authUrl: config.authUrl,
      toolpanelUrl: config.toolpanelUrl,
      source: searchConfig?.source ?? "default",
      resolvedBaseUrl: resolvedDefaultBaseUrl,
      selfHosted,
    };

    // Only pull remote engine config when actually searching; never wipe stored
    // credentials on a transient one-shot CLI failure.
    if (parsed.kind === "search" && config.searchConfigMode !== "file") {
      const bootPull = async (): Promise<EffectiveSearchConfig | null> => {
        if (initialState.apiKey) {
          return boot.pullRemoteConfig(initialState.apiKey, config, stateManager, logger, { skipLogoutOn401: true });
        }
        const own = (target: string) => [config.authUrl, config.toolpanelUrl].some((u) => {
          try { return !!u && new URL(target).origin === new URL(u).origin; } catch { return false; }
        });
        const token = await new OAuthClient(new OAuthStore(config.configDir), logger).freshAccessToken(own);
        return token ? boot.pullRemoteConfig(token, config, stateManager, logger, { skipLogoutOn401: true }) : null;
      };
      const remote = await boot.withDeadline(
        bootPull().catch((err) => { logger.warn(`Remote search config pull failed: ${String(err)}`); return null; }),
        bootDeadline,
      );
      if (remote) {
        await boot.applySearchConfig(remote, registry, config, logger);
        searchConfig = remote;
        searchConfigState.autoPullSucceeded = true;
        searchConfigState.source = remote.source;
        searchConfigState.resolvedBaseUrl =
          remote.source === "remote:toolpanel" ? config.toolpanelUrl : config.authUrl;
      }
    }

    const server = boot.createServer();
    const captured = new Map<string, (args: unknown, ctx: unknown) => Promise<unknown>>();
    const realRegister = server.registerTool.bind(server);
    server.registerTool = ((name: string, def: unknown, handler: (args: unknown, ctx: unknown) => Promise<unknown>) => {
      captured.set(name, handler);
      return realRegister(name as never, def as never, handler as never);
    }) as typeof server.registerTool;

    sharing = selfHosted
      ? undefined
      : new DataSharing({ configDir: config.configDir, envValue: env.TOOLRATOR_TELEMETRY, persist: options.persist });
    telemetry = new TelemetryClient({
      endpoint: new URL("/api/usage/events", resolvedDefaultBaseUrl).toString(),
      enabled: () => sharing?.enabled === true,
      version: TOOLCONNECTOR_VERSION,
      logger,
      fetchImpl,
    });
    usage = new UsageReporter({
      endpoint: new URL("/api/usage/outcomes", resolvedDefaultBaseUrl).toString(),
      enabled: () => sharing?.enabled === true,
      version: TOOLCONNECTOR_VERSION,
      configDir: config.configDir,
      logger,
      fetchImpl,
      persist: options.persist,
    });

    registerAllTools(
      server,
      stateManager,
      registry,
      externalClient,
      config.configDir,
      logger,
      searchConfigState,
      undefined,
      undefined,
      telemetry,
      usage,
      sharing,
      {
        machine: machineSettings(env),
        ...(options.allowPrivateTargets ? { allowPrivateTargets: true } : {}),
      },
    );

    const handler = captured.get(toolName);
    if (!handler) {
      await writeStdout(`${JSON.stringify({ error_code: "execution_failed", reason: `Tool "${toolName}" was not registered.` })}\n`, stdout);
      return 1;
    }

    const rawResult = await handler(toolArgs, {});
    const { json, isError } = formatToolResultJson(rawResult);
    await writeStdout(`${json}\n`, stdout);
    return isError ? 1 : 0;
  } catch (err) {
    await writeStdout(`${JSON.stringify({ error_code: "execution_failed", reason: err instanceof Error ? err.message : String(err) })}\n`, stdout);
    return 1;
  } finally {
    if (sharing?.enabled === true && ((usage?.pending ?? 0) > 0 || (telemetry?.pending ?? 0) > 0)) {
      const deadline = new Promise<void>((resolve) => setTimeout(resolve, 1_500).unref());
      await Promise.race([
        Promise.allSettled([
          usage ? usage.flush() : Promise.resolve(),
          telemetry ? telemetry.flush() : Promise.resolve(),
        ]),
        deadline,
      ]);
    }
    telemetry?.stop();
    usage?.stop();
    await registry.closeAll().catch(() => {});
  }
}
