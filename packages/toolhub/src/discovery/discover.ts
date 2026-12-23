// ---------------------------------------------------------------------------
// toolhub — Live domain discovery via .well-known documents
// ---------------------------------------------------------------------------

import { publicFetch } from "../crawl/public-fetch.js";
import { normalizeDomain } from "./domain.js";
import {
  MCP_SERVER_CARD_TYPE,
  parseAiCatalog,
  parseServerCard,
  parseUcpProfile,
  type CatalogEntry,
  type ParsedServerCard,
  type ParsedUcpProfile,
} from "./parse.js";

export type DiscoverySource = "ard" | "ai-catalog" | "server-card-well-known" | "ucp";
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export interface DiscoveredEndpoint {
  url: string;
  transport: "streamable-http" | "sse" | "mcp";
  sources: DiscoverySource[];
  declaredBy: string;
  name: string | null;
  title: string | null;
  description: string | null;
  protocolVersions: string[];
  requiredHeaders: string[];
  requires: string[];
  ucpCapabilities?: string[];
  ucpServices?: string[];
  tags: string[];
  advertisedCapabilities: string[];
  representativeQueries: string[];
}

export interface DiscoveryCheck {
  source: DiscoverySource | "ard-entry" | "ai-catalog-entry";
  url: string;
  outcome: "found" | "not_found" | "invalid" | "error";
  detail?: string;
}

export interface OtherArtifact {
  identifier: string | null;
  type: string;
  url: string | null;
}

export interface DomainDiscovery {
  domain: string;
  host: string;
  probedAt: string;
  found: boolean;
  endpoints: DiscoveredEndpoint[];
  otherArtifacts: OtherArtifact[];
  ucp: {
    version: string | null;
    supportedVersions: string[];
    transports: string[];
    capabilityCount: number;
  } | null;
  checks: DiscoveryCheck[];
  redirectsTo?: string | null;
}

export interface DiscoverOptions {
  fetcher?: Fetcher;
  timeoutMs?: number;
  maxCards?: number;
  now?: () => Date;
}

export const DISCOVERY_USER_AGENT = "Toolhub-Resolver/1.0 (+https://toolrator.org)";
const MAX_DOC_CHARS = 256 * 1024;
const UCP_REQUIREMENT =
  "UCP platform profile: every tools/call must carry params.arguments.meta.ucp-agent.profile " +
  "(https URL of the calling agent's UCP platform profile) per the UCP MCP transport.";

interface DocResult {
  outcome: DiscoveryCheck["outcome"];
  json?: unknown;
  detail?: string;
  redirectHost?: string;
}

