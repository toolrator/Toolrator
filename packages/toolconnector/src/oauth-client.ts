import { randomBytes, createHash } from "node:crypto";
import { extractWWWAuthenticateParams } from "@modelcontextprotocol/client";
import type { Logger } from "./config.js";
import {
  OAuthStore,
  TOOLCONNECTOR_CLIENT_ID,
  PASTE_BACK_REDIRECT_URI,
  safeEqual,
  type ClientAuthMethod,
  type ClientSource,
  type LoginClient,
  type OAuthEntry,
  type PendingGrant,
  type StoredClientInformation,
  type StoredTokens,
} from "./oauth-store.js";

// ---------------------------------------------------------------------------
// OAuth 2.1 client (toolconnector)
// ---------------------------------------------------------------------------
//
// Two interactive flows against a discovered authorization server:
//
//  1. RFC 8628 device grant — used when the AS advertises
//     `device_authorization_endpoint` (toolrator.org does). The user opens a
//     URL, enters a short code, approves; the connector polls the token
//     endpoint in the background and completes without any paste-back.
//
//  2. Authorization-code + PKCE with paste-back — the portable fallback for
//     ASs without a device grant. The connector prints the authorization URL;
//     the browser lands on a dead loopback page; the user copies the full
//     redirect URL and gives it back to the agent; completePasteBack()
//     validates `state` (constant-time), validates `iss` (RFC 9207), and
//     exchanges the code with the stored PKCE verifier.
//
// PKCE is the security anchor of flow 2: an intercepted code is useless
// without the verifier, which never leaves the config dir. That parity (with
// the loopback-listener UX) is why no listener is bound.
//
// Which client id a login runs as (MCP 2026-07-28, client registration, in
// the spec's order): the user's own app for that login server, saved in a
// terminal; else the connector's client id metadata document when the login
// server accepts those; else a registration the connector made there earlier;
// else it registers itself (RFC 7591) once and keeps the result. A login
// server that offers none of these gets a clear "use a key, or save your own
// app" answer before the user opens any page. Registering happens only when a
// login is started (a user action), never in the background.

const DISCOVERY_TIMEOUT_MS = 8000;
const CHALLENGE_TIMEOUT_MS = 5000;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const CLIENT_NAME = "toolconnector (Toolrator CLI)";

// ---------------------------------------------------------------------------
// AS metadata discovery
// ---------------------------------------------------------------------------

export interface AsMetadata {
  issuer: string;
  authorization_endpoint?: string;
  token_endpoint: string;
  device_authorization_endpoint?: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  [key: string]: unknown;
}

export interface PrmMetadata {
  resource: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
  [key: string]: unknown;
}

/**
 * What the server says about its login when it is called without one: the
 * `WWW-Authenticate` header of its 401 (RFC 9728 §5.1). It wins over the
 * well-known addresses. Empty when the server answers without a login.
 */
async function loginChallenge(target: URL, logger: Logger): Promise<{ metadataUrl?: string; scopes?: string[] }> {
  try {
    const res = await fetchWithTimeout(target.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "server/discover",
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "server/discover",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "toolconnector", version: "1" } } },
      }),
    }, CHALLENGE_TIMEOUT_MS);
    await res.body?.cancel().catch(() => {});
    if (res.status !== 401) return {};
    const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(res);
    const scopes = scope?.split(/\s+/).filter(Boolean);
    // Over HTTPS, or on the server's own address (a test server on this machine).
    const usable = resourceMetadataUrl && (resourceMetadataUrl.protocol === "https:" || resourceMetadataUrl.origin === target.origin);
    return { ...(usable ? { metadataUrl: resourceMetadataUrl.toString() } : {}), ...(scopes?.length ? { scopes } : {}) };
  } catch (err) {
    logger.debug(`Login challenge probe failed at ${target.origin}: ${String(err)}`);
    return {};
  }
}

/**
 * Where a login server publishes its metadata, in the order of the MCP spec
 * (RFC 8414, then OpenID Connect Discovery), then two addresses some servers
 * use although the spec does not name them.
 */
function metadataAddresses(issuer: URL): string[] {
  const path = issuer.pathname.replace(/\/+$/, "");
  const at = (p: string) => `${issuer.origin}${p}`;
  return [...new Set(path
    ? [
        at(`/.well-known/oauth-authorization-server${path}`),
        at(`/.well-known/openid-configuration${path}`),
        at(`${path}/.well-known/openid-configuration`),
        at(`${path}/.well-known/oauth-authorization-server`),
        at("/.well-known/oauth-authorization-server"),
      ]
    : [at("/.well-known/oauth-authorization-server"), at("/.well-known/openid-configuration")])];
}

/**
 * Discover the AS for an MCP server URL: the Protected Resource Metadata first
 * (RFC 9728: named in the server's 401, else at its well-known addresses), then
 * the AS metadata on the same origin. Returns null when the target shows no
 * OAuth surface at all (caller falls back to legacy).
 */
