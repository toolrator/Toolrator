// ---------------------------------------------------------------------------
// toolhub — Hardware Detection & Auto-Tuning
// ---------------------------------------------------------------------------
// Detects real available CPU and memory budgets (honoring Linux cgroup v1/v2
// container quotas as well as bare-metal hosts on Linux, macOS, and Windows)
// and computes proportional defaults for caches, concurrency, and local ONNX
// threading. Runs smoothly on 1-CPU / 1 GB boxes and scales up automatically
// to large multi-core servers without manual tuning. Every derived value can
// still be overridden explicitly via environment variables.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import os from "node:os";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export interface HardwareInfo {
  /** Effective CPU count available to this process (cgroup-aware, >= 1). */
  cpus: number;
  /** Host logical CPU count reported by the OS. */
  hostCpus: number;
  /** Effective memory budget in bytes (cgroup-aware or env-overridden). */
  memoryBytes: number;
  /** Total host memory in bytes reported by the OS. */
  hostMemoryBytes: number;
  /** True when Linux cgroup v1/v2 limits constrained CPU or memory below host totals. */
  cgroupLimited: boolean;
}

export interface HardwarePlan {
  hardware: HardwareInfo;
  /** Max bytes for the search result LRU cache. */
  resultCacheBytes: number;
  /** Max entries for the search result LRU cache. */
  resultCacheEntries: number;
  /** Max bytes for the real-server-card LRU cache. */
  cardCacheBytes: number;
  /** Max entries for the real-server-card LRU cache. */
  cardCacheEntries: number;
  /** Max entries for the query embedding LRU cache. */
  embeddingCacheEntries: number;
  /** Max entries for the per-document annotation cache. */
  annotationCacheEntries: number;
  /** Max bytes for the indexer's vector deduplication LRU cache. */
  vectorCacheBytes: number;
  /** Max entries for the indexer's vector deduplication LRU cache. */
  vectorCacheEntries: number;
  /** Max concurrent in-flight searches (semantic + lexical fallbacks) before HTTP 503. */
  maxInFlightSearches: number;
  /** Max concurrent query embedding jobs before lexical fallback. */
  maxEmbeddingJobs: number;
  /** Recommended intra-op threads for local ONNX Runtime (avoids cgroup oversubscription). */
  onnxThreads: number;
  /** Guidance for colocated Meilisearch MEILI_MAX_INDEXING_MEMORY (MiB). */
  recommendedMeiliIndexingMemoryMb: number;
  /** Guidance for colocated Meilisearch MEILI_MAX_INDEXING_THREADS. */
  recommendedMeiliIndexingThreads: number;
}

/** Injectable readers so cgroup detection is 100% unit-testable on any OS. */
export interface HardwareProbes {
  platform?: NodeJS.Platform;
  hostMemoryBytes?: number;
  hostCpus?: number;
  readFileSync?: (filePath: string) => string | null;
}

function defaultReadText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Reads the Linux cgroup memory limit in bytes (v2 first, then v1).
 * Returns null if no meaningful limit is active (e.g. "max" or sentinel values).
 */
export function readCgroupMemoryLimit(
  readText: (filePath: string) => string | null,
  hostMemoryBytes: number,
): number | null {
  // cgroup v2: /sys/fs/cgroup/memory.max ("max" or integer bytes)
  const v2 = readText("/sys/fs/cgroup/memory.max")?.trim();
  if (v2 && v2 !== "max") {
    const parsed = Number(v2);
    if (Number.isFinite(parsed) && parsed >= 64 * MiB && parsed < hostMemoryBytes) {
      return Math.trunc(parsed);
    }
  }

  // cgroup v1: /sys/fs/cgroup/memory/memory.limit_in_bytes
  const v1 = readText("/sys/fs/cgroup/memory/memory.limit_in_bytes")?.trim();
  if (v1) {
    const parsed = Number(v1);
    // Unbounded cgroup v1 reports huge sentinels near 2^63 (~9e18).
    if (Number.isFinite(parsed) && parsed >= 64 * MiB && parsed < hostMemoryBytes && parsed < 1e15) {
      return Math.trunc(parsed);
    }
  }

  return null;
}

