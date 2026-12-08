// ---------------------------------------------------------------------------
// toolhub — Tool Document Builder (D7 parent-child indexing)
// ---------------------------------------------------------------------------
// Derives one ToolDocument per tool of a server's capabilities.tools. Tool
// docs live in a dedicated `mcp_tools` index; each carries a semantic vector
// over `tool name + description + compact schema + parent server context`.
// IDs are stable SHA-256 digests of the unsanitized identifiers so distinct
// names cannot overwrite one another after lossy character replacement.
// ---------------------------------------------------------------------------

import { sanitizeCheckedCall } from "./checked-call.js";
import type { RawTool, SearchDocument, ToolDocument } from "./adapters/types.js";
import { generateCompactSchema } from "./compact-schema.js";
import { sanitizeDecided } from "./labeling/types.js";
import { createHash } from "node:crypto";
import { cleanPublisherText } from "./text-clean.js";

/** Tool index builder limits (defaults; overridable per server). */
export interface ToolBuildOptions {
  /**
   * Max tools EMBEDDED per server (deterministic subset). Every tool becomes
   * a tool document — the tool index is the complete tool list — but only
   * this many per server receive semantic vectors. The rest are stored
   * lexically searchable (has_vector: false), which bounds embedding cost on
   * aggregator servers listing thousands of tools.
   */
  maxToolsEmbedded: number;
  /** Max tool description chars embedded. */
  maxToolDescChars: number;
  /** Max compact schema chars embedded. */
  maxToolSchemaChars: number;
  /** Max total semantic text chars per tool doc. */
  maxToolSemanticChars: number;
}

export const DEFAULT_TOOL_BUILD_OPTIONS: ToolBuildOptions = {
  maxToolsEmbedded: 64,
  maxToolDescChars: 1200,
  maxToolSchemaChars: 1200,
  maxToolSemanticChars: 8000,
};

/**
 * Builds tool documents for one server document — one per named tool, no
 * cap: the tool index keeps the complete tool list (only the SERVER document
 * trims its stored tool copy to MeiliSearch's field budget). Deterministic
 * order: tools with empty names are dropped, tools with descriptions sort
 * first (stable). Embedding is bounded separately via pickEmbeddedDocs().
 */
export function buildToolDocumentsForServer(
  server: SearchDocument,
  options: ToolBuildOptions = DEFAULT_TOOL_BUILD_OPTIONS,
): ToolDocument[] {
  const rawTools = extractRawTools(server);
  const picked = orderTools(rawTools);

  const updatedAt = server.updated_at ?? new Date().toISOString();
  return picked.map((tool) => {
    const description = truncateSafe(tool.description ?? "", options.maxToolDescChars);
    const schema = tool.inputSchema || !tool.compactSchema
      ? generateCompactSchema(tool.inputSchema, options.maxToolSchemaChars)
      : truncateSafe(tool.compactSchema, options.maxToolSchemaChars);
    const context = `${server.display_name}${server.provider ? ` by ${server.provider}` : ""}`;
    const semanticText = buildToolSemanticText(
      tool.name,
      description,
      schema,
      context,
      options.maxToolSemanticChars,
    );

    return {
      id: toolDocumentId(server.mcp_name, tool.name),
      server_mcp_name: server.mcp_name,
      server_display_name: server.display_name,
      tool_name: tool.name,
      tool_description: description,
      compact_schema: schema,
      provider: server.provider,
      tags: server.tags,
      health_status: server.health_status,
      server_base_url: server.base_url,
      server_provider: server.provider,
      server_health_last_checked: server.updated_at,
      server_verified: server.verified,
      server_popularity: server.popularity,
      updated_at: updatedAt,
      semantic_text: semanticText,
      content_hash: server.content_hash ? `${server.content_hash}:tools:${hashString(semanticText)}` : hashString(semanticText),
      has_vector: false,
      ...(tool.decided ? { decided: tool.decided } : {}),
      ...(tool.checked_call ? { checked_call: tool.checked_call } : {}),
    };
  });
}

/** Builds tool docs for many servers, flattened (order preserved). */
export function buildToolDocuments(
  servers: SearchDocument[],
  options: ToolBuildOptions = DEFAULT_TOOL_BUILD_OPTIONS,
): ToolDocument[] {
  return servers.flatMap((server) => buildToolDocumentsForServer(server, options));
}