export async function discoverAsForTarget(
  targetUrl: string,
  logger: Logger,
): Promise<{ as: AsMetadata; resource?: string; scopes?: string[] } | null> {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return null;
  }

  // Candidate PRM locations (RFC 9728 §3.1): the one the server names, then
  // path-inserted, then origin.
  const challenge = await loginChallenge(parsed, logger);
  const prmUrls = [...new Set([
    ...(challenge.metadataUrl ? [challenge.metadataUrl] : []),
    `${parsed.origin}/.well-known/oauth-protected-resource${parsed.pathname.replace(/\/+$/, "")}`,
    `${parsed.origin}/.well-known/oauth-protected-resource`,
  ])];

  let issuers: string[] = [];
  let resource: string | undefined;
  // The scopes the server itself names (its 401, else RFC 9728): what a login to it asks for.
  let scopes = challenge.scopes;

  for (const prmUrl of prmUrls) {
    try {
      const res = await fetchWithTimeout(prmUrl, { method: "GET" }, DISCOVERY_TIMEOUT_MS);
      if (res.ok) {
        const prm = (await res.json()) as PrmMetadata;
        const named = Array.isArray(prm.authorization_servers) ? prm.authorization_servers.filter((u): u is string => typeof u === "string" && !!u) : [];
        if (named.length) {
          // A server that names another server's address here could have the user
          // sign in there and collect the login for itself (RFC 9728 §3.3).
          if (typeof prm.resource === "string" && !sameOriginUrl(prm.resource, parsed.origin)) {
            logger.warn(`Login metadata at ${prmUrl} is for another server (${prm.resource}); not used (RFC 9728 §3.3)`);
            continue;
          }
          issuers = named.slice(0, 3);
          resource = typeof prm.resource === "string" ? prm.resource : `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
          if (!scopes?.length && Array.isArray(prm.scopes_supported)) scopes = prm.scopes_supported.filter((s): s is string => typeof s === "string" && !!s.trim());
          break;
        }
      }
    } catch (err) {
      logger.debug(`PRM probe failed at ${prmUrl}: ${String(err)}`);
    }
  }

  // No PRM → try the AS metadata on the target's own origin (self-hosted ASs).
  if (!issuers.length) {
    const direct = `${parsed.origin}/.well-known/oauth-authorization-server`;
    try {
      const res = await fetchWithTimeout(direct, { method: "GET" }, DISCOVERY_TIMEOUT_MS);
      if (res.ok) {
        const as = (await res.json()) as AsMetadata;
        if (as.issuer && as.token_endpoint) {
          if (sameIssuer(as.issuer, parsed.origin)) return { as };
          logger.warn(`Login metadata at ${direct} names another issuer (${as.issuer}); not used (RFC 8414 §3.3)`);
        }
      }
    } catch (err) {
      logger.debug(`AS metadata probe failed at ${direct}: ${String(err)}`);
    }
    return null;
  }

  // PRM named the login server (more than one is rare): the first that answers.
  for (const issuer of issuers) {
    let asUrl: URL;
    try {
      asUrl = new URL(issuer);
    } catch {
      continue;
    }
    for (const candidate of metadataAddresses(asUrl)) {
      try {
        const res = await fetchWithTimeout(candidate, { method: "GET" }, DISCOVERY_TIMEOUT_MS);
        if (res.ok) {
          const as = (await res.json()) as AsMetadata;
          if (as.issuer && as.token_endpoint) {
            // RFC 8414 §3.3: the metadata must name the issuer it was fetched for,
            // or a login server could pass off another one's endpoints (mix-up).
            if (sameIssuer(as.issuer, issuer)) return { as, resource, ...(scopes?.length ? { scopes } : {}) };
            logger.warn(`Login metadata at ${candidate} names another issuer (${as.issuer}, expected ${issuer}); not used (RFC 8414 §3.3)`);
          }
        }
      } catch (err) {
        logger.debug(`AS metadata fetch failed at ${candidate}: ${String(err)}`);
      }
    }
  }
  return null;
}

function sameOriginUrl(url: string, origin: string): boolean {
  try { return new URL(url).origin === origin; } catch { return false; }
}

/** Issuer identifiers compared as RFC 8414 asks: identical, apart from one trailing slash. */
export function sameIssuer(a: string, b: string): boolean {
  const norm = (v: string) => v.trim().replace(/\/$/, "");
  return norm(a) === norm(b);
}

// ---------------------------------------------------------------------------
// Which client a login server accepts
// ---------------------------------------------------------------------------

/** The login server states that it accepts client id metadata documents (the connector's own id, a URL). */
export function acceptsMetadataDocument(as: AsMetadata): boolean {
  return as.client_id_metadata_document_supported === true;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

/**
 * Where the connector can register itself (RFC 7591), or undefined. HTTPS only;
 * plain HTTP only when the login server itself runs on this machine.
 */
export function registrationEndpoint(as: AsMetadata): string | undefined {
  if (typeof as.registration_endpoint !== "string") return undefined;
  try {
    const u = new URL(as.registration_endpoint);
    if (u.username || u.password) return undefined;
    if (u.protocol === "https:") return u.toString();
    const issuer = new URL(as.issuer);
    if (u.protocol === "http:" && isLoopbackHost(u.hostname) && issuer.protocol === "http:" && isLoopbackHost(issuer.hostname)) return u.toString();
  } catch {
    /* not a URL */
  }
  return undefined;
}

/** Can a login to this server work without the user's own app (metadata document or registration)? */
export function canSignInWithoutApp(as: AsMetadata): boolean {
  return acceptsMetadataDocument(as) || registrationEndpoint(as) !== undefined;
}

/** The terminal command that saves the user's own app (client id) for a server's login. */
export function oauthAppCommand(target: string): string {
  return `npx -y @toolrator/toolconnector oauth-app set ${target} <client-id>`;
}

/** What the agent tells the user when the login server refused the user's own app. */
export function ownAppRefusedStep(target: string): string {
  return `The login server refused the app the user saved for it (wrong client id or secret, or the app does not allow this kind of login). Ask the user to check the app's settings and save it again in a terminal: \`${oauthAppCommand(target)}\` (add --secret if it has one).`;
}

/**
 * What the agent tells the user when a login server accepts only apps
 * registered with it in advance. Said before any page is opened.
 */
export function ownAppStep(target: string): string {
  return `This server's login accepts only apps registered with it in advance (no client id metadata documents, no registration), so the connector cannot sign in by itself. Use a key or token for this server if it offers one, or pick another result. If the user has registered their own OAuth app at that login (callback URL ${PASTE_BACK_REDIRECT_URI}), they can save its client id in a terminal on the machine this connector runs on, never in this chat: \`${oauthAppCommand(target)}\`, then start the login again.`;
}

// ---------------------------------------------------------------------------
// Flows
// ---------------------------------------------------------------------------

export interface DeviceFlowStart {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}

export interface StartResult {
  kind: "device" | "paste-back";
  /** Device: what the agent relays to the user. Paste-back: the authorize URL. */
  instructions: string;
  /** Populated when the AS metadata advertises the scopes we requested. */
  scope: string;
  /** Device only: RFC 8628 §3.2 minimum poll interval in seconds. */
  interval?: number;
  /** The client id the login runs as, and where it came from. */
  clientSource: ClientSource;
}

/**
 * Who is asking whom, in one line the agent passes on to the user: the server the
 * connector is being signed in to, and the host of the page the user is about to open.
 * The login page is run by the server's authorization server, which can be another
 * host than the server itself (a shared identity provider), so both are named and
 * the user can see at a glance whether the page is the one they expect.
 */
export function describeLoginParties(target: string, loginUrl: string, scope?: string): string {
  const host = (u: string): string => {
    try { return new URL(u).host; } catch { return u; }
  };
  const server = host(target);
  const page = host(loginUrl);
  const scopeText = scope ? ` Access requested: ${scope}.` : "";
  return page === server
    ? `This signs the connector in to ${server}; the login page belongs to the same host.${scopeText}`
    : `This signs the connector in to ${server}. The login page is on ${page}, a different host (the server's login provider): continue only if you expect that.${scopeText}`;
}

export class OAuthFlowError extends Error {
  readonly kind: string;
  /** What the agent should do next, when the connector knows it. */
  readonly step?: string;
  constructor(kind: string, message: string, step?: string) {
    super(message);
    this.kind = kind;
    this.step = step;
  }
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url").slice(0, 64);
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge };
}

interface ChosenClient {
  client: StoredClientInformation;
  source: ClientSource;
  /** Grant types the client may use; undefined = not restricted by us. */
  grants?: string[];
}

const AUTH_METHODS: readonly ClientAuthMethod[] = ["none", "client_secret_basic", "client_secret_post"];
const isAuthMethod = (v: unknown): v is ClientAuthMethod => typeof v === "string" && (AUTH_METHODS as readonly string[]).includes(v);

function supportedAuthMethods(as: AsMetadata): string[] {
  const m = as.token_endpoint_auth_methods_supported;
  return Array.isArray(m) ? m.filter((x): x is string => typeof x === "string") : [];
}

/** For a client with a secret: how the token endpoint wants it (RFC 8414: basic is the default). */
function secretMethod(as: AsMetadata): ClientAuthMethod {
  const supported = supportedAuthMethods(as);
  if (!supported.length || supported.includes("client_secret_basic")) return "client_secret_basic";
  if (supported.includes("client_secret_post")) return "client_secret_post";
  return "client_secret_basic";
}

/** A short, single-line excerpt of a login server's error, for the agent. */
function serverError(body: Record<string, unknown>, status: number): string {
  const code = typeof body.error === "string" ? body.error : `HTTP ${status}`;
  const desc = typeof body.error_description === "string" ? `: ${body.error_description}` : "";
  return `${code}${desc}`.replace(/[\r\n]+/g, " ").slice(0, 300);
}

function secretExpired(c: LoginClient): boolean {
  const at = c.client_secret_expires_at;
  return typeof at === "number" && at > 0 && at * 1000 <= Date.now() + 60_000;
}

/**
 * A token-endpoint request as `client`: the client proves itself the way it was
 * registered (RFC 6749 §2.3): a public client sends only its id; one with a
 * secret sends it in a Basic header (as the MCP SDK does, so its refreshes and
 * ours agree) or in the body.
 */
export function tokenRequest(client: StoredClientInformation, params: Record<string, string>): RequestInit {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    // Some login servers (GitHub) answer form-encoded unless asked for JSON.
    Accept: "application/json",
  };
  const body = new URLSearchParams(params);
  const secret = typeof client.client_secret === "string" && client.client_secret ? client.client_secret : undefined;
  const method = secret ? client.token_endpoint_auth_method ?? "client_secret_basic" : "none";
  if (method === "client_secret_basic" && secret) {
    headers.Authorization = `Basic ${Buffer.from(`${client.client_id}:${secret}`, "utf8").toString("base64")}`;
  } else {
    body.set("client_id", client.client_id);
    if (method === "client_secret_post" && secret) body.set("client_secret", secret);
  }
  return { method: "POST", headers, body: body.toString() };
}

/** The client a stored login was made with (entries from before 3.11 carry only the id). */
function entryClient(entry: OAuthEntry): StoredClientInformation {
  const info = entry.clientInformation;
  return info && typeof info.client_id === "string" ? info : { client_id: entry.clientId || TOOLCONNECTOR_CLIENT_ID };
}

/**
 * Register the connector at a login server (RFC 7591). A public client when the
 * server allows that ("none"), otherwise one with a secret; native, with the
 * paste-back address as its only redirect; the device grant too when the
 * server offers one (asked again without it if the server refuses).
 */
interface Registration {
  client_id: string;
  client_secret?: string;
  token_endpoint_auth_method: ClientAuthMethod;
  client_secret_expires_at?: number;
  grant_types: string[];
}

async function registerAt(endpoint: string, as: AsMetadata): Promise<Registration> {
  const supported = supportedAuthMethods(as);
  const method: ClientAuthMethod = !supported.length || supported.includes("none") ? "none" : secretMethod(as);
  const grantsSupported = Array.isArray(as.grant_types_supported) ? (as.grant_types_supported as unknown[]) : [];
  const wantDevice = Boolean(as.device_authorization_endpoint) && (!grantsSupported.length || grantsSupported.includes(DEVICE_GRANT));

  const attempt = async (device: boolean) => {
    const grant_types = ["authorization_code", "refresh_token", ...(device ? [DEVICE_GRANT] : [])];
    const res = await fetchWithTimeout(
      endpoint,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          client_name: CLIENT_NAME,
          client_uri: "https://toolrator.org",
          redirect_uris: [PASTE_BACK_REDIRECT_URI],
          grant_types,
          response_types: ["code"],
          token_endpoint_auth_method: method,
          // MCP 2026-07-28: a local client with a loopback redirect is "native".
          application_type: "native",
        }),
      },
      DISCOVERY_TIMEOUT_MS,
    );
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { res, body, grant_types };
  };

  let r = await attempt(wantDevice);
  if (!r.res.ok && wantDevice && r.res.status >= 400 && r.res.status < 500) r = await attempt(false);
  const host = new URL(endpoint).host;
  if (!r.res.ok) {
    throw new OAuthFlowError(
      "registration_failed",
      `The login server ${host} refused to register the connector (${serverError(r.body, r.res.status)}).`,
      "This server's login does not work with toolconnector. Use a key or token for this server if it offers one, or another result.",
    );
  }
  const clientId = r.body.client_id;
  if (typeof clientId !== "string" || !clientId || clientId.length > 2048 || /[\u0000-\u001f]/.test(clientId)) {
    throw new OAuthFlowError("registration_failed", `The login server ${host} answered the registration without a usable client id.`);
  }
  const secret = typeof r.body.client_secret === "string" && r.body.client_secret ? r.body.client_secret : undefined;
  const stated = isAuthMethod(r.body.token_endpoint_auth_method) ? r.body.token_endpoint_auth_method : undefined;
  const authMethod: ClientAuthMethod = secret
    ? stated && stated !== "none" ? stated : secretMethod(as)
    : "none";
  const grants = Array.isArray(r.body.grant_types)
    ? (r.body.grant_types as unknown[]).filter((g): g is string => typeof g === "string")
    : r.grant_types;
  return {
    client_id: clientId,
    ...(secret ? { client_secret: secret } : {}),
    token_endpoint_auth_method: authMethod,
    ...(typeof r.body.client_secret_expires_at === "number" ? { client_secret_expires_at: r.body.client_secret_expires_at } : {}),
    grant_types: grants,
  };
}

