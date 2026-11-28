// ---------------------------------------------------------------------------
// Agent-facing output shaping
// ---------------------------------------------------------------------------
// Everything a tool returns lands in the model's context window. These helpers
// keep responses small and call-ready: what to call next, with which target,
// and why a call failed in terms the agent can act on.
// ---------------------------------------------------------------------------

const MAX_DESCRIPTION_CHARS = 300;
const MAX_TOOL_DESCRIPTION_CHARS = 200;
const RELEVANT_TOOLS_PER_SERVER = 3;
const MAX_OTHER_TOOLS = 5;

function clip(text: unknown, max: number): string {
  const s = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

interface RawTool {
  name?: unknown;
  description?: unknown;
  compact_schema?: unknown;
  compactSchema?: unknown;
  inputSchema?: unknown;
}

interface RawHit {
  mcp_name?: unknown;
  display_name?: unknown;
  description?: unknown;
  base_url?: unknown;
  auth_status?: unknown;
  health_status?: unknown;
  verified?: unknown;
  capabilities?: { tools?: RawTool[] };
}

interface RawToolHit extends RawTool {
  server_mcp_name?: unknown;
  server_display_name?: unknown;
  server_base_url?: unknown;
}

/** True when a search response has the Toolrator/toolhub shape we can compact. */
export function isToolhubSearchResult(raw: unknown): raw is { hits: RawHit[]; toolHits?: RawToolHit[]; total?: unknown } {
  const hits = (raw as { hits?: unknown } | null)?.hits;
  return Array.isArray(hits) && hits.every((h) => h && typeof (h as RawHit).mcp_name === "string");
}

function toolInput(tool: RawTool): string | undefined {
  const compact = tool.compact_schema ?? tool.compactSchema;
  if (typeof compact === "string" && compact.trim()) return clip(compact.replace(/^input:\s*/, ""), 400);
  if (tool.inputSchema) return describeInputSchema(tool.inputSchema);
  return undefined;
}

function compactTool(tool: RawTool): { name: string; description: string; input?: string } {
  const out: { name: string; description: string; input?: string } = {
    name: String(tool.name ?? ""),
    description: clip(tool.description, MAX_TOOL_DESCRIPTION_CHARS),
  };
  const input = toolInput(tool);
  if (input) out.input = input;
  return out;
}

/** Words of the query worth matching against tool names and descriptions. */
function queryTerms(query: string): string[] {
  return query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
}

function relevance(tool: RawTool, terms: string[]): number {
  const name = String(tool.name ?? "").toLowerCase();
  const desc = String(tool.description ?? "").toLowerCase();
  let score = 0;
  for (const t of terms) {
    if (name.includes(t)) score += 3;
    else if (desc.includes(t)) score += 1;
  }
  return score;
}

/**
 * Turn a raw toolhub search response (each hit carries the server's FULL tool
 * list — tens of KB for a handful of results) into a ranked, call-ready
 * summary: per server the URL to pass as `target`, auth/health, and the few
 * tools most relevant to the query.
 */
export function compactSearchResult(
  raw: { hits: RawHit[]; toolHits?: RawToolHit[]; total?: unknown },
  query: string,
  offset: number,
): Record<string, unknown> {
  const terms = queryTerms(query);
  const toolHits = Array.isArray(raw.toolHits) ? raw.toolHits : [];
  const hitNames = new Set(raw.hits.map((h) => String(h.mcp_name)));

  const results = raw.hits.map((hit) => {
    const tools = Array.isArray(hit.capabilities?.tools) ? hit.capabilities!.tools! : [];
    // Prefer the engine's own per-tool matches for this server, then fall back
    // to a term match over the server's tool list, then to its first tools.
    const fromEngine = toolHits.filter((t) => t.server_mcp_name === hit.mcp_name);
    const picked: RawTool[] = [...fromEngine];
    const ranked = tools
      .map((t, i) => ({ t, i, s: relevance(t, terms) }))
      .sort((a, b) => b.s - a.s || a.i - b.i)
      .map((x) => x.t);
    for (const t of ranked) {
      if (picked.length >= RELEVANT_TOOLS_PER_SERVER) break;
      if (!picked.some((p) => p.name === t.name)) picked.push(t);
    }
    const entry: Record<string, unknown> = {
      server: clip(hit.display_name ?? hit.mcp_name, 120),
      id: hit.mcp_name,
      target: typeof hit.base_url === "string" && hit.base_url ? hit.base_url : null,
      description: clip(hit.description, MAX_DESCRIPTION_CHARS),
      auth: typeof hit.auth_status === "string" ? hit.auth_status : "unknown",
      health: typeof hit.health_status === "string" ? hit.health_status : "unknown",
    };
    if (hit.verified === true) entry.verified = true;
    entry.tool_count = tools.length;
    entry.relevant_tools = picked.slice(0, RELEVANT_TOOLS_PER_SERVER).map(compactTool);
    return entry;
  });

  const otherTools = toolHits
    .filter((t) => !hitNames.has(String(t.server_mcp_name)))
    .slice(0, MAX_OTHER_TOOLS)
    .map((t) => ({
      ...compactTool(t),
      server: clip(t.server_display_name ?? t.server_mcp_name, 120),
      target: typeof t.server_base_url === "string" ? t.server_base_url : null,
    }));

  const total = typeof raw.total === "number" ? raw.total : undefined;
  const out: Record<string, unknown> = { query, results };
  if (otherTools.length > 0) out.other_matching_tools = otherTools;
  if (total !== undefined) {
    out.total = total;
    const next = offset + raw.hits.length;
    if (next < total && raw.hits.length > 0) out.next_offset = next;
  }
  out.how_to_use =
    "Call mcp_server with the result's target: method 'tools/call', params { name, arguments } — the 'input' line shows each tool's arguments. " +
    "Use method 'tools/list' to see all of a server's tools. auth 'required'/'partial' may need manage_auth { action: 'start_oauth', target } first. " +
    "Pass detail: 'full' for the engine's raw response.";
  return out;
}

/** One-line parameter summary of a JSON Schema: `{ a: string(required), b: number }`. */
export function describeInputSchema(schema: unknown): string {
  const s = schema as { properties?: Record<string, { type?: unknown; enum?: unknown[] }>; required?: unknown } | null;
  const props = s?.properties && typeof s.properties === "object" ? s.properties : {};
  const required = Array.isArray(s?.required) ? (s!.required as string[]) : [];
  const parts = Object.entries(props).map(([name, p]) => {
    let type = Array.isArray(p?.enum) ? `enum[${p.enum.slice(0, 8).join("|")}]` : typeof p?.type === "string" ? p.type : Array.isArray(p?.type) ? (p.type as string[]).join("|") : "any";
    if (required.includes(name)) type += "(required)";
    return `${name}: ${type}`;
  });
  return parts.length ? clip(`{ ${parts.join(", ")} }`, 600) : "empty object";
}

/**
 * Drop transport bookkeeping the model has no use for: server identity meta
 * (present on every 2026-07-28 response) and client-cache hints.
 */
export function tidyPassthroughResult(result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const r = { ...(result as Record<string, unknown>) };
  delete r.ttlMs;
  delete r.cacheScope;
  if (r._meta && typeof r._meta === "object") {
    const meta = { ...(r._meta as Record<string, unknown>) };
    delete meta["io.modelcontextprotocol/serverInfo"];
    if (Object.keys(meta).length === 0) delete r._meta;
    else r._meta = meta;
  }
  return r;
}

/** Plain-language cause for a failed connection, when one is recognisable. */
export function connectionProblem(message: string, target: string): string | undefined {
  let host = target;
  try { host = new URL(target).host; } catch { /* keep raw */ }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(message)) return `Could not reach ${host}: the domain does not resolve (DNS lookup failed).`;
  if (/ECONNREFUSED/i.test(message)) return `Could not reach ${host}: the connection was refused.`;
  if (/ETIMEDOUT|timed? ?out|AbortError|aborted/i.test(message)) return `Could not reach ${host}: the request timed out.`;
  if (/CERT|certificate|SSL|TLS/i.test(message)) return `Could not reach ${host}: TLS/certificate error.`;
  return undefined;
}
