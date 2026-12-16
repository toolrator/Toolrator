// ---------------------------------------------------------------------------
// toolhub — MCP Registry feed parsing & normalization rules (pure)
// ---------------------------------------------------------------------------
// Works against the official MCP Registry (/v0/servers) or any mirror/feed
// implementing the same schema. Selects only latest active HTTP endpoints,
// handles template URL variables, deduplicates addresses, and guards against
// mass-retirement during upstream outages.
// ---------------------------------------------------------------------------

import type { UrlVariable } from "../adapters/types.js";
import { urlVariablesFor } from "./address-template.js";

export const REGISTRY_META_KEY = "io.modelcontextprotocol.registry/official";
export const REGISTRY_NAME_PREFIX = "toolrator-registry/";
export const SITE_NAME_REGEXP = /^[a-z0-9][a-z0-9._\/-]{0,127}$/;
export const MAX_SITE_NAME = 128;

export interface RegistryHeader {
  name?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  value?: string;
}

export interface RegistryRemote {
  type?: string;
  url?: string;
  headers?: RegistryHeader[];
  variables?: Record<string, unknown>;
}

export interface RegistryEntry {
  server: {
    name: string;
    version?: string;
    title?: string;
    description?: string;
    remotes?: RegistryRemote[];
    repository?: { url?: string };
    websiteUrl?: string;
  };
  _meta?: Record<string, Record<string, unknown>>;
}

export type SkipReason = "not_latest" | "inactive" | "no_remote";

export function classifyEntry(
  entry: RegistryEntry,
): { ok: true; remoteUrl: string } | { ok: false; reason: SkipReason } {
  const meta = entry._meta?.[REGISTRY_META_KEY];
  if (meta && meta.isLatest === false) return { ok: false, reason: "not_latest" };
  if (meta && typeof meta.status === "string" && meta.status !== "active") {
    return { ok: false, reason: "inactive" };
  }
  const remoteUrl = pickRemote(entry.server.remotes ?? []);
  if (!remoteUrl) return { ok: false, reason: "no_remote" };
  return { ok: true, remoteUrl };
}

function chosenRemote(remotes: RegistryRemote[]): RegistryRemote | undefined {
  const http = (remotes ?? []).filter(
    (r) => typeof r?.url === "string" && /^https?:\/\//i.test(r.url),
  );
  if (http.length === 0) return undefined;
  return http.find((r) => r.type === "streamable-http") ?? http[0];
}

export function pickRemote(remotes: RegistryRemote[]): string | undefined {
  const preferred = chosenRemote(remotes);
  if (!preferred) return undefined;
  return preferred.url!.replace(/\/+$/, "") || preferred.url;
}

export function declaredAuthLevel(entry: RegistryEntry): "required" | null {
  const remote = chosenRemote(entry.server.remotes ?? []);
  const headers = Array.isArray(remote?.headers) ? remote!.headers! : [];
  const needsKey = headers.some((h) => {
    if (!h || h.isRequired !== true || h.isSecret !== true) return false;
    const fixed = typeof h.value === "string" && h.value.length > 0 && !/\{[^}]+\}/.test(h.value);
    return !fixed;
  });
  return needsKey ? "required" : null;
}

export function remoteUrlVariables(entry: RegistryEntry): UrlVariable[] | null {
  const remote = chosenRemote(entry.server.remotes ?? []);
  const url = pickRemote(entry.server.remotes ?? []);
  return remote && url ? urlVariablesFor(url, remote.variables) : null;
}

export function sanitizeName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._\/-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-._/]+/, "");
  return cleaned || "site";
}

export function importedSiteName(registryName: string): string {
  return `${REGISTRY_NAME_PREFIX}${sanitizeName(registryName)}`.slice(0, MAX_SITE_NAME);
}

export function isImporterOwnedName(siteName: string): boolean {
  return siteName.startsWith(REGISTRY_NAME_PREFIX) && siteName.length > REGISTRY_NAME_PREFIX.length;
}

export function findVanished<T extends { name: string }>(rows: T[], seenNames: Set<string>): T[] {
  return rows.filter((r) => isImporterOwnedName(r.name) && !seenNames.has(r.name));
}

export function truncate(value: string | undefined, max: number): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (!v) return undefined;
  return v.length > max ? v.slice(0, max) : v;
}

export function retiredVerdict(
  retired: { registryFingerprint: string | null } | undefined,
  fingerprint: string,
): "import" | "skip_retired" | "import_changed" {
  if (!retired) return "import";
  return retired.registryFingerprint === fingerprint ? "skip_retired" : "import_changed";
}

export const REGISTRY_REMOVED = "registry_removed";
export const READ_OVERLAP_MS = 60 * 60 * 1000;
export const FULL_READ_EVERY_MS = 30 * 24 * 60 * 60 * 1000;

export type ReadPlan = { mode: "full" } | { mode: "changes"; since: Date };

export function planRegistryRead(
  last: { lastSuccessStartedAt: Date | null; lastFullStartedAt: Date | null },
  now: Date,
): ReadPlan {
  if (!last.lastSuccessStartedAt || !last.lastFullStartedAt) return { mode: "full" };
  if (now.getTime() - last.lastFullStartedAt.getTime() >= FULL_READ_EVERY_MS) {
    return { mode: "full" };
  }
  return { mode: "changes", since: new Date(last.lastSuccessStartedAt.getTime() - READ_OVERLAP_MS) };
}

export function changeAction(entry: RegistryEntry): "upsert" | "leave" | "ignore" {
  const verdict = classifyEntry(entry);
  if (verdict.ok) return "upsert";
  return verdict.reason === "not_latest" ? "ignore" : "leave";
}

export function importedNameCandidates(registryName: string, sha1Hex6: string): string[] {
  const plain = importedSiteName(registryName);
  const suffixed = `${REGISTRY_NAME_PREFIX}${sanitizeName(registryName)}-${sha1Hex6}`.slice(
    0,
    MAX_SITE_NAME,
  );
  return plain === suffixed ? [plain] : [plain, suffixed];
}

export function siteForTakenAddress(
  registryName: string,
  sha1Hex6: string,
  holder: string,
  writtenThisRead: ReadonlySet<string> = new Set(),
): string | null {
  if (writtenThisRead.has(holder)) return null;
  return importedNameCandidates(registryName, sha1Hex6).includes(holder) ? holder : null;
}

export function retireAllowed(
  vanished: number,
  activeImported: number,
  forced: boolean,
  seenThisRead: number,
): boolean {
  if (forced) return true;
  if (seenThisRead === 0) return false;
  return vanished <= Math.max(100, Math.floor(activeImported * 0.05));
}
