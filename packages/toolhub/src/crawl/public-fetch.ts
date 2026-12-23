// ---------------------------------------------------------------------------
// toolhub — SSRF-safe outbound HTTP(S) fetcher
// ---------------------------------------------------------------------------
// Connects directly to the validated literal IP to prevent DNS rebinding,
// blocks private/reserved/metadata IP ranges, refuses redirects (exposing
// Location as data only), and enforces a strict response body cap.
// ---------------------------------------------------------------------------

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import http from "node:http";
import https from "node:https";
import { createGunzip, createInflate, createBrotliDecompress } from "node:zlib";
import type { Readable } from "node:stream";

export interface PublicFetchOptions extends RequestInit {
  /** Allow loopback destinations (127.0.0.1 / ::1 / localhost). For local tests only. */
  allowLoopback?: boolean;
  /** Override request timeout in milliseconds (default 15000). */
  timeoutMs?: number;
  /** Override max response body bytes (default 2 MiB). */
  maxBodyBytes?: number;
  /** Optional redirect limit (default 0). Each hop is re-validated through publicDestination(). */
  maxRedirects?: number;
}

export function publicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && [0, 2].includes(c)))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (isIP(address) === 6) {
    const lower = address.toLowerCase();
    // Reject IPv4-mapped IPv6 addresses (::ffff:127.0.0.1 etc.) unless the mapped IPv4 is public.
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return publicAddress(mapped[1]);
    const first = parseInt(lower.split(":")[0] || "0", 16);
    const second = parseInt(lower.split(":")[1] || "0", 16);
    return (
      first >= 0x2000 &&
      first <= 0x3fff &&
      !(first === 0x2001 && (second < 0x200 || second === 0xdb8)) &&
      first !== 0x2002 &&
      first !== 0x3ffe &&
      first !== 0x3fff
    );
  }
  return false;
}

export async function publicDestination(raw: string, opts: { allowLoopback?: boolean } = {}) {
  const url = new URL(raw);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Use an HTTP(S) URL without embedded credentials");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const loopbackAllowed =
    (opts.allowLoopback === true || process.env.TOOLHUB_ALLOW_LOOPBACK_CRAWL === "true") &&
    ["localhost", "127.0.0.1", "::1"].includes(host);

  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await Promise.race([
        lookup(host, { all: true }),
        new Promise<never>((_, reject) => {
          dnsTimer = setTimeout(() => reject(new Error("DNS lookup timed out")), 10_000);
        }),
      ]).finally(() => clearTimeout(dnsTimer));

  if (
    !addresses.length ||
    addresses.some(
      (item) =>
        !publicAddress(item.address) &&
        !(loopbackAllowed && ["127.0.0.1", "::1"].includes(item.address)),
    )
  ) {
    throw new Error("Private, reserved and metadata network addresses are not allowed");
  }
  return { url, host, address: addresses[0].address };
}

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

export function readableToWeb(
  source: Readable,
  opts: { limit: number; settle: () => void; destroyUpstream: () => void },
): ReadableStream<Uint8Array> {
  let size = 0;
  let finished = false;
  const finish = (settle: () => void) => {
    if (finished) return;
    finished = true;
    opts.settle();
    try {
      settle();
    } catch {
      /* consumer already cancelled */
    }
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      source.on("data", (chunk: Buffer) => {
        if (finished) return;
        size += chunk.length;
        if (size > opts.limit) {
          source.destroy(new Error("Upstream response exceeds limit"));
          opts.destroyUpstream();
          return;
        }
        try {
          controller.enqueue(new Uint8Array(chunk));
        } catch {
          finished = true;
          opts.settle();
          source.destroy();
          opts.destroyUpstream();
          return;
        }
        if ((controller.desiredSize || 0) <= 0) source.pause();
      });
      source.on("end", () => finish(() => controller.close()));
      source.on("error", (error) => finish(() => controller.error(error)));
    },
    pull() {
      source.resume();
    },
    cancel() {
      if (!finished) {
        finished = true;
        opts.settle();
      }
      source.destroy();
      opts.destroyUpstream();
    },
  });
}