/**
 * Reads the Linux cgroup CPU quota as a core count (v2 first, then v1).
 * Returns null if no quota is active.
 */
export function readCgroupCpuLimit(
  readText: (filePath: string) => string | null,
  hostCpus: number,
): number | null {
  // cgroup v2: /sys/fs/cgroup/cpu.max ("<quota> <period>" or "max <period>")
  const v2 = readText("/sys/fs/cgroup/cpu.max")?.trim();
  if (v2) {
    const [quotaRaw, periodRaw] = v2.split(/\s+/);
    if (quotaRaw && quotaRaw !== "max" && periodRaw) {
      const quota = Number(quotaRaw);
      const period = Number(periodRaw);
      if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
        const cores = Math.max(1, Math.round(quota / period));
        if (cores < hostCpus) return cores;
      }
    }
  }

  // cgroup v1: cpu.cfs_quota_us / cpu.cfs_period_us
  const quotaV1 = readText("/sys/fs/cgroup/cpu/cpu.cfs_quota_us")?.trim();
  const periodV1 = readText("/sys/fs/cgroup/cpu/cpu.cfs_period_us")?.trim();
  if (quotaV1 && periodV1) {
    const quota = Number(quotaV1);
    const period = Number(periodV1);
    if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
      const cores = Math.max(1, Math.round(quota / period));
      if (cores < hostCpus) return cores;
    }
  }

  return null;
}

/**
 * Detects effective CPU and RAM resources available to Toolhub.
 */
export function detectHardware(
  env: Record<string, string | undefined> = process.env,
  probes: HardwareProbes = {},
): HardwareInfo {
  const platform = probes.platform ?? process.platform;
  const readText = probes.readFileSync ?? defaultReadText;
  const hostMemoryBytes = Math.max(
    128 * MiB,
    probes.hostMemoryBytes ?? os.totalmem(),
  );
  const hostCpus = Math.max(
    1,
    probes.hostCpus ?? (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length) ?? 1,
  );

  let cgroupMem: number | null = null;
  let cgroupCpu: number | null = null;
  if (platform === "linux") {
    cgroupMem = readCgroupMemoryLimit(readText, hostMemoryBytes);
    cgroupCpu = readCgroupCpuLimit(readText, hostCpus);
  }

  const envMemMb = parsePositiveInt(env.TOOLHUB_MEMORY_BUDGET_MB);
  const detectedMem = cgroupMem ?? hostMemoryBytes;
  const memoryBytes = envMemMb ? Math.max(128 * MiB, Math.min(detectedMem, envMemMb * MiB)) : detectedMem;

  const cpus = Math.max(1, cgroupCpu ?? hostCpus);
  const cgroupLimited = cgroupMem !== null || cgroupCpu !== null;

  return {
    cpus,
    hostCpus,
    memoryBytes,
    hostMemoryBytes,
    cgroupLimited,
  };
}

/**
 * Computes proportional, safe resource budgets for any machine from tiny
 * containers (<= 1 GB / 1 CPU) to large dedicated servers (64+ GB / 32+ CPUs).
 */
