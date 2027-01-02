/**
 * @module warm-pool
 *
 * Frontier sandbox lifecycle primitives shared across ALL 5 backends (`omega`, `docker`, `e2b`, `daytona`, `modal`):
 *
 * 1. {@link HostedWarmPool}: Sub-second warm-pool checkout with live health-probe validation,
 *    dirty-container eviction, partial-boot rollback cleanup, and TTL/idle auto-reaper so ZERO
 *    zombie containers/processes/volumes ever leak.
 * 2. {@link SandboxSnapshotStateMachine}: Immutable SHA-256 checksum-verified CoW snapshot/restore/fork
 *    lineage state machine with atomic multi-fork rollback on partial failure.
 * 3. {@link SandboxMeteringLedger}: Exact per-second resource metering while active
 *    (Standard or Performance / Dedicated vCPU and RAM, `$0.09/GB` egress >1GB free,
 *    `$0.10/GB-mo` storage >5GB free, `$0.00/h` paused compute, canonical GPU rates), with guaranteed
 *    $0.00 billing on failed boot, $0.00 post-terminate, and 0 double-billing overlap violations.
 */
import { createHash, randomBytes } from "node:crypto";
import type { HostedBackend, HostedSnapshotInfo } from "./backend.js";
import { HostedSandboxError } from "./errors.js";

// ---------------------------------------------------------------------------
// 1. Hosted Sandbox Metering Rates (Active vCPU + RAM; Paused Compute $0)
// ---------------------------------------------------------------------------

/** Hosted sandbox resource metering rates, matching the published sandbox price (vCPU + RAM while active; $0 while paused). */
export const SEALED_SANDBOX_PRICING = Object.freeze({
  cpuPerVcpuHourUsd: 0.0014,
  ramPerGibHourUsd: 0.0011,
  perfVcpuPerHourUsd: 0.0045,
  perfRamPerGibHourUsd: 0.002,
  egressPerGbUsd: 0.09,
  egressFreeAllowanceGb: 1,
  storagePerGbMonthUsd: 0.10,
  storageFreeAllowanceGb: 5,
  pausedComputePerHourUsd: 0,
  gpuPerHourUsd: Object.freeze({
    T4: 0.50,
    L4: 0.69,
    A10G: 0.92,
    L40S: 1.79,
    "A100-40GB": 1.99,
    "A100-80GB": 2.49,
    A100: 2.49,
    H100: 3.49,
    H200: 4.29,
    B200: 6.49
  } as Readonly<Record<string, number>>)
});

export interface SandboxMeteringProfile {
  readonly vcpu: number;
  readonly memoryGib: number;
  /** Defaults to Standard. Dedicated uses the Performance rates. */
  readonly tier?: "standard" | "performance" | "dedicated";
  readonly gpu?: string | null;
}

export type SandboxBillingState = "booting" | "active" | "paused" | "terminated" | "boot_failed";

export interface SandboxMeteringSegment {
  readonly state: "active" | "paused";
  readonly startEpochSec: number;
  readonly endEpochSec: number;
  readonly durationSec: number;
  readonly profile: SandboxMeteringProfile;
  readonly hourlyRateUsd: number;
  readonly costUsd: number;
}

export interface SandboxMeteringSummary {
  readonly sandboxId: string;
  readonly state: SandboxBillingState;
  readonly activeSeconds: number;
  readonly pausedSeconds: number;
  readonly computeCostUsd: number;
  readonly egressBytes: number;
  readonly egressBillableGb: number;
  readonly egressCostUsd: number;
  readonly storageGbMonths: number;
  readonly storageBillableGbMonths: number;
  readonly storageCostUsd: number;
  readonly totalCostUsd: number;
  readonly overlapViolations: number;
  readonly segments: readonly SandboxMeteringSegment[];
}

/** Active hourly rate: Standard by default (`$0.0014/vCPU-h + $0.0011/GiB-h RAM`) or Performance / Dedicated (`$0.0045/vCPU-h + $0.0020/GiB-h RAM`), plus GPU. */
export function hourlyComputeRateUsd(profile: SandboxMeteringProfile): number {
  const rates = SEALED_SANDBOX_PRICING;
  const isPerformance = profile.tier === "performance" || profile.tier === "dedicated";
  const cpu = Math.max(0, profile.vcpu) * (isPerformance ? rates.perfVcpuPerHourUsd : rates.cpuPerVcpuHourUsd);
  const ram = Math.max(0, profile.memoryGib) * (isPerformance ? rates.perfRamPerGibHourUsd : rates.ramPerGibHourUsd);
  const gpuKey = profile.gpu !== undefined && profile.gpu !== null && profile.gpu !== "none" ? profile.gpu : undefined;
  const gpu = gpuKey !== undefined ? (rates.gpuPerHourUsd[gpuKey] ?? 0) : 0;
  return cpu + ram + gpu;
}