export class OAuthClient {
  private readonly logger: Logger;
  private readonly store: OAuthStore;

  constructor(store: OAuthStore, logger: Logger) {
    this.store = store;
    this.logger = logger;
  }

  /**
   * Can a login at this server work: the user's own app, the metadata
   * document, a kept registration, or a registration endpoint.
   */
  async canSignIn(as: AsMetadata): Promise<boolean> {
    if (canSignInWithoutApp(as)) return true;
    const kept = (await this.store.allClients()).filter((c) => c.issuer === as.issuer);
    return kept.some((c) => c.source === "user" || !secretExpired(c));
  }

  /** The client a login at `as` runs as (see the header for the order). Registers when that is the only way. */
  private async chooseClient(as: AsMetadata, target: string, knownToWork: boolean): Promise<ChosenClient> {
    const own = await this.store.getClient(as.issuer, "user");
    if (own) {
      return {
        client: {
          client_id: own.client_id,
          ...(own.client_secret ? { client_secret: own.client_secret, token_endpoint_auth_method: secretMethod(as) } : { token_endpoint_auth_method: "none" as const }),
        },
        source: "user",
      };
    }
    if (knownToWork || acceptsMetadataDocument(as)) {
      return { client: { client_id: TOOLCONNECTOR_CLIENT_ID }, source: "metadata_document" };
    }
    const kept = await this.store.getClient(as.issuer, "registered");
    if (kept && !secretExpired(kept)) {
      return { client: pickClientFields(kept), source: "registered", grants: kept.grant_types };
    }
    const endpoint = registrationEndpoint(as);
    if (!endpoint) {
      throw new OAuthFlowError("no_client_for_login", `The login server ${hostOf(as.issuer)} accepts only apps registered with it in advance.`, ownAppStep(target));
    }
    const registered = await registerAt(endpoint, as);
    const saved: LoginClient = { ...registered, issuer: as.issuer, source: "registered", saved_at: new Date().toISOString() };
    await this.store.saveClient(saved);
    this.logger.info(`Registered the connector at the login server ${hostOf(as.issuer)} (kept for later logins there).`);
    return { client: pickClientFields(saved), source: "registered", grants: saved.grant_types };
  }

