import { describe, expect, it } from "vitest";
import { createSocietyScheduler, isSocietySchedulerError, type SocietyScheduler } from "./harness-os-society-scheduler.js";

/** Society scheduler invariants over random operation sequences, plus input edges. */
let seed = 4242;
const rnd = (): number => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const pick = <T>(xs: readonly T[]): T | undefined => xs[Math.floor(rnd() * xs.length)];
const codeOf = (fn: () => unknown): string | undefined => { try { fn(); return undefined; } catch (e) { return isSocietySchedulerError(e) ? e.code : `other:${String(e)}`; } };

function checkInvariants(s: SocietyScheduler, label: string): void {
  const ledger = s.getLedger();
  expect(ledger.map((e) => e.seq), `${label}: contiguous seq`).toEqual(ledger.map((_, i) => i));
  const members = new Map(s.listMembers().map((m) => [m.process.id, m]));
  const open = s.listAssignments().filter((a) => !["completed", "handed_off", "dropped"].includes(a.status));
  const byWork = new Map<string, number>();
  for (const a of open) {
    byWork.set(a.workItem.id, (byWork.get(a.workItem.id) ?? 0) + 1);
    expect(members.has(a.memberId), `${label}: open work ${a.workItem.id} sits on a roster member`).toBe(true);
  }
  for (const [work, n] of byWork) expect(n, `${label}: ${work} has one open assignment`).toBe(1);
  const snap = s.snapshot();
  expect(snap.members).toEqual(s.listMembers());
  expect(snap.assignments).toEqual(s.listAssignments());
}

describe("society scheduler: random operation sequences keep the ledger and roster consistent", () => {
  it("300 random sequences of spawn/admit/assign/progress/pause/remove/scale/rebalance", () => {
    for (let trial = 0; trial < 300; trial += 1) {
      let ids = 0;
      const s = createSocietyScheduler({ societyId: "soc", idGen: () => `id-${(ids += 1)}`, nowIso: () => "2026-10-08T00:00:00.000Z" });
      let m = 0; let w = 0;
      for (let step = 0; step < 40; step += 1) {
        const op = Math.floor(rnd() * 12);
        const member = pick(s.listMembers());
        const open = s.listAssignments().filter((a) => ["assigned", "accepted", "in_progress"].includes(a.status));
        try {
          if (op === 0) { s.spawn({ process: { id: `m${m += 1}` }, capacity: 1 + Math.floor(rnd() * 3) }); }
          else if (op === 1 && member) s.admit(member.process.id);
          else if (op === 2) s.assign({ id: `w${w += 1}`, description: "t" });
          else if (op === 3 && open.length) { const a = pick(open)!; if (a.status === "assigned") s.acceptAssignment(a.workItem.id); }
          else if (op === 4 && open.length) { const a = pick(open)!; if (a.status === "accepted") s.startAssignment(a.workItem.id); }
          else if (op === 5 && open.length) { const a = pick(open)!; if (a.status === "in_progress") s.completeAssignment(a.workItem.id, { evidenceRefs: ["e"] }); }
          else if (op === 6 && member) s.pause(member.process.id);
          else if (op === 7 && member) s.resume(member.process.id);
          else if (op === 8 && member) s.remove(member.process.id, { force: rnd() < 0.3 });
          else if (op === 9) s.scaleDown(1 + Math.floor(rnd() * 2));
          else if (op === 10) s.rebalance();
          else if (op === 11) s.scaleUp(1 + Math.floor(rnd() * 2));
        } catch (e) {
          expect(isSocietySchedulerError(e), `trial ${trial} step ${step}: only typed scheduler errors escape (${String(e)})`).toBe(true);
        }
        checkInvariants(s, `trial ${trial} step ${step}`);
      }
    }
  }, 60_000); // 12,000 checked steps: fast alone, slow under coverage instrumentation or a loaded host

  it("a refused removal or scaleDown mutates nothing: the same snapshot and no new ledger entry", () => {
    const s = createSocietyScheduler({ societyId: "soc" });
    s.spawn({ process: { id: "a" }, capacity: 1 }); s.admit("a");
    s.assign({ id: "w1", description: "t" });
    const before = JSON.stringify(s.snapshot().assignments) + JSON.stringify(s.listMembers());
    const events = s.getLedger().length;
    expect(codeOf(() => s.remove("a"))).toBe("DESCALE_REFUSED");
    expect(codeOf(() => s.scaleDown(1))).toBe("DESCALE_REFUSED");
    expect(JSON.stringify(s.snapshot().assignments) + JSON.stringify(s.listMembers())).toBe(before);
    expect(s.getLedger().length).toBe(events);
  });
});