/**
 * Per-sandbox monotonic transition-second metering ledger.
 *
 * Guarantees:
 * - Failed boot (`markBootFailed()`) produces `$0.00` total cost.
 * - Paused intervals accrue `$0.00` compute burn.
 * - Terminated sandboxes never accrue post-terminate charges (`recordTransition` / `recordEgress` ignored/rejected).
 * - Zero double-billing (`overlapViolations === 0` enforced by monotonic epoch-second cursor).
 */
export class SandboxMeteringLedger {
  private state: SandboxBillingState = "booting";
  private profile: SandboxMeteringProfile;
  private cursorSec: number | undefined;
  private readonly segments: SandboxMeteringSegment[] = [];
  private egressBytes = 0;
  private storageGbMonths = 0;
  private overlapViolations = 0;

  constructor(
    readonly sandboxId: string,
    initialProfile: SandboxMeteringProfile
  ) {
    this.profile = { ...initialProfile };
  }

  /** Mark the sandbox live at `epochSec` (starts compute billing from this exact second). */
  markBootSucceeded(epochSec: number): void {
    if (this.state !== "booting") return;
    this.state = "active";
    this.cursorSec = Math.floor(epochSec);
  }

  /** Mark boot failure: voids all billing so failed boots NEVER charge the customer. */
  markBootFailed(): void {
    this.state = "boot_failed";
    this.segments.length = 0;
    this.egressBytes = 0;
    this.storageGbMonths = 0;
    this.cursorSec = undefined;
  }

  private closeCurrentSegment(nextEpochSec: number): void {
    if (this.cursorSec === undefined) return;
    if (this.state !== "active" && this.state !== "paused") return;
    const end = Math.floor(nextEpochSec);
    if (end < this.cursorSec) {
      this.overlapViolations += 1;
      throw new HostedSandboxError(
        "invalid_command",
        "bad_request",
        "metering",
        `Non-monotonic metering transition for ${this.sandboxId}: ${end} < ${this.cursorSec}.`
      );
    }
    const durationSec = end - this.cursorSec;
    if (durationSec > 0) {
      const hourlyRateUsd = this.state === "active" ? hourlyComputeRateUsd(this.profile) : SEALED_SANDBOX_PRICING.pausedComputePerHourUsd;
      const costUsd = (hourlyRateUsd * durationSec) / 3600;
      this.segments.push({
        state: this.state,
        startEpochSec: this.cursorSec,
        endEpochSec: end,
        durationSec,
        profile: { ...this.profile },
        hourlyRateUsd,
        costUsd
      });
    }
    this.cursorSec = end;
  }

  /** Transition to paused (`$0.00/h` compute). Ignored if already terminated or boot_failed. */
  pause(epochSec: number): void {
    if (this.state !== "active") return;
    this.closeCurrentSegment(epochSec);
    this.state = "paused";
  }

  /** Resume from paused back to active billing. */
  resume(epochSec: number): void {
    if (this.state !== "paused") return;
    this.closeCurrentSegment(epochSec);
    this.state = "active";
  }

  /** Apply a live vertical resize at `epochSec` with zero overlap between old and new rates. */
  resize(epochSec: number, nextProfile: SandboxMeteringProfile): void {
    if (this.state !== "active" && this.state !== "paused") return;
    this.closeCurrentSegment(epochSec);
    const tier = nextProfile.tier ?? this.profile.tier;
    this.profile = tier === undefined ? { ...nextProfile } : { ...nextProfile, tier };
  }

  /** Record outbound egress bytes (ignored if boot_failed or post-terminate). */
  recordEgressBytes(bytes: number): void {
    if (this.state !== "active" || !Number.isFinite(bytes) || bytes <= 0) return;
    this.egressBytes += Math.floor(bytes);
  }

  /** Record persistent storage usage in GB-months (ignored if boot_failed or post-terminate). */
  recordStorageGbMonths(gbMonths: number): void {
    if ((this.state !== "active" && this.state !== "paused") || !Number.isFinite(gbMonths) || gbMonths <= 0) return;
    this.storageGbMonths += gbMonths;
  }

  /** Atomically end billing at `epochSec`. No further compute/egress/storage charges can accrue after this. */
  terminate(epochSec: number): void {
    if (this.state === "boot_failed") return;
    if (this.state === "booting") {
      this.markBootFailed();
      return;
    }
    if (this.state === "terminated") return;
    this.closeCurrentSegment(epochSec);
    this.state = "terminated";
  }