export function computeHardwarePlan(
  hardware: HardwareInfo,
  env: Record<string, string | undefined> = process.env,
): HardwarePlan {
  const memMb = hardware.memoryBytes / MiB;
  const cpus = hardware.cpus;

  // Caches scale smoothly with available RAM so tiny containers stay safe
  // while larger servers keep hot results, cards, and vectors in memory.
  const autoResultCacheMb = clamp(Math.round(memMb * 0.03), 8, 512);
  const resultCacheMb = parsePositiveInt(env.TOOLHUB_RESULT_CACHE_MB) ?? autoResultCacheMb;
  const resultCacheBytes = resultCacheMb * MiB;
  const resultCacheEntries = clamp(Math.round((resultCacheMb * 1024) / 64), 250, 10_000);

  const autoCardCacheMb = clamp(Math.round(memMb * 0.02), 4, 256);
  const cardCacheMb = parsePositiveInt(env.TOOLHUB_CARD_CACHE_MB) ?? autoCardCacheMb;
  const cardCacheBytes = cardCacheMb * MiB;
  const cardCacheEntries = clamp(Math.round((cardCacheMb * 1024) / 16), 500, 10_000);

  // Query embedding vectors are tiny (~3 KB at 384 dims); 2,000 entries ≈ 6 MB.
  const embeddingCacheEntries = clamp(Math.round(memMb * 0.5), 500, 20_000);
  const annotationCacheEntries = clamp(Math.round(memMb * 1.25), 1_000, 25_000);

  const vectorCacheMb = clamp(Math.round(memMb * 0.015), 4, 128);
  const vectorCacheBytes = vectorCacheMb * MiB;
  const vectorCacheEntries = clamp(Math.round((vectorCacheMb * 1024) / 16), 500, 10_000);

  // Concurrency scales with effective CPU cores.
  const maxInFlightSearches =
    parsePositiveInt(env.TOOLHUB_MAX_IN_FLIGHT_SEARCHES) ?? clamp(cpus * 16, 16, 256);
  const maxEmbeddingJobs =
    parsePositiveInt(env.TOOLHUB_MAX_EMBEDDING_JOBS) ?? clamp(cpus * 2 + 1, 3, 32);
  const onnxThreads =
    parsePositiveInt(env.TOOLHUB_ONNX_THREADS) ?? clamp(cpus, 1, 8);

  // Recommended Meilisearch indexing budget so indexing never starves
  // live searches or OS page cache.
  const recommendedMeiliIndexingMemoryMb = clamp(Math.round(memMb * 0.2), 256, 8_192);
  const recommendedMeiliIndexingThreads = cpus <= 2 ? 1 : clamp(Math.floor(cpus / 2), 1, 8);

  return {
    hardware,
    resultCacheBytes,
    resultCacheEntries,
    cardCacheBytes,
    cardCacheEntries,
    embeddingCacheEntries,
    annotationCacheEntries,
    vectorCacheBytes,
    vectorCacheEntries,
    maxInFlightSearches,
    maxEmbeddingJobs,
    onnxThreads,
    recommendedMeiliIndexingMemoryMb,
    recommendedMeiliIndexingThreads,
  };
}

/** Concise one-line summary for startup logs. */
export function formatHardwareSummary(plan: HardwarePlan): string {
  const { hardware } = plan;
  const memGb = (hardware.memoryBytes / GiB).toFixed(1);
  const scope = hardware.cgroupLimited ? "cgroup-limited" : "host";
  return (
    `[hardware] Detected ${hardware.cpus} CPU(s), ${memGb} GiB RAM (${scope}) -> ` +
    `resultCache=${Math.round(plan.resultCacheBytes / MiB)}MiB, ` +
    `cardCache=${Math.round(plan.cardCacheBytes / MiB)}MiB, ` +
    `maxInFlight=${plan.maxInFlightSearches}, onnxThreads=${plan.onnxThreads}`
  );
}

/** JSON-friendly summary exposed via GET /health. */
export function hardwareHealthSnapshot(plan: HardwarePlan) {
  return {
    cpus: plan.hardware.cpus,
    memoryMb: Math.round(plan.hardware.memoryBytes / MiB),
    cgroupLimited: plan.hardware.cgroupLimited,
    resultCacheMb: Math.round(plan.resultCacheBytes / MiB),
    cardCacheMb: Math.round(plan.cardCacheBytes / MiB),
    maxInFlightSearches: plan.maxInFlightSearches,
    maxEmbeddingJobs: plan.maxEmbeddingJobs,
    onnxThreads: plan.onnxThreads,
    recommendedMeiliIndexingMemoryMb: plan.recommendedMeiliIndexingMemoryMb,
    recommendedMeiliIndexingThreads: plan.recommendedMeiliIndexingThreads,
  };
}
