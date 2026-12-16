/**
 * MCP 2026-07-28 (stateless) + 2025-11-25 (legacy fallback) HTTP server probe.
 *
 * Used by:
 *   - Toolhub Admin ("Probe MCP URL") to auto-populate server metadata & tools
 *   - Toolconnector Engine Editor ("Test connection") to verify HTTP / MCP search engines
 *
 * Never forwards Toolhub's SEARCH_ADMIN_TOKEN. Enforces http(s) scheme, short
 * timeout, and response size cap.
 */

export const MCP_PROTOCOL_VERSION = "2026-07-28";
const LEGACY_PROTOCOL_VERSION = "2025-11-25";
const MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;

export interface ProbedTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpProbeResult {
  ok: boolean;
  reachable: boolean;
  httpStatus: number | null;
  latencyMs: number;
  protocolVersion: string | null;
  transportMode: "stateless-2026-07-28" | "legacy-2025-11-25" | null;
  serverInfo: { name?: string; title?: string; version?: string } | null;
  tools: ProbedTool[];
  authStatus: "open" | "required" | "unknown";
  authMethods: string | null;
  error: string | null;
}

export interface EngineTestResult {
  ok: boolean;
  reachable: boolean;
  httpStatus: number | null;
  latencyMs: number;
  summary: string;
  detail?: string;
}

export function validateHttpUrl(raw: string): URL | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u;
  } catch {
    return null;
  }
}

async function readCappedText(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

/**
 * Parse a JSON-RPC response from either application/json or text/event-stream (Streamable HTTP).
 */
function parseJsonRpcBody(text: string, contentType: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (contentType.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    let lastObj: Record<string, unknown> | null = null;
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parsed = JSON.parse(payload);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          if ("result" in rec || "error" in rec) return rec;
          lastObj = rec;
        }
      } catch { /* ignore partial SSE lines */ }
    }
    return lastObj;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const first = parsed.find((x) => x && typeof x === "object" && ("result" in x || "error" in x));
      return (first as Record<string, unknown>) ?? null;
    }
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function detectAuthMethods(wwwAuth: string | null): string | null {
  if (!wwwAuth) return null;
  const lower = wwwAuth.toLowerCase();
  const methods: string[] = [];
  if (lower.includes("resource_metadata") || lower.includes("oauth")) methods.push("oauth2.1");
  if (lower.includes("bearer")) methods.push("bearer");
  if (lower.includes("basic")) methods.push("basic");
  return methods.length > 0 ? [...new Set(methods)].join(",") : null;
}

function extractTools(result: unknown): ProbedTool[] {
  if (!result || typeof result !== "object") return [];
  const rawTools = (result as Record<string, unknown>).tools;
  if (!Array.isArray(rawTools)) return [];
  const out: ProbedTool[] = [];
  for (const item of rawTools.slice(0, 200)) {
    if (!item || typeof item !== "object") continue;
    const t = item as Record<string, unknown>;
    if (typeof t.name !== "string" || !t.name.trim()) continue;
    const entry: ProbedTool = { name: t.name.trim() };
    if (typeof t.description === "string" && t.description.trim()) entry.description = t.description.trim();
    if (t.inputSchema && typeof t.inputSchema === "object" && !Array.isArray(t.inputSchema)) {
      entry.inputSchema = t.inputSchema as Record<string, unknown>;
    }
    if (t.annotations && typeof t.annotations === "object" && !Array.isArray(t.annotations)) {
      entry.annotations = t.annotations as Record<string, unknown>;
    }
    out.push(entry);
  }
  return out;
}