  /**
   * Begin an interactive login for `target`. Prefers the device grant when
   * the AS advertises one (and the client may use it); otherwise prepares the
   * paste-back flow. Both write a pending grant which complete*() consumes.
   *
   * Without `scopes` the login asks for what the server itself names (its
   * protected-resource metadata), or for no particular scope: never for
   * another service's permissions. `knownToWork` marks the connector's own
   * login server, which always runs as the metadata document.
   */
  async startLogin(target: string, scopes?: string[], opts: { knownToWork?: boolean } = {}): Promise<StartResult> {
    const discovered = await discoverAsForTarget(target, this.logger);
    if (!discovered) {
      throw new OAuthFlowError(
        "no_oauth",
        `No OAuth authorization server discovered for ${target} (no PRM, no AS metadata).`,
      );
    }
    const { as, resource } = discovered;
    const wanted = [...(scopes ?? discovered.scopes ?? [])];
    // A login server that lists "offline_access" gives out a login that lasts only when asked for it.
    if (!scopes && wanted.length && Array.isArray(as.scopes_supported) && as.scopes_supported.includes("offline_access") && !wanted.includes("offline_access")) {
      wanted.push("offline_access");
    }
    const scope = wanted.join(" ");
    const forPending = {
      tokenEndpoint: as.token_endpoint,
      ...(as.authorization_response_iss_parameter_supported === true ? { issRequired: true } : {}),
    };

    for (let attempt = 0; ; attempt++) {
      const chosen = await this.chooseClient(as, target, Boolean(opts.knownToWork));
      const deviceAllowed = !chosen.grants || chosen.grants.includes(DEVICE_GRANT);

      if (as.device_authorization_endpoint && deviceAllowed) {
        const params: Record<string, string> = {
          ...(scope ? { scope } : {}),
          ...(resource ? { resource } : {}),
        };
        const res = await fetchWithTimeout(as.device_authorization_endpoint, tokenRequest(chosen.client, params), DISCOVERY_TIMEOUT_MS);
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const refused = !res.ok || typeof body.device_code !== "string";
        if (refused && attempt === 0 && chosen.source === "registered" && body.error === "invalid_client") {
          // The login server forgot the connector's registration: register anew, once.
          await this.store.removeClient(as.issuer, "registered");
          continue;
        }
        // The user's own app (or a registration) may not use the device grant: try the browser flow.
        const tryPasteBack = refused && chosen.source !== "metadata_document" && Boolean(as.authorization_endpoint)
          && (body.error === "unauthorized_client" || body.error === "device_flow_disabled");
        if (refused && !tryPasteBack) {
          throw new OAuthFlowError(
            "device_start_failed",
            `Device authorization failed (${serverError(body, res.status)}).`,
            chosen.source === "user" && body.error === "invalid_client" ? ownAppRefusedStep(target) : undefined,
          );
        }
        if (!refused) {
          const flow = body as unknown as DeviceFlowStart;
          const pending: PendingGrant = {
            target,
            state: "",
            issuer: as.issuer,
            client: chosen.client,
            clientSource: chosen.source,
            ...forPending,
            ...(resource ? { resource } : {}),
            deviceCode: flow.device_code,
            userCode: flow.user_code,
            createdAt: Date.now(),
            expiresAt: Date.now() + (flow.expires_in ?? 900) * 1000,
          };
          await this.store.setPendingGrant(pending);
          const lines = [
            `Open this URL in a browser and approve the sign-in:`,
            `  ${flow.verification_uri_complete || flow.verification_uri}`,
            describeLoginParties(target, flow.verification_uri_complete || flow.verification_uri, scope),
            ``,
            `If the page asks for a code, enter: ${flow.user_code}`,
            ``,
            `The connector polls in the background and finishes automatically.`,
          ];
          return { kind: "device", instructions: lines.join("\n"), scope, interval: flow.interval, clientSource: chosen.source };
        }
      }

      // Paste-back flow (authorization code + PKCE).
      if (!as.authorization_endpoint) {
        throw new OAuthFlowError(
          "no_authorization_endpoint",
          `AS at ${as.issuer} advertises neither device_authorization_endpoint nor authorization_endpoint.`,
        );
      }
      if (Array.isArray(as.code_challenge_methods_supported) && !as.code_challenge_methods_supported.includes("S256")) {
        throw new OAuthFlowError("no_pkce", `The login server ${hostOf(as.issuer)} does not support the protection a login needs (PKCE with S256).`);
      }
      const { verifier, challenge } = pkcePair();
      const state = randomBytes(16).toString("base64url");
      const authorizeUrl = new URL(as.authorization_endpoint);
      authorizeUrl.searchParams.set("response_type", "code");
      authorizeUrl.searchParams.set("client_id", chosen.client.client_id);
      authorizeUrl.searchParams.set("redirect_uri", PASTE_BACK_REDIRECT_URI);
      if (scope) authorizeUrl.searchParams.set("scope", scope);
      // OpenID Connect: a lasting login needs the user's explicit approval.
      if (wanted.includes("offline_access")) authorizeUrl.searchParams.set("prompt", "consent");
      authorizeUrl.searchParams.set("state", state);
      authorizeUrl.searchParams.set("code_challenge", challenge);
      authorizeUrl.searchParams.set("code_challenge_method", "S256");
      if (resource) authorizeUrl.searchParams.set("resource", resource);

      const pending: PendingGrant = {
        target,
        state,
        issuer: as.issuer,
        client: chosen.client,
        clientSource: chosen.source,
        ...forPending,
        ...(resource ? { resource } : {}),
        codeVerifier: verifier,
        createdAt: Date.now(),
        expiresAt: Date.now() + 10 * 60 * 1000,
      };
      await this.store.setPendingGrant(pending);

      const instructions = [
        `Open this URL in a browser and approve the sign-in:`,
        `  ${authorizeUrl.toString()}`,
        describeLoginParties(target, authorizeUrl.toString(), scope),
        ``,
        `After approving, the browser lands on a page that will not load`,
        `(a local address). Copy the FULL URL from the address bar and give`,
        `it back to complete the sign-in (manage_auth action "complete_oauth").`,
      ].join("\n");
      return { kind: "paste-back", instructions, scope, clientSource: chosen.source };
    }
  }

