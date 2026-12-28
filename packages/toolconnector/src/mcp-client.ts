import { Client, StreamableHTTPClientTransport, SSEClientTransport } from "@modelcontextprotocol/client";
import type { Logger } from "./config.js";
import { TOOLCONNECTOR_VERSION } from "./config.js";
import { OAuthStore, maskToken } from "./oauth-store.js";
import { buildSdkProvider } from "./oauth-client.js";
import { HostKeyStore } from "./host-keys.js";
import { isBlockedPrivateTarget } from "./public-target.js";
import { z } from "zod";

/**
 * How long a call to another server may take. Below the ~60 s many agent apps
 * allow a whole tool call: the connector must answer first, or the agent never
 * sees why the call failed (nor that a write may have run).
 */
export const REMOTE_CALL_TIMEOUT_MS = 45_000;

export interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

export class McpCache {
  private cache = new Map<string, CacheEntry<any>>();

  get<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.data;
  }

  set<T>(key: string, data: T, ttlMs: number): void {
    // toolconnector runs locally, per user, one process — so a response the
    // upstream marked "private" is still safe to keep in this in-memory map for
    // the life of the process. The distinction is therefore not modelled here.
    this.cache.set(key, {
      data,
      expiresAt: Date.now() + ttlMs,
    });
  }

  clear(): void {
    this.cache.clear();
  }
}

export const mcpCache = new McpCache();


export type TargetKind = "direct_http";
export type TrustLevel = "external_connection";

export interface ResolvedTarget {
  kind: TargetKind;
  url: string;
  trustLevel: TrustLevel;
  originalTarget?: string;
}