  /** Snapshot current metering summary up to optional `asOfEpochSec`. */
  summary(asOfEpochSec?: number): SandboxMeteringSummary {
    if (this.state === "boot_failed" || this.state === "booting") {
      return {
        sandboxId: this.sandboxId,
        state: this.state,
        activeSeconds: 0,
        pausedSeconds: 0,
        computeCostUsd: 0,
        egressBytes: 0,
        egressBillableGb: 0,
        egressCostUsd: 0,
        storageGbMonths: 0,
        storageBillableGbMonths: 0,
        storageCostUsd: 0,
        totalCostUsd: 0,
        overlapViolations: this.overlapViolations,
        segments: []
      };
    }

    const segs: SandboxMeteringSegment[] = [...this.segments];
    if ((this.state === "active" || this.state === "paused") && asOfEpochSec !== undefined && this.cursorSec !== undefined) {
      const end = Math.floor(asOfEpochSec);
      if (end > this.cursorSec) {
        const durationSec = end - this.cursorSec;
        const hourlyRateUsd = this.state === "active" ? hourlyComputeRateUsd(this.profile) : 0;
        segs.push({
          state: this.state,
          startEpochSec: this.cursorSec,
          endEpochSec: end,
          durationSec,
          profile: { ...this.profile },
          hourlyRateUsd,
          costUsd: (hourlyRateUsd * durationSec) / 3600
        });
      }
    }

    let activeSeconds = 0;
    let pausedSeconds = 0;
    let computeCostUsd = 0;
    let prevEnd = -Infinity;
    let overlaps = this.overlapViolations;
    for (const seg of segs) {
      if (seg.startEpochSec < prevEnd) overlaps += 1;
      prevEnd = seg.endEpochSec;
      if (seg.state === "active") activeSeconds += seg.durationSec;
      else pausedSeconds += seg.durationSec;
      computeCostUsd += seg.costUsd;
    }

    const egressGb = this.egressBytes / 1_000_000_000;
    const egressBillableGb = Math.max(0, egressGb - SEALED_SANDBOX_PRICING.egressFreeAllowanceGb);
    const egressCostUsd = egressBillableGb * SEALED_SANDBOX_PRICING.egressPerGbUsd;

    const storageBillableGbMonths = Math.max(0, this.storageGbMonths - SEALED_SANDBOX_PRICING.storageFreeAllowanceGb);
    const storageCostUsd = storageBillableGbMonths * SEALED_SANDBOX_PRICING.storagePerGbMonthUsd;

    const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;
    return {
      sandboxId: this.sandboxId,
      state: this.state,
      activeSeconds,
      pausedSeconds,
      computeCostUsd: round6(computeCostUsd),
      egressBytes: this.egressBytes,
      egressBillableGb: round6(egressBillableGb),
      egressCostUsd: round6(egressCostUsd),
      storageGbMonths: round6(this.storageGbMonths),
      storageBillableGbMonths: round6(storageBillableGbMonths),
      storageCostUsd: round6(storageCostUsd),
      totalCostUsd: round6(computeCostUsd + egressCostUsd + storageCostUsd),
      overlapViolations: overlaps,
      segments: Object.freeze(segs)
    };
  }
}

// ---------------------------------------------------------------------------
// 2. Immutable Checksum-Verified CoW Snapshot / Restore / Fork State Machine
// ---------------------------------------------------------------------------

export type SnapshotLifecycleState = "capturing" | "ready" | "corrupted" | "deleted";

export interface VerifiedSnapshotRecord {
  readonly id: string;
  readonly sandboxId: string;
  readonly parentSnapshotId?: string;
  readonly depth: number;
  readonly name?: string;
  readonly state: SnapshotLifecycleState;
  readonly contentSha256: string;
  readonly sizeBytes: number;
  readonly createdAt: string;
  readonly immutable: true;
}

export interface SnapshotStateMachineOptions {
  /** Compute deterministic content checksum for a sandbox workspace (default hashes workspace manifest/info). */
  readonly computeChecksum?: (backend: HostedBackend, sandboxId: string, snapshotInfo: HostedSnapshotInfo) => Promise<{ sha256: string; sizeBytes: number }>;
  /** Verify restored sandbox content matches snapshot checksum. */
  readonly verifyRestored?: (backend: HostedBackend, restoredSandboxId: string, expectedSha256: string) => Promise<boolean>;
}

async function defaultComputeChecksum(
  backend: HostedBackend,
  sandboxId: string,
  info: HostedSnapshotInfo
): Promise<{ sha256: string; sizeBytes: number }> {
  const probe = await backend.run(sandboxId, {
    script: "find /workspace -type f 2>/dev/null | LC_ALL=C sort | while IFS= read -r f; do printf '%s:' \"$f\"; (sha256sum -- \"$f\" 2>/dev/null | awk '{print $1}' || shasum -a 256 -- \"$f\" 2>/dev/null | awk '{print $1}' || wc -c < \"$f\"); done",
    env: {},
    timeoutSec: 20
  }).catch(() => ({ exitCode: 1, output: "" }));
  if (probe.exitCode !== 0) {
    throw new HostedSandboxError(
      "spawn_failed",
      "api_error",
      backend.service,
      `Failed to compute deterministic workspace checksum for sandbox ${sandboxId} (exit ${probe.exitCode}).`
    );
  }
  const sha256 = createHash("sha256").update(probe.output, "utf8").digest("hex");
  return { sha256, sizeBytes: info.sizeBytes ?? Buffer.byteLength(probe.output, "utf8") };
}