function extractServerInfo(result: unknown): { name?: string; title?: string; version?: string } | null {
  if (!result || typeof result !== "object") return null;
  const rec = result as Record<string, unknown>;
  // MCP 2026-07-28 final spec: server identity rides in _meta["io.modelcontextprotocol/serverInfo"]
  const meta = rec._meta && typeof rec._meta === "object" ? (rec._meta as Record<string, unknown>) : null;
  const metaInfo = meta?.["io.modelcontextprotocol/serverInfo"];
  const candidate =
    (metaInfo && typeof metaInfo === "object" ? metaInfo : null) ??
    (rec.serverInfo && typeof rec.serverInfo === "object" ? rec.serverInfo : null);
  if (!candidate) return null;
  const info = candidate as Record<string, unknown>;
  const out: { name?: string; title?: string; version?: string } = {};
  if (typeof info.name === "string" && info.name.trim()) out.name = info.name.trim();
  if (typeof info.title === "string" && info.title.trim()) out.title = info.title.trim();
  if (typeof info.version === "string" && info.version.trim()) out.version = info.version.trim();
  return Object.keys(out).length > 0 ? out : null;
}

async function postRpc(
  url: string,
  payload: Record<string, unknown>,
  extraHeaders: Record<string, string>,
  timeoutMs: number,
): Promise<{ res: Response; rpc: Record<string, unknown> | null }> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await readCappedText(res);
  const rpc = parseJsonRpcBody(text, res.headers.get("Content-Type") ?? "");
  return { res, rpc };
}

/**
 * Probe an HTTP MCP server using MCP 2026-07-28 stateless discovery first,
 * falling back to 2025-11-25 initialize if the server speaks the legacy protocol.
 */