  /** A registration the login server no longer knows is dropped, so the next login registers anew. */
  private async forgetDeadRegistration(pending: PendingGrant, error: unknown): Promise<boolean> {
    if (pending.clientSource !== "registered" || (error !== "invalid_client" && error !== "unauthorized_client")) return false;
    await this.store.removeClient(pending.issuer, "registered");
    return true;
  }

  /**
   * Complete a paste-back flow: validate state (constant-time), validate iss
   * (RFC 9207), exchange the code with the stored PKCE verifier, persist.
   */
  async completePasteBack(redirectUrl: string): Promise<OAuthEntry> {
    const pending = await this.store.getPendingGrant();
    if (!pending || !pending.codeVerifier) {
      throw new OAuthFlowError(
        "no_pending_flow",
        `No authorization flow is waiting to be completed. Run manage_auth action "start_oauth" first.`,
      );
    }

    let url: URL;
    try {
      url = new URL(redirectUrl);
    } catch {
      throw new OAuthFlowError("bad_redirect", `The pasted value is not a valid URL.`, "Ask the user for the FULL address from the browser's address bar after approving (it starts with http://127.0.0.1:49152/callback), then call complete_oauth again. The login is still waiting.");
    }
    // CSRF guard: state must match what we generated, constant-time.
    const returnedState = url.searchParams.get("state");
    const stateMismatch = () => new OAuthFlowError("state_mismatch", `state mismatch — aborting (possible CSRF). Start over.`,
      `This address belongs to another or an older login attempt, so the login was stopped. Call manage_auth start_oauth again for ${pending.target} and give the user the new link; only the address from that new login works.`);
    if (returnedState !== null && (!pending.state || !safeEqual(returnedState, pending.state))) {
      await this.store.clearPendingGrant();
      throw stateMismatch();
    }
    // RFC 9207: a login server that names itself in the address must be the one
    // this login started at. Checked before anything else in the address is used.
    const iss = url.searchParams.get("iss");
    if (iss !== null && !safeEqual(iss, pending.issuer)) {
      await this.store.clearPendingGrant();
      throw new OAuthFlowError("issuer_mismatch", `iss mismatch — aborting (possible mix-up attack). Start over.`,
        `The address came from a different login server than the one this login started at, so it was refused. Start the login again with manage_auth start_oauth; if this happens again, tell the user and do not continue.`);
    }
    const error = url.searchParams.get("error");
    if (error) {
      const desc = url.searchParams.get("error_description") || "";
      await this.store.clearPendingGrant();
      const dropped = await this.forgetDeadRegistration(pending, error);
      throw new OAuthFlowError(
        "authorization_denied",
        `Authorization failed: ${error} ${desc}`.trim(),
        dropped ? `The login server no longer knows the connector's registration. Start the login again: the connector registers anew.` : undefined,
      );
    }
    const code = url.searchParams.get("code");
    if (!code) {
      throw new OAuthFlowError("bad_redirect", `The pasted URL carries no authorization code.`);
    }
    if (returnedState === null) {
      await this.store.clearPendingGrant();
      throw stateMismatch();
    }
    if (iss === null && pending.issRequired) {
      throw new OAuthFlowError("bad_redirect", `The pasted address is cut off: this login server also names itself in it ("iss"), and that part is missing.`,
        "Ask the user for the FULL address from the browser's address bar after approving, then call complete_oauth again. The login is still waiting.");
    }

    const tokenEndpoint = pending.tokenEndpoint ?? await this.tokenEndpointFor(pending.target, pending.issuer);
    if (!tokenEndpoint) {
      throw new OAuthFlowError("discovery_lost", `Authorization server metadata is no longer reachable.`);
    }

    const client = pending.client ?? { client_id: TOOLCONNECTOR_CLIENT_ID };
    const res = await fetchWithTimeout(
      tokenEndpoint,
      tokenRequest(client, {
        grant_type: "authorization_code",
        code,
        redirect_uri: PASTE_BACK_REDIRECT_URI,
        code_verifier: pending.codeVerifier,
        // MCP: the resource goes in the token request too (RFC 8707).
        ...(pending.resource ? { resource: pending.resource } : {}),
      }),
      DISCOVERY_TIMEOUT_MS,
    );
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof body.access_token !== "string") {
      const dropped = await this.forgetDeadRegistration(pending, body.error);
      if (dropped) await this.store.clearPendingGrant();
      throw new OAuthFlowError(
        "exchange_failed",
        `Token exchange failed (${serverError(body, res.status)}).`,
        dropped
          ? `The login server no longer knows the connector's registration. Start the login again: the connector registers anew.`
          : pending.clientSource === "user" && body.error === "invalid_client" ? ownAppRefusedStep(pending.target) : undefined,
      );
    }
    const entry = await this.store.consumePendingGrant(body as unknown as StoredTokens, pending.issuer);
    if (!entry) {
      throw new OAuthFlowError("no_pending_flow", `Pending flow vanished while completing.`);
    }
    return entry;
  }

  /**
   * Poll a pending device grant once. Returns the entry on success, null
   * when there is no pending device grant, and distinguishes `slow_down` so
   * the caller can increase its interval as RFC 8628 §3.5 requires.
   */
  async pollDeviceGrantOnce(): Promise<OAuthEntry | "pending" | "slow_down" | null> {
    const pending = await this.store.getPendingGrant();
    if (!pending?.deviceCode) return null;
    const tokenEndpoint = pending.tokenEndpoint ?? await this.tokenEndpointFor(pending.target, pending.issuer);
    if (!tokenEndpoint) throw new OAuthFlowError("discovery_lost", `Authorization server unreachable.`);

    const res = await fetchWithTimeout(
      tokenEndpoint,
      tokenRequest(pending.client ?? { client_id: TOOLCONNECTOR_CLIENT_ID }, {
        grant_type: DEVICE_GRANT,
        device_code: pending.deviceCode,
        ...(pending.resource ? { resource: pending.resource } : {}),
      }),
      DISCOVERY_TIMEOUT_MS,
    );
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;

    // Some login servers (GitHub) answer "still waiting" with HTTP 200 and an error field.
    if (res.ok && typeof body.access_token === "string") {
      const tokens = body as unknown as StoredTokens;
      const entry = await this.store.consumePendingGrant(tokens, pending.issuer);
      return entry;
    }
    const errCode = String(body.error ?? "");
    if (errCode === "authorization_pending") return "pending";
    if (errCode === "slow_down") return "slow_down";
    if (errCode === "expired_token" || errCode === "access_denied") {
      await this.store.clearPendingGrant();
      throw new OAuthFlowError(errCode, `Device flow ended: ${errCode}`);
    }
    throw new OAuthFlowError("token_error", `Token endpoint error: ${errCode || res.status}`);
  }

  /**
   * Refresh the stored tokens for an issuer. Returns the refreshed entry or
   * null when there is no refresh token / the AS rejected it (caller should
   * then drop the entry and require a fresh login). Callers at the same time
   * share one renewal: a refresh token works once.
   */
  refresh(issuer: string, target: string): Promise<OAuthEntry | null> {
    const key = `${issuer} ${target}`;
    let running = this.refreshing.get(key);
    if (!running) {
      running = this.refreshOnce(issuer, target).finally(() => this.refreshing.delete(key));
      this.refreshing.set(key, running);
    }
    return running;
  }
  private readonly refreshing = new Map<string, Promise<OAuthEntry | null>>();

  /** The access token of the newest login stored for a target `wanted` accepts, renewed first when it has run out. */
  async freshAccessToken(wanted: (target: string) => boolean): Promise<string | undefined> {
    const entry = (await this.store.allEntries().catch(() => [] as OAuthEntry[]))
      .filter((e) => e.tokens?.access_token && wanted(e.target))
      .sort((a, b) => (b.savedAt > a.savedAt ? 1 : -1))[0];
    if (!entry) return undefined;
    const ranOut = entry.expiresAt !== undefined && entry.expiresAt - 60_000 < Date.now();
    return (ranOut ? (await this.refresh(entry.issuer, entry.target))?.tokens?.access_token : undefined) ?? entry.tokens?.access_token;
  }

  private async refreshOnce(issuer: string, target: string): Promise<OAuthEntry | null> {
    const entry = await this.store.findEntry(issuer, target);
    if (!entry?.tokens?.refresh_token) return null;
    const discovered = await discoverAsForTarget(target, this.logger);
    // A refresh token goes only to the login server that issued it, never to one
    // the MCP server names later.
    if (!discovered || !sameIssuer(discovered.as.issuer, issuer)) return null;
    const tokenEndpoint = discovered.as.token_endpoint;

    try {
      const res = await fetchWithTimeout(
        tokenEndpoint,
        tokenRequest(entryClient(entry), {
          grant_type: "refresh_token",
          refresh_token: entry.tokens.refresh_token,
          ...(discovered.resource ? { resource: discovered.resource } : {}),
        }),
        DISCOVERY_TIMEOUT_MS,
      );
      if (!res.ok) {
        // Another running connector (a second chat of the same app) may have renewed it first.
        const now = await this.store.findEntry(issuer, target);
        return now?.tokens?.access_token && now.tokens.access_token !== entry.tokens.access_token ? now : null;
      }
      const body = (await res.json()) as Record<string, unknown>;
      if (!body.access_token) return null;
      const tokens: StoredTokens = {
        ...entry.tokens,
        ...(body as unknown as StoredTokens),
      };
      const refreshed: OAuthEntry = {
        ...entry,
        tokens,
        expiresAt: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined,
        savedAt: new Date().toISOString(),
      };
      await this.store.upsertEntry(refreshed);
      return refreshed;
    } catch (err) {
      this.logger.debug(`OAuth refresh failed for ${issuer}: ${String(err)}`);
      return null;
    }
  }

  /** The token endpoint of the login server a login started at; undefined when the MCP server names another one now. */
  private async tokenEndpointFor(target: string, issuer: string): Promise<string | undefined> {
    const found = await discoverAsForTarget(target, this.logger);
    return found && sameIssuer(found.as.issuer, issuer) ? found.as.token_endpoint : undefined;
  }

  /** Drop stored credentials for an issuer (RFC 7009 revocation is best-effort and not required). */
  async revoke(issuer: string, target?: string): Promise<boolean> {
    return this.store.removeEntry(issuer, target);
  }
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/** The fields a token request needs; nothing about where the client came from. */
function pickClientFields(c: LoginClient): StoredClientInformation {
  return {
    client_id: c.client_id,
    ...(c.client_secret ? { client_secret: c.client_secret } : {}),
    ...(c.token_endpoint_auth_method ? { token_endpoint_auth_method: c.token_endpoint_auth_method } : {}),
  };
}

