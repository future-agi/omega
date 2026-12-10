import { describe, expect, it } from "vitest";

import { createAgentProcessKernel } from "../../harness-os-process-kernel.js";
import type { AgentProcessBudget, AgentProcessKernel, AgentProcessPolicy, AgentProcessRef } from "../../harness-os-process-kernel.js";
import { InMemoryRealtimeRoomProvider } from "./in-memory-provider.js";
import type { RealtimeRoomProvider } from "./provider.js";
import {
  REALTIME_MINUTE_MS,
  computeRealtimeMinutesAccrual,
  settleRealtimeSessionSpend,
  withRealtimeSpendAccrual
} from "./spend-accrual.js";
import type { RealtimeSpendSettlement, RealtimeSpendSink } from "./spend-accrual.js";

const BASE_MS = Date.UTC(2026, 0, 1);

function counterIdFactory(): (prefix: string) => string {
  const counters = new Map<string, number>();
  return (prefix: string) => {
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    return `${prefix}-${next}`;
  };
}

/** A mutable epoch-ms clock; the value it returns is whatever `setNow` last set (default BASE_MS). */
function mutableClock(start = BASE_MS): { clock: () => number; setNow: (ms: number) => void } {
  let nowMs = start;
  return { clock: () => nowMs, setNow: (ms) => { nowMs = ms; } };
}

function fakeRef(id: string): AgentProcessRef {
  return { protocol: "omega-agent-process-ref/v0", id, kind: "realtime" } as AgentProcessRef;
}

function bareProvider(clock: () => number): InMemoryRealtimeRoomProvider {
  return new InMemoryRealtimeRoomProvider({ clock, idFactory: counterIdFactory() });
}

describe("realtime spend - pure accrual math", () => {
  it("converts observed presence to fractional minutes (90s -> 1.5 min)", async () => {
    const { clock, setNow } = mutableClock();
    const provider = bareProvider(clock);
    await provider.createRoom({ sessionId: "s" });
    await provider.joinParticipant("s", { identity: "agent", participantId: "ap", kind: "agent", processRef: fakeRef("proc-1") });
    setNow(BASE_MS + 90_000);
    await provider.closeSession("s"); // agent still present -> orphan window join..close

    const accrual = computeRealtimeMinutesAccrual(await provider.getSession("s"));
    expect(accrual.entries).toHaveLength(1);
    expect(accrual.entries[0]).toMatchObject({ processId: "proc-1", participantId: "ap", wallClockMs: 90_000, minutes: 1.5, orphan: true });
    expect(accrual.totalMinutes).toBe(1.5);
    expect(REALTIME_MINUTE_MS).toBe(60_000);
  });

  it("accrues nothing for a participant with no owning process (honest no-op)", async () => {
    const { clock, setNow } = mutableClock();
    const provider = bareProvider(clock);
    await provider.createRoom({ sessionId: "s" });
    await provider.joinParticipant("s", { identity: "human", participantId: "hp", kind: "human" });
    setNow(BASE_MS + 120_000);
    await provider.closeSession("s");

    const accrual = computeRealtimeMinutesAccrual(await provider.getSession("s"));
    expect(accrual.entries).toHaveLength(0);
    expect(accrual.totalMinutes).toBe(0);
  });

  it("bounds a clean-leave window by leftAt, not session close", async () => {
    const { clock, setNow } = mutableClock();
    const provider = bareProvider(clock);
    await provider.createRoom({ sessionId: "s" });
    await provider.joinParticipant("s", { identity: "agent", participantId: "ap", kind: "agent", processRef: fakeRef("proc-1") });
    setNow(BASE_MS + 60_000);
    await provider.leaveParticipant("s", "ap"); // at +60s
    setNow(BASE_MS + 300_000);
    await provider.closeSession("s"); // at +300s

    const accrual = computeRealtimeMinutesAccrual(await provider.getSession("s"));
    expect(accrual.entries[0]).toMatchObject({ minutes: 1, orphan: false }); // 60s, not 300s
  });
});