export async function probeMcpServer(
  rawUrl: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<McpProbeResult> {
  const parsedUrl = validateHttpUrl(rawUrl);
  if (!parsedUrl) {
    return {
      ok: false,
      reachable: false,
      httpStatus: null,
      latencyMs: 0,
      protocolVersion: null,
      transportMode: null,
      serverInfo: null,
      tools: [],
      authStatus: "unknown",
      authMethods: null,
      error: "URL must start with http:// or https://",
    };
  }

  const url = parsedUrl.toString();
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, 500), 15_000);
  const customHeaders = opts.headers ?? {};
  const t0 = performance.now();

  try {
    // 1. Try MCP 2026-07-28 stateless `server/discover`
    const discover = await postRpc(
      url,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "server/discover",
        params: {
          _meta: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            clientCapabilities: {},
          },
        },
      },
      {
        ...customHeaders,
        "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
        "Mcp-Method": "server/discover",
      },
      timeoutMs,
    );

    if (discover.res.status === 401 || discover.res.status === 403) {
      return {
        ok: false,
        reachable: true,
        httpStatus: discover.res.status,
        latencyMs: Math.round(performance.now() - t0),
        protocolVersion: null,
        transportMode: null,
        serverInfo: null,
        tools: [],
        authStatus: "required",
        authMethods: detectAuthMethods(discover.res.headers.get("WWW-Authenticate")) ?? "bearer",
        error: `Server requires authentication (HTTP ${discover.res.status}).`,
      };
    }

    const discoverResult = discover.rpc?.result;
    const discoverError = discover.rpc?.error as { code?: number; message?: string } | undefined;

    if (discover.res.ok && discoverResult && !discoverError) {
      let serverInfo = extractServerInfo(discoverResult);
      // Follow with stateless tools/list
      let tools: ProbedTool[] = [];
      try {
        const list = await postRpc(
          url,
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/list",
            params: {
              _meta: {
                protocolVersion: MCP_PROTOCOL_VERSION,
                clientCapabilities: {},
              },
            },
          },
          {
            ...customHeaders,
            "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
            "Mcp-Method": "tools/list",
          },
          timeoutMs,
        );
        if (list.res.ok && list.rpc?.result) {
          tools = extractTools(list.rpc.result);
          serverInfo = serverInfo ?? extractServerInfo(list.rpc.result);
        }
      } catch {
        // tools/list optional if server only exposes discover
      }

      return {
        ok: true,
        reachable: true,
        httpStatus: discover.res.status,
        latencyMs: Math.round(performance.now() - t0),
        protocolVersion: MCP_PROTOCOL_VERSION,
        transportMode: "stateless-2026-07-28",
        serverInfo,
        tools,
        authStatus: "open",
        authMethods: null,
        error: null,
      };
    }

    // 2. Fallback: legacy MCP 2025-11-25 initialize handshake
    const init = await postRpc(
      url,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: LEGACY_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "toolpanel-probe", version: "0.3.1" },
        },
      },
      {
        ...customHeaders,
        "MCP-Protocol-Version": LEGACY_PROTOCOL_VERSION,
      },
      timeoutMs,
    );

    if (init.res.status === 401 || init.res.status === 403) {
      return {
        ok: false,
        reachable: true,
        httpStatus: init.res.status,
        latencyMs: Math.round(performance.now() - t0),
        protocolVersion: null,
        transportMode: null,
        serverInfo: null,
        tools: [],
        authStatus: "required",
        authMethods: detectAuthMethods(init.res.headers.get("WWW-Authenticate")) ?? "bearer",
        error: `Server requires authentication (HTTP ${init.res.status}).`,
      };
    }

    const initResult = init.rpc?.result as Record<string, unknown> | undefined;
    if (init.res.ok && initResult && !init.rpc?.error) {
      const negotiated = typeof initResult.protocolVersion === "string"
        ? initResult.protocolVersion
        : LEGACY_PROTOCOL_VERSION;
      const serverInfo = extractServerInfo(initResult);
      const sessionId = init.res.headers.get("Mcp-Session-Id");
      const sessionHeaders: Record<string, string> = {
        ...customHeaders,
        "MCP-Protocol-Version": negotiated,
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      };

      let tools: ProbedTool[] = [];
      try {
        const list = await postRpc(
          url,
          { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
          sessionHeaders,
          timeoutMs,
        );
        if (list.res.ok && list.rpc?.result) {
          tools = extractTools(list.rpc.result);
        }
      } catch {
        // ignore secondary tools/list errors
      }

      return {
        ok: true,
        reachable: true,
        httpStatus: init.res.status,
        latencyMs: Math.round(performance.now() - t0),
        protocolVersion: negotiated,
        transportMode: "legacy-2025-11-25",
        serverInfo,
        tools,
        authStatus: "open",
        authMethods: null,
        error: null,
      };
    }

    const errMsg =
      (discoverError?.message && `MCP error ${discoverError.code ?? ""}: ${discoverError.message}`) ||
      ((init.rpc?.error as { message?: string } | undefined)?.message) ||
      `Endpoint returned HTTP ${discover.res.status} and did not answer MCP server/discover or initialize.`;

    return {
      ok: false,
      reachable: true,
      httpStatus: discover.res.status,
      latencyMs: Math.round(performance.now() - t0),
      protocolVersion: null,
      transportMode: null,
      serverInfo: null,
      tools: [],
      authStatus: "unknown",
      authMethods: null,
      error: errMsg,
    };
  } catch (err) {
    return {
      ok: false,
      reachable: false,
      httpStatus: null,
      latencyMs: Math.round(performance.now() - t0),
      protocolVersion: null,
      transportMode: null,
      serverInfo: null,
      tools: [],
      authStatus: "unknown",
      authMethods: null,
      error: (err as Error)?.message ?? "Network error reaching MCP server.",
    };
  }
}

/**
 * Test a configured search engine from Toolpanel's Toolconnector editor.
 */