/** Connect to the validated literal IP to prevent DNS rebinding; follows redirects only when maxRedirects > 0. */
export async function publicFetch(raw: string, init: PublicFetchOptions = {}): Promise<Response> {
  const maxRedirects = Math.max(0, Math.min(5, init.maxRedirects ?? 0));
  const deadline = Date.now() + (init.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const originalOrigin = new URL(raw).origin;
  let current = raw;
  let currentHeaders = Object.fromEntries(new Headers(init.headers).entries());

  for (let hop = 0; ; hop++) {
    const { url, host, address } = await publicDestination(current, { allowLoopback: init.allowLoopback });
    if (init.signal?.aborted) throw new Error("Request aborted");
    if (init.body != null && typeof init.body !== "string") {
      throw new Error("Unsupported request body");
    }
    const headers: Record<string, string> = { ...currentHeaders };
    if (url.origin !== originalOrigin) {
      delete headers.authorization;
      delete headers.cookie;
    }
    headers.host = url.host;
    headers["accept-encoding"] = "identity";
    if (typeof init.body === "string") {
      headers["content-length"] = String(Buffer.byteLength(init.body));
    }
    const maxBodyBytes = init.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const timeoutMs = Math.max(250, deadline - Date.now());

    const step = await new Promise<{ response?: Response; redirect?: string }>((resolve, reject) => {
      const client = url.protocol === "https:" ? https : http;
      const outgoing = client.request(
        {
          hostname: address,
          servername: isIP(host) ? undefined : host,
          port: url.port || (url.protocol === "https:" ? 443 : 80),
          path: url.pathname + url.search,
          method: init.method || "GET",
          headers,
        },
        (incoming) => {
          const status = incoming.statusCode || 502;
          if (status >= 300 && status < 400) {
            const location = incoming.headers.location;
            incoming.destroy();
            outgoing.destroy();
            clearTimeout(timer);
            init.signal?.removeEventListener("abort", abort);
            if (hop < maxRedirects && typeof location === "string" && location.trim()) {
              resolve({ redirect: location.trim() });
              return;
            }
            reject(
              Object.assign(new Error("Upstream redirects are not allowed"), {
                redirectLocation: typeof location === "string" ? location : undefined,
              }),
            );
            return;
          }
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(incoming.headers)) {
            if (value !== undefined) {
              responseHeaders.set(key, Array.isArray(value) ? value.join(", ") : value);
            }
          }
          const encoding = incoming.headers["content-encoding"];
          const source =
            encoding === "gzip"
              ? incoming.pipe(createGunzip())
              : encoding === "deflate"
                ? incoming.pipe(createInflate())
                : encoding === "br"
                  ? incoming.pipe(createBrotliDecompress())
                  : incoming;
          responseHeaders.delete("content-encoding");
          responseHeaders.delete("content-length");
          const cleanup = () => {
            init.signal?.removeEventListener("abort", abort);
            clearTimeout(timer);
          };
          const body = readableToWeb(source, {
            limit: maxBodyBytes,
            settle: cleanup,
            destroyUpstream: () => outgoing.destroy(),
          });
          incoming.on("aborted", () => source.destroy(new Error("Upstream stream aborted")));
          resolve({
            response: new Response([204, 205, 304].includes(status) ? null : body, {
              status,
              headers: responseHeaders,
            }),
          });
        },
      );
      const abort = () => outgoing.destroy(new Error("Request aborted"));
      const timer = setTimeout(() => outgoing.destroy(new Error("Upstream timeout")), timeoutMs);
      init.signal?.addEventListener("abort", abort, { once: true });
      outgoing.on("error", (err) => {
        init.signal?.removeEventListener("abort", abort);
        clearTimeout(timer);
        reject(err);
      });
      if (typeof init.body === "string") outgoing.write(init.body);
      outgoing.end();
    });

    if (step.response) return step.response;
    const nextUrl = new URL(step.redirect!, url);
    if (url.protocol === "https:" && nextUrl.protocol === "http:") {
      throw new Error("Upstream redirect downgraded HTTPS to HTTP");
    }
    current = nextUrl.toString();
    currentHeaders = headers;
  }
}