/**
 * Deterministic immutable CoW snapshot/restore/fork state machine over any {@link HostedBackend}.
 *
 * Guarantees:
 * - Every snapshot is sealed with an immutable SHA-256 content checksum (`immutable: true`).
 * - Restore & fork verify checksum integrity by default and fail closed on tampering or corruption.
 * - Wrong caller-supplied `expectedSha256` is rejected without corrupting a healthy stored snapshot.
 * - Multi-way `fork(count)` performs atomic rollback cleanup of already-provisioned forks if ANY fork fails.
 */
export class SandboxSnapshotStateMachine {
  private readonly records = new Map<string, VerifiedSnapshotRecord>();
  private readonly latestBySandbox = new Map<string, string>();
  private readonly computeChecksum: NonNullable<SnapshotStateMachineOptions["computeChecksum"]>;
  private readonly verifyRestored: NonNullable<SnapshotStateMachineOptions["verifyRestored"]>;

  constructor(
    private readonly backend: HostedBackend,
    options: SnapshotStateMachineOptions = {}
  ) {
    this.computeChecksum = options.computeChecksum ?? defaultComputeChecksum;
    this.verifyRestored =
      options.verifyRestored ??
      (async (b, restoredSandboxId, expectedSha256) => {
        const { sha256 } = await this.computeChecksum(b, restoredSandboxId, {
          id: `verify-${restoredSandboxId}`,
          sandboxId: restoredSandboxId
        });
        return sha256.toLowerCase() === expectedSha256.toLowerCase();
      });
  }

  async capture(sandboxId: string, options: { readonly name?: string } = {}): Promise<VerifiedSnapshotRecord> {
    if (this.backend.snapshot === undefined) {
      throw new HostedSandboxError("invalid_command", "bad_request", this.backend.service, `${this.backend.service} backend does not support snapshot.`);
    }
    const info = await this.backend.snapshot(sandboxId, options);
    const { sha256, sizeBytes } = await this.computeChecksum(this.backend, sandboxId, info);
    const parentSnapshotId = this.latestBySandbox.get(sandboxId);
    const parentDepth = parentSnapshotId !== undefined ? (this.records.get(parentSnapshotId)?.depth ?? 0) : 0;
    const record: VerifiedSnapshotRecord = Object.freeze({
      id: info.id,
      sandboxId,
      ...(parentSnapshotId !== undefined ? { parentSnapshotId } : {}),
      depth: parentSnapshotId !== undefined ? parentDepth + 1 : 1,
      ...(options.name !== undefined ? { name: options.name } : info.name !== undefined ? { name: info.name } : {}),
      state: "ready",
      contentSha256: sha256,
      sizeBytes,
      createdAt: info.createdAt ?? new Date().toISOString(),
      immutable: true
    });
    this.records.set(record.id, record);
    this.latestBySandbox.set(sandboxId, record.id);
    return record;
  }

  get(snapshotId: string): VerifiedSnapshotRecord | undefined {
    return this.records.get(snapshotId);
  }

  list(sandboxId?: string): readonly VerifiedSnapshotRecord[] {
    const all = [...this.records.values()];
    return sandboxId === undefined ? all : all.filter((s) => s.sandboxId === sandboxId);
  }

  /** Return full CoW lineage chain from root ancestor to `snapshotId`. */
  lineage(snapshotId: string): readonly VerifiedSnapshotRecord[] {
    const chain: VerifiedSnapshotRecord[] = [];
    const seen = new Set<string>();
    let cur = this.records.get(snapshotId);
    while (cur !== undefined && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.unshift(cur);
      cur = cur.parentSnapshotId !== undefined ? this.records.get(cur.parentSnapshotId) : undefined;
    }
    return chain;
  }

  /** Mark a snapshot as corrupted (fail closed on future restores). */
  markCorrupted(snapshotId: string): void {
    const existing = this.records.get(snapshotId);
    if (existing !== undefined) {
      this.records.set(snapshotId, Object.freeze({ ...existing, state: "corrupted" }));
    }
  }

  /** Restore a verified immutable snapshot into a new sandbox, rolling back if verification fails. */
  async restore(snapshotId: string, expectedSha256?: string): Promise<string> {
    const record = this.records.get(snapshotId);
    if (record === undefined) {
      throw new HostedSandboxError("invalid_workspace", "not_found", this.backend.service, `Snapshot ${snapshotId} not found.`);
    }
    if (record.state !== "ready") {
      throw new HostedSandboxError("invalid_workspace", "bad_request", this.backend.service, `Snapshot ${snapshotId} is ${record.state} and cannot be restored.`);
    }
    if (expectedSha256 !== undefined && record.contentSha256 !== expectedSha256.toLowerCase()) {
      throw new HostedSandboxError("spawn_failed", "bad_request", this.backend.service, `Snapshot ${snapshotId} checksum mismatch (expected ${expectedSha256}, stored ${record.contentSha256}).`);
    }
    if (this.backend.restoreSnapshot === undefined) {
      throw new HostedSandboxError("invalid_command", "bad_request", this.backend.service, `${this.backend.service} backend does not support restoreSnapshot.`);
    }
    const newId = await this.backend.restoreSnapshot(record.sandboxId, snapshotId);
    let ok = false;
    try {
      ok = await this.verifyRestored(this.backend, newId, record.contentSha256);
    } catch {
      ok = false;
    }
    if (!ok) {
      await this.backend.remove(newId).catch(() => undefined);
      throw new HostedSandboxError("spawn_failed", "api_error", this.backend.service, `Restored sandbox ${newId} failed SHA-256 verification against snapshot ${snapshotId}.`);
    }
    this.latestBySandbox.set(newId, snapshotId);
    return newId;
  }

