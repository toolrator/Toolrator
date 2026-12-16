// ---------------------------------------------------------------------------
// toolhub — Autonomous MCP Registry crawler
// ---------------------------------------------------------------------------
// Reads one or more MCP-registry-compatible feeds (/v0/servers) into
// Toolhub's embedded CatalogStore, then flushes changes into the search index.
// Supports both full reads and incremental `updated_since` change feeds.
// ---------------------------------------------------------------------------

import crypto from "node:crypto";
import type { CatalogStore } from "../catalog/store.js";
import type { CatalogSyncer } from "../catalog/sync-to-index.js";
import { addressKey, registryEntryFingerprint } from "./lifecycle.js";
import {
  MAX_SITE_NAME,
  REGISTRY_NAME_PREFIX,
  REGISTRY_REMOVED,
  SITE_NAME_REGEXP,
  changeAction,
  classifyEntry,
  declaredAuthLevel,
  findVanished,
  importedNameCandidates,
  importedSiteName,
  planRegistryRead,
  remoteUrlVariables,
  retireAllowed,
  retiredVerdict,
  sanitizeName,
  siteForTakenAddress,
  truncate,
  type RegistryEntry,
} from "./registry-rules.js";

const MAX_DISPLAY_NAME = 256;
const MAX_DESCRIPTION = 4096;
const PAGE_RETRIES = 4;
const PAGE_DELAY_MS = 100;

export const DEFAULT_REGISTRY_URL = "https://registry.modelcontextprotocol.io";

export interface RegistryCrawlStats {
  registryUrl: string;
  mode: "full" | "changes";
  pages: number;
  upserted: number;
  noRemote: number;
  notLatest: number;
  inactive: number;
  dupUrl: number;
  retired: number;
  left: number;
  returned: number;
  claimed: number;
  vanishedGuardBlocked?: boolean;
  sync?: { upserted: number; removed: number };
}

export interface RegistryCrawlOptions {
  registryUrl?: string;
  mode?: "auto" | "full" | "changes";
  limit?: number;
  forceRetire?: boolean;
  syncAfter?: boolean;
  fetcher?: typeof fetch;
  pageDelayMs?: number;
  now?: () => Date;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const suffixOf = (registryName: string) =>
  crypto.createHash("sha1").update(registryName).digest("hex").slice(0, 6);

interface Page {
  entries: RegistryEntry[];
  nextCursor: string | null;
}

async function fetchPage(
  baseApiUrl: string,
  cursor: string | null,
  since: Date | null,
  fetcher: typeof fetch,
  logger: Pick<Console, "info" | "warn" | "error">,
): Promise<Page> {
  const endpoint = `${baseApiUrl.replace(/\/+$/, "")}/v0/servers?limit=100`;
  const url =
    endpoint +
    (since ? `&updated_since=${encodeURIComponent(since.toISOString())}` : "") +
    (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");

  let lastError = "";
  for (let attempt = 1; attempt <= PAGE_RETRIES; attempt++) {
    try {
      const res = await fetcher(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": "Toolhub-Crawler/1.0 (+https://toolrator.org)",
        },
        signal: AbortSignal.timeout(60_000),
      });
      if (res.ok) {
        const body = (await res.json()) as {
          servers?: RegistryEntry[];
          metadata?: Record<string, string>;
        };
        return {
          entries: Array.isArray(body.servers) ? body.servers : [],
          nextCursor: body.metadata?.nextCursor ?? body.metadata?.next_cursor ?? null,
        };
      }
      lastError = `HTTP ${res.status}`;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        throw new Error(`Registry API returned ${res.status} (not retryable)`);
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (lastError.includes("not retryable")) throw new Error(`Registry API: ${lastError}`);
    }
    const backoff = Math.min(500 * Math.pow(2, attempt - 1), 8_000);
    logger.warn(`[registry-crawl] Page fetch failed (${lastError}) — retry ${attempt}/${PAGE_RETRIES}`);
    await sleep(backoff);
  }
  throw new Error(`Registry API unreachable after ${PAGE_RETRIES} attempts: ${lastError}`);
}

export class RegistryCrawler {
  private running = false;

  constructor(
    private readonly store: CatalogStore,
    private readonly syncer: CatalogSyncer | null,
    private readonly defaultRegistryUrls: string[] = [DEFAULT_REGISTRY_URL],
    private readonly logger: Pick<Console, "info" | "warn" | "error"> = console,
  ) {}

  isRunning(): boolean {
    return this.running;
  }

