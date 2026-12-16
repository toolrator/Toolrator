import { Hono } from "hono";
import { config } from "../config.js";
import { probeMcpServer } from "../lib/mcp-probe.js";

export const search = new Hono();

// Canonical search schema returned to toolconnector's schema-cache.
// Used by the implicit-default engine as its schemaUrl target and displayed in
// /panel/toolconnector's Reference panel.
export const CANONICAL_SCHEMA = {
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Search query (supports typos and prefixes; multi-word triggers hybrid semantic search).",
      },
      limit: { type: "number", description: "Max results (default 10–20, server cap 100)." },
      offset: { type: "number", description: "Pagination offset." },
      exclude_paid: { type: "boolean", description: "Drop servers/tools whose publisher states a per-call cost." },
      no_login: { type: "boolean", description: "Keep only servers with auth_status 'open'." },
      exclude_unhealthy: { type: "boolean", description: "Drop servers whose last health check failed." },
      cost: {
        type: "array",
        items: { type: "string", enum: ["free", "partly_paid", "paid", "unknown"] },
        description: "Filter tools by publisher-stated cost.",
      },
      login: {
        type: "array",
        items: { type: "string", enum: ["none", "oauth", "api_key", "required", "unknown"] },
        description: "Filter tools by required login kind.",
      },
      auth: {
        type: "array",
        items: { type: "string", enum: ["open", "partial", "required", "unknown"] },
        description: "Filter servers by auth_status.",
      },
    },
    required: ["query"],
  },
  outputDescription:
    "JSON object with `hits` (matching servers), `toolHits` (matched tools inside those servers), `facets` (distribution counts for tags/provider), `total`, `offset`, `limit`, `processingTimeMs`, and optional `intent` / `diagnostics`.",
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "3600",
};

function corsOptions(c: import("hono").Context) {
  return c.body(null, 204, CORS_HEADERS);
}

// GET /api/search/schema  — consumed by toolconnector for every engine whose schemaUrl is set.
search.get("/api/search/schema", (c) => {
  return c.json(CANONICAL_SCHEMA, 200, {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=3600",
  });
});

search.options("/api/search/schema", corsOptions);
search.options("/api/search", corsOptions);
search.options("/api/facets", corsOptions);
search.options("/api/mcp/*", corsOptions);
search.options("/api/explain/*", corsOptions);
search.options("/api/search/admin", corsOptions);
search.options("/api/search/admin/reindex", corsOptions);
search.options("/api/search/admin/probe", corsOptions);

// ── Unified upstream-error envelope ───────────────────────────────────────

interface UpstreamErrorBody {
  error: "upstream_unreachable" | "upstream_error" | "invalid_input";
  status: number;
  upstreamStatus: number | null;
  message: string;
  upstreamMessage: string | null;
  upstreamUrl: string;
}

function sanitizeUpstreamUrl(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.delete("token");
    return `${u.origin}${u.pathname}${u.search ? u.search : ""}`;
  } catch {
    return url;
  }
}

