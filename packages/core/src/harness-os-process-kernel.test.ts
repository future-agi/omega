import { describe, expect, it } from "vitest";
import {
  AGENT_PROCESS_LIFECYCLE,
  AGENT_PROCESS_SNAPSHOT_VERSION,
  AgentProcessError,
  AgentProcessNotFoundError,
  AgentProcessTransitionError,
  createAgentProcessKernel,
  restoreAgentProcessKernel,
  summarizeAgentProcess,
  OMEGA_AGENT_PROCESS_EVENT_PROTOCOL,
  OMEGA_AGENT_PROCESS_KERNEL_SNAPSHOT_PROTOCOL,
  type AgentProcessEvent,
  type AgentProcessKernel,
  type AgentProcessRecord,
  type LifecycleOperation
} from "./harness-os-process-kernel.js";
import type { AgentProcessStatus } from "./harness-os-contracts.js";
import { createMemoryScopeRef } from "./harness-os-contracts.js";

function eventTypes(events: readonly AgentProcessEvent[]): string[] {
  return events.map((event) => event.type);
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error instanceof AgentProcessError ? error.code : `not-AgentProcessError:${String(error)}`;
  }
}

const ALL_STATUSES: readonly AgentProcessStatus[] = [
  "starting",
  "running",
  "paused",
  "hibernating",
  "stopping",
  "stopped",
  "failed",
  "killed"
];

// Hard-coded expected machine, written INDEPENDENTLY of AGENT_PROCESS_LIFECYCLE so the matrix
// test cannot become a tautological echo of the implementation table.
const EXPECTED_LIFECYCLE: Record<LifecycleOperation, { from: readonly AgentProcessStatus[]; to: AgentProcessStatus }> = {
  start: { from: ["starting"], to: "running" },
  pause: { from: ["running"], to: "paused" },
  resume: { from: ["paused"], to: "running" },
  hibernate: { from: ["running", "paused"], to: "hibernating" },
  wake: { from: ["hibernating"], to: "running" },
  requestStop: { from: ["running", "paused"], to: "stopping" },
  stop: { from: ["starting", "running", "paused", "hibernating", "stopping"], to: "stopped" },
  kill: { from: ["starting", "running", "paused", "hibernating", "stopping"], to: "killed" },
  fail: { from: ["starting", "running", "paused", "hibernating", "stopping"], to: "failed" }
};

const OPERATIONS = Object.keys(EXPECTED_LIFECYCLE) as LifecycleOperation[];

const INVOKE: Record<LifecycleOperation, (kernel: AgentProcessKernel, id: string) => AgentProcessRecord> = {
  start: (k, id) => k.start(id),
  pause: (k, id) => k.pause(id),
  resume: (k, id) => k.resume(id),
  hibernate: (k, id) => k.hibernate(id),
  wake: (k, id) => k.wake(id),
  requestStop: (k, id) => k.requestStop(id),
  stop: (k, id) => k.stop(id),
  kill: (k, id) => k.kill(id),
  fail: (k, id) => k.fail(id, "matrix")
};

// Drive a fresh process into a target status using only legal edges.
function driveTo(kernel: AgentProcessKernel, id: string, status: AgentProcessStatus): void {
  kernel.spawn({ id, identity: { role: "w" } });
  if (status === "starting") return;
  if (status === "stopped") {
    kernel.start(id);
    kernel.stop(id);
    return;
  }
  if (status === "failed") {
    kernel.start(id);
    kernel.fail(id, "drive");
    return;
  }
  if (status === "killed") {
    kernel.start(id);
    kernel.kill(id);
    return;
  }
  kernel.start(id); // running
  if (status === "running") return;
  if (status === "paused") {
    kernel.pause(id);
    return;
  }
  if (status === "hibernating") {
    kernel.hibernate(id);
    return;
  }
  if (status === "stopping") {
    kernel.requestStop(id);
    return;
  }
  throw new Error(`driveTo cannot reach ${status}`);
}

