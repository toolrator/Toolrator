import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  computeHardwarePlan,
  detectHardware,
  formatHardwareSummary,
  hardwareHealthSnapshot,
} from "../src/hardware.js";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

describe("hardware detection and universal auto-tuning", () => {
  test("reads Linux cgroup v2 CPU and memory quotas below host totals", () => {
    const files: Record<string, string> = {
      "/sys/fs/cgroup/memory.max": String(2 * GiB),
      "/sys/fs/cgroup/cpu.max": "100000 100000",
    };
    const hw = detectHardware({}, {
      platform: "linux",
      hostMemoryBytes: 64 * GiB,
      hostCpus: 16,
      readFileSync: (p) => files[p] ?? null,
    });
    assert.equal(hw.cpus, 1);
    assert.equal(hw.memoryBytes, 2 * GiB);
    assert.equal(hw.cgroupLimited, true);
  });

  test("falls back cleanly to cgroup v1 and ignores unbounded sentinels", () => {
    const files: Record<string, string> = {
      "/sys/fs/cgroup/memory.max": "max\n",
      "/sys/fs/cgroup/memory/memory.limit_in_bytes": String(3 * GiB),
      "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "200000",
      "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000",
    };
    const hw = detectHardware({}, {
      platform: "linux",
      hostMemoryBytes: 12 * GiB,
      hostCpus: 4,
      readFileSync: (p) => files[p] ?? null,
    });
    assert.equal(hw.cpus, 2);
    assert.equal(hw.memoryBytes, 3 * GiB);
    assert.equal(hw.cgroupLimited, true);

    const unboundedFiles: Record<string, string> = {
      "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712",
      "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "-1",
      "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000",
    };
    const unbounded = detectHardware({}, {
      platform: "linux",
      hostMemoryBytes: 12 * GiB,
      hostCpus: 4,
      readFileSync: (p) => unboundedFiles[p] ?? null,
    });
    assert.equal(unbounded.memoryBytes, 12 * GiB);
    assert.equal(unbounded.cpus, 4);
    assert.equal(unbounded.cgroupLimited, false);
  });

  test("scales caches and concurrency proportionally from tiny containers to large servers", () => {
    const tiny = computeHardwarePlan({
      cpus: 1,
      hostCpus: 8,
      memoryBytes: 1 * GiB,
      hostMemoryBytes: 32 * GiB,
      cgroupLimited: true,
    });
    const vps12g = computeHardwarePlan({
      cpus: 2,
      hostCpus: 2,
      memoryBytes: 12 * GiB,
      hostMemoryBytes: 12 * GiB,
      cgroupLimited: false,
    });
    const big = computeHardwarePlan({
      cpus: 32,
      hostCpus: 32,
      memoryBytes: 128 * GiB,
      hostMemoryBytes: 128 * GiB,
      cgroupLimited: false,
    });

    assert.equal(tiny.maxInFlightSearches, 16);
    assert.equal(tiny.onnxThreads, 1);
    assert.ok(tiny.resultCacheBytes < vps12g.resultCacheBytes);
    assert.ok(vps12g.resultCacheBytes < big.resultCacheBytes);
    assert.equal(vps12g.maxInFlightSearches, 32);
    assert.equal(vps12g.recommendedMeiliIndexingThreads, 1);
    assert.equal(big.maxInFlightSearches, 256);
    assert.equal(big.onnxThreads, 8);
    assert.equal(big.recommendedMeiliIndexingThreads, 8);
    assert.match(formatHardwareSummary(vps12g), /2 CPU\(s\), 12\.0 GiB RAM/);
    assert.equal(hardwareHealthSnapshot(vps12g).cpus, 2);
  });

  test("honors explicit environment overrides over detected defaults", () => {
    const hw = detectHardware({ TOOLHUB_MEMORY_BUDGET_MB: "4096" }, {
      platform: "win32",
      hostMemoryBytes: 32 * GiB,
      hostCpus: 8,
    });
    assert.equal(hw.memoryBytes, 4096 * MiB);

    const plan = computeHardwarePlan(hw, {
      TOOLHUB_RESULT_CACHE_MB: "200",
      TOOLHUB_CARD_CACHE_MB: "50",
      TOOLHUB_MAX_IN_FLIGHT_SEARCHES: "64",
      TOOLHUB_MAX_EMBEDDING_JOBS: "10",
      TOOLHUB_ONNX_THREADS: "3",
    });
    assert.equal(plan.resultCacheBytes, 200 * MiB);
    assert.equal(plan.cardCacheBytes, 50 * MiB);
    assert.equal(plan.maxInFlightSearches, 64);
    assert.equal(plan.maxEmbeddingJobs, 10);
    assert.equal(plan.onnxThreads, 3);
  });
});