describe("society scheduler: input edges", () => {
  it("a blank societyId is refused; the id is trimmed", () => {
    expect(codeOf(() => createSocietyScheduler({ societyId: "   " }))).toBe("MISSING_FIELD");
    expect(createSocietyScheduler({ societyId: "  soc  " }).getSocietyId()).toBe("soc");
  });

  it("capacity must be a positive integer wherever it is given", () => {
    const s = createSocietyScheduler({ societyId: "soc" });
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(codeOf(() => s.spawn({ process: { id: `x${String(bad)}` }, capacity: bad })), `spawn capacity ${bad}`).toBeDefined();
    }
    s.spawn({ process: { id: "ok" } });
    for (const bad of [0, -3, 2.5, Number.NaN]) expect(codeOf(() => s.setCapacity("ok", bad)), `setCapacity ${bad}`).toBeDefined();
    expect(s.listMembers()[0]!.capacity).toBeGreaterThanOrEqual(1);
  });

  it("scaleUp with zero, a negative or a fractional count is refused or adds nothing, never a partial roster", () => {
    const s = createSocietyScheduler({ societyId: "soc" });
    for (const bad of [-1, 1.5, Number.NaN]) {
      try { s.scaleUp(bad); } catch { /* typed refusal */ }
      expect(s.listMembers().length, `scaleUp(${bad})`).toBe(0);
    }
    expect(s.scaleUp(0)).toEqual([]);
    expect(s.scaleUp(3, (i) => ({ process: { id: `f${i}` }, role: "r" }))).toHaveLength(3);
    expect(s.listMembers().map((x) => x.role)).toEqual(["r", "r", "r"]);
  });

  it("recordMessage needs a sender and a summary, and lands on the ledger exactly once", () => {
    const s = createSocietyScheduler({ societyId: "soc" });
    expect(codeOf(() => s.recordMessage({ sender: { id: "" }, summary: "hi" }))).toBeDefined();
    expect(codeOf(() => s.recordMessage({ sender: { id: "a" }, summary: "   " }))).toBeDefined();
    expect(s.getLedger()).toHaveLength(0);
    const e = s.recordMessage({ sender: { id: "a" }, recipients: [{ id: "outside" }], summary: "hello", payload: { k: 1 } });
    expect(s.getLedger()).toEqual([e]);
  });

  it("detectBreaches honours asOf, breaches each commitment once, and a fulfilled commitment is never breached", () => {
    const s = createSocietyScheduler({ societyId: "soc", nowIso: () => "2026-10-08T12:00:00.000Z" });
    s.spawn({ process: { id: "a" }, capacity: 3 }); s.admit("a");
    s.assign({ id: "late", description: "t" }, { dueBy: "2026-10-08T13:00:00.000Z" });
    s.assign({ id: "done", description: "t" }, { dueBy: "2026-10-08T13:00:00.000Z" });
    s.acceptAssignment("done"); s.startAssignment("done"); s.completeAssignment("done", { evidenceRefs: ["x"] });
    expect(s.detectBreaches({ asOf: "2026-10-08T12:30:00.000Z" })).toEqual([]);
    const breached = s.detectBreaches({ asOf: "2026-10-08T14:00:00.000Z" });
    expect(breached).toHaveLength(1);
    expect(JSON.stringify(breached[0])).toContain("late");
    expect(breached[0]!.receipt.workItem).toBe("late");
    expect(s.listCommitments({ workItemId: "done" })[0]!.status).toBe("fulfilled");
    expect(s.detectBreaches({ asOf: "2026-10-08T14:00:00.000Z" })).toEqual([]);
    expect(s.getLedger().filter((e) => e.kind === "dissent")).toHaveLength(1);
  });

  it("getLedger(sinceSeq) past the end is empty and a negative start returns everything", () => {
    const s = createSocietyScheduler({ societyId: "soc" });
    s.spawn({ process: { id: "a" } });
    const n = s.getLedger().length;
    expect(s.getLedger(n + 10)).toEqual([]);
    expect(s.getLedger(-5)).toHaveLength(n);
  });

  it("returned snapshots are copies: mutating one cannot change the scheduler", () => {
    const s = createSocietyScheduler({ societyId: "soc" });
    s.spawn({ process: { id: "a" }, capacity: 2 });
    const list = s.listMembers() as unknown as Array<{ capacity: number }>;
    try { list[0]!.capacity = 99; } catch { /* frozen */ }
    expect(s.listMembers()[0]!.capacity).toBe(2);
  });
});