function extractRawTools(server: SearchDocument): RawTool[] {
  if (!server.capabilities || typeof server.capabilities !== "object") return [];
  const tools = (server.capabilities as Record<string, unknown>).tools;
  if (!Array.isArray(tools)) return [];
  return tools
    .filter((t): t is RawTool => !!t && typeof t === "object" && typeof (t as RawTool).name === "string")
    .map((t) => ({
      name: t.name,
      description: typeof t.description === "string" ? cleanPublisherText(t.description) : undefined,
      inputSchema: isRecord(t.inputSchema) ? (t.inputSchema as Record<string, unknown>) : undefined,
      // Projected copies (/admin/dump, the public API, TOOLHUB_SERVER_TOOL_SCHEMAS=off)
      // carry only the compact string; keep it instead of an empty schema.
      compactSchema: compactSchemaOf(t),
      annotations: isRecord(t.annotations) ? (t.annotations as Record<string, unknown>) : undefined,
      decided: sanitizeDecided((t as { decided?: unknown }).decided),
      checked_call: sanitizeCheckedCall((t as { checked_call?: unknown }).checked_call),
    }));
}

function compactSchemaOf(tool: unknown): string | undefined {
  // Crawl exports say compact_schema; served search hits say compactSchema.
  const t = tool as { compact_schema?: unknown; compactSchema?: unknown };
  const value = typeof t.compact_schema === "string" && t.compact_schema.trim() ? t.compact_schema : t.compactSchema;
  return typeof value === "string" && value.trim() ? cleanPublisherText(value) : undefined;
}

function orderTools(tools: RawTool[]): RawTool[] {
  // One document per tool name: a server listing a name twice used to
  // overwrite its own tool doc (same id) and overstate toolsIndexed. The
  // first listing with a description wins.
  const byName = new Map<string, RawTool>();
  for (const t of tools) {
    if (t.name.trim().length === 0) continue;
    const seen = byName.get(t.name);
    if (!seen || (!(seen.description ?? "").trim() && (t.description ?? "").trim())) byName.set(t.name, t);
  }
  const named = [...byName.values()];
  // Stable sort: tools with descriptions first (crawl order preserved within groups)
  const withDesc = named.filter((t) => (t.description ?? "").trim().length > 0);
  const withoutDesc = named.filter((t) => (t.description ?? "").trim().length === 0);
  return [...withDesc, ...withoutDesc];
}

/**
 * The deterministic subset of tool documents that receives semantic vectors:
 * the first maxPerServer docs of each server, in build order. Everything
 * outside the subset is still stored and lexically searchable — it just has
 * no vector.
 */
export function pickEmbeddedDocs(docs: ToolDocument[], maxPerServer: number): ToolDocument[] {
  const perServer = new Map<string, number>();
  const picked: ToolDocument[] = [];
  for (const doc of docs) {
    const seen = perServer.get(doc.server_mcp_name) ?? 0;
    if (seen >= maxPerServer) continue;
    perServer.set(doc.server_mcp_name, seen + 1);
    picked.push(doc);
  }
  return picked;
}

function buildToolSemanticText(
  name: string,
  description: string,
  schema: string,
  context: string,
  maxChars: number,
): string {
  const parts = [`${name}`];
  if (description) parts.push(`: ${description}`);
  if (schema) parts.push(`. Input: ${schema}`);
  if (context) parts.push(` (${context})`);
  return truncateSafe(parts.join(""), maxChars);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateSafe(value: string, max: number): string {
  if (max <= 0) return "";
  if (value.length <= max) return value;
  const codePoints = Array.from(value);
  return codePoints.slice(0, Math.max(0, max - 1)).join("") + "…";
}

function hashString(value: string): string {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = (hash << 5) - hash + value.charCodeAt(i);
    hash |= 0;
  }
  return (hash >>> 0).toString(36);
}

/**
 * Stable tool document id over the exact server and tool identifiers.
 */
export function toolDocumentId(serverMcpName: string, toolName: string): string {
  return `t_${createHash("sha256")
    .update(serverMcpName.toLowerCase())
    .update("\0")
    .update(toolName)
    .digest("hex")}`;
}

export function encodeServerId(mcpName: string): string {
  return `s_${createHash("sha256").update(mcpName.trim().toLowerCase()).digest("hex")}`;
}