describe("agent process kernel - spawn and registration (3A/3C)", () => {
  it("registers identity, permissions, budget, and a memory scope ref", () => {
    const kernel = createAgentProcessKernel();
    const memoryScopeRef = createMemoryScopeRef({ id: "mem-1", scope: "process", processId: "p" });
    const record = kernel.spawn({
      id: "proc-1",
      kind: "society",
      identity: { role: "researcher", duty: "find truth" },
      permissions: ["read:web", "run:sandbox", "read:web"],
      budget: { maxTokens: 1000 },
      memoryScopeRef
    });

    expect(record.ref.id).toBe("proc-1");
    expect(record.ref.protocol).toBe("omega-agent-process-ref/v0");
    expect(record.ref.status).toBeUndefined(); // status lives on the record, not the ref (I1)
    expect(record.status).toBe("starting");
    expect(record.kind).toBe("society");
    expect(record.identity).toEqual({ role: "researcher", duty: "find truth" });
    expect(record.permissions).toEqual(["read:web", "run:sandbox"]); // deduped
    expect(record.budget).toEqual({ maxTokens: 1000 });
    expect(record.memoryScopeRef?.id).toBe("mem-1");
    expect(record.spend).toEqual({
      costUsd: 0,
      tokens: 0,
      wallMs: 0,
      sandboxCpuMs: 0,
      sandboxStorageBytes: 0,
      realtimeMinutes: 0
    });
    expect(eventTypes(record.events)).toEqual(["spawned"]);
    expect(record.events[0]?.protocol).toBe(OMEGA_AGENT_PROCESS_EVENT_PROTOCOL);
    expect(record.events[0]?.seq).toBe(0);
  });

  it("throws typed error codes on invalid spawn input", () => {
    const kernel = createAgentProcessKernel();
    expect(codeOf(() => kernel.spawn({ identity: { role: "  " } }))).toBe("invalid_identity");
    expect(codeOf(() => kernel.spawn({ identity: { role: "x" }, budget: { maxCostUsd: -1 } }))).toBe("invalid_budget");
    expect(codeOf(() => kernel.spawn({ identity: { role: "x" }, budget: { maxTokens: Number.NaN } }))).toBe("invalid_budget");
    kernel.spawn({ id: "dup", identity: { role: "x" } });
    expect(codeOf(() => kernel.spawn({ id: "dup", identity: { role: "y" } }))).toBe("duplicate_process_id");
  });
});