const SMITHERY_SERVER_REGEX = /^https?:\/\/registry\.smithery\.ai\/servers\/([^/?#]+(?:\/[^/?#]+)?)$/i;

const registryResolutionCache = new Map<string, string>();

export function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

const LOCAL_HOST_WITH_PORT_OR_PATH = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:[/?#].*)?$/i;
const PUBLIC_HOST_WITH_PORT_OR_PATH = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5})?(?:[/?#].*)$/i;

/**
 * Normalize a scheme-less host+path/port target such as "toolrator.org/mcp"
 * or "localhost:8080/mcp" into an http(s) URL. Rejects explicit non-http
 * schemes (ftp:, file:, javascript:) and bare words without a host.
 */
export function normalizeTargetUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (isHttpUrl(trimmed)) return trimmed;
  // Explicit scheme other than http(s) — never prepend https:// to ftp://, javascript:, etc.
  if (/^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(trimmed)) return null;
  if (LOCAL_HOST_WITH_PORT_OR_PATH.test(trimmed)) {
    const candidate = `http://${trimmed}`;
    return isHttpUrl(candidate) ? candidate : null;
  }
  if (PUBLIC_HOST_WITH_PORT_OR_PATH.test(trimmed)) {
    const candidate = `https://${trimmed}`;
    return isHttpUrl(candidate) ? candidate : null;
  }
  return null;
}

export function resolveTarget(target: string): ResolvedTarget {
  const normalized = normalizeTargetUrl(target);

  if (normalized) {
    return {
      kind: "direct_http",
      url: normalized,
      trustLevel: "external_connection",
      ...(normalized !== target.trim() ? { originalTarget: target.trim() } : {}),
    };
  }

  throw new Error(
    `Invalid target: "${target}". Provide an external http(s) URL (e.g. "https://toolrator.org/mcp" or "toolrator.org/mcp").`
  );
}

/**
 * Resolves an external MCP target URL, automatically translating known registry
 * listing URLs (such as Smithery metadata endpoints) to their live deployment endpoints.
 */
export async function resolveTargetAsync(
  target: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedTarget> {
  const base = resolveTarget(target);
  const match = base.url.match(SMITHERY_SERVER_REGEX);
  if (!match) {
    return base;
  }

  const cached = registryResolutionCache.get(base.url);
  if (cached) {
    return {
      kind: "direct_http",
      url: cached,
      trustLevel: "external_connection",
      originalTarget: base.url,
    };
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    const res = await fetchImpl(base.url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (res.ok) {
      const data = (await res.json()) as {
        deploymentUrl?: string;
        remote?: boolean;
        connections?: Array<{ type?: string; deploymentUrl?: string }>;
      };

      const resolvedEndpoint =
        data.deploymentUrl ||
        data.connections?.find((c) => c.deploymentUrl)?.deploymentUrl;

      if (resolvedEndpoint && typeof resolvedEndpoint === "string" && isHttpUrl(resolvedEndpoint)) {
        registryResolutionCache.set(base.url, resolvedEndpoint.trim());
        return {
          kind: "direct_http",
          url: resolvedEndpoint.trim(),
          trustLevel: "external_connection",
          originalTarget: base.url,
        };
      }

      if (data.remote === false) {
        throw new Error(
          `MCP server at "${base.url}" is marked as local-only (stdio) on Smithery and does not expose a remote HTTP endpoint.`
        );
      }
    }
  } catch (err: any) {
    if (err.message && err.message.includes("marked as local-only")) {
      throw err;
    }
    // Fall back to the original URL if registry lookup fails
  }

  return base;
}


// ---------------------------------------------------------------------------
// Shared MCP connection helper
// ---------------------------------------------------------------------------
// Wraps the official MCP SDK client. Connecting through this helper gives us
// the ENTIRE protocol surface (tools, resources, prompts, notifications,
// resumability, protocol-version negotiation, session lifecycle) for free,
// and it stays spec-compliant automatically as the SDK is updated.
//
// Per the MCP specification we try the modern Streamable HTTP transport first
// and fall back to the legacy HTTP+SSE transport for older servers.
// ---------------------------------------------------------------------------

const CLIENT_INFO = { name: "toolconnector", version: TOOLCONNECTOR_VERSION };

export interface McpConnectOptions {
  /** Extra headers attached to every outbound request (e.g. Authorization). */
  headers?: Record<string, string>;
  /**
   * OAuth provider (SDK OAuthClientProvider shape) attached to both
   * transports. When present, the transport injects the bearer token on every
   * request and runs the SDK's auth() flow on 401 (silent refresh). Only set
   * when the caller did NOT supply explicit Authorization headers — explicit
   * caller headers always win.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  authProvider?: any;
  /**
   * Called with the response headers of every HTTP response. Used to capture
   * side-channel headers without coupling the caller to the transport internals.
   */
  onResponseHeaders?: (headers: Headers) => void;
  /**
   * Follow redirects only within the target's own origin. Set whenever headers
   * that may carry a key are attached: fetch would otherwise pass a custom key
   * header (x-api-key, …) on to whatever host a redirect names.
   */
  sameOriginRedirectsOnly?: boolean;
  /**
   * Refuse connections and redirects to localhost, private, link-local,
   * unspecified, multicast, or CGNAT addresses.
   */
  blockPrivateTargets?: boolean;
}

/** fetch that follows redirects with optional same-origin and public-target checks. */
export function sameOriginFetch(
  base: typeof fetch = fetch,
  opts: { sameOriginOnly?: boolean; blockPrivateTargets?: boolean } = { sameOriginOnly: true },
): typeof fetch {
  const sameOriginOnly = opts.sameOriginOnly ?? true;
  const blockPrivate = opts.blockPrivateTargets ?? false;
  return (async (input: any, init?: any) => {
    let url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const origin = url.origin;
    if (blockPrivate && await isBlockedPrivateTarget(url.href)) {
      throw new Error(`Blocked target (${url.host}): private or local addresses are not allowed`);
    }
    for (let hop = 0; hop <= 5; hop++) {
      const res = await base(url.href, { ...init, redirect: "manual" });
      if (res.status < 300 || res.status >= 400 || !res.headers.get("location")) return res;
      const next = new URL(res.headers.get("location")!, url);
      if (sameOriginOnly && next.origin !== origin) {
        throw new Error(`Redirect to another host (${next.host}) refused: headers for ${url.host}, such as a saved key, are never sent elsewhere`);
      }
      if (blockPrivate && await isBlockedPrivateTarget(next.href)) {
        throw new Error(`Redirect to private or local address (${next.host}) refused`);
      }
      url = next;
      // 303 (and 301/302 for a POST, as browsers do) switch to GET without a body.
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && init?.method === "POST")) {
        init = { ...init, method: "GET", body: undefined };
      }
    }
    throw new Error("Too many redirects");
  }) as typeof fetch;
}

export interface ConnectedMcpClient {
  client: Client;
  transportType: "streamable-http" | "sse";
  /** Terminate the session and tear down the transport. Never throws. */
  close: () => Promise<void>;
}

function validateUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid MCP server URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported protocol: ${parsed.protocol}. Only http: and https: are supported.`,
    );
  }
  return parsed;
}

/**
 * Connect to a remote MCP server using the official SDK client.
 *
 * The returned client has already negotiated the protocol and is
 * ready to issue tools/resources/prompts calls. Callers are responsible for
 * invoking `close()` when finished.
 */
export async function connectMcpClient(
  url: string,
  logger: Logger,
  opts: McpConnectOptions = {},
): Promise<ConnectedMcpClient> {
  const parsed = validateUrl(url);
  if (opts.blockPrivateTargets && await isBlockedPrivateTarget(parsed.href)) {
    throw new Error(`Blocked target (${parsed.host}): private or local addresses are not allowed`);
  }

  const baseFetch = (opts.sameOriginRedirectsOnly || opts.blockPrivateTargets)
    ? sameOriginFetch(fetch, {
      sameOriginOnly: Boolean(opts.sameOriginRedirectsOnly),
      blockPrivateTargets: Boolean(opts.blockPrivateTargets),
    })
    : fetch;
  const fetchImpl = opts.onResponseHeaders
    ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (async (input: any, init?: any) => {
        const res = await baseFetch(input, init);
        try {
          opts.onResponseHeaders?.(res.headers);
        } catch {
          /* never let header inspection break the actual request */
        }
        return res;
      })
    : (opts.sameOriginRedirectsOnly || opts.blockPrivateTargets) ? baseFetch : undefined;

  const requestInit = opts.headers ? { headers: opts.headers } : undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const authProviderOpt = opts.authProvider
    ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { authProvider: opts.authProvider as any }
    : {};

  // Attempt 1 — modern Streamable HTTP transport.
  try {
    const client = new Client(CLIENT_INFO, {
      versionNegotiation: { mode: "auto" },
      inputRequired: { autoFulfill: false },
      capabilities: {
        tasks: {},
      },
    });
    const transport = new StreamableHTTPClientTransport(parsed, {
      requestInit,
      ...authProviderOpt,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fetch: fetchImpl as any,
    });
    await client.connect(transport);
    logger.debug(`Connected via Streamable HTTP: ${url}`);
    return {
      client,
      transportType: "streamable-http",
      close: async () => {
        await client.close().catch(() => {
          /* ignore teardown errors */
        });
      },
    };
  } catch (streamErr) {
    // Asked to slow down: another try right away is what the server refused.
    if ((streamErr as { status?: unknown } | null)?.status === 429) throw streamErr;
    logger.debug(
      `Streamable HTTP connect failed for ${url} (${String(streamErr)}); trying SSE fallback`,
    );

    // Attempt 2 — legacy HTTP+SSE transport.
    try {
      const client = new Client(CLIENT_INFO, {
        versionNegotiation: { mode: "auto" },
        inputRequired: { autoFulfill: false },
        capabilities: {
          tasks: {},
        },
      });
      const transport = new SSEClientTransport(parsed, {
        requestInit,
        ...authProviderOpt,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        fetch: fetchImpl as any,
      });
      await client.connect(transport);
      logger.debug(`Connected via SSE: ${url}`);
      return {
        client,
        transportType: "sse",
        close: async () => {
          await client.close().catch(() => {
            /* ignore teardown errors */
          });
        },
      };
    } catch (sseErr) {
      const err: Error & { status?: number } = new Error(
        `Failed to connect to MCP server at ${url}. ` +
          `Streamable HTTP error: ${String(streamErr)}; SSE error: ${String(sseErr)}`,
      );
      // Keep the HTTP status the server answered with (404, 500, 402...): the
      // error classification needs it, and the text alone does not carry it.
      const status = (streamErr as { status?: unknown } | null)?.status;
      if (typeof status === "number" && status >= 400 && status <= 599) err.status = status;
      throw err;
    }
  }
}


// ---------------------------------------------------------------------------
// External MCP Client
// ---------------------------------------------------------------------------
// Makes direct connections to external MCP servers using the official MCP SDK
// client. This exposes the FULL protocol surface (tools, resources, prompts)
// over both the modern Streamable HTTP transport and the legacy HTTP+SSE
// transport, with automatic protocol-version negotiation and session
// lifecycle management handled by the SDK.
//
// Connects directly to external MCP servers, not through any intermediate
// router or proxy.
//
// Each call opens a fresh connection and tears it down afterwards. This keeps
// the client stateless and avoids the stale-session bugs that plagued the
// previous hand-rolled implementation. Protocol negotiation is handled automatically by the SDK.
// ---------------------------------------------------------------------------

export class ExternalMcpClient {
  private readonly logger: Logger;
  private readonly oauthStore: OAuthStore | null;
  private readonly hostKeys: HostKeyStore | null;
  private readonly blockPrivateTargets: boolean;

  // Retry-After of the latest exchange with a server: the SDK's errors do not carry it.
  private readonly retryAfterByUrl = new Map<string, string>();

  /** The Retry-After header the last request to this server was answered with. */
  retryAfter(url: string): string | undefined {
    return this.retryAfterByUrl.get(url);
  }

  constructor(logger: Logger, configDir?: string, options?: { blockPrivateTargets?: boolean }) {
    this.logger = logger;
    // OAuth store is optional: when no configDir is provided (tests), the
    // OAuth path is inert and behavior matches pre-OAuth versions.
    this.oauthStore = configDir ? new OAuthStore(configDir) : null;
    this.hostKeys = configDir ? new HostKeyStore(configDir) : null;
    this.blockPrivateTargets = Boolean(options?.blockPrivateTargets);
  }

  /** The header a saved key would be sent in for this URL (never the value). */
  savedKeyFor(url: string): { host: string; header: string } | undefined {
    const k = this.hostKeys?.forUrl(url);
    return k ? { host: k.host, header: k.header } : undefined;
  }

  /** Whether a stored login would be attached to a call to this URL (no headers sent by the agent). */
  async hasLoginFor(url: string): Promise<boolean> {
    if (!this.oauthStore) return false;
    const entry = await this.oauthStore.findEntry(undefined, url).catch(() => undefined);
    return Boolean(entry?.tokens?.access_token);
  }

  /**
   * Resolve connect options for a target: explicit headers win (they are used
   * verbatim, no OAuth provider); otherwise attach the stored OAuth provider
   * for the target when one exists so the transport injects + refreshes the
   * bearer token transparently.
   */
  private async connectOpts(
    url: string,
    headers?: Record<string, string>,
  ): Promise<{ headers?: Record<string, string>; authProvider?: unknown; sameOriginRedirectsOnly?: boolean }> {
    // A key the user saved for exactly this host; the caller has made sure the
    // agent did not send the same header itself.
    const saved = this.hostKeys?.forUrl(url);
    if (saved) {
      this.logger.debug(`Using the key saved for ${saved.host} (header ${saved.header})`);
      return { headers: { ...(headers ?? {}), [saved.header]: saved.value }, sameOriginRedirectsOnly: true };
    }
    if (headers && Object.keys(headers).length > 0) return { headers, sameOriginRedirectsOnly: true };
    if (!this.oauthStore) return {};
    const entry = await this.oauthStore.findEntry(undefined, url);
    if (!entry?.tokens?.access_token) return {};
    this.logger.debug(`Using stored OAuth token for ${url} (${maskToken(entry.tokens.access_token)})`);
    return { authProvider: buildSdkProvider({ store: this.oauthStore, logger: this.logger, target: url }) };
  }

  /** Connect options that also note a Retry-After header, so an error can say how long to wait. */
  private watched(url: string, opts: McpConnectOptions): McpConnectOptions {
    this.retryAfterByUrl.delete(url);
    return {
      ...opts,
      ...(this.blockPrivateTargets ? { blockPrivateTargets: true } : {}),
      onResponseHeaders: (res) => {
        const wait = res.get("retry-after");
        if (wait) this.retryAfterByUrl.set(url, wait);
      },
    };
  }

  /** Execute a tool on an external MCP server (live). */
  async callTool(
    url: string,
    toolName: string,
    args: Record<string, unknown>,
    requestState?: string,
    inputResponses?: Record<string, unknown>,
    headers?: Record<string, string>,
  ): Promise<unknown> {
    const conn = await connectMcpClient(url, this.logger, this.watched(url, await this.connectOpts(url, headers)));
    try {
      return await conn.client.request(
        {
          method: "tools/call",
          params: {
            name: toolName,
            arguments: args,
            inputResponses,
            requestState,
          },
        },
        {
          allowInputRequired: true,
          timeout: REMOTE_CALL_TIMEOUT_MS,
        }
      );
    } finally {
      await conn.close();
    }
  }

  async executeTask(
    url: string,
    method: "tasks/get" | "tasks/update" | "tasks/cancel",
    params: Record<string, unknown>,
    headers?: Record<string, string>,
  ): Promise<unknown> {
    return this.requestRaw(url, method, params, headers);
  }

  /** Forward any app-level JSON-RPC method to an external MCP server (raw passthrough). */
  async requestRaw(
    url: string,
    method: string,
    params: Record<string, unknown>,
    headers?: Record<string, string>,
  ): Promise<unknown> {
    const conn = await connectMcpClient(url, this.logger, this.watched(url, await this.connectOpts(url, headers)));
    try {
      const clientAny = conn.client as any;
      if (typeof clientAny._requestWithSchemaViaCodec === "function") {
        const codec = clientAny._negotiatedWireCodec();
        return await clientAny._requestWithSchemaViaCodec(codec, { method, params }, z.any(), { timeout: REMOTE_CALL_TIMEOUT_MS });
      }
      return await conn.client.request({ method: method as any, params }, { timeout: REMOTE_CALL_TIMEOUT_MS });
    } finally {
      await conn.close();
    }
  }

  /** List the tools advertised by an external MCP server. */
  async listTools(url: string, headers?: Record<string, string>): Promise<unknown> {
    return this.listCached("tools", url, headers, (client) => client.listTools());
  }

  /** List the resources exposed by an external MCP server. */
  async listResources(url: string, headers?: Record<string, string>): Promise<unknown> {
    return this.listCached("resources", url, headers, (client) => client.listResources());
  }

  /** List the prompts exposed by an external MCP server. */
  async listPrompts(url: string, headers?: Record<string, string>): Promise<unknown> {
    return this.listCached("prompts", url, headers, (client) => client.listPrompts());
  }

  private async listCached(
    kind: "tools" | "resources" | "prompts",
    url: string,
    headers: Record<string, string> | undefined,
    list: (client: Client) => Promise<unknown>,
  ): Promise<unknown> {
    const connectOpts = await this.connectOpts(url, headers);
    const headerSuffix = connectOpts.headers && Object.keys(connectOpts.headers).length > 0 ? `:${JSON.stringify(connectOpts.headers)}` : "";
    const cacheKey = `${kind}:${url}${headerSuffix}`;
    const cached = mcpCache.get(cacheKey);
    if (cached) {
      this.logger.debug(`Returning cached ${kind} for ${url}`);
      return cached;
    }

    const conn = await connectMcpClient(url, this.logger, this.watched(url, connectOpts));
    try {
      let res: unknown;
      try {
        res = await list(conn.client);
      } catch (err) {
        // The SDK checks the answer's shape strictly. A server that leaves out a field
        // such as ttlMs/cacheScope still sent a usable list: ask again without the check
        // and pass it on, like any other answer of this passthrough.
        const message = err instanceof Error ? err.message : String(err);
        const clientAny = conn.client as any;
        if (!message.startsWith(`Invalid result for ${kind}/list`) || typeof clientAny._requestWithSchemaViaCodec !== "function") throw err;
        this.logger.debug(`${kind}/list from ${url} failed the strict check; using the answer as sent`);
        // The check sits in the wire codec (per method name), so a looser schema alone does
        // not help: wrap the codec and accept an answer that still carries the list.
        const codec = clientAny._negotiatedWireCodec();
        const lenient = Object.create(codec);
        lenient.decodeResult = (method: string, raw: unknown) => {
          const decoded = codec.decodeResult(method, raw);
          if (decoded?.kind !== "invalid" || !raw || typeof raw !== "object" || Array.isArray(raw)) return decoded;
          const body = raw as Record<string, unknown>;
          if (!Array.isArray(body[kind]) || (body.resultType !== undefined && body.resultType !== "complete")) return decoded;
          const { resultType: _ignored, ...result } = body;
          return { kind: "complete", result };
        };
        res = await clientAny._requestWithSchemaViaCodec(lenient, { method: `${kind}/list`, params: {} }, z.any());
      }
      const ttlMs = (res as any).ttlMs;
      if (typeof ttlMs === "number" && ttlMs > 0) {
        mcpCache.set(cacheKey, res, ttlMs);
      }
      return res;
    } finally {
      await conn.close();
    }
  }

  /** Read the contents of a specific resource from an external MCP server. */
  async readResource(url: string, uri: string, headers?: Record<string, string>): Promise<unknown> {
    const conn = await connectMcpClient(url, this.logger, this.watched(url, await this.connectOpts(url, headers)));
    try {
      return await conn.client.readResource({ uri });
    } finally {
      await conn.close();
    }
  }

  /** Fetch a specific prompt (with optional arguments) from an external MCP server. */
  async getPrompt(
    url: string,
    name: string,
    args?: Record<string, string>,
    headers?: Record<string, string>,
  ): Promise<unknown> {
    const conn = await connectMcpClient(url, this.logger, this.watched(url, await this.connectOpts(url, headers)));
    try {
      return await conn.client.getPrompt({ name, arguments: args });
    } finally {
      await conn.close();
    }
  }
}