// ---------------------------------------------------------------------------
// HTTP helper
// ---------------------------------------------------------------------------

export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Token, device-code and PKCE POST bodies must never be replayed to a
    // redirect destination. Authorization metadata should name the final URL.
    return await fetch(url, { ...init, redirect: init.method?.toUpperCase() === "POST" ? "error" : init.redirect, signal: controller.signal });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`Request timed out after ${timeoutMs}ms: ${url}`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// SDK adapter (OAuthClientProvider shape) — used by mcp-client.ts
// ---------------------------------------------------------------------------

export interface ProviderDeps {
  store: OAuthStore;
  logger: Logger;
  target: string;
}

/**
 * Build an object satisfying the MCP SDK's OAuthClientProvider interface for
 * one target. Persisted through the store; tokens(ctx) follows SEP-2352:
 * with ctx → matching issuer, without ctx → most-recent entry for the target.
 *
 * The SDK uses it only to attach and refresh a stored login. It must never
 * register a client by itself: clientInformation() always names the client
 * the stored tokens were issued to (stamped with its issuer), and there is no
 * saveClientInformation, so the SDK cannot store a registration of its own.
 * A login server the stored login does not belong to means a new login.
 */
export function buildSdkProvider(deps: ProviderDeps): {
  redirectUrl: string;
  clientMetadata: Record<string, unknown>;
  clientInformation: (ctx?: { issuer: string }) => Promise<StoredClientInformation & { issuer: string }>;
  tokens: (ctx?: { issuer: string }) => Promise<StoredTokens | undefined>;
  saveTokens: (tokens: StoredTokens, ctx?: { issuer: string }) => Promise<void>;
  redirectToAuthorization: (authorizationUrl: URL) => void;
  saveCodeVerifier: (verifier: string) => Promise<void>;
  codeVerifier: () => Promise<string>;
  invalidateCredentials: (scope: "all" | "client" | "tokens" | "verifier" | "discovery") => Promise<void>;
  state: () => string;
} {
  const { store, logger, target } = deps;
  // The scopes the server asked for with its refusal: a login without them would be refused again.
  const interactive = (scope?: string) => {
    const scopes = (scope ?? "").split(/\s+/).filter((s) => /^[\x21\x23-\x5b\x5d-\x7e]{1,100}$/.test(s)).slice(0, 20);
    return new OAuthFlowError(
      "interactive_required",
      `Server requires interactive authorization. Run manage_auth with action "start_oauth" for ${target}${scopes.length ? ` with scopes ${JSON.stringify(scopes)}` : ""}.`,
    );
  };
  return {
    redirectUrl: PASTE_BACK_REDIRECT_URI,
    clientMetadata: {
      client_name: CLIENT_NAME,
      client_uri: "https://toolrator.org",
      redirect_uris: [PASTE_BACK_REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "native",
    },
    clientInformation: async (ctx?: { issuer: string }) => {
      const entry = await store.findEntry(ctx?.issuer, target);
      // No login at this login server: never let the SDK register one in the background.
      if (!entry || !entry.issuer) throw interactive();
      return { ...entryClient(entry), issuer: entry.issuer };
    },
    tokens: async (ctx?: { issuer: string }) => {
      const entry = await store.findEntry(ctx?.issuer, target);
      return entry?.tokens;
    },
    saveTokens: async (tokens, ctx?: { issuer: string }) => {
      const entry = (await store.findEntry(ctx?.issuer, target)) ?? {
        issuer: ctx?.issuer ?? "",
        target,
        clientId: TOOLCONNECTOR_CLIENT_ID,
        savedAt: new Date().toISOString(),
      };
      entry.tokens = tokens;
      entry.expiresAt = tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined;
      entry.savedAt = new Date().toISOString();
      await store.upsertEntry(entry);
    },
    // The connector never opens a browser from inside a tool call. Interactive
    // authorization happens through manage_auth; onUnauthorized-driven
    // redirects therefore abort (the transport surfaces UnauthorizedError and
    // the tool layer reports it).
    redirectToAuthorization: (authorizationUrl: URL) => {
      logger.debug(`OAuth redirect requested (suppressed, stdio): ${authorizationUrl.origin}${authorizationUrl.pathname}`);
      throw interactive(authorizationUrl.searchParams.get("scope") ?? undefined);
    },
    saveCodeVerifier: async (verifier) => {
      const pending = await store.getPendingGrant();
      await store.setPendingGrant({
        target,
        state: pending?.state ?? "",
        issuer: pending?.issuer ?? "",
        codeVerifier: verifier,
        createdAt: Date.now(),
        expiresAt: Date.now() + 10 * 60 * 1000,
      });
    },
    codeVerifier: async () => {
      const pending = await store.getPendingGrant();
      if (!pending?.codeVerifier) throw new OAuthFlowError("no_verifier", `No PKCE verifier stored.`);
      return pending.codeVerifier;
    },
    invalidateCredentials: async (scope) => {
      const entry = await store.findEntry(undefined, target);
      if (!entry) return;
      if (scope === "all" || scope === "client") {
        // The login server refused the client itself: if it was the connector's
        // registration there, drop it too, so the next login registers anew.
        const kept = await store.getClient(entry.issuer, "registered");
        if (kept && kept.client_id === entryClient(entry).client_id) await store.removeClient(entry.issuer, "registered");
      }
      if (scope === "all" || scope === "tokens" || scope === "client") {
        await store.removeEntry(entry.issuer, target);
      }
    },
    state: () => randomBytes(16).toString("base64url"),
  };
}
