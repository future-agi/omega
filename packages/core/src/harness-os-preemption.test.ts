// P-4 PREEMPTION — unit proof of the PURE preemption law (`selectPreemption`). The mechanism that acts on a
// decision (durable `preempt`, requeue, drive unwind) lives in the server; here we prove the LAW in isolation:
// starvation detection, the band-gap guard, best-challenger + victim choice, and age-up feeding preemption.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_AGE_UP_MS,
  selectPreemption,
  type PreemptibleRunningSlot,
  type PreemptionThresholds,
  type WorkQueueItem,
  type WorkQueueItemPriority
} from "./harness-os/process-queue/index.js";
import { createAgentProcessKernel } from "./harness-os-process-kernel.js";
import {
  PROCESS_PREEMPTED_METADATA_KEY,
  loadProcessKernel,
  preemptProcess
} from "./harness-os-runtime.js";

// --- fixtures --------------------------------------------------------------

function queued(
  id: string,
  priority: WorkQueueItemPriority,
  enqueueAt: number,
  overrides: Partial<WorkQueueItem> = {}
): WorkQueueItem {
  return {
    id,
    idempotencyKey: `key:${id}`,
    kind: "society-work",
    payload: {},
    priority,
    state: "queued",
    attempts: 0,
    maxAttempts: 3,
    enqueueAt,
    ...overrides
  };
}

function slot(
  processId: string,
  priority: WorkQueueItemPriority,
  startedAt: number,
  overrides: Partial<PreemptibleRunningSlot> = {}
): PreemptibleRunningSlot {
  return { processId, workItemId: `w-${processId}`, leaseId: `lease-${processId}`, priority, startedAt, ...overrides };
}

const STARVE: PreemptionThresholds = { starvationMs: 1_000 };
const NOW = 100_000;

// --- the law ---------------------------------------------------------------

describe("selectPreemption — starvation gate (P-4)", () => {
  it("a critical starved behind a running low reclaims the low slot", () => {
    const decision = selectPreemption(
      [slot("p-low", "low", NOW - 5_000)],
      [queued("crit", "critical", NOW - 2_000)],
      NOW,
      STARVE
    );
    expect(decision).not.toBeNull();
    expect(decision!.preemptProcessId).toBe("p-low");
    expect(decision!.preemptLeaseId).toBe("lease-p-low");
    expect(decision!.forItem.id).toBe("crit");
    expect(decision!.victimPriority).toBe("low");
    expect(decision!.challengerRank).toBe(0);
    expect(decision!.victimRank).toBe(3);
    expect(decision!.waitedMs).toBe(2_000);
  });

  it("does NOT preempt a challenger that has not yet waited the starvation threshold", () => {
    // Fresh critical (waited 500ms < 1000ms): it must start within the threshold, never instantly.
    expect(
      selectPreemption([slot("p-low", "low", NOW - 5_000)], [queued("crit", "critical", NOW - 500)], NOW, STARVE)
    ).toBeNull();
  });

  it("preempts once the fresh challenger crosses the threshold", () => {
    const running = [slot("p-low", "low", NOW - 5_000)];
    const item = [queued("crit", "critical", NOW - 500)];
    expect(selectPreemption(running, item, NOW, STARVE)).toBeNull();
    const later = selectPreemption(running, [queued("crit", "critical", NOW - 500)], NOW + 600, STARVE);
    expect(later).not.toBeNull();
    expect(later!.forItem.id).toBe("crit");
  });

  it("ignores a challenger whose notBefore has not passed", () => {
    expect(
      selectPreemption(
        [slot("p-low", "low", NOW - 5_000)],
        [queued("crit", "critical", NOW - 9_000, { notBefore: NOW + 1 })],
        NOW,
        STARVE
      )
    ).toBeNull();
  });

  it("ignores non-queued challengers (only queued items compete)", () => {
    expect(
      selectPreemption(
        [slot("p-low", "low", NOW - 5_000)],
        [queued("crit", "critical", NOW - 9_000, { state: "leased" })],
        NOW,
        STARVE
      )
    ).toBeNull();
  });
});