function redirectHostOf(err: unknown, requestUrl: string): string | null {
  if (!(err instanceof Error) || !/redirect/i.test(err.message)) return null;
  const location = (err as Error & { redirectLocation?: string }).redirectLocation;
  if (!location) return "";
  try {
    return new URL(location, requestUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

async function fetchDoc(
  fetcher: Fetcher,
  url: string,
  accept: string,
  timeoutMs: number,
): Promise<DocResult> {
  try {
    const res = await fetcher(url, {
      method: "GET",
      headers: { Accept: accept, "User-Agent": DISCOVERY_USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404 || res.status === 410) {
      await res.body?.cancel().catch(() => {});
      return { outcome: "not_found" };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { outcome: "error", detail: `HTTP ${res.status}` };
    }
    const text = await res.text();
    if (text.length > MAX_DOC_CHARS) return { outcome: "invalid", detail: "document too large" };
    try {
      return { outcome: "found", json: JSON.parse(text) };
    } catch {
      return { outcome: /^\s*</.test(text) ? "not_found" : "invalid", detail: "not JSON" };
    }
  } catch (err) {
    const redirectHost = redirectHostOf(err, url);
    return {
      outcome: "error",
      detail: redirectHost
        ? `redirects to ${redirectHost} (not followed)`
        : err instanceof Error
          ? err.message
          : String(err),
      ...(redirectHost !== null ? { redirectHost } : {}),
    };
  }
}

function endpointFromCard(
  card: ParsedServerCard,
  source: DiscoverySource,
  declaredBy: string,
  entry?: CatalogEntry,
): DiscoveredEndpoint[] {
  return card.remotes.map((r) => ({
    url: r.url,
    transport: r.type,
    sources: [source],
    declaredBy,
    name: card.name,
    title: card.title ?? entry?.displayName ?? null,
    description: card.description ?? entry?.description ?? null,
    protocolVersions: r.supportedProtocolVersions,
    requiredHeaders: r.requiredHeaders,
    requires: [],
    tags: entry?.tags ?? [],
    advertisedCapabilities: entry?.capabilities ?? [],
    representativeQueries: entry?.representativeQueries ?? [],
  }));
}

function endpointsFromUcp(profile: ParsedUcpProfile, declaredBy: string): DiscoveredEndpoint[] {
  return profile.mcpEndpoints.map((e) => ({
    url: e.url,
    transport: "mcp" as const,
    sources: ["ucp" as const],
    declaredBy,
    name: null,
    title: null,
    description: null,
    protocolVersions: [],
    requiredHeaders: [],
    requires: [UCP_REQUIREMENT],
    ucpCapabilities: profile.capabilities,
    ucpServices: e.services,
    tags: [],
    advertisedCapabilities: [],
    representativeQueries: [],
  }));
}

function mergeEndpoints(list: DiscoveredEndpoint[]): DiscoveredEndpoint[] {
  const byUrl = new Map<string, DiscoveredEndpoint>();
  for (const e of list) {
    const existing = byUrl.get(e.url);
    if (!existing) {
      byUrl.set(e.url, { ...e });
      continue;
    }
    for (const s of e.sources) if (!existing.sources.includes(s)) existing.sources.push(s);
    existing.name ??= e.name;
    existing.title ??= e.title;
    existing.description ??= e.description;
    if (existing.protocolVersions.length === 0) existing.protocolVersions = e.protocolVersions;
    for (const h of e.requiredHeaders) {
      if (!existing.requiredHeaders.includes(h)) existing.requiredHeaders.push(h);
    }
    for (const r of e.requires) if (!existing.requires.includes(r)) existing.requires.push(r);
    for (const t of e.tags) if (!existing.tags.includes(t)) existing.tags.push(t);
    if (existing.advertisedCapabilities.length === 0) {
      existing.advertisedCapabilities = e.advertisedCapabilities;
    }
    if (existing.representativeQueries.length === 0) {
      existing.representativeQueries = e.representativeQueries;
    }
  }
  return [...byUrl.values()];
}

interface HostProbe {
  endpoints: DiscoveredEndpoint[];
  otherArtifacts: OtherArtifact[];
  ucp: ParsedUcpProfile | null;
  checks: DiscoveryCheck[];
  redirectHosts: Set<string>;
  anyDocument: boolean;
}

async function probeHost(
  host: string,
  fetcher: Fetcher,
  timeoutMs: number,
  maxCards: number,
): Promise<HostProbe> {
  const base = `https://${host}`;
  const ardUrl = `${base}/.well-known/ard.json`;
  const catalogUrl = `${base}/.well-known/ai-catalog.json`;
  const legacyCardUrl = `${base}/.well-known/mcp/server-card.json`;
  const ucpUrl = `${base}/.well-known/ucp`;

  const [ardDoc, catalogDoc, legacyDoc, ucpDoc] = await Promise.all([
    fetchDoc(fetcher, ardUrl, "application/json", timeoutMs),
    fetchDoc(fetcher, catalogUrl, "application/ai-catalog+json, application/json;q=0.8", timeoutMs),
    fetchDoc(fetcher, legacyCardUrl, `${MCP_SERVER_CARD_TYPE}, application/json;q=0.8`, timeoutMs),
    fetchDoc(fetcher, ucpUrl, "application/json", timeoutMs),
  ]);

  const checks: DiscoveryCheck[] = [];
  const endpoints: DiscoveredEndpoint[] = [];
  const otherArtifacts: OtherArtifact[] = [];
  const seenArtifacts = new Set<string>();
  let ucp: ParsedUcpProfile | null = null;
  const redirectHosts = new Set<string>();
  for (const d of [ardDoc, catalogDoc, legacyDoc, ucpDoc]) {
    if (d.redirectHost !== undefined) redirectHosts.add(d.redirectHost);
  }
  let anyDocument = false;

  const processCatalogDoc = async (
    doc: DocResult,
    docUrl: string,
    source: "ard" | "ai-catalog",
    entrySource: "ard-entry" | "ai-catalog-entry",
  ): Promise<void> => {
    if (doc.outcome !== "found") {
      checks.push({ source, url: docUrl, outcome: doc.outcome, detail: doc.detail });
      return;
    }
    const catalog = parseAiCatalog(doc.json);
    if (!catalog) {
      checks.push({ source, url: docUrl, outcome: "invalid", detail: "no entries array" });
      return;
    }
    anyDocument = true;
    checks.push({
      source,
      url: docUrl,
      outcome: "found",
      detail: `${catalog.entries.length} entries`,
    });
    const cardEntries = catalog.entries.filter((e) => e.type === MCP_SERVER_CARD_TYPE);
    for (const e of catalog.entries) {
      if (e.type !== MCP_SERVER_CARD_TYPE) {
        const key = `${e.type}|${e.url ?? ""}|${e.identifier ?? ""}`;
        if (!seenArtifacts.has(key)) {
          seenArtifacts.add(key);
          otherArtifacts.push({ identifier: e.identifier, type: e.type, url: e.url });
        }
      }
    }
    const slice = cardEntries.slice(0, maxCards);
    const cardResults = await Promise.all(
      slice.map(async (entry) => {
        if (entry.data) {
          return { entry, doc: { outcome: "found" as const, json: entry.data }, declaredBy: docUrl };
        }
        if (!entry.url) {
          return {
            entry,
            doc: { outcome: "invalid" as const, detail: "entry has neither url nor data" },
            declaredBy: docUrl,
          };
        }
        const entryDoc = await fetchDoc(
          fetcher,
          entry.url,
          `${MCP_SERVER_CARD_TYPE}, application/json;q=0.8`,
          timeoutMs,
        );
        return { entry, doc: entryDoc, declaredBy: entry.url };
      }),
    );
    for (const { entry, doc: entryDoc, declaredBy } of cardResults) {
      const where = entry.url ?? docUrl;
      if (entryDoc.outcome !== "found") {
        checks.push({ source: entrySource, url: where, outcome: entryDoc.outcome, detail: entryDoc.detail });
        continue;
      }
      const card = parseServerCard(entryDoc.json);
      if (!card || card.remotes.length === 0) {
        checks.push({
          source: entrySource,
          url: where,
          outcome: "invalid",
          detail: card ? "card has no usable https remotes" : "not a Server Card",
        });
        continue;
      }
      checks.push({
        source: entrySource,
        url: where,
        outcome: "found",
        detail: `${card.remotes.length} remotes`,
      });
      endpoints.push(...endpointFromCard(card, source, declaredBy, entry));
    }
    if (cardEntries.length > slice.length) {
      checks.push({
        source,
        url: docUrl,
        outcome: "found",
        detail: `${cardEntries.length - slice.length} further Server Card entries not fetched (limit ${maxCards})`,
      });
    }
  };

  await processCatalogDoc(ardDoc, ardUrl, "ard", "ard-entry");
  await processCatalogDoc(catalogDoc, catalogUrl, "ai-catalog", "ai-catalog-entry");

  if (legacyDoc.outcome === "found") {
    const card = parseServerCard(legacyDoc.json);
    if (card && card.remotes.length > 0) {
      anyDocument = true;
      checks.push({
        source: "server-card-well-known",
        url: legacyCardUrl,
        outcome: "found",
        detail: `${card.remotes.length} remotes`,
      });
      endpoints.push(...endpointFromCard(card, "server-card-well-known", legacyCardUrl));
    } else {
      checks.push({
        source: "server-card-well-known",
        url: legacyCardUrl,
        outcome: "invalid",
        detail: card ? "card has no usable https remotes" : "not a Server Card",
      });
    }
  } else {
    checks.push({
      source: "server-card-well-known",
      url: legacyCardUrl,
      outcome: legacyDoc.outcome,
      detail: legacyDoc.detail,
    });
  }

  if (ucpDoc.outcome === "found") {
    ucp = parseUcpProfile(ucpDoc.json);
    if (ucp) {
      anyDocument = true;
      checks.push({
        source: "ucp",
        url: ucpUrl,
        outcome: "found",
        detail: `version ${ucp.version ?? "?"}, ${ucp.mcpEndpoints.length} MCP endpoint(s)`,
      });
      endpoints.push(...endpointsFromUcp(ucp, ucpUrl));
    } else {
      checks.push({ source: "ucp", url: ucpUrl, outcome: "invalid", detail: "no ucp object" });
    }
  } else {
    checks.push({ source: "ucp", url: ucpUrl, outcome: ucpDoc.outcome, detail: ucpDoc.detail });
  }

  return { endpoints, otherArtifacts, ucp, checks, redirectHosts, anyDocument };
}

export async function discoverDomain(
  rawDomain: string,
  opts: DiscoverOptions = {},
): Promise<DomainDiscovery> {
  const fetcher = opts.fetcher ?? (publicFetch as Fetcher);
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const maxCards = opts.maxCards ?? 5;
  const now = opts.now ?? (() => new Date());

  const domain = normalizeDomain(rawDomain);
  if (!domain) {
    return {
      domain: String(rawDomain ?? "").slice(0, 253),
      host: "",
      probedAt: now().toISOString(),
      found: false,
      endpoints: [],
      otherArtifacts: [],
      ucp: null,
      checks: [{ source: "ai-catalog", url: "", outcome: "invalid", detail: "not a public domain name" }],
    };
  }

  let host = domain;
  let probe = await probeHost(host, fetcher, timeoutMs, maxCards);
  const wwwHost = `www.${domain}`;
  const wantsWww =
    !domain.startsWith("www.") &&
    (probe.redirectHosts.has(wwwHost) || probe.redirectHosts.has(""));
  if (!probe.anyDocument && wantsWww) {
    const wwwProbe = await probeHost(wwwHost, fetcher, timeoutMs, maxCards);
    if (wwwProbe.anyDocument) {
      host = wwwHost;
      probe = { ...wwwProbe, checks: [...probe.checks, ...wwwProbe.checks], redirectHosts: new Set() };
    } else {
      probe = {
        ...probe,
        checks: [...probe.checks, ...wwwProbe.checks],
        redirectHosts: new Set([...probe.redirectHosts, ...wwwProbe.redirectHosts]),
      };
    }
  }
  const redirectsTo =
    [...probe.redirectHosts].find((h) => h && h !== domain && h !== wwwHost && h !== host) ?? null;

  const endpoints = mergeEndpoints(probe.endpoints);
  return {
    domain,
    host,
    probedAt: now().toISOString(),
    found: endpoints.length > 0,
    endpoints,
    otherArtifacts: probe.otherArtifacts,
    redirectsTo: probe.anyDocument ? null : redirectsTo,
    ucp: probe.ucp
      ? {
          version: probe.ucp.version,
          supportedVersions: probe.ucp.supportedVersions,
          transports: probe.ucp.transports,
          capabilityCount: probe.ucp.capabilities.length,
        }
      : null,
    checks: probe.checks,
  };
}