  /**
   * Fork a sandbox (or verified snapshot) into `count` independent clones with atomic rollback:
   * if ANY clone fails to boot or verify, every sibling clone created during this call is destroyed
   * so zero zombie sandboxes leak.
   */
  async fork(
    sandboxId: string,
    options: { readonly snapshotId?: string; readonly count?: number; readonly name?: string } = {}
  ): Promise<readonly string[]> {
    const count = options.count ?? 1;
    if (!Number.isInteger(count) || count < 1 || count > 64) {
      throw new HostedSandboxError("invalid_command", "bad_request", this.backend.service, `Invalid fork count: ${String(count)}.`);
    }
    const snapshotId = options.snapshotId;
    if (snapshotId !== undefined) {
      const record = this.records.get(snapshotId);
      if (record === undefined || record.state !== "ready") {
        throw new HostedSandboxError("invalid_workspace", "bad_request", this.backend.service, `Snapshot ${snapshotId} is unavailable for fork.`);
      }
    }

    const created: string[] = [];
    try {
      if (this.backend.fork !== undefined && snapshotId === undefined && count === 1) {
        const ids = await this.backend.fork(sandboxId, options);
        created.push(...ids);
      } else if (this.backend.restoreSnapshot !== undefined && snapshotId !== undefined) {
        for (let i = 0; i < count; i += 1) {
          created.push(await this.restore(snapshotId));
        }
      } else if (this.backend.fork !== undefined) {
        for (let i = 0; i < count; i += 1) {
          const ids = await this.backend.fork(sandboxId, {
            ...(snapshotId !== undefined ? { snapshotId } : {}),
            ...(options.name !== undefined ? { name: `${options.name}-${i + 1}` } : {}),
            count: 1
          });
          created.push(...ids);
        }
      } else {
        throw new HostedSandboxError("invalid_command", "bad_request", this.backend.service, `${this.backend.service} backend does not support fork.`);
      }

      if (snapshotId !== undefined) {
        const expected = this.records.get(snapshotId)!.contentSha256;
        for (const id of created) {
          const ok = await this.verifyRestored(this.backend, id, expected).catch(() => false);
          if (!ok) {
            throw new HostedSandboxError("spawn_failed", "api_error", this.backend.service, `Forked sandbox ${id} failed checksum verification.`);
          }
        }
      }
      return created;
    } catch (error) {
      await Promise.all(created.map((id) => this.backend.remove(id).catch(() => undefined)));
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Sub-Second Warm-Pool with Health-Probe, Dirty Eviction & TTL/Idle Auto-Reaper
// ---------------------------------------------------------------------------

export interface WarmPoolOptions {
  /** Target number of pre-warmed ready slots (default 2). */
  readonly targetReady?: number;
  /** Maximum total active + warm sandboxes allowed (default 64). */
  readonly maxTotal?: number;
  /** Idle timeout in ms after which checked-out active sandboxes are auto-paused (default 300_000). */
  readonly idlePauseMs?: number;
  /** Hard TTL in ms after which any sandbox (warm or checked out) is reaped and destroyed (default 3_600_000). */
  readonly hardTtlMs?: number;
  /** Maximum age of an unused warm slot before eviction and replacement (default 600_000). */
  readonly maxWarmAgeMs?: number;
  /** Resource profile used for metering checked-out sandboxes (default 1 vCPU, 1 GiB RAM). */
  readonly resourceProfile?: SandboxMeteringProfile;
  /** Optional custom health-probe function returning `{ healthy, dirty? }`. */
  readonly healthProbe?: (backend: HostedBackend, sandboxId: string) => Promise<{ readonly healthy: boolean; readonly dirty?: boolean }>;
  /** Clock seam for deterministic TTL/metering tests. Default `() => Date.now()`. */
  readonly now?: () => number;
}

interface WarmSlot {
  readonly sandboxId: string;
  readonly createdAtMs: number;
  readonly slotToken: string;
}

export interface CheckedOutSandbox {
  readonly sandboxId: string;
  readonly source: "warm_pool" | "cold_boot";
  readonly checkoutLatencyMs: number;
  readonly checkedOutAtMs: number;
  lastActivityMs: number;
  state: "active" | "paused" | "terminated";
  readonly ledger: SandboxMeteringLedger;
}

export interface WarmPoolMetrics {
  readonly ready: number;
  readonly active: number;
  readonly paused: number;
  readonly warmHits: number;
  readonly coldBoots: number;
  readonly dirtyEvictions: number;
  readonly bootRollbacks: number;
  readonly reapedIdlePaused: number;
  readonly reapedExpired: number;
  readonly p50CheckoutMs: number;
  readonly p95CheckoutMs: number;
}

async function defaultHealthProbe(backend: HostedBackend, sandboxId: string): Promise<{ readonly healthy: boolean; readonly dirty?: boolean }> {
  // Check both live exec responsiveness and clean workspace state (no stale tenant marker).
  const res = await backend.run(sandboxId, {
    script: 'if [ -e /workspace/.omega-tenant-dirty ]; then printf "DIRTY"; else printf "CLEAN"; fi',
    env: {},
    timeoutSec: 5
  }).catch(() => ({ exitCode: 1, output: "" }));
  if (res.exitCode !== 0) return { healthy: false };
  if (res.output.includes("DIRTY")) return { healthy: false, dirty: true };
  if (res.output.includes("CLEAN")) return { healthy: true, dirty: false };
  return { healthy: false };
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]! * 1000) / 1000;
}

/**
 * Deterministic sub-second warm pool with health-probe validation, dirty-container eviction,
 * partial-boot rollback cleanup, per-second metering, and TTL/idle auto-reaper.
 */
export class HostedWarmPool {
  private readonly targetReady: number;
  private readonly maxTotal: number;
  private readonly idlePauseMs: number;
  private readonly hardTtlMs: number;
  private readonly maxWarmAgeMs: number;
  private readonly profile: SandboxMeteringProfile;
  private readonly healthProbe: NonNullable<WarmPoolOptions["healthProbe"]>;
  private readonly now: () => number;