  /** Crawl every configured registry URL sequentially. */
  async crawlAll(opts: Omit<RegistryCrawlOptions, "registryUrl"> = {}): Promise<RegistryCrawlStats[]> {
    const results: RegistryCrawlStats[] = [];
    for (const url of this.defaultRegistryUrls) {
      const res = await this.crawl({ ...opts, registryUrl: url });
      if (res) results.push(res);
    }
    return results;
  }

  /** Crawl a single registry feed. Returns null if a crawl is already in progress. */
  async crawl(opts: RegistryCrawlOptions = {}): Promise<RegistryCrawlStats | null> {
    if (this.running) return null;
    this.running = true;
    const nowFn = opts.now ?? (() => new Date());
    const started = nowFn();
    const rawRegistryUrl = (opts.registryUrl || this.defaultRegistryUrls[0] || DEFAULT_REGISTRY_URL).trim();
    let parsedRegistryUrl: URL;
    try {
      parsedRegistryUrl = new URL(rawRegistryUrl);
    } catch {
      this.running = false;
      throw new Error("Invalid registry URL");
    }
    if (
      (parsedRegistryUrl.protocol !== "http:" && parsedRegistryUrl.protocol !== "https:") ||
      parsedRegistryUrl.username ||
      parsedRegistryUrl.password
    ) {
      this.running = false;
      throw new Error("Registry URL must be http(s) without credentials");
    }
    const registryUrl = rawRegistryUrl.replace(/\/+$/, "");
    const fetcher = opts.fetcher ?? fetch;
    const pageDelayMs = opts.pageDelayMs ?? PAGE_DELAY_MS;

    const last = this.store.getLastSuccessfulCrawls(registryUrl);
    const plan =
      opts.mode === "full"
        ? ({ mode: "full" } as const)
        : opts.mode === "changes"
          ? { mode: "changes" as const, since: last.lastSuccessStartedAt ?? new Date(started.getTime() - 24 * 60 * 60 * 1000) }
          : planRegistryRead(last, started);

    const recordRun = opts.limit === undefined;
    const runId = recordRun
      ? this.store.startRegistryCrawl(
          registryUrl,
          plan.mode,
          plan.mode === "changes" ? plan.since.toISOString() : null,
          started.toISOString(),
        )
      : null;

    const stats: RegistryCrawlStats = {
      registryUrl,
      mode: plan.mode,
      pages: 0,
      upserted: 0,
      noRemote: 0,
      notLatest: 0,
      inactive: 0,
      dupUrl: 0,
      retired: 0,
      left: 0,
      returned: 0,
      claimed: 0,
    };

    try {
      const existingByUrl = this.store.getExistingByNormalizedUrl();
      const retiredMap = this.store.getRetiredMap();
      const forwarded = this.store.getForwardedNames();
      const usedNames = new Set<string>();
      const seenNames = new Set<string>();

      let cursor: string | null = null;
      let totalSeen = 0;

      while (true) {
        const page = await fetchPage(
          registryUrl,
          cursor,
          plan.mode === "changes" ? plan.since : null,
          fetcher,
          this.logger,
        );
        stats.pages++;

        for (const entry of page.entries) {
          if (opts.limit !== undefined && totalSeen >= opts.limit) break;
          const server = entry?.server;
          if (!server || typeof server.name !== "string" || !server.name.trim()) continue;
          totalSeen++;

          if (plan.mode === "changes") {
            const action = changeAction(entry);
            if (action === "ignore") {
              stats.notLatest++;
              continue;
            }
            if (action === "leave") {
              const candidates = importedNameCandidates(server.name, suffixOf(server.name));
              let leftOne = false;
              for (const cand of candidates) {
                if (forwarded.has(cand)) {
                  stats.claimed++;
                  continue;
                }
                const existing = this.store.getSite(cand);
                if (existing && existing.status === "active" && !existing.managed) {
                  this.store.patchSite(
                    cand,
                    { status: "inactive", inactiveReason: REGISTRY_REMOVED },
                    nowFn().toISOString(),
                  );
                  stats.left++;
                  leftOne = true;
                }
              }
              if (!leftOne) stats.inactive++;
              continue;
            }
          }

          const verdict = classifyEntry(entry);
          if (!verdict.ok) {
            if (verdict.reason === "no_remote") stats.noRemote++;
            else if (verdict.reason === "not_latest") stats.notLatest++;
            else stats.inactive++;
            continue;
          }

          const remoteUrl = verdict.remoteUrl;
          const fp = registryEntryFingerprint({
            name: server.name,
            version: server.version,
            remoteUrl,
            title: server.title,
            description: server.description,
          });
          const retiredKey = addressKey(remoteUrl);
          const retDecision = retiredVerdict(retiredMap.get(retiredKey), fp);
          if (retDecision === "skip_retired") {
            stats.retired++;
            continue;
          }
          if (retDecision === "import_changed") {
            this.store.removeRetired(retiredKey);
            retiredMap.delete(retiredKey);
          }

          const sha6 = suffixOf(server.name);
          if (importedNameCandidates(server.name, sha6).some((n) => forwarded.has(n))) {
            stats.claimed++;
            continue;
          }

          let siteName = importedSiteName(server.name);
          if (!SITE_NAME_REGEXP.test(siteName)) continue;

          if (usedNames.has(siteName)) {
            siteName = `${REGISTRY_NAME_PREFIX}${sanitizeName(server.name)}-${sha6}`.slice(
              0,
              MAX_SITE_NAME,
            );
            if (usedNames.has(siteName)) continue;
          }

          const urlKey = remoteUrl.replace(/\/+$/, "");
          const holder = existingByUrl.get(urlKey) ?? existingByUrl.get(retiredKey);
          if (holder && holder.name !== siteName) {
            const own = siteForTakenAddress(server.name, sha6, holder.name, usedNames);
            if (!own) {
              stats.dupUrl++;
              continue;
            }
            siteName = own;
          }

          usedNames.add(siteName);
          seenNames.add(siteName);

          const existing = this.store.getSite(siteName);
          const returning =
            existing !== null &&
            existing.status === "inactive" &&
            existing.inactiveReason === REGISTRY_REMOVED;

          // Respect manual/managed edits on claimed sites.
          if (existing?.managed) {
            stats.claimed++;
            continue;
          }

          const provider = server.name.includes("/")
            ? server.name.split("/")[0].slice(0, 128)
            : "registry";
          const displayName =
            truncate(server.title, MAX_DISPLAY_NAME) ??
            truncate(server.name, MAX_DISPLAY_NAME) ??
            siteName;

          this.store.upsertSite(
            {
              name: siteName,
              displayName,
              description: truncate(server.description, MAX_DESCRIPTION) ?? null,
              baseUrl: remoteUrl,
              homepageUrl: truncate(server.websiteUrl, 1024) ?? null,
              docsUrl: truncate(server.repository?.url, 1024) ?? null,
              provider,
              status: returning ? "active" : (existing?.status ?? "active"),
              inactiveReason: returning ? null : (existing?.inactiveReason ?? null),
              source: "registry",
              managed: false,
              authLevel: declaredAuthLevel(entry) ?? existing?.authLevel ?? null,
              urlVariables: remoteUrlVariables(entry),
              registryFingerprint: fp,
            },
            nowFn().toISOString(),
          );
          existingByUrl.set(urlKey, { name: siteName });
          existingByUrl.set(retiredKey, { name: siteName });
          stats.upserted++;
          if (returning) stats.returned++;
        }

        if (opts.limit !== undefined && totalSeen >= opts.limit) break;
        if (!page.nextCursor || page.entries.length === 0) break;
        cursor = page.nextCursor;
        if (pageDelayMs > 0) await sleep(pageDelayMs);
      }

      // On a complete full read, retire vanished registry-imported sites (with safety cap).
      if (plan.mode === "full" && opts.limit === undefined) {
        const activeImported = this.store
          .getAllSites()
          .filter((s) => s.status === "active" && !s.managed && s.source === "registry");
        const vanished = findVanished(activeImported, seenNames);
        if (vanished.length > 0) {
          if (
            retireAllowed(
              vanished.length,
              activeImported.length,
              opts.forceRetire === true,
              seenNames.size,
            )
          ) {
            const stamp = nowFn().toISOString();
            for (const v of vanished) {
              this.store.patchSite(
                v.name,
                { status: "inactive", inactiveReason: REGISTRY_REMOVED },
                stamp,
              );
              stats.left++;
            }
          } else {
            stats.vanishedGuardBlocked = true;
            this.logger.warn(
              `[registry-crawl] Safety guard blocked retiring ${vanished.length}/${activeImported.length} vanished sites (seen=${seenNames.size}).`,
            );
          }
        }
      }

      if (opts.syncAfter !== false && this.syncer) {
        const syncRes = await this.syncer.sync();
        stats.sync = { upserted: syncRes.upserted, removed: syncRes.removed };
      }

      if (runId !== null) {
        this.store.finishRegistryCrawl(
          runId,
          "success",
          stats as unknown as Record<string, unknown>,
          null,
          nowFn().toISOString(),
        );
      }
      return stats;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (runId !== null) {
        this.store.finishRegistryCrawl(runId, "failed", stats as unknown as Record<string, unknown>, msg, nowFn().toISOString());
      }
      throw err;
    } finally {
      this.running = false;
    }
  }
}