describe("selectPreemption — band gap guard (P-4)", () => {
  it("does NOT preempt when the running band equals the challenger band", () => {
    expect(
      selectPreemption([slot("p-hi", "high", NOW - 5_000)], [queued("hi", "high", NOW - 9_000)], NOW, STARVE)
    ).toBeNull();
  });

  it("does NOT preempt when the band gap is below minBandGap", () => {
    // high(1) challenger vs normal(2) running: gap 1 < required 2 → no preemption.
    expect(
      selectPreemption(
        [slot("p-norm", "normal", NOW - 5_000)],
        [queued("hi", "high", NOW - 9_000)],
        NOW,
        { starvationMs: 1_000, minBandGap: 2 }
      )
    ).toBeNull();
  });

  it("preempts when the gap meets minBandGap exactly", () => {
    // critical(0) vs normal(2): gap 2 == required 2 → preempts.
    const decision = selectPreemption(
      [slot("p-norm", "normal", NOW - 5_000)],
      [queued("crit", "critical", NOW - 9_000)],
      NOW,
      { starvationMs: 1_000, minBandGap: 2 }
    );
    expect(decision?.preemptProcessId).toBe("p-norm");
  });

  it("returns null when there is nothing running to reclaim", () => {
    expect(selectPreemption([], [queued("crit", "critical", NOW - 9_000)], NOW, STARVE)).toBeNull();
  });

  it("returns null when no queued challenger exists", () => {
    expect(selectPreemption([slot("p-low", "low", NOW - 5_000)], [], NOW, STARVE)).toBeNull();
  });
});

describe("selectPreemption — best challenger + victim choice (P-4)", () => {
  it("serves the best (oldest) among equally-ranked starved challengers", () => {
    const decision = selectPreemption(
      [slot("p-low", "low", NOW - 5_000)],
      [queued("crit-new", "critical", NOW - 2_000), queued("crit-old", "critical", NOW - 8_000)],
      NOW,
      STARVE
    );
    expect(decision!.forItem.id).toBe("crit-old");
    expect(decision!.waitedMs).toBe(8_000);
  });

  it("reclaims the LOWEST band victim first (low over normal)", () => {
    const decision = selectPreemption(
      [slot("p-norm", "normal", NOW - 5_000), slot("p-low", "low", NOW - 5_000)],
      [queued("crit", "critical", NOW - 9_000)],
      NOW,
      STARVE
    );
    expect(decision!.preemptProcessId).toBe("p-low");
    expect(decision!.victimPriority).toBe("low");
  });

  it("breaks victim ties toward the YOUNGEST slot (preserves the most-invested work)", () => {
    const decision = selectPreemption(
      [slot("p-old", "low", NOW - 20_000), slot("p-young", "low", NOW - 2_000)],
      [queued("crit", "critical", NOW - 9_000)],
      NOW,
      STARVE
    );
    expect(decision!.preemptProcessId).toBe("p-young");
  });

  it("only the single best challenger competes — no victim for it means no preemption", () => {
    // Best challenger high(1) has no valid victim (running is also high); a weaker challenger must NOT sneak in.
    expect(
      selectPreemption(
        [slot("p-hi", "high", NOW - 5_000)],
        [queued("hi", "high", NOW - 9_000), queued("norm", "normal", NOW - 9_000)],
        NOW,
        STARVE
      )
    ).toBeNull();
  });
});

describe("selectPreemption — age-up feeds preemption (P-4)", () => {
  it("a long-starved low challenger that has climbed bands can preempt a running low", () => {
    // Wait > 3 * ageUp so low(3) ages up to effective critical(0); it now outranks a running low(3) by gap 3.
    const waited = 3 * DEFAULT_AGE_UP_MS + 1;
    const decision = selectPreemption(
      [slot("p-low", "low", NOW - 60_000)],
      [queued("aged", "low", NOW - waited)],
      NOW,
      STARVE
    );
    expect(decision).not.toBeNull();
    expect(decision!.challengerRank).toBe(0);
    expect(decision!.victimRank).toBe(3);
  });

  it("age-up disabled (Infinity) leaves a low challenger unable to preempt a running low", () => {
    const waited = 10 * DEFAULT_AGE_UP_MS;
    expect(
      selectPreemption(
        [slot("p-low", "low", NOW - 60_000)],
        [queued("aged", "low", NOW - waited)],
        NOW,
        { starvationMs: 1_000, ageUpMs: Number.POSITIVE_INFINITY }
      )
    ).toBeNull();
  });
});