describe("realtime spend - settle guards (fake sink)", () => {
  it("skips (surfaces, never hides) an already-terminal owning process", async () => {
    const { clock, setNow } = mutableClock();
    const provider = bareProvider(clock);
    await provider.createRoom({ sessionId: "s" });
    await provider.joinParticipant("s", { identity: "agent", participantId: "ap", kind: "agent", processRef: fakeRef("dead") });
    setNow(BASE_MS + 60_000);
    await provider.closeSession("s");

    const calls: Array<{ id: string; minutes: number }> = [];
    const sink: RealtimeSpendSink = {
      getProcess: (id) => (id === "dead" ? { status: "killed" } : undefined),
      recordSpend: (id, delta) => { calls.push({ id, minutes: delta.realtimeMinutes }); return undefined; }
    };
    const settlement = settleRealtimeSessionSpend(await provider.getSession("s"), sink);
    expect(calls).toHaveLength(0); // never called recordSpend on a terminal process
    expect(settlement.entries[0]).toMatchObject({ processId: "dead", applied: false, skipReason: "process_terminal", processStatus: "killed" });
    expect(settlement.totalMinutesApplied).toBe(0);
    expect(settlement.totalMinutesSkipped).toBe(1);
  });

  it("aggregates minutes per process into one recordSpend", async () => {
    const { clock, setNow } = mutableClock();
    const provider = bareProvider(clock);
    await provider.createRoom({ sessionId: "s" });
    // Two participants owned by the same process.
    await provider.joinParticipant("s", { identity: "a1", participantId: "ap1", kind: "agent", processRef: fakeRef("proc-1") });
    await provider.joinParticipant("s", { identity: "a2", participantId: "ap2", kind: "agent", processRef: fakeRef("proc-1") });
    setNow(BASE_MS + 60_000);
    await provider.closeSession("s");

    const calls: Array<{ id: string; minutes: number }> = [];
    const sink: RealtimeSpendSink = {
      getProcess: () => ({ status: "running" }),
      recordSpend: (id, delta) => { calls.push({ id, minutes: delta.realtimeMinutes }); return undefined; }
    };
    const settlement = settleRealtimeSessionSpend(await provider.getSession("s"), sink);
    expect(calls).toHaveLength(1); // one call for proc-1
    expect(calls[0]).toEqual({ id: "proc-1", minutes: 2 }); // 1 + 1
    expect(settlement.totalMinutesApplied).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// End-to-end through the real process kernel via the close decorator.
// ---------------------------------------------------------------------------

interface Harness {
  readonly kernel: AgentProcessKernel;
  readonly provider: RealtimeRoomProvider;
  readonly settlements: RealtimeSpendSettlement[];
  setNow(ms: number): void;
}

function harness(): Harness {
  const kernel = createAgentProcessKernel({ now: () => BASE_MS });
  const { clock, setNow } = mutableClock();
  const settlements: RealtimeSpendSettlement[] = [];
  const provider = withRealtimeSpendAccrual(bareProvider(clock), kernel, {
    onSettle: (settlement) => settlements.push(settlement)
  });
  return { kernel, provider, settlements, setNow };
}

function spawnRunning(kernel: AgentProcessKernel, budget?: AgentProcessBudget, policy?: AgentProcessPolicy): AgentProcessRef {
  const spawned = kernel.spawn({
    identity: { role: "voice-agent" },
    ...(budget !== undefined ? { budget } : {}),
    ...(policy !== undefined ? { policy } : {})
  });
  kernel.start(spawned.ref.id);
  return spawned.ref;
}

describe("realtime spend - through the process kernel (decorator on close)", () => {
  it("an agent-owned session accrues realtimeMinutes to its process on close", async () => {
    const h = harness();
    const ref = spawnRunning(h.kernel);
    await h.provider.createRoom({ sessionId: "s" });
    await h.provider.joinParticipant("s", { identity: "agent", participantId: "ap", kind: "agent", processRef: ref });
    h.setNow(BASE_MS + 120_000); // 2 minutes of presence
    await h.provider.closeSession("s", { reason: "done" });

    expect(h.kernel.getProcess(ref.id)?.spend.realtimeMinutes).toBe(2);
    expect(h.settlements).toHaveLength(1);
    expect(h.settlements[0]?.totalMinutesApplied).toBe(2);
  });

  it("a crash/orphan close (agent never left) still accrues observed presence", async () => {
    const h = harness();
    const ref = spawnRunning(h.kernel);
    await h.provider.createRoom({ sessionId: "s" });
    await h.provider.joinParticipant("s", { identity: "agent", participantId: "ap", kind: "agent", processRef: ref });
    h.setNow(BASE_MS + 90_000);
    await h.provider.closeSession("s", { reason: "crash" }); // no leaveParticipant first

    expect(h.kernel.getProcess(ref.id)?.spend.realtimeMinutes).toBe(1.5);
  });

  it("a maxRealtimeMinutes breach fires pressure", async () => {
    const h = harness();
    const ref = spawnRunning(h.kernel, { maxRealtimeMinutes: 1 }, { killOnBudgetExceeded: false });
    await h.provider.createRoom({ sessionId: "s" });
    await h.provider.joinParticipant("s", { identity: "agent", participantId: "ap", kind: "agent", processRef: ref });
    h.setNow(BASE_MS + 90_000); // 1.5 min > 1 min budget
    await h.provider.closeSession("s");

    const pressure = h.kernel.getEvents(ref.id).find((event) => event.type === "pressure");
    expect(pressure?.pressure?.dimension).toBe("realtimeMinutes");
    expect(pressure?.pressure?.limit).toBe(1);
    expect(h.kernel.getProcess(ref.id)?.spend.realtimeMinutes).toBe(1.5);
    expect(h.kernel.getProcess(ref.id)?.status).toBe("running"); // not killed (policy off)
  });

  it("kill-on-exceed kills the process on breach", async () => {
    const h = harness();
    const ref = spawnRunning(h.kernel, { maxRealtimeMinutes: 1 }, { killOnBudgetExceeded: true });
    await h.provider.createRoom({ sessionId: "s" });
    await h.provider.joinParticipant("s", { identity: "agent", participantId: "ap", kind: "agent", processRef: ref });
    h.setNow(BASE_MS + 120_000); // 2 min > 1 min budget
    await h.provider.closeSession("s");

    const record = h.kernel.getProcess(ref.id);
    expect(record?.status).toBe("killed");
    expect(record?.endReasonCategory).toBe("budget");
  });

  it("a session with no owning agent process accrues nothing", async () => {
    const h = harness();
    await h.provider.createRoom({ sessionId: "s" });
    await h.provider.joinParticipant("s", { identity: "human", participantId: "hp", kind: "human" });
    h.setNow(BASE_MS + 300_000);
    await h.provider.closeSession("s");

    expect(h.settlements[0]?.entries).toHaveLength(0);
    expect(h.settlements[0]?.totalMinutesApplied).toBe(0);
  });

  it("skips accrual (surfaced) when the owning process was already killed before close", async () => {
    const h = harness();
    const ref = spawnRunning(h.kernel);
    h.kernel.kill(ref.id, { reason: "operator-stop" }); // terminal BEFORE the session closes
    await h.provider.createRoom({ sessionId: "s" });
    await h.provider.joinParticipant("s", { identity: "agent", participantId: "ap", kind: "agent", processRef: ref });
    h.setNow(BASE_MS + 60_000);
    await h.provider.closeSession("s"); // must not throw terminal_process

    expect(h.kernel.getProcess(ref.id)?.spend.realtimeMinutes).toBe(0); // never recorded
    expect(h.settlements[0]?.entries[0]).toMatchObject({ applied: false, skipReason: "process_terminal" });
    expect(h.settlements[0]?.totalMinutesSkipped).toBe(1);
  });

  it("the decorator delegates non-close methods unchanged", async () => {
    const h = harness();
    const session = await h.provider.createRoom({ sessionId: "s" });
    expect(session.sessionRef.id).toBe("s");
    const participant = await h.provider.joinParticipant("s", { identity: "human", participantId: "hp" });
    expect(participant.status).toBe("joined");
    const events = await h.provider.events("s");
    expect(events.map((event) => event.kind)).toEqual(["room.created", "participant.joined"]);
  });
});