  private readonly readyQueue: WarmSlot[] = [];
  private readonly leased = new Map<string, CheckedOutSandbox>();
  private readonly checkoutLatenciesMs: number[] = [];
  private readonly inFlightProvisions = new Set<Promise<unknown>>();
  private inFlightCheckouts = 0;
  private inFlightFills = 0;
  private warmHits = 0;
  private coldBoots = 0;
  private dirtyEvictions = 0;
  private bootRollbacks = 0;
  private reapedIdlePaused = 0;
  private reapedExpired = 0;
  private closed = false;
  private reapTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly backend: HostedBackend,
    options: WarmPoolOptions = {}
  ) {
    this.targetReady = Math.max(0, options.targetReady ?? 2);
    this.maxTotal = Math.max(1, options.maxTotal ?? 64);
    this.idlePauseMs = Math.max(1_000, options.idlePauseMs ?? 300_000);
    this.hardTtlMs = Math.max(2_000, options.hardTtlMs ?? 3_600_000);
    this.maxWarmAgeMs = Math.max(2_000, options.maxWarmAgeMs ?? 600_000);
    this.profile = options.resourceProfile ?? { vcpu: 1, memoryGib: 1 };
    this.healthProbe = options.healthProbe ?? defaultHealthProbe;
    this.now = options.now ?? (() => Date.now());
  }

  /** Pre-warm slots up to `count` (defaults to `targetReady`). Rolls back any slot failing health probe. */
  async fill(count = this.targetReady): Promise<number> {
    if (this.closed) return 0;
    const goal = Math.min(count, Math.max(0, this.maxTotal - this.leased.size - this.inFlightCheckouts));
    let added = 0;
    while (
      !this.closed &&
      this.readyQueue.length + this.inFlightFills < goal &&
      this.leased.size + this.inFlightCheckouts + this.readyQueue.length + this.inFlightFills < this.maxTotal
    ) {
      this.inFlightFills += 1;
      try {
        const id = await this.provisionVerifiedSlot();
        if (this.closed || this.leased.size + this.inFlightCheckouts + this.readyQueue.length >= this.maxTotal) {
          await this.backend.remove(id).catch(() => undefined);
          break;
        }
        this.readyQueue.push({ sandboxId: id, createdAtMs: this.now(), slotToken: randomBytes(6).toString("hex") });
        added += 1;
      } finally {
        this.inFlightFills -= 1;
      }
    }
    return added;
  }

  /** Provision one fresh sandbox, health-probe it, and roll back cleanly if any post-create step fails or pool closes. */
  private provisionVerifiedSlot(): Promise<string> {
    const task = (async (): Promise<string> => {
      const id = await this.backend.create();
      try {
        if (this.closed) {
          throw new HostedSandboxError("invalid_workspace", "bad_request", this.backend.service, "Warm pool closed during boot.");
        }
        const probe = await this.healthProbe(this.backend, id);
        if (this.closed) {
          throw new HostedSandboxError("invalid_workspace", "bad_request", this.backend.service, "Warm pool closed during health probe.");
        }
        if (!probe.healthy || probe.dirty === true) {
          if (probe.dirty === true) this.dirtyEvictions += 1;
          throw new HostedSandboxError("spawn_failed", "unavailable", this.backend.service, `Sandbox ${id} failed initial health probe.`);
        }
        return id;
      } catch (error) {
        this.bootRollbacks += 1;
        await this.backend.remove(id).catch(() => undefined);
        throw error;
      }
    })();
    this.inFlightProvisions.add(task);
    void task.finally(() => this.inFlightProvisions.delete(task)).catch(() => undefined);
    return task;
  }

