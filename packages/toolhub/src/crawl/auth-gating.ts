// ---------------------------------------------------------------------------
// toolhub — Auth gating resolution, anonymous auth probes & OAuth client discovery
// ---------------------------------------------------------------------------
// Answers honestly what an unauthenticated caller observes:
//   - Publisher declaration (`authLevel`) vs observed probe (`authDetectedLevel`).
//   - Observed login walls override a publisher's "open"/"partial" claim.
//   - Discovers RFC 9728 / RFC 8414 metadata & supported client registration
//     modes (`client_id_metadata`, `dynamic_registration`).
// ---------------------------------------------------------------------------

import { publicFetch, type PublicFetchOptions } from "./public-fetch.js";

export type AuthStatus = "open" | "partial" | "required" | "unknown";
export type AuthSource = "publisher" | "detected" | null;

export const PUBLISHER_AUTH_LEVELS = ["open", "partial", "required"] as const;
export const DETECTED_AUTH_LEVELS = ["none", "partial", "required"] as const;
export type PublisherAuthLevel = (typeof PUBLISHER_AUTH_LEVELS)[number];
export type DetectedAuthLevel = (typeof DETECTED_AUTH_LEVELS)[number];

export const OAUTH_CLIENT_TYPES = ["client_id_metadata", "dynamic_registration"] as const;
export type OAuthClientType = (typeof OAUTH_CLIENT_TYPES)[number];

export interface AuthGatingInput {
  authLevel?: string | null;
  authDetectedLevel?: string | null;
  authDetectedMethods?: string | null;
}

const STATUSES: readonly string[] = ["open", "partial", "required"];

export function resolveAuthGating(input: AuthGatingInput): {
  status: AuthStatus;
  source: AuthSource;
  methods: string | null;
} {
  const methods = input.authDetectedMethods ?? null;
  if (typeof input.authLevel === "string" && STATUSES.includes(input.authLevel)) {
    if (input.authLevel !== "required" && input.authDetectedLevel === "required") {
      return { status: "required", source: "detected", methods };
    }
    return { status: input.authLevel as AuthStatus, source: "publisher", methods };
  }
  if (input.authDetectedLevel === "none") {
    return { status: "open", source: "detected", methods };
  }
  if (typeof input.authDetectedLevel === "string" && STATUSES.includes(input.authDetectedLevel)) {
    return { status: input.authDetectedLevel as AuthStatus, source: "detected", methods };
  }
  return { status: "unknown", source: null, methods: null };
}

export type FetcherFn = (url: string, init?: PublicFetchOptions) => Promise<Response>;

const WELL_KNOWN_TIMEOUT_MS = 3_000;
const OAUTH_META_TIMEOUT_MS = 5_000;

export async function wellKnownExists(
  origin: string,
  path: string,
  opts: { fetcher?: FetcherFn; allowLoopback?: boolean } = {},
): Promise<boolean> {
  const fetcher = opts.fetcher ?? publicFetch;
  try {
    const res = await fetcher(`${origin}${path}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(WELL_KNOWN_TIMEOUT_MS),
      allowLoopback: opts.allowLoopback,
      timeoutMs: WELL_KNOWN_TIMEOUT_MS,
    });
    await res.body?.cancel().catch(() => {});
    return res.ok;
  } catch {
    return false;
  }
}

/** Map a WWW-Authenticate challenge to a short method tag. */
export function methodFromChallenge(challenge: string): string | null {
  const scheme = challenge.trim().split(/\s+/)[0]?.toLowerCase();
  if (!scheme) return null;
  if (scheme === "bearer") {
    return /resource_metadata|oauth/i.test(challenge) ? "oauth2.1" : "bearer";
  }
  return scheme.replace(/[^a-z0-9.+-]/g, "").slice(0, 24) || null;
}

export function clientTypesFromMetadata(as: unknown): OAuthClientType[] {
  if (!as || typeof as !== "object") return [];
  const m = as as Record<string, unknown>;
  const out: OAuthClientType[] = [];
  if (m.client_id_metadata_document_supported === true) out.push("client_id_metadata");
  if (typeof m.registration_endpoint === "string" && /^https?:\/\//i.test(m.registration_endpoint)) {
    // Only HTTPS in real public deployments; allow http only if the AS itself was fetched over loopback in tests.
    if (/^https:\/\//i.test(m.registration_endpoint)) out.push("dynamic_registration");
  }
  return out;
}

export const storeClientTypes = (types: OAuthClientType[]): string => types.join(",");

export function clientTypesFromStore(value: string | null | undefined): OAuthClientType[] | undefined {
  if (value === null || value === undefined) return undefined;
  return value
    .split(",")
    .filter((t): t is OAuthClientType => (OAUTH_CLIENT_TYPES as readonly string[]).includes(t));
}

export function metadataCandidates(issuer: string): string[] {
  let u: URL;
  try {
    u = new URL(issuer);
  } catch {
    return [];
  }
  const pathname = u.pathname.replace(/\/$/, "");
  return [
    ...(pathname ? [`${u.origin}/.well-known/oauth-authorization-server${pathname}`] : []),
    `${u.origin}/.well-known/oauth-authorization-server`,
  ];
}

async function getJson(
  url: string,
  opts: { fetcher?: FetcherFn; allowLoopback?: boolean } = {},
): Promise<Record<string, unknown> | null> {
  const fetcher = opts.fetcher ?? publicFetch;
  try {
    const res = await fetcher(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(OAUTH_META_TIMEOUT_MS),
      allowLoopback: opts.allowLoopback,
      timeoutMs: OAUTH_META_TIMEOUT_MS,
    });
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      return null;
    }
    const body = await res.json();
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function discoverClientTypes(
  baseUrl: string,
  opts: { fetcher?: FetcherFn; allowLoopback?: boolean } = {},
): Promise<OAuthClientType[] | null> {
  let target: URL;
  try {
    target = new URL(baseUrl);
  } catch {
    return null;
  }
  let issuer: string | null = null;
  const trimmedPath = target.pathname.replace(/\/$/, "");
  const prmCandidates = trimmedPath
    ? [
        `${target.origin}/.well-known/oauth-protected-resource${trimmedPath}`,
        `${target.origin}/.well-known/oauth-protected-resource`,
      ]
    : [`${target.origin}/.well-known/oauth-protected-resource`];

  for (const prm of prmCandidates) {
    const doc = await getJson(prm, opts);
    const first = Array.isArray(doc?.authorization_servers)
      ? doc!.authorization_servers[0]
      : undefined;
    if (typeof first === "string") {
      issuer = first;
      break;
    }
  }
  for (const url of metadataCandidates(issuer ?? target.origin)) {
    const as = await getJson(url, opts);
    if (as && typeof as.issuer === "string" && typeof as.token_endpoint === "string") {
      return clientTypesFromMetadata(as);
    }
  }
  return null;
}

export const OAUTH_CLIENTS_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;

export function oauthClientsStep(input: {
  methods: string | null | undefined;
  stored: string | null;
  checkedAt: Date | null;
  now: Date;
}): "read" | "clear" | "keep" {
  const oauth = /oauth/i.test(input.methods ?? "");
  if (!oauth) return input.stored !== null ? "clear" : "keep";
  if (!input.checkedAt || input.now.getTime() - input.checkedAt.getTime() >= OAUTH_CLIENTS_RECHECK_MS) {
    return "read";
  }
  return "keep";
}