describe("agent process kernel - full lifecycle + hibernate JSON round-trip (3A/3B)", () => {
  it("preserves event history across snapshot -> JSON -> restore into a NEW kernel, then wakes", () => {
    const kernel = createAgentProcessKernel();
    const id = "proc-life";
    kernel.spawn({ id, identity: { role: "worker" } });
    kernel.start(id);
    kernel.heartbeat(id);
    kernel.pause(id);
    kernel.resume(id);
    kernel.hibernate(id);

    const before = kernel.getProcess(id);
    expect(before?.status).toBe("hibernating");
    expect(eventTypes(before?.events ?? [])).toEqual([
      "spawned",
      "started",
      "heartbeat",
      "paused",
      "resumed",
      "hibernated"
    ]);

    // Prove JSON-serializability: round-trip the snapshot through JSON, not just the live object.
    const snapshot = kernel.snapshotKernel();
    expect(snapshot.protocol).toBe(OMEGA_AGENT_PROCESS_KERNEL_SNAPSHOT_PROTOCOL);
    expect(snapshot.version).toBe(AGENT_PROCESS_SNAPSHOT_VERSION);
    const rehydrated = JSON.parse(JSON.stringify(snapshot));
    expect(rehydrated).toEqual(snapshot); // no Map/Set/function leaked into the snapshot

    const restored = restoreAgentProcessKernel(rehydrated);
    const restoredEvents = restored.getEvents(id);
    expect(eventTypes(restoredEvents)).toEqual([
      "spawned",
      "started",
      "heartbeat",
      "paused",
      "resumed",
      "hibernated"
    ]);
    expect(restoredEvents.map((event) => event.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(restored.getProcess(id)?.status).toBe("hibernating");

    const woken = restored.wake(id);
    expect(woken.status).toBe("running");
    expect(woken.events.at(-1)?.type).toBe("woke");
    expect(woken.events.at(-1)?.seq).toBe(6);
    // The original kernel is untouched by operations on the restored copy.
    expect(kernel.getProcess(id)?.status).toBe("hibernating");
  });

  it("round-trips a table of in-flight states with events and spend intact", () => {
    const kernel = createAgentProcessKernel();
    for (const status of ["starting", "running", "paused", "hibernating", "stopping"] as AgentProcessStatus[]) {
      driveTo(kernel, status, status);
    }
    kernel.recordSpend("running", { tokens: 5, costUsd: 0.01 });

    const restored = restoreAgentProcessKernel(JSON.parse(JSON.stringify(kernel.snapshotKernel())));
    for (const status of ["starting", "running", "paused", "hibernating", "stopping"] as AgentProcessStatus[]) {
      expect(restored.getProcess(status)?.status).toBe(status);
      expect(restored.getEvents(status)).toEqual(kernel.getEvents(status));
    }
    expect(restored.getProcess("running")?.spend.tokens).toBe(5);
  });
});

describe("agent process kernel - exhaustive transition matrix (3B)", () => {
  it("keeps the exported machine in sync with the independently declared expectation", () => {
    expect(Object.keys(AGENT_PROCESS_LIFECYCLE).sort()).toEqual([...OPERATIONS].sort());
    for (const op of OPERATIONS) {
      const spec = AGENT_PROCESS_LIFECYCLE[op];
      expect([...spec.from].sort()).toEqual([...EXPECTED_LIFECYCLE[op].from].sort());
      expect(spec.to).toBe(EXPECTED_LIFECYCLE[op].to);
    }
  });

  it("legal (status, operation) pairs succeed and every other pair fails closed", () => {
    for (const status of ALL_STATUSES) {
      for (const op of OPERATIONS) {
        const kernel = createAgentProcessKernel();
        const id = `${status}__${op}`;
        driveTo(kernel, id, status);
        const legal = EXPECTED_LIFECYCLE[op].from.includes(status);
        if (legal) {
          const result = INVOKE[op](kernel, id);
          expect(result.status, `${op} from ${status}`).toBe(EXPECTED_LIFECYCLE[op].to);
        } else {
          let thrown: unknown;
          try {
            INVOKE[op](kernel, id);
          } catch (error) {
            thrown = error;
          }
          expect(thrown, `${op} from ${status} should throw`).toBeInstanceOf(AgentProcessTransitionError);
          expect((thrown as AgentProcessError).code).toBe("illegal_transition");
          // No mutation on a rejected transition.
          expect(kernel.getProcess(id)?.status).toBe(status);
        }
      }
    }
  });

  it("heartbeat is legal only in running and does not change status", () => {
    const kernel = createAgentProcessKernel();
    for (const status of ALL_STATUSES) {
      const id = `hb_${status}`;
      driveTo(kernel, id, status);
      if (status === "running") {
        const beaten = kernel.heartbeat(id);
        expect(beaten.status).toBe("running");
        expect(beaten.events.at(-1)?.type).toBe("heartbeat");
      } else {
        expect(codeOf(() => kernel.heartbeat(id))).toBe("illegal_transition");
      }
    }
  });
});

describe("agent process kernel - budget, pressure, and kill taxonomy (3D)", () => {
  it("emits a pressure event and kills with category budget when a token budget is exceeded", () => {
    const kernel = createAgentProcessKernel();
    const id = "proc-budget";
    kernel.spawn({ id, identity: { role: "spender" }, budget: { maxTokens: 100 }, policy: { killOnBudgetExceeded: true } });
    kernel.start(id);

    const after = kernel.recordSpend(id, { tokens: 150, costUsd: 0.2 });
    expect(after.status).toBe("killed");
    expect(after.spend.tokens).toBe(150);

    const pressure = after.events.find((event) => event.type === "pressure");
    expect(pressure?.pressure).toEqual({ dimension: "tokens", limit: 100, observed: 150 });
    expect(eventTypes(after.events)).toEqual(["spawned", "started", "spend_recorded", "pressure", "killed"]);
    expect(after.endReasonCategory).toBe("budget");
    expect(after.events.at(-1)?.category).toBe("budget");

    // recordSpend on a terminal process is fail-closed with a typed code.
    expect(codeOf(() => kernel.recordSpend(id, { tokens: 1 }))).toBe("terminal_process");
  });

  it("emits pressure but keeps running when killOnBudgetExceeded is off", () => {
    const kernel = createAgentProcessKernel();
    const id = "proc-warn";
    kernel.spawn({ id, identity: { role: "spender" }, budget: { maxCostUsd: 1 } });
    kernel.start(id);
    const after = kernel.recordSpend(id, { costUsd: 2.5 });
    expect(after.status).toBe("running");
    expect(eventTypes(after.events)).toEqual(["spawned", "started", "spend_recorded", "pressure"]);
    expect(after.events.at(-1)?.pressure?.dimension).toBe("costUsd");
  });

  it("persists normalized keyed spend metadata and deduplicates after snapshot restore", () => {
    const kernel = createAgentProcessKernel();
    const id = "proc-keyed-persisted";
    kernel.spawn({ id, identity: { role: "spender" } });
    kernel.start(id);

    const first = kernel.recordSpend(id, { sourceId: "provider:usage-1", tokens: 12, sandboxCpuMs: 5 });
    expect(first.events.find((event) => event.type === "spend_recorded")?.metadata).toEqual({
      sourceId: "provider:usage-1",
      delta: {
        costUsd: 0,
        tokens: 12,
        sandboxCpuMs: 5,
        sandboxStorageBytes: 0,
        realtimeMinutes: 0
      }
    });

    const restored = restoreAgentProcessKernel(JSON.parse(JSON.stringify(kernel.snapshotKernel())));
    const beforeDuplicate = restored.getProcess(id);
    const duplicate = restored.recordSpend(id, {
      sourceId: "provider:usage-1",
      costUsd: 0,
      tokens: 12,
      sandboxCpuMs: 5,
      sandboxStorageBytes: 0,
      realtimeMinutes: 0
    });

    expect(duplicate).toBe(beforeDuplicate);
    expect(duplicate.spend).toEqual(first.spend);
    expect(duplicate.events.filter((event) => event.type === "spend_recorded")).toHaveLength(1);
  });

  it("rebuilds the source index and deduplicates 10k keyed charges after restore", () => {
    const now = Date.UTC(2025, 0, 1);
    const kernel = createAgentProcessKernel({ now: () => now });
    const id = "proc-keyed-10k";
    const sourceCount = 10_000;
    kernel.spawn({ id, identity: { role: "spender" } });
    kernel.start(id);
    for (let index = 0; index < sourceCount; index += 1) {
      kernel.recordSpend(id, { sourceId: `provider:usage-${index}`, tokens: 1, sandboxCpuMs: 2 });
    }
    kernel.stop(id);

    const restored = restoreAgentProcessKernel(JSON.parse(JSON.stringify(kernel.snapshotKernel())), {
      now: () => now
    });
    const beforeReplay = restored.getProcess(id);
    for (let index = 0; index < sourceCount; index += 1) {
      restored.recordSpend(id, { sourceId: `provider:usage-${index}`, tokens: 1, sandboxCpuMs: 2 });
    }
    const afterReplay = restored.getProcess(id);

    expect(afterReplay).toBe(beforeReplay);
    expect(afterReplay?.spend.tokens).toBe(sourceCount);
    expect(afterReplay?.spend.sandboxCpuMs).toBe(sourceCount * 2);
    expect(afterReplay?.events).toHaveLength(sourceCount + 3);
    expect(afterReplay?.events.filter((event) => event.type === "spend_recorded")).toHaveLength(sourceCount);
  });

  it("rejects repeated keyed spend receipts while rebuilding the restore index", () => {
    const kernel = createAgentProcessKernel();
    const id = "proc-keyed-corrupt";
    kernel.spawn({ id, identity: { role: "spender" } });
    kernel.start(id);
    kernel.recordSpend(id, { sourceId: "provider:usage-a", tokens: 1 });
    kernel.recordSpend(id, { sourceId: "provider:usage-b", tokens: 2 });
    const snapshot = kernel.snapshotKernel();
    const process = snapshot.processes[0]!;
    const conflicting = {
      ...snapshot,
      processes: [
        {
          ...process,
          events: process.events.map((event) =>
            event.type === "spend_recorded" && event.metadata?.sourceId === "provider:usage-b"
              ? { ...event, metadata: { ...event.metadata, sourceId: "provider:usage-a" } }
              : event
          )
        }
      ]
    };

    expect(codeOf(() => restoreAgentProcessKernel(conflicting))).toBe("invalid_snapshot");
  });

  it("returns a terminal process unchanged for an exact keyed spend duplicate", () => {
    const kernel = createAgentProcessKernel();
    const id = "proc-keyed-terminal";
    kernel.spawn({ id, identity: { role: "spender" } });
    kernel.start(id);
    kernel.recordSpend(id, { sourceId: "provider:usage-terminal", costUsd: 0.25, tokens: 20 });
    const terminal = kernel.stop(id);

    const duplicate = kernel.recordSpend(id, {
      sourceId: "provider:usage-terminal",
      costUsd: 0.25,
      tokens: 20
    });

    expect(duplicate).toBe(terminal);
    expect(duplicate.status).toBe("stopped");
    expect(duplicate.spend).toEqual(terminal.spend);
    expect(duplicate.events).toHaveLength(terminal.events.length);
  });

  it("records a new keyed spend after terminal without pressure or another lifecycle transition", () => {
    let clock = 1_000;
    const kernel = createAgentProcessKernel({ now: () => clock });
    const id = "proc-keyed-late";
    kernel.spawn({
      id,
      identity: { role: "spender" },
      budget: { maxTokens: 10 },
      policy: { killOnBudgetExceeded: true }
    });
    kernel.start(id);
    clock = 1_500;
    kernel.stop(id);

    const restored = restoreAgentProcessKernel(JSON.parse(JSON.stringify(kernel.snapshotKernel())), {
      now: () => clock
    });
    clock = 5_000;
    const late = restored.recordSpend(id, { sourceId: "provider:late-usage", tokens: 20 });

    expect(late.status).toBe("stopped");
    expect(late.spend.tokens).toBe(20);
    expect(late.spend.wallMs).toBe(500);
    expect(eventTypes(late.events)).toEqual(["spawned", "started", "stopped", "spend_recorded"]);
    expect(late.events.some((event) => event.type === "pressure")).toBe(false);
    expect(restored.recordSpend(id, { sourceId: "provider:late-usage", tokens: 20 })).toBe(late);
    expect(codeOf(() => restored.recordSpend(id, { tokens: 1 }))).toBe("terminal_process");
  });

  it("rejects conflicting sourceId reuse without mutating a terminal process", () => {
    const kernel = createAgentProcessKernel();
    const id = "proc-keyed-conflict";
    kernel.spawn({ id, identity: { role: "spender" } });
    kernel.start(id);
    kernel.recordSpend(id, { sourceId: "provider:usage-conflict", tokens: 20 });
    const terminal = kernel.stop(id);

    expect(codeOf(() => kernel.recordSpend(id, { sourceId: "provider:usage-conflict", tokens: 21 }))).toBe(
      "invalid_spend"
    );
    expect(kernel.getProcess(id)).toBe(terminal);
  });

  it("enforces a wall-time budget using the injected clock", () => {
    let clock = 1_000;
    const kernel = createAgentProcessKernel({ now: () => clock });
    const id = "proc-wall";
    kernel.spawn({ id, identity: { role: "slow" }, budget: { maxWallMs: 500 }, policy: { killOnBudgetExceeded: true } });
    kernel.start(id); // startedAt captured at clock=1000
    clock = 2_000; // 1000ms elapsed > 500ms budget
    const after = kernel.recordSpend(id, {});
    expect(after.status).toBe("killed");
    expect(after.events.find((event) => event.type === "pressure")?.pressure).toEqual({
      dimension: "wallMs",
      limit: 500,
      observed: 1_000
    });
  });

  it("enforces sandbox CPU, sandbox storage, and realtime-minute budgets (3D.4/3D.5)", () => {
    const kernel = createAgentProcessKernel();

    kernel.spawn({ id: "cpu", identity: { role: "x" }, budget: { maxSandboxCpuMs: 100 } });
    kernel.start("cpu");
    expect(kernel.recordSpend("cpu", { sandboxCpuMs: 100 }).events.some((e) => e.type === "pressure")).toBe(false); // at limit
    const cpuOver = kernel.recordSpend("cpu", { sandboxCpuMs: 1 });
    expect(cpuOver.events.at(-1)?.pressure).toEqual({ dimension: "sandboxCpuMs", limit: 100, observed: 101 });

    kernel.spawn({ id: "storage", identity: { role: "x" }, budget: { maxSandboxStorageBytes: 1_000 } });
    kernel.start("storage");
    expect(
      kernel.recordSpend("storage", { sandboxStorageBytes: 1_000 }).events.some((e) => e.type === "pressure")
    ).toBe(false); // at limit
    const storageOver = kernel.recordSpend("storage", { sandboxStorageBytes: 1 });
    expect(storageOver.events.at(-1)?.pressure).toEqual({ dimension: "sandboxStorageBytes", limit: 1_000, observed: 1_001 });

    kernel.spawn({ id: "realtime", identity: { role: "x" }, budget: { maxRealtimeMinutes: 30 } });
    kernel.start("realtime");
    expect(kernel.recordSpend("realtime", { realtimeMinutes: 30 }).events.some((e) => e.type === "pressure")).toBe(
      false
    ); // at limit
    const realtimeOver = kernel.recordSpend("realtime", { realtimeMinutes: 1 });
    expect(realtimeOver.events.at(-1)?.pressure).toEqual({ dimension: "realtimeMinutes", limit: 30, observed: 31 });
  });

  it("kills on exceeding a sandbox/realtime budget under killOnBudgetExceeded, same path as the other dimensions", () => {
    const kernel = createAgentProcessKernel();
    kernel.spawn({
      id: "proc-sandbox-kill",
      identity: { role: "sandboxed" },
      budget: { maxSandboxCpuMs: 100 },
      policy: { killOnBudgetExceeded: true }
    });
    kernel.start("proc-sandbox-kill");
    const after = kernel.recordSpend("proc-sandbox-kill", { sandboxCpuMs: 150 });
    expect(after.status).toBe("killed");
    expect(after.endReasonCategory).toBe("budget");
    expect(eventTypes(after.events)).toEqual(["spawned", "started", "spend_recorded", "pressure", "killed"]);

    const kernel2 = createAgentProcessKernel();
    kernel2.spawn({
      id: "proc-realtime-kill",
      identity: { role: "realtime" },
      budget: { maxRealtimeMinutes: 10 },
      policy: { killOnBudgetExceeded: true }
    });
    kernel2.start("proc-realtime-kill");
    const afterRealtime = kernel2.recordSpend("proc-realtime-kill", { realtimeMinutes: 11 });
    expect(afterRealtime.status).toBe("killed");
    expect(afterRealtime.endReasonCategory).toBe("budget");
  });

  it("rejects negative maxima for the new budget dimensions with invalid_budget", () => {
    const kernel = createAgentProcessKernel();
    expect(codeOf(() => kernel.spawn({ identity: { role: "x" }, budget: { maxSandboxCpuMs: -1 } }))).toBe(
      "invalid_budget"
    );
    expect(codeOf(() => kernel.spawn({ identity: { role: "x" }, budget: { maxSandboxStorageBytes: -1 } }))).toBe(
      "invalid_budget"
    );
    expect(codeOf(() => kernel.spawn({ identity: { role: "x" }, budget: { maxRealtimeMinutes: Number.NaN } }))).toBe(
      "invalid_budget"
    );
  });

  it("rejects negative sandbox/realtime spend deltas with invalid_spend", () => {
    const kernel = createAgentProcessKernel();
    kernel.spawn({ id: "neg", identity: { role: "x" } });
    kernel.start("neg");
    expect(codeOf(() => kernel.recordSpend("neg", { sandboxCpuMs: -1 }))).toBe("invalid_spend");
    expect(codeOf(() => kernel.recordSpend("neg", { sandboxStorageBytes: Number.NEGATIVE_INFINITY }))).toBe(
      "invalid_spend"
    );
    expect(codeOf(() => kernel.recordSpend("neg", { realtimeMinutes: -1 }))).toBe("invalid_spend");
  });

  it("treats a limit as inclusive (strict > breach) and handles zero and missing budgets", () => {
    const kernel = createAgentProcessKernel();
    // Exact boundary: spend == limit is within budget.
    kernel.spawn({ id: "exact", identity: { role: "x" }, budget: { maxTokens: 100 } });
    kernel.start("exact");
    const atLimit = kernel.recordSpend("exact", { tokens: 100 });
    expect(atLimit.events.some((event) => event.type === "pressure")).toBe(false);
    const overLimit = kernel.recordSpend("exact", { tokens: 1 });
    expect(overLimit.events.at(-1)?.type).toBe("pressure");

    // Zero budget: 0 spend is fine, any positive spend breaches.
    kernel.spawn({ id: "zero", identity: { role: "x" }, budget: { maxTokens: 0 } });
    kernel.start("zero");
    expect(kernel.recordSpend("zero", { tokens: 0 }).events.some((e) => e.type === "pressure")).toBe(false);
    expect(kernel.recordSpend("zero", { tokens: 1 }).events.at(-1)?.type).toBe("pressure");

    // Missing budget: never breaches.
    kernel.spawn({ id: "none", identity: { role: "x" } });
    kernel.start("none");
    const big = kernel.recordSpend("none", { tokens: 1_000_000, costUsd: 999 });
    expect(big.events.some((event) => event.type === "pressure")).toBe(false);
  });

  it("accumulates many recordSpend calls to an exact total (synchronous atomic accounting)", () => {
    const kernel = createAgentProcessKernel();
    kernel.spawn({ id: "acc", identity: { role: "x" } });
    kernel.start("acc");
    let last: AgentProcessRecord | undefined;
    for (let i = 0; i < 100; i += 1) {
      last = kernel.recordSpend("acc", { tokens: 7, costUsd: 0.5 });
    }
    expect(last?.spend.tokens).toBe(700);
    expect(last?.spend.costUsd).toBeCloseTo(50, 10);
  });

  it("validates spend deltas: NaN, Infinity, and negatives are rejected with invalid_spend", () => {
    const kernel = createAgentProcessKernel();
    kernel.spawn({ id: "v", identity: { role: "x" } });
    kernel.start("v");
    expect(codeOf(() => kernel.recordSpend("v", { tokens: Number.NaN }))).toBe("invalid_spend");
    expect(codeOf(() => kernel.recordSpend("v", { costUsd: Number.POSITIVE_INFINITY }))).toBe("invalid_spend");
    expect(codeOf(() => kernel.recordSpend("v", { tokens: -1 }))).toBe("invalid_spend");
    expect(codeOf(() => kernel.recordSpend("v", { sourceId: "   ", tokens: 1 }))).toBe("invalid_spend");
    // A rejected spend does not mutate the running total.
    expect(kernel.getProcess("v")?.spend.tokens).toBe(0);
  });

  it("records the kill reason taxonomy", () => {
    const kernel = createAgentProcessKernel();
    kernel.spawn({ id: "k1", identity: { role: "x" } });
    kernel.start("k1");
    const killed = kernel.kill("k1", { category: "policy", reason: "violated constitution" });
    expect(killed.status).toBe("killed");
    expect(killed.endReasonCategory).toBe("policy");
    expect(killed.endReason).toBe("violated constitution");
    expect(killed.events.at(-1)?.category).toBe("policy");

    kernel.spawn({ id: "k2", identity: { role: "x" } });
    kernel.start("k2");
    expect(kernel.kill("k2").endReasonCategory).toBe("user"); // default category
    kernel.spawn({ id: "k3", identity: { role: "x" } });
    kernel.start("k3");
    expect(kernel.fail("k3", "boom").endReasonCategory).toBe("error");
  });
});

describe("agent process kernel - heartbeat staleness detection (3B/3D)", () => {
  it("lists stale running processes, marks them idempotently, and clears on heartbeat", () => {
    let clock = 1_000;
    const kernel = createAgentProcessKernel({ now: () => clock });
    kernel.spawn({ id: "s", identity: { role: "x" } });
    kernel.start("s"); // running, startedAt=1000

    expect(kernel.listStale(500)).toHaveLength(0); // elapsed 0
    clock = 2_000; // elapsed 1000 > 500
    expect(kernel.listStale(500).map((r) => r.ref.id)).toEqual(["s"]);

    const flagged = kernel.markStale(500);
    expect(flagged.map((r) => r.ref.id)).toEqual(["s"]);
    expect(kernel.getProcess("s")?.staleSince).toBeDefined();
    expect(kernel.getProcess("s")?.events.at(-1)?.type).toBe("heartbeat_stale");
    const eventCount = kernel.getEvents("s").length;

    // Idempotent within the same stale window: no re-flag, no new event.
    expect(kernel.markStale(500)).toHaveLength(0);
    expect(kernel.getEvents("s").length).toBe(eventCount);

    // A heartbeat clears staleness (I7).
    kernel.heartbeat("s"); // heartbeatAt=2000, staleSince cleared
    expect(kernel.getProcess("s")?.staleSince).toBeUndefined();
    expect(kernel.listStale(500)).toHaveLength(0); // elapsed 0 again
  });

  it("excuses paused processes and can fail stale processes on request", () => {
    let clock = 1_000;
    const kernel = createAgentProcessKernel({ now: () => clock });
    kernel.spawn({ id: "paused", identity: { role: "x" } });
    kernel.start("paused");
    kernel.pause("paused");
    kernel.spawn({ id: "run", identity: { role: "x" } });
    kernel.start("run");
    clock = 5_000;

    expect(kernel.listStale(500).map((r) => r.ref.id)).toEqual(["run"]); // paused is intentionally quiet
    const failed = kernel.markStale(500, { fail: true });
    expect(failed.map((r) => r.status)).toEqual(["failed"]);
    expect(kernel.getProcess("run")?.endReasonCategory).toBe("error");
  });

  it("requires a stale threshold from a param or kernel default", () => {
    const kernel = createAgentProcessKernel();
    expect(codeOf(() => kernel.listStale())).toBe("invalid_argument");
    const withDefault = createAgentProcessKernel({ staleAfterMs: 1_000 });
    expect(withDefault.listStale()).toHaveLength(0); // uses default, no processes
  });
});

describe("agent process kernel - snapshot versioning (3B)", () => {
  it("rejects a missing, unknown, or malformed snapshot with typed codes", () => {
    const kernel = createAgentProcessKernel();
    kernel.spawn({ id: "p", identity: { role: "x" } });
    const good = kernel.snapshotKernel();

    expect(codeOf(() => restoreAgentProcessKernel({ ...good, version: undefined as unknown as number }))).toBe(
      "unsupported_snapshot_version"
    );
    expect(codeOf(() => restoreAgentProcessKernel({ ...good, version: 999 }))).toBe("unsupported_snapshot_version");
    expect(codeOf(() => restoreAgentProcessKernel({ ...good, protocol: "wrong" as never }))).toBe("invalid_snapshot");
    expect(
      codeOf(() => restoreAgentProcessKernel({ ...good, processes: "nope" as unknown as AgentProcessRecord[] }))
    ).toBe("invalid_snapshot");
  });

  it("restores a pre-3D.4/3D.5 snapshot whose spend lacks sandbox/realtime fields, defaulting them to 0", () => {
    const now = Date.UTC(2025, 0, 1);
    const kernel = createAgentProcessKernel({ now: () => now });
    kernel.spawn({ id: "legacy", identity: { role: "x" }, budget: { maxTokens: 100 } });
    kernel.start("legacy");
    kernel.recordSpend("legacy", { tokens: 10, costUsd: 1 });
    const snapshot = kernel.snapshotKernel();

    // Simulate a snapshot captured before these dimensions existed: strip them from `spend`.
    const legacySnapshot = {
      ...snapshot,
      processes: snapshot.processes.map((record) => {
        const { sandboxCpuMs: _c, sandboxStorageBytes: _s, realtimeMinutes: _r, ...legacySpend } = record.spend;
        return { ...record, spend: legacySpend } as AgentProcessRecord;
      })
    };

    const restored = restoreAgentProcessKernel(JSON.parse(JSON.stringify(legacySnapshot)), { now: () => now });
    const spend = restored.getProcess("legacy")?.spend;
    expect(spend).toEqual({ costUsd: 1, tokens: 10, wallMs: 0, sandboxCpuMs: 0, sandboxStorageBytes: 0, realtimeMinutes: 0 });
    expect(Number.isNaN(spend?.sandboxCpuMs)).toBe(false);

    // The backfilled totals still accrue correctly afterward (no NaN poisoning).
    const after = restored.recordSpend("legacy", { sandboxCpuMs: 5 });
    expect(after.spend.sandboxCpuMs).toBe(5);
  });
});

describe("agent process kernel - inspection and errors (3A)", () => {
  it("lists processes filtered by status and kind and summarizes them", () => {
    const kernel = createAgentProcessKernel();
    kernel.spawn({ id: "a", kind: "agent", identity: { role: "a" } });
    kernel.spawn({ id: "b", kind: "society", identity: { role: "b" } });
    kernel.start("a");

    expect(kernel.listProcesses().map((r) => r.ref.id)).toEqual(["a", "b"]);
    expect(kernel.listProcesses({ status: "running" }).map((r) => r.ref.id)).toEqual(["a"]);
    expect(kernel.listProcesses({ kind: "society" }).map((r) => r.ref.id)).toEqual(["b"]);
    expect(kernel.listProcesses({ status: "starting", kind: "agent" })).toHaveLength(0);

    const summary = summarizeAgentProcess(kernel.getProcess("a")!);
    expect(summary.id).toBe("a");
    expect(summary.status).toBe("running");
    expect(summary.role).toBe("a");
    expect(summary.endReasonCategory).toBeNull();
  });

  it("throws AgentProcessNotFoundError with code process_not_found for unknown ids", () => {
    const kernel = createAgentProcessKernel();
    let thrown: unknown;
    try {
      kernel.start("nope");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AgentProcessNotFoundError);
    expect((thrown as AgentProcessError).code).toBe("process_not_found");
    expect(codeOf(() => kernel.getEvents("nope"))).toBe("process_not_found");
    expect(kernel.getProcess("nope")).toBeUndefined();
  });
});
