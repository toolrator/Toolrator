// ---------------------------------------------------------------------------
// toolhub — MCP 2026-07-28 stateless probe (+ legacy 2025-11-25 fallback)
// ---------------------------------------------------------------------------
// Sends Streamable HTTP JSON-RPC requests with MCP 2026-07-28 headers
// (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`) and handles both JSON
// and request-scoped SSE responses safely.
// ---------------------------------------------------------------------------

import { publicFetch, type PublicFetchOptions } from "./public-fetch.js";

export const MCP_PROTOCOL_VERSION = "2026-07-28";

export interface McpRpcResult {
  success: boolean;
  data?: Record<string, unknown> | null;
  error?: string;
  status?: number;
  sessionId?: string | null;
}

export interface McpRequestOptions {
  timeoutMs?: number;
  allowLoopback?: boolean;
  fetcher?: (url: string, init?: PublicFetchOptions) => Promise<Response>;
  sessionId?: string | null;
}

function parseSseForMessage(buffer: string, expectedId: string | number): McpRpcResult {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const events = normalized.split("\n\n");
  for (const event of events) {
    const dataLines = event
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const raw = dataLines.join("\n").trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.jsonrpc === "2.0" && parsed.id === expectedId && ("result" in parsed || "error" in parsed)) {
        return { success: true, data: parsed };
      }
    } catch {
      /* ignore non-JSON SSE events */
    }
  }
  return { success: false };
}

export async function executeMcpRequest(
  baseUrl: string,
  rpcMessage: { jsonrpc: "2.0"; id: string | number; method: string; params?: Record<string, unknown> },
  opts: McpRequestOptions = {},
): Promise<McpRpcResult> {
  const timeoutMs = opts.timeoutMs ?? 6_000;
  const fetcher = opts.fetcher ?? publicFetch;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "User-Agent": "Toolhub-Crawler/1.0 (+https://toolrator.org)",
  };

  const meta = rpcMessage.params?._meta as Record<string, unknown> | undefined;
  const version = meta?.["io.modelcontextprotocol/protocolVersion"];
  if (typeof version === "string" && version.length > 0) {
    headers["MCP-Protocol-Version"] = version;
    headers["Mcp-Method"] = rpcMessage.method;
    const target = rpcMessage.params?.name ?? rpcMessage.params?.uri;
    if (typeof target === "string" && /^[\x20-\x7e]{1,256}$/.test(target)) {
      headers["Mcp-Name"] = target;
    }
  }

  if (opts.sessionId) {
    headers["Mcp-Session-Id"] = opts.sessionId;
  }

  const controller = new AbortController();
  let bodyDone = false;
  const safeAbort = () => {
    try {
      if (!bodyDone) controller.abort();
    } catch {
      /* teardown must never throw */
    }
  };
  const timeout = setTimeout(() => safeAbort(), timeoutMs);

  try {
    const postRes = await fetcher(baseUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(rpcMessage),
      signal: controller.signal,
      allowLoopback: opts.allowLoopback,
      timeoutMs,
      maxRedirects: 3,
    });

    const sessionId = postRes.headers.get("mcp-session-id");

    if (!postRes.ok) {
      const rawErr = await postRes.text().catch(() => "");
      let data: Record<string, unknown> | null = null;
      if (rawErr) {
        try {
          data = JSON.parse(rawErr) as Record<string, unknown>;
        } catch {
          const sse = parseSseForMessage(rawErr, rpcMessage.id);
          if (sse.data) data = sse.data;
          else {
            const firstData = rawErr
              .replace(/\r\n/g, "\n")
              .split("\n")
              .find((l) => l.startsWith("data:"));
            if (firstData) {
              try {
                data = JSON.parse(firstData.slice(5).trim()) as Record<string, unknown>;
              } catch {
                /* ignore unparseable SSE error line */
              }
            }
          }
        }
      }
      bodyDone = true;
      const challenge = postRes.headers.get("www-authenticate");
      return {
        success: false,
        data,
        status: postRes.status,
        sessionId,
        error: `HTTP ${postRes.status}${challenge ? ` — ${challenge.slice(0, 200)}` : ""}`,
      };
    }

    const contentType = postRes.headers.get("content-type") || "";
    if (contentType.includes("text/event-stream")) {
      const reader = postRes.body?.getReader();
      if (!reader) return { success: false, sessionId, error: "No SSE response body" };
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (true) {
          const { value, done } = await reader.read();
          buffer += decoder.decode(value, { stream: !done });
          const parsed = parseSseForMessage(buffer, rpcMessage.id);
          if (parsed.success) return { ...parsed, sessionId };
          if (done) return { success: false, sessionId, error: "Stream ended without response" };
        }
      } finally {
        await reader.cancel().catch(() => {});
        bodyDone = true;
      }
    }

    let resJson: Record<string, unknown>;
    try {
      resJson = (await postRes.json()) as Record<string, unknown>;
    } catch (err) {
      bodyDone = true;
      return {
        success: false,
        status: postRes.status,
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    bodyDone = true;
    if (
      resJson.jsonrpc !== "2.0" ||
      resJson.id !== rpcMessage.id ||
      (!("result" in resJson) && !("error" in resJson))
    ) {
      return { success: false, sessionId, error: "Endpoint did not return a matching JSON-RPC response." };
    }
    return { success: true, data: resJson, sessionId };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timeout);
    safeAbort();
  }
}

export const CRAWLER_META = {
  "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "toolhub-crawler", version: "1.0.0" },
};

/**
 * Legacy MCP 2025-11-25 fallback for stateful servers that reject stateless
 * requests with a missing-session or initialize-required error. Returns the
 * server's `Mcp-Session-Id` header if one was issued, or null otherwise.
 */
export async function initializeLegacySession(
  baseUrl: string,
  opts: McpRequestOptions = {},
): Promise<string | null> {
  const res = await executeMcpRequest(
    baseUrl,
    {
      jsonrpc: "2.0",
      id: `check-init-${Date.now()}`,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "toolhub-crawler", version: "1.0.0" },
      },
    },
    opts,
  );
  if (!res.success || !res.sessionId) return null;
  return res.sessionId;
}