function errorResponse(
  body: UpstreamErrorBody,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function unreachableResponse(upstreamUrl: string, err: unknown): Response {
  return errorResponse({
    error: "upstream_unreachable",
    status: 503,
    upstreamStatus: null,
    message: (err as Error)?.message ?? "search engine not reachable",
    upstreamMessage: null,
    upstreamUrl: sanitizeUpstreamUrl(upstreamUrl),
  }, 503);
}

async function forwardUpstreamResponse(res: Response, upstreamUrl: string): Promise<Response> {
  const text = await res.text();
  const contentType = res.headers.get("Content-Type") ?? "application/json";
  if (res.status >= 200 && res.status < 300) {
    return new Response(text, {
      status: res.status,
      headers: {
        "Content-Type": contentType,
        "Server-Timing": res.headers.get("Server-Timing") ?? "",
        "Cache-Control": "no-store",
        ...CORS_HEADERS,
      },
    });
  }
  let upstreamMessage: string | null = null;
  try {
    const parsed = text ? JSON.parse(text) : null;
    if (parsed && typeof parsed === "object") {
      const p = parsed as Record<string, unknown>;
      if (typeof p.message === "string") upstreamMessage = p.message;
      else if (typeof p.error === "string") upstreamMessage = p.error;
    }
  } catch {
    if (text && text.length < 500) upstreamMessage = text.trim();
  }
  return errorResponse({
    error: "upstream_error",
    status: res.status,
    upstreamStatus: res.status,
    message: `Search engine responded with HTTP ${res.status}.`,
    upstreamMessage,
    upstreamUrl: sanitizeUpstreamUrl(upstreamUrl),
  }, res.status);
}

async function proxyUpstream(upstreamUrl: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${config.searchAdminToken}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  try {
    const res = await fetch(upstreamUrl, { ...init, headers });
    return await forwardUpstreamResponse(res, upstreamUrl);
  } catch (err) {
    return unreachableResponse(upstreamUrl, err);
  }
}

function buildUpstreamUrl(path: string, query: URLSearchParams): string {
  const u = new URL(`${config.searchEngineBaseUrl}${path}`);
  for (const [k, v] of query.entries()) u.searchParams.append(k, v);
  return u.toString();
}

// GET /api/search — used by toolconnector's implicit default engine.
search.get("/api/search", async (c) => {
  const q = new URLSearchParams();
  // Every parameter toolhub's GET /search reads, filters included.
  const allowed = [
    "q", "limit", "offset", "tags", "provider", "maxTools", "view",
    "exclude_paid", "no_login", "exclude_unhealthy", "cost", "login", "auth",
  ];
  for (const k of allowed) {
    const v = c.req.query(k);
    if (v) q.append(k, v);
  }
  return proxyUpstream(buildUpstreamUrl("/search", q), { method: "GET" });
});

// POST /api/search — used by /panel/search UI
search.post("/api/search", async (c) => {
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return proxyUpstream(`${config.searchEngineBaseUrl}/search`, {
    method: "POST",
    body: JSON.stringify(body),
  });
});

// GET /api/facets — proxy used by /panel/search UI
search.get("/api/facets", async (c) => {
  return proxyUpstream(`${config.searchEngineBaseUrl}/facets`, { method: "GET" });
});

// GET /api/mcp/* — inspect a single server document in Toolhub (supports slash names)
search.get("/api/mcp/*", async (c) => {
  const rawName = c.req.path.slice("/api/mcp/".length);
  if (!rawName) {
    return c.json({ error: "invalid_input", message: "Server name is required." }, 400, CORS_HEADERS);
  }
  return proxyUpstream(`${config.searchEngineBaseUrl}/mcp/${rawName}`, { method: "GET" });
});

// GET /api/explain/* — inspect Toolhub's findings/explanation for a single server
search.get("/api/explain/*", async (c) => {
  const rawName = c.req.path.slice("/api/explain/".length);
  if (!rawName) {
    return c.json({ error: "invalid_input", message: "Server name is required." }, 400, CORS_HEADERS);
  }
  return proxyUpstream(`${config.searchEngineBaseUrl}/explain/${rawName}`, { method: "GET" });
});

// GET /api/search/health — single-shot health check for Toolhub
search.get("/api/search/health", async (c) => {
  const url = `${config.searchEngineBaseUrl}/health`;
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${config.searchAdminToken}` },
      signal: AbortSignal.timeout(2_000),
    });
    const text = await res.text();
    let data: { status?: string; backend?: string; documentCount?: number } | null = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (res.status === 200 && data && data.status === "ok") {
      return c.json(
        {
          ok: true,
          status: data.status,
          backend: data.backend ?? null,
          documentCount: typeof data.documentCount === "number" ? data.documentCount : null,
          baseUrl: config.searchEngineBaseUrl,
          upstreamStatus: 200,
        },
        200,
        { "Cache-Control": "no-store", ...CORS_HEADERS },
      );
    }
    return errorResponse(
      {
        error: "upstream_error",
        status: res.status,
        upstreamStatus: res.status,
        message: `Search engine /health returned HTTP ${res.status}.`,
        upstreamMessage: data && typeof data.status === "string" ? data.status : null,
        upstreamUrl: sanitizeUpstreamUrl(url),
      },
      res.status,
    );
  } catch (err) {
    return unreachableResponse(url, err);
  }
});

// ----- Admin proxies used by /panel/search/admin UI -----

// GET /api/search/admin — dump all docs from Toolhub
search.get("/api/search/admin", async (c) => {
  return proxyUpstream(`${config.searchEngineBaseUrl}/admin/dump`, { method: "GET" });
});

// POST /api/search/admin — index one or more documents ({ documents: [...] })
search.post("/api/search/admin", async (c) => {
  const raw = await c.req.text();
  return proxyUpstream(`${config.searchEngineBaseUrl}/admin/index`, {
    method: "POST",
    body: raw,
  });
});

// DELETE /api/search/admin?name=<mcp_name> — delete one doc
search.delete("/api/search/admin", async (c) => {
  const name = c.req.query("name");
  if (!name) {
    return c.json({ error: "invalid_input", message: "?name= is required" }, 400, CORS_HEADERS);
  }
  const url = `${config.searchEngineBaseUrl}/admin/index/${encodeURIComponent(name)}`;
  return proxyUpstream(url, { method: "DELETE" });
});

// POST /api/search/admin/reindex — full reindex ({ documents: [...] })
search.post("/api/search/admin/reindex", async (c) => {
  const raw = await c.req.text();
  return proxyUpstream(`${config.searchEngineBaseUrl}/admin/reindex`, {
    method: "POST",
    body: raw,
  });
});

// POST /api/search/admin/probe — probe a live MCP server (2026-07-28 + 2025-11-25 fallback)
search.post("/api/search/admin/probe", async (c) => {
  let body: { url?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_input", message: "Expected JSON body with `url`." }, 400, CORS_HEADERS);
  }
  if (!body?.url || typeof body.url !== "string") {
    return c.json({ error: "invalid_input", message: "`url` is required." }, 400, CORS_HEADERS);
  }
  const result = await probeMcpServer(body.url);
  return c.json(result, 200, { "Cache-Control": "no-store", ...CORS_HEADERS });
});