describe("selectPreemption — input validation (P-4)", () => {
  it("rejects a non-finite / negative starvationMs", () => {
    expect(() => selectPreemption([], [], NOW, { starvationMs: -1 })).toThrow(/starvationMs/);
    expect(() => selectPreemption([], [], NOW, { starvationMs: Number.NaN })).toThrow(/starvationMs/);
  });

  it("rejects a minBandGap below 1 or non-integer", () => {
    expect(() => selectPreemption([], [], NOW, { starvationMs: 1_000, minBandGap: 0 })).toThrow(/minBandGap/);
    expect(() => selectPreemption([], [], NOW, { starvationMs: 1_000, minBandGap: 1.5 })).toThrow(/minBandGap/);
  });
});

// --- the preempt VERB (P-4): resumable process-record transition, durable + snapshot-safe ---

describe("preemptProcess — resumable process transition (P-4)", () => {
  it("preempts a running process to the RESUMABLE paused state and back", () => {
    const kernel = createAgentProcessKernel();
    const proc = kernel.spawn({ identity: { role: "victim" }, kind: "worker" });
    kernel.start(proc.ref.id);

    const paused = preemptProcess(kernel, proc.ref.id, "critical starved behind low");
    expect(paused.status).toBe("paused");
    const pausedEvent = paused.events.at(-1)!;
    expect(pausedEvent.type).toBe("paused");
    expect(pausedEvent.reason).toContain("Preempted:");
    expect(pausedEvent.metadata?.[PROCESS_PREEMPTED_METADATA_KEY]).toBe(true);
    expect(pausedEvent.metadata?.["preemptReason"]).toBe("critical starved behind low");

    // Resumable: the reclaimed slot returns to running with no loss of identity/spend.
    const resumed = kernel.resume(proc.ref.id);
    expect(resumed.status).toBe("running");
  });

  it("refuses to preempt a process that is not running (only running work is preemptible)", () => {
    const kernel = createAgentProcessKernel();
    const proc = kernel.spawn({ identity: { role: "not-started" }, kind: "worker" });
    // still `starting` — pause is illegal from starting, so preempt fails closed.
    expect(() => preemptProcess(kernel, proc.ref.id, "too early")).toThrow();
  });
});

describe("durable preempt — survives a hard kill (P-4 + Article XI)", () => {
  function scratchSnapshot(): string {
    return join(mkdtempSync(join(tmpdir(), "omega-preempt-")), "kernel.snapshot.json");
  }

  it("a preempted (paused) process rehydrates paused, then resumes, across reboots", () => {
    const snapshotPath = scratchSnapshot();

    // boot 1: run a process, then preempt it via the durable kernel's own `preempt` verb.
    const k1 = loadProcessKernel({ snapshotPath });
    const proc = k1.spawn({ id: "victim-1", identity: { role: "victim" }, kind: "worker" });
    k1.start(proc.ref.id);
    const paused = k1.preempt(proc.ref.id, "reclaimed for a critical");
    expect(paused.status).toBe("paused");

    // HARD DEATH: drop refs. Write-through already persisted the paused state.
    const k2 = loadProcessKernel({ snapshotPath });
    expect(k2.getProcess("victim-1")?.status).toBe("paused");

    // resume on the rehydrated kernel and confirm it persists across a third boot.
    k2.resume("victim-1");
    const k3 = loadProcessKernel({ snapshotPath });
    expect(k3.getProcess("victim-1")?.status).toBe("running");
  });
});