  /**
   * Check out a clean, health-verified sandbox.
   * Pops from the warm pool first, evicting and destroying any stale/dirty/unhealthy slots;
   * spills over to a verified cold boot if the pool is empty. Never charges on failed boot.
   * Synchronously reserves capacity (`inFlightCheckouts`) so concurrent checkouts never exceed `maxTotal`.
   */
  async checkout(): Promise<CheckedOutSandbox> {
    if (this.closed) {
      throw new HostedSandboxError("invalid_workspace", "bad_request", this.backend.service, "Warm pool is closed.");
    }
    if (this.leased.size + this.inFlightCheckouts >= this.maxTotal) {
      throw new HostedSandboxError("spawn_failed", "rate_limited", this.backend.service, `Warm pool capacity limit (${this.maxTotal}) reached.`);
    }
    this.inFlightCheckouts += 1;
    let reserved = true;
    const releaseReservation = (): void => {
      if (reserved) {
        reserved = false;
        this.inFlightCheckouts -= 1;
      }
    };
    try {
      const startedHr = process.hrtime.bigint();
      const nowMs = this.now();

      // Try warm slots first, validating age + live health/cleanliness.
      while (this.readyQueue.length > 0) {
        const slot = this.readyQueue.shift()!;
        const expired = nowMs - slot.createdAtMs >= this.maxWarmAgeMs;
        if (expired) {
          this.reapedExpired += 1;
          await this.backend.remove(slot.sandboxId).catch(() => undefined);
          continue;
        }
        const probe = await this.healthProbe(this.backend, slot.sandboxId).catch(() => ({ healthy: false, dirty: false }));
        if (this.closed) {
          await this.backend.remove(slot.sandboxId).catch(() => undefined);
          throw new HostedSandboxError("invalid_workspace", "bad_request", this.backend.service, "Warm pool is closed.");
        }
        if (!probe.healthy || probe.dirty === true) {
          this.dirtyEvictions += 1;
          await this.backend.remove(slot.sandboxId).catch(() => undefined);
          continue;
        }
        const latencyMs = Number(process.hrtime.bigint() - startedHr) / 1_000_000;
        this.warmHits += 1;
        this.checkoutLatenciesMs.push(latencyMs);
        releaseReservation();
        return this.registerLease(slot.sandboxId, "warm_pool", latencyMs);
      }

      if (this.closed) {
        throw new HostedSandboxError("invalid_workspace", "bad_request", this.backend.service, "Warm pool is closed.");
      }

      // Cold boot spillover with guaranteed rollback & $0.00 billing on failed boot.
      const ledgerProbe = new SandboxMeteringLedger("pending-boot", this.profile);
      let sandboxId: string;
      try {
        sandboxId = await this.provisionVerifiedSlot();
      } catch (error) {
        ledgerProbe.markBootFailed();
        throw error;
      }
      if (this.closed) {
        await this.backend.remove(sandboxId).catch(() => undefined);
        throw new HostedSandboxError("invalid_workspace", "bad_request", this.backend.service, "Warm pool is closed.");
      }
      const latencyMs = Number(process.hrtime.bigint() - startedHr) / 1_000_000;
      this.coldBoots += 1;
      this.checkoutLatenciesMs.push(latencyMs);
      releaseReservation();
      return this.registerLease(sandboxId, "cold_boot", latencyMs);
    } finally {
      releaseReservation();
    }
  }

  private registerLease(sandboxId: string, source: "warm_pool" | "cold_boot", checkoutLatencyMs: number): CheckedOutSandbox {
    const ts = this.now();
    const ledger = new SandboxMeteringLedger(sandboxId, this.profile);
    ledger.markBootSucceeded(Math.floor(ts / 1000));
    const entry: CheckedOutSandbox = {
      sandboxId,
      source,
      checkoutLatencyMs: Math.round(checkoutLatencyMs * 1000) / 1000,
      checkedOutAtMs: ts,
      lastActivityMs: ts,
      state: "active",
      ledger
    };
    this.leased.set(sandboxId, entry);
    return entry;
  }

  /** Touch a checked-out sandbox to extend its idle window (and resume if paused). */
  async touch(sandboxId: string): Promise<void> {
    const entry = this.leased.get(sandboxId);
    if (entry === undefined || entry.state === "terminated") return;
    const ts = this.now();
    if (entry.state === "paused") {
      if (this.backend.resume !== undefined) await this.backend.resume(sandboxId);
      entry.state = "active";
      entry.ledger.resume(Math.floor(ts / 1000));
    }
    entry.lastActivityMs = ts;
  }

