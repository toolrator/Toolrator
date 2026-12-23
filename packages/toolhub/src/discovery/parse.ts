// ---------------------------------------------------------------------------
// toolhub — Parsers for .well-known agent discovery documents (pure)
// ---------------------------------------------------------------------------
// Supports:
//  - ARD manifest        /.well-known/ard.json (same entry schema as AI Catalog)
//  - AI Catalog          /.well-known/ai-catalog.json
//  - MCP Server Card     /.well-known/mcp/server-card.json (SEP-2127)
//  - UCP profile         /.well-known/ucp
// ---------------------------------------------------------------------------

export const MCP_SERVER_CARD_TYPE = "application/mcp-server-card+json";

export interface CatalogEntry {
  identifier: string | null;
  type: string;
  url: string | null;
  data: unknown;
  displayName: string | null;
  description: string | null;
  tags: string[];
  capabilities: string[];
  representativeQueries: string[];
}

export interface ParsedCatalog {
  specVersion: string | null;
  entries: CatalogEntry[];
}

export interface CardRemote {
  type: "streamable-http" | "sse";
  url: string;
  supportedProtocolVersions: string[];
  requiredHeaders: string[];
}

export interface ParsedServerCard {
  name: string | null;
  title: string | null;
  description: string | null;
  version: string | null;
  websiteUrl: string | null;
  remotes: CardRemote[];
  skippedTemplated: number;
}

export interface UcpMcpEndpoint {
  url: string;
  services: string[];
}

export interface ParsedUcpProfile {
  version: string | null;
  supportedVersions: string[];
  capabilities: string[];
  transports: string[];
  mcpEndpoints: UcpMcpEndpoint[];
}

const MAX_CATALOG_ENTRIES = 200;
const MAX_REMOTES = 20;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown, max = 1000): string | null {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
}

function strList(v: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .slice(0, maxItems)
    .map((x) => x.trim().slice(0, maxLen));
}

export function httpsUrl(v: unknown): string | null {
  const s = str(v, 2048);
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" || u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function parseAiCatalog(json: unknown): ParsedCatalog | null {
  if (!isObj(json) || !Array.isArray(json.entries)) return null;
  const entries: CatalogEntry[] = [];
  for (const raw of json.entries.slice(0, MAX_CATALOG_ENTRIES)) {
    if (!isObj(raw)) continue;
    const type = str(raw.type, 200);
    if (!type) continue;
    entries.push({
      identifier: str(raw.identifier, 300),
      type,
      url: httpsUrl(raw.url),
      data: raw.data ?? null,
      displayName: str(raw.displayName, 200),
      description: str(raw.description, 2000),
      tags: strList(raw.tags, 20, 60),
      capabilities: strList(raw.capabilities, 100, 100),
      representativeQueries: strList(raw.representativeQueries, 10, 200),
    });
  }
  return { specVersion: str(json.specVersion, 20), entries };
}

export function parseServerCard(json: unknown): ParsedServerCard | null {
  if (!isObj(json)) return null;
  if (!str(json.name) && !Array.isArray(json.remotes)) return null;

  const remotes: CardRemote[] = [];
  let skippedTemplated = 0;
  for (const raw of (Array.isArray(json.remotes) ? json.remotes : []).slice(0, MAX_REMOTES)) {
    if (!isObj(raw)) continue;
    const type =
      raw.type === "sse" ? "sse" : raw.type === "streamable-http" ? "streamable-http" : null;
    if (!type) continue;
    let urlText = str(raw.url, 2048);
    if (!urlText) continue;
    if (urlText.includes("{")) {
      const vars = isObj(raw.variables) ? raw.variables : {};
      urlText = urlText.replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (whole, key: string) => {
        const def = isObj(vars[key]) ? str((vars[key] as Record<string, unknown>).default, 200) : null;
        return def ?? whole;
      });
      if (urlText.includes("{")) {
        skippedTemplated++;
        continue;
      }
    }
    const url = httpsUrl(urlText);
    if (!url) continue;
    const headers = Array.isArray(raw.headers) ? raw.headers : [];
    remotes.push({
      type,
      url,
      supportedProtocolVersions: Array.isArray(raw.supportedProtocolVersions)
        ? raw.supportedProtocolVersions.filter((x): x is string => typeof x === "string").slice(0, 10)
        : [],
      requiredHeaders: headers
        .filter((h): h is Record<string, unknown> => isObj(h) && h.isRequired === true)
        .map((h) => str(h.name, 100))
        .filter((n): n is string => !!n),
    });
  }

  return {
    name: str(json.name, 200),
    title: str(json.title, 200),
    description: str(json.description, 2000),
    version: str(json.version, 100),
    websiteUrl: httpsUrl(json.websiteUrl),
    remotes,
    skippedTemplated,
  };
}

export function parseUcpProfile(json: unknown): ParsedUcpProfile | null {
  if (!isObj(json)) return null;
  const ucp = isObj(json.ucp) ? json.ucp : null;
  if (!ucp) return null;

  const byUrl = new Map<string, Set<string>>();
  const transports = new Set<string>();
  const services = isObj(ucp.services) ? ucp.services : {};
  for (const [serviceName, bindings] of Object.entries(services)) {
    for (const b of Array.isArray(bindings) ? bindings : []) {
      if (!isObj(b)) continue;
      const transport = str(b.transport, 40);
      if (transport) transports.add(transport);
      if (transport !== "mcp") continue;
      const url = httpsUrl(b.endpoint);
      if (!url) continue;
      if (!byUrl.has(url)) byUrl.set(url, new Set());
      byUrl.get(url)!.add(serviceName);
    }
  }

  const supported = isObj(ucp.supported_versions) ? Object.keys(ucp.supported_versions) : [];
  return {
    version: str(ucp.version, 40),
    supportedVersions: supported.slice(0, 20),
    capabilities: (isObj(ucp.capabilities) ? Object.keys(ucp.capabilities) : []).slice(0, 100),
    transports: [...transports],
    mcpEndpoints: [...byUrl.entries()].map(([url, s]) => ({ url, services: [...s] })),
  };
}