export async function testSearchEngine(engine: {
  id?: string;
  transport: string;
  endpoint: string;
  timeoutMs?: number;
  auth?: { type?: string; tokenEnv?: string; headerName?: string };
}): Promise<EngineTestResult> {
  if (engine.transport === "mcp-stdio") {
    return {
      ok: true,
      reachable: true,
      httpStatus: null,
      latencyMs: 0,
      summary: "Local stdio command",
      detail: `Command "${engine.endpoint}" runs inside toolconnector on the agent machine and is not spawned by Toolpanel.`,
    };
  }

  const parsed = validateHttpUrl(engine.endpoint);
  if (!parsed) {
    return {
      ok: false,
      reachable: false,
      httpStatus: null,
      latencyMs: 0,
      summary: "Invalid URL",
      detail: "Endpoint must be a valid http:// or https:// URL.",
    };
  }

  const timeoutMs = Math.min(Math.max(engine.timeoutMs ?? DEFAULT_TIMEOUT_MS, 500), 15_000);
  const headers: Record<string, string> = {};
  if (engine.auth?.type && engine.auth.tokenEnv) {
    const token = process.env[engine.auth.tokenEnv];
    if (token) {
      if (engine.auth.type === "bearer") headers["Authorization"] = `Bearer ${token}`;
      else if (engine.auth.type === "basic") headers["Authorization"] = `Basic ${Buffer.from(token).toString("base64")}`;
      else if (engine.auth.type === "header" && engine.auth.headerName) headers[engine.auth.headerName] = token;
    }
  }

  if (engine.transport === "mcp-http" || engine.transport === "mcp-sse") {
    const probe = await probeMcpServer(engine.endpoint, { headers, timeoutMs });
    if (probe.ok) {
      const hasSearch = probe.tools.some((t) => t.name === "search");
      return {
        ok: true,
        reachable: true,
        httpStatus: probe.httpStatus,
        latencyMs: probe.latencyMs,
        summary: `MCP ${probe.protocolVersion ?? "ok"} · ${probe.tools.length} tool${probe.tools.length === 1 ? "" : "s"}${hasSearch ? " (has search)" : ""}`,
        detail: hasSearch
          ? `Connected via ${probe.transportMode} in ${probe.latencyMs}ms.`
          : `Connected via ${probe.transportMode}, but no tool named "search" was listed.`,
      };
    }
    return {
      ok: false,
      reachable: probe.reachable,
      httpStatus: probe.httpStatus,
      latencyMs: probe.latencyMs,
      summary: probe.authStatus === "required" ? `Auth required (HTTP ${probe.httpStatus})` : "MCP probe failed",
      detail: probe.error ?? undefined,
    };
  }

  // HTTP search engine: default engine uses GET /api/search?q=test&limit=1, custom uses POST endpoint
  const t0 = performance.now();
  try {
    const isDefault = engine.id?.endsWith("-default") || engine.id === "toolhub-default";
    const targetUrl = isDefault
      ? `${engine.endpoint.replace(/\/+$/, "").replace(/\/api\/search$/, "")}/api/search?q=test&limit=1`
      : engine.endpoint;

    const res = await fetch(targetUrl, {
      method: isDefault ? "GET" : "POST",
      headers: {
        Accept: "application/json",
        ...(isDefault ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: isDefault ? undefined : JSON.stringify({ query: "test", limit: 1 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await readCappedText(res, 64 * 1024);
    const latencyMs = Math.round(performance.now() - t0);
    if (res.ok) {
      let hitInfo = "";
      try {
        const json = JSON.parse(text) as { hits?: unknown[]; total?: number };
        if (Array.isArray(json.hits)) {
          hitInfo = ` · ${typeof json.total === "number" ? json.total : json.hits.length} hit${json.total === 1 ? "" : "s"}`;
        }
      } catch { /* non-json ok */ }
      return {
        ok: true,
        reachable: true,
        httpStatus: res.status,
        latencyMs,
        summary: `HTTP ${res.status} · ${latencyMs}ms${hitInfo}`,
        detail: `${isDefault ? "GET" : "POST"} ${targetUrl}`,
      };
    }
    return {
      ok: false,
      reachable: true,
      httpStatus: res.status,
      latencyMs,
      summary: `HTTP ${res.status} · ${latencyMs}ms`,
      detail: text.slice(0, 240) || `Engine responded with HTTP ${res.status}.`,
    };
  } catch (err) {
    return {
      ok: false,
      reachable: false,
      httpStatus: null,
      latencyMs: Math.round(performance.now() - t0),
      summary: "Unreachable",
      detail: (err as Error)?.message ?? "Could not reach endpoint.",
    };
  }
}