  /** Release and destroy a checked-out sandbox (NEVER recycles tenant-dirty sandboxes into the warm pool). */
  async release(sandboxId: string): Promise<void> {
    const entry = this.leased.get(sandboxId);
    if (entry !== undefined) {
      entry.ledger.terminate(Math.floor(this.now() / 1000));
      entry.state = "terminated";
      this.leased.delete(sandboxId);
    }
    await this.backend.remove(sandboxId).catch(() => undefined);
  }

  /**
   * Sweep warm slots and checked-out sandboxes:
   * - Synchronously splices expired warm slots (`age >= maxWarmAgeMs`) before awaiting `remove()`,
   *   preventing races with concurrent `fill()` / `checkout()` calls.
   * - Auto-pauses idle checked-out sandboxes (`idle >= idlePauseMs`, compute burn drops to `$0.00/h`).
   * - Reaps and destroys hard-TTL expired sandboxes (`age >= hardTtlMs`).
   */
  async sweep(): Promise<{ readonly paused: readonly string[]; readonly reaped: readonly string[] }> {
    const nowMs = this.now();
    const paused: string[] = [];
    const reaped: string[] = [];

    // 1. Synchronously extract expired warm slots before any await so concurrent fill()/checkout()
    // cannot lose newly pushed slots or double-remove already-shifted slots.
    const expiredSlots: WarmSlot[] = [];
    for (let i = this.readyQueue.length - 1; i >= 0; i -= 1) {
      const slot = this.readyQueue[i]!;
      if (nowMs - slot.createdAtMs >= this.maxWarmAgeMs) {
        this.readyQueue.splice(i, 1);
        expiredSlots.push(slot);
      }
    }
    for (const slot of expiredSlots) {
      this.reapedExpired += 1;
      reaped.push(slot.sandboxId);
      await this.backend.remove(slot.sandboxId).catch(() => undefined);
    }

    // 2. Sweep leased sandboxes (hard TTL first, then idle pause)
    for (const entry of [...this.leased.values()]) {
      if (!this.leased.has(entry.sandboxId)) continue;
      if (nowMs - entry.checkedOutAtMs >= this.hardTtlMs) {
        this.reapedExpired += 1;
        reaped.push(entry.sandboxId);
        await this.release(entry.sandboxId);
      } else if (entry.state === "active" && nowMs - entry.lastActivityMs >= this.idlePauseMs) {
        if (this.backend.pause !== undefined) {
          await this.backend.pause(entry.sandboxId).catch(() => undefined);
        }
        if (entry.state === "active") {
          entry.state = "paused";
          entry.ledger.pause(Math.floor(nowMs / 1000));
          this.reapedIdlePaused += 1;
          paused.push(entry.sandboxId);
        }
      }
    }

    return { paused, reaped };
  }

  /** Start background auto-reaper interval (unref'd so it never holds the Node event loop open). */
  startAutoReaper(intervalMs = 5_000): void {
    if (this.reapTimer !== undefined || this.closed) return;
    this.reapTimer = setInterval(() => {
      void this.sweep().catch(() => undefined);
    }, Math.max(100, intervalMs));
    this.reapTimer.unref();
  }

  /** Drain and destroy ALL warm, leased, and in-flight provisioning sandboxes (scale-to-zero, zero leaks). */
  async close(): Promise<void> {
    this.closed = true;
    if (this.reapTimer !== undefined) {
      clearInterval(this.reapTimer);
      this.reapTimer = undefined;
    }
    const drainCurrent = async (): Promise<void> => {
      const warmIds = this.readyQueue.splice(0).map((s) => s.sandboxId);
      const leasedIds = [...this.leased.keys()];
      for (const id of leasedIds) {
        const entry = this.leased.get(id);
        if (entry !== undefined) {
          entry.ledger.terminate(Math.floor(this.now() / 1000));
          entry.state = "terminated";
        }
        this.leased.delete(id);
      }
      await Promise.all([...warmIds, ...leasedIds].map((id) => this.backend.remove(id).catch(() => undefined)));
    };
    await drainCurrent();
    // Wait for any in-flight provisionVerifiedSlot() calls to observe `this.closed` and roll back.
    if (this.inFlightProvisions.size > 0) {
      await Promise.allSettled([...this.inFlightProvisions]);
      await drainCurrent();
    }
  }

  metrics(): WarmPoolMetrics {
    let active = 0;
    let paused = 0;
    for (const entry of this.leased.values()) {
      if (entry.state === "active") active += 1;
      else if (entry.state === "paused") paused += 1;
    }
    return {
      ready: this.readyQueue.length,
      active,
      paused,
      warmHits: this.warmHits,
      coldBoots: this.coldBoots,
      dirtyEvictions: this.dirtyEvictions,
      bootRollbacks: this.bootRollbacks,
      reapedIdlePaused: this.reapedIdlePaused,
      reapedExpired: this.reapedExpired,
      p50CheckoutMs: percentile(this.checkoutLatenciesMs, 50),
      p95CheckoutMs: percentile(this.checkoutLatenciesMs, 95)
    };
  }
}
