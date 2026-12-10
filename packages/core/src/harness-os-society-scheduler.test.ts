import { describe, expect, it } from "vitest";

import {
  OMEGA_SOCIETY_EVENT_PROTOCOL,
  OMEGA_COMMITMENT_RECEIPT_PROTOCOL,
  OMEGA_HANDOFF_RECEIPT_PROTOCOL,
  SOCIETY_SCHEDULER_SCHEMA_VERSION,
  ASSIGNMENT_TRANSITIONS,
  SocietySchedulerError,
  isSocietySchedulerError,
  isTerminalAssignmentStatus,
  createSocietyEvent,
  createCommitmentReceipt,
  createHandoffReceipt,
  createSocietyScheduler,
  type SocietyEvent,
  type SocietyEventKind,
  type SocietySchedulerErrorCode,
} from "./harness-os-society-scheduler.js";

/** Deterministic id generator so ledgers are reproducible across a test run. */
function seqIdGen(prefix = "id"): () => string {
  let n = 0;
  return () => `${prefix}-${(n += 1)}`;
}

const fixedNow = (): string => "2026-07-01T00:00:00.000Z";

/** Assert a call throws a SocietySchedulerError with the exact code. */
function expectCode(fn: () => unknown, code: SocietySchedulerErrorCode): void {
  try {
    fn();
  } catch (err) {
    expect(isSocietySchedulerError(err)).toBe(true);
    expect((err as SocietySchedulerError).code).toBe(code);
    return;
  }
  throw new Error(`expected a SocietySchedulerError with code ${code}, but no error was thrown`);
}

describe("5A createSocietyEvent", () => {
  const sender = { id: "proc-a", kind: "worker" as const };

  it("builds each of the six event kinds with schemaVersion and a normalized sender", () => {
    const kinds: readonly SocietyEventKind[] = [
      "message",
      "commitment",
      "handoff",
      "dissent",
      "integration",
      "schedule",
    ];
    for (const kind of kinds) {
      const event = createSocietyEvent({ kind, societyId: "soc-1", sender, summary: `a ${kind} event` });
      expect(event.protocol).toBe(OMEGA_SOCIETY_EVENT_PROTOCOL);
      expect(event.schemaVersion).toBe(SOCIETY_SCHEDULER_SCHEMA_VERSION);
      expect(event.kind).toBe(kind);
      expect(event.societyId).toBe("soc-1");
      expect(event.sender.id).toBe("proc-a");
      expect(event.sender.protocol).toBe("omega-agent-process-ref/v0");
      expect(event.id).toBeTruthy();
      expect(event.at).toBeTruthy();
    }
  });

  it("carries recipients, deduped ground-truth receipt refs, lineage, and an optional seq", () => {
    const event = createSocietyEvent({
      kind: "message",
      societyId: "soc-1",
      sender,
      recipients: [{ id: "proc-b" }, { id: "proc-c" }],
      summary: "hello team",
      groundTruthReceiptRefs: ["gtr_1", "gtr_1", "gtr_2"],
      causedByEventId: "sev-prior",
      seq: 7,
    });
    expect(event.recipients?.map((r) => r.id)).toEqual(["proc-b", "proc-c"]);
    expect(event.groundTruthReceiptRefs).toEqual(["gtr_1", "gtr_2"]);
    expect(event.causedByEventId).toBe("sev-prior");
    expect(event.seq).toBe(7);
  });

  it("throws typed errors on invalid kind / sender / summary / societyId / seq", () => {
    expectCode(
      () => createSocietyEvent({ kind: "bogus" as SocietyEventKind, societyId: "soc-1", sender, summary: "x" }),
      "INVALID_EVENT_KIND",
    );
    expectCode(
      () => createSocietyEvent({ kind: "message", societyId: "soc-1", sender: { id: "  " }, summary: "x" }),
      "MISSING_FIELD",
    );
    expectCode(() => createSocietyEvent({ kind: "message", societyId: "soc-1", sender, summary: "   " }), "MISSING_FIELD");
    expectCode(() => createSocietyEvent({ kind: "message", societyId: "  ", sender, summary: "x" }), "MISSING_FIELD");
    expectCode(
      () => createSocietyEvent({ kind: "message", societyId: "soc-1", sender, summary: "x", seq: -1 }),
      "INVALID_ARGUMENT",
    );
  });
});

describe("society capacity enforcement", () => {
  it("refuses automatic and explicit assignments when capacity is exhausted", () => {
    const s = createSocietyScheduler({ societyId: "bounded" });
    s.scaleUp(1, () => ({ process: { id: "m1" }, capacity: 1 }));
    s.assign({ id: "first", description: "one" });
    const before = s.getLedger().length;
    expectCode(() => s.assign({ id: "second", description: "two" }), "CAPACITY_EXCEEDED");
    expectCode(() => s.assign({ id: "third", description: "three" }, { memberId: "m1" }), "CAPACITY_EXCEEDED");
    expect(s.getLedger()).toHaveLength(before);
    expect(s.listAssignments({ open: true })).toHaveLength(1);
  });

  it("refuses an entire descale batch when survivors cannot hold the work", () => {
    // A fixed clock: snapshots carry `generatedAt`, which would differ across a millisecond boundary.
    const s = createSocietyScheduler({ societyId: "bounded", nowIso: () => "2026-10-03T00:00:00.000Z" });
    s.scaleUp(3, (i) => ({ process: { id: `m${i}` }, capacity: 1 }));
    s.assign({ id: "first", description: "one" }, { memberId: "m1" });
    s.assign({ id: "second", description: "two" }, { memberId: "m2" });
    const before = s.snapshot();
    expectCode(() => s.scaleDown(2), "DESCALE_REFUSED");
    expect(s.snapshot()).toEqual(before);
    s.assign({ id: "third", description: "three" }, { memberId: "m0" });
    const full = s.snapshot();
    expectCode(() => s.remove("m1"), "DESCALE_REFUSED");
    expect(s.snapshot()).toEqual(full);
  });
});

describe("5B receipts", () => {
  it("createCommitmentReceipt captures committer/workItem/deadline/evidence with schemaVersion", () => {
    const receipt = createCommitmentReceipt({
      committer: { id: "proc-a", kind: "worker" },
      workItem: "task-1",
      dueBy: "2026-07-02T00:00:00.000Z",
      evidenceExpected: ["tests pass", "tests pass", "artifact produced"],
      beneficiary: { id: "proc-manager" },
    });
    expect(receipt.protocol).toBe(OMEGA_COMMITMENT_RECEIPT_PROTOCOL);
    expect(receipt.schemaVersion).toBe(SOCIETY_SCHEDULER_SCHEMA_VERSION);
    expect(receipt.committer.id).toBe("proc-a");
    expect(receipt.workItem).toBe("task-1");
    expect(receipt.dueBy).toBe("2026-07-02T00:00:00.000Z");
    expect(receipt.evidenceExpected).toEqual(["tests pass", "artifact produced"]);
    expect(receipt.beneficiary?.id).toBe("proc-manager");
  });

  it("createCommitmentReceipt throws typed errors on empty evidence / blank workItem / blank committer", () => {
    expectCode(
      () => createCommitmentReceipt({ committer: { id: "proc-a" }, workItem: "t", evidenceExpected: [] }),
      "INVALID_ARGUMENT",
    );
    expectCode(
      () => createCommitmentReceipt({ committer: { id: "proc-a" }, workItem: "  ", evidenceExpected: ["e"] }),
      "MISSING_FIELD",
    );
    expectCode(
      () => createCommitmentReceipt({ committer: { id: " " }, workItem: "t", evidenceExpected: ["e"] }),
      "MISSING_FIELD",
    );
  });

  it("createHandoffReceipt captures from/to/workItem/state/artifacts with schemaVersion", () => {
    const receipt = createHandoffReceipt({
      from: { id: "proc-a" },
      to: { id: "proc-b" },
      workItem: "task-1",
      stateSummary: "half done; env configured",
      artifactRefs: [{ id: "art-1", kind: "patch" }],
      groundTruthReceiptRefs: ["gtr_1"],
      reason: "descale reassignment",
    });
    expect(receipt.protocol).toBe(OMEGA_HANDOFF_RECEIPT_PROTOCOL);
    expect(receipt.schemaVersion).toBe(SOCIETY_SCHEDULER_SCHEMA_VERSION);
    expect(receipt.from.id).toBe("proc-a");
    expect(receipt.to.id).toBe("proc-b");
    expect(receipt.workItem).toBe("task-1");
    expect(receipt.stateSummary).toBe("half done; env configured");
    expect(receipt.artifactRefs?.[0]?.id).toBe("art-1");
    expect(receipt.groundTruthReceiptRefs).toEqual(["gtr_1"]);
    expect(receipt.reason).toBe("descale reassignment");
  });

  it("createHandoffReceipt throws typed errors on missing from/to/workItem/stateSummary", () => {
    expectCode(
      () => createHandoffReceipt({ from: { id: " " }, to: { id: "b" }, workItem: "t", stateSummary: "s" }),
      "MISSING_FIELD",
    );
    expectCode(
      () => createHandoffReceipt({ from: { id: "a" }, to: { id: " " }, workItem: "t", stateSummary: "s" }),
      "MISSING_FIELD",
    );
    expectCode(
      () => createHandoffReceipt({ from: { id: "a" }, to: { id: "b" }, workItem: " ", stateSummary: "s" }),
      "MISSING_FIELD",
    );
    expectCode(
      () => createHandoffReceipt({ from: { id: "a" }, to: { id: "b" }, workItem: "t", stateSummary: " " }),
      "MISSING_FIELD",
    );
  });
});

describe("5C scheduler basics and admission gate", () => {
  it("exposes protocol + schemaVersion and a monotonic contiguous ledger", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    expect(s.protocol).toBe(OMEGA_SOCIETY_EVENT_PROTOCOL);
    expect(s.schemaVersion).toBe(SOCIETY_SCHEDULER_SCHEMA_VERSION);
    s.scaleUp(2, (i) => ({ process: { id: `m${i + 1}` } }));
    s.assign({ id: "w1", description: "x" });
    const seqs = s.getLedger().map((e) => e.seq);
    expect(seqs).toEqual(seqs.map((_, i) => i)); // 0,1,2,...
  });

  it("getLedger(sinceSeq) returns only later events (incremental read)", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.scaleUp(1, () => ({ process: { id: "m1" } }));
    const cut = s.getLedger().length - 1;
    s.assign({ id: "w1", description: "x" });
    const tail = s.getLedger(cut);
    expect(tail.every((e) => (e.seq ?? -1) > cut)).toBe(true);
    expect(tail.some((e) => e.scheduleAction === "assign")).toBe(true);
  });

  it("gates admission: a spawned member is 'starting' and not assignable until admitted", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.spawn({ process: { id: "m1" } });
    expect(s.listMembers()[0]?.status).toBe("starting");
    expectCode(() => s.assign({ id: "w1", description: "t" }, { memberId: "m1" }), "MEMBER_NOT_ACTIVE");
    expectCode(() => s.assign({ id: "w1", description: "t" }), "NO_ACTIVE_MEMBER");
    s.admit("m1");
    expect(s.listMembers()[0]?.status).toBe("active");
    const a = s.assign({ id: "w1", description: "t" });
    expect(a.memberId).toBe("m1");
    expect(a.status).toBe("assigned");
  });

  it("rejects duplicate members, unknown members, and duplicate open work with typed codes", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.spawn({ process: { id: "m1" } });
    expectCode(() => s.spawn({ process: { id: "m1" } }), "MEMBER_EXISTS");
    expectCode(() => s.admit("ghost"), "UNKNOWN_MEMBER");
    expectCode(() => s.assign({ id: "w1", description: "x" }, { memberId: "ghost" }), "UNKNOWN_MEMBER");
    s.admit("m1");
    s.assign({ id: "w1", description: "x" });
    expectCode(() => s.assign({ id: "w1", description: "y" }), "WORK_ALREADY_ASSIGNED");
  });

  it("empty-roster operations are safe: assign refuses, scaleDown/rebalance/lists return empty", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    expectCode(() => s.assign({ id: "w1", description: "x" }), "NO_ACTIVE_MEMBER");
    expect(s.scaleDown(3)).toEqual([]);
    expect(s.rebalance()).toEqual([]);
    expect(s.listMembers()).toEqual([]);
    expect(s.listAssignments()).toEqual([]);
    expect(s.listCommitments()).toEqual([]);
    expect(s.detectBreaches()).toEqual([]);
  });
});

describe("5C assignment lifecycle (state machine)", () => {
  it("ASSIGNMENT_TRANSITIONS + isTerminalAssignmentStatus describe the legal graph", () => {
    expect(ASSIGNMENT_TRANSITIONS.assigned).toContain("in_progress");
    expect(ASSIGNMENT_TRANSITIONS.in_progress).toContain("completed");
    expect(ASSIGNMENT_TRANSITIONS.completed).toEqual([]);
    expect(isTerminalAssignmentStatus("completed")).toBe(true);
    expect(isTerminalAssignmentStatus("handed_off")).toBe(true);
    expect(isTerminalAssignmentStatus("dropped")).toBe(true);
    expect(isTerminalAssignmentStatus("in_progress")).toBe(false);
  });

  it("walks assigned -> accepted -> in_progress -> completed and fulfils the linked commitment", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.scaleUp(1, () => ({ process: { id: "m1" } }));
    s.assign({ id: "w1", description: "x" });
    expect(s.acceptAssignment("w1").status).toBe("accepted");
    expect(s.startAssignment("w1").status).toBe("in_progress");
    const done = s.completeAssignment("w1", { evidenceRefs: ["gtr_9"] });
    expect(done.status).toBe("completed");
    const commitment = s.listCommitments({ workItemId: "w1" })[0];
    expect(commitment?.status).toBe("fulfilled");
    expect(commitment?.fulfillmentEvidenceRefs).toEqual(["gtr_9"]);
    const completeEvent = s.getLedger().find((e) => e.scheduleAction === "complete");
    expect(completeEvent?.commitment?.workItem).toBe("w1");
  });

  it("rejects illegal transitions with a typed code (complete-before-start, double-completion)", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.scaleUp(1, () => ({ process: { id: "m1" } }));
    s.assign({ id: "w1", description: "x" });
    // assigned -> completed is illegal (must reach in_progress).
    expectCode(() => s.completeAssignment("w1"), "ILLEGAL_ASSIGNMENT_TRANSITION");
    s.startAssignment("w1");
    s.completeAssignment("w1");
    // completed is terminal; there is no open assignment to complete again.
    expectCode(() => s.completeAssignment("w1"), "UNKNOWN_ASSIGNMENT");
  });

  it("start on a non-existent open assignment throws UNKNOWN_ASSIGNMENT", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.scaleUp(1, () => ({ process: { id: "m1" } }));
    expectCode(() => s.startAssignment("ghost"), "UNKNOWN_ASSIGNMENT");
  });

  it("completing late (after the commitment breached) still succeeds and does not throw or half-apply", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.scaleUp(1, () => ({ process: { id: "m1" } }));
    s.assign({ id: "w1", description: "late work" }, { memberId: "m1", dueBy: "2020-01-01T00:00:00.000Z" });
    s.detectBreaches({ asOf: "2026-07-01T00:00:00.000Z" });
    expect(s.listCommitments({ workItemId: "w1" })[0]?.status).toBe("breached");
    s.startAssignment("w1");
    // Completing the WORK must succeed even though the commitment is already breached (not open).
    const done = s.completeAssignment("w1");
    expect(done.status).toBe("completed");
    // Transactional: the assignment is completed, a complete event was emitted, commitment stays breached.
    expect(s.listAssignments({ status: "completed" })).toHaveLength(1);
    const completeEvent = s.getLedger().find((e) => e.scheduleAction === "complete");
    expect(completeEvent?.payload?.commitmentStatus).toBe("breached");
    expect(s.listCommitments({ workItemId: "w1" })[0]?.status).toBe("breached");
  });
});

describe("5C assign selection, pause, and commitments", () => {
  it("auto-assign picks the least-loaded active member and emits a commitment", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.scaleUp(2, (i) => ({ process: { id: `m${i + 1}` } }));
    s.assign({ id: "w1", description: "first" }); // -> m1
    const a2 = s.assign({ id: "w2", description: "second" }); // -> m2 (m1 now loaded)
    expect(a2.memberId).toBe("m2");
    const assignEvents = s.getLedger().filter((e) => e.scheduleAction === "assign");
    expect(assignEvents).toHaveLength(2);
    expect(assignEvents[0]?.commitment?.committer.id).toBe("m1");
    expect(s.listCommitments({ status: "open" })).toHaveLength(2);
  });

  it("pause blocks new assignments to that member; resume restores it", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.scaleUp(1, () => ({ process: { id: "m1" } }));
    s.pause("m1");
    expectCode(() => s.assign({ id: "w1", description: "x" }, { memberId: "m1" }), "MEMBER_NOT_ACTIVE");
    expectCode(() => s.assign({ id: "w1", description: "x" }), "NO_ACTIVE_MEMBER");
    s.resume("m1");
    expect(s.assign({ id: "w1", description: "x" }).memberId).toBe("m1");
  });

  it("fulfillCommitment marks fulfilled and rejects re-fulfilment; detectBreaches flags overdue open commitments", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.scaleUp(1, () => ({ process: { id: "m1" } }));
    s.assign({ id: "w1", description: "on time" });
    s.assign({ id: "w2", description: "late" }, { memberId: "m1", withinCapacity: false, dueBy: "2020-01-01T00:00:00.000Z" });
    const w1Commitment = s.listCommitments({ workItemId: "w1" })[0];
    const rec = s.fulfillCommitment(w1Commitment!.receipt.id, { evidenceRefs: ["gtr_1"] });
    expect(rec.status).toBe("fulfilled");
    expectCode(() => s.fulfillCommitment(w1Commitment!.receipt.id), "COMMITMENT_NOT_OPEN");
    expectCode(() => s.fulfillCommitment("ghost"), "UNKNOWN_COMMITMENT");

    // w2 is overdue (dueBy in 2020); breach detection as of now marks it and emits a dissent event.
    const breached = s.detectBreaches({ asOf: "2026-07-01T00:00:00.000Z" });
    expect(breached).toHaveLength(1);
    expect(breached[0]?.receipt.workItem).toBe("w2");
    const breachEvent = s.getLedger().find((e) => e.kind === "dissent" && e.payload?.breach === true);
    expect(breachEvent?.payload?.workItemId).toBe("w2");
  });
});

describe("5C fail-closed descale (actuation)", () => {
  it("scaleUp -> assign -> remove reassigns open work via a handoff receipt and records the full trail", () => {
    const idGen = seqIdGen("id");
    const s = createSocietyScheduler({ societyId: "soc-1", nowIso: fixedNow, idGen });
    s.scaleUp(2, (i) => ({ process: { id: `m${i + 1}` } }));
    const assignment = s.assign({ id: "w1", description: "build the widget" }, { memberId: "m1" });
    expect(assignment.memberId).toBe("m1");

    const result = s.remove("m1");
    expect(result.disposition).toBe("reassigned");
    expect(result.reassigned).toHaveLength(1);
    const receipt = result.reassigned?.[0];
    expect(receipt?.from.id).toBe("m1");
    expect(receipt?.to.id).toBe("m2");
    expect(receipt?.workItem).toBe("w1");
    expect(receipt?.reason).toBe("descale reassignment");

    // A fresh open episode for w1 now belongs to the survivor; the old episode is terminal (handed_off).
    const open = s.listAssignments({ open: true });
    expect(open).toHaveLength(1);
    expect(open[0]?.memberId).toBe("m2");
    expect(open[0]?.previousAssignmentId).toBe(assignment.id);
    expect(s.listAssignments({ status: "handed_off" }).map((a) => a.memberId)).toEqual(["m1"]);
    expect(s.listMembers().map((m) => m.process.id)).toEqual(["m2"]);

    // Ledger order and monotonic seqs.
    const trail = s.getLedger().map((e: SocietyEvent) => `${e.kind}:${e.scheduleAction ?? "-"}`);
    expect(trail).toEqual([
      "schedule:spawn",
      "schedule:admit",
      "schedule:spawn",
      "schedule:admit",
      "schedule:assign",
      "handoff:-",
      "schedule:scale_down",
    ]);
    expect(s.getLedger().map((e) => e.seq)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    const handoffEvent = s.getLedger().find((e) => e.kind === "handoff");
    expect(handoffEvent?.handoff?.to.id).toBe("m2");
    // The original commitment was released, a new open one created for the survivor.
    expect(s.listCommitments({ status: "released" })).toHaveLength(1);
    expect(s.listCommitments({ committerId: "m2", status: "open" })).toHaveLength(1);
  });

  it("refuses (throws DESCALE_REFUSED) removing a member with open work and no target, mutating nothing", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.scaleUp(1, () => ({ process: { id: "m1" } }));
    s.assign({ id: "w1", description: "critical work" });
    const membersBefore = s.listMembers();
    const assignmentsBefore = s.listAssignments();
    const ledgerLenBefore = s.getLedger().length;

    expectCode(() => s.remove("m1"), "DESCALE_REFUSED");

    expect(s.listMembers()).toEqual(membersBefore);
    expect(s.listAssignments()).toEqual(assignmentsBefore);
    expect(s.getLedger().length).toBe(ledgerLenBefore);
  });

  it("force removal drops the work and emits a dissent event naming the dropped items", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.scaleUp(1, () => ({ process: { id: "m1" } }));
    s.assign({ id: "w1", description: "critical work" });

    const result = s.remove("m1", { force: true });
    expect(result.disposition).toBe("dropped");
    expect(result.dropped).toEqual(["w1"]);

    const dissent = s.getLedger().find((e) => e.kind === "dissent");
    expect(dissent?.payload?.droppedWorkItems).toEqual(["w1"]);
    expect(s.listAssignments({ status: "dropped" }).map((a) => a.workItem.id)).toEqual(["w1"]);
    expect(s.listCommitments({ status: "released" })).toHaveLength(1);
    expect(s.listMembers()).toHaveLength(0);
  });
});

describe("5C rebalance and scaleDown strategies", () => {
  it("rebalance moves an over-capacity member's oldest work to an idle member via a handoff receipt", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.spawn({ process: { id: "m1" }, capacity: 1 });
    s.admit("m1");
    s.spawn({ process: { id: "m2" }, capacity: 1 });
    s.admit("m2");
    s.assign({ id: "w1", description: "a" }, { memberId: "m1", withinCapacity: false });
    s.assign({ id: "w2", description: "b" }, { memberId: "m1", withinCapacity: false });
    expect(s.listAssignments({ memberId: "m1", open: true })).toHaveLength(2);

    const events = s.rebalance();
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0]?.kind).toBe("handoff");
    expect(s.listAssignments({ memberId: "m1", open: true })).toHaveLength(1);
    expect(s.listAssignments({ memberId: "m2", open: true })).toHaveLength(1);
  });

  it("rebalance is deterministic: identical setups produce identical handoff sequences", () => {
    const build = () => {
      const s = createSocietyScheduler({ societyId: "soc-1", nowIso: fixedNow, idGen: seqIdGen("id") });
      s.spawn({ process: { id: "m1" }, capacity: 1 });
      s.admit("m1");
      s.spawn({ process: { id: "m2" }, capacity: 1 });
      s.admit("m2");
      s.spawn({ process: { id: "m3" }, capacity: 1 });
      s.admit("m3");
      s.assign({ id: "w1", description: "a" }, { memberId: "m1", withinCapacity: false });
      s.assign({ id: "w2", description: "b" }, { memberId: "m1", withinCapacity: false });
      s.assign({ id: "w3", description: "c" }, { memberId: "m1", withinCapacity: false });
      return s;
    };
    const sig = (s: ReturnType<typeof build>) =>
      s.rebalance().map((e) => `${e.payload?.workItemId}:${e.payload?.from}->${e.payload?.to}`);
    expect(sig(build())).toEqual(sig(build()));
    // And the load is spread out afterward.
    const s = build();
    s.rebalance();
    expect(
      s
        .listAssignments({ open: true })
        .map((a) => a.memberId)
        .sort(),
    ).toEqual(["m1", "m2", "m3"]);
  });

  // Rebalance measures a target against ITS OWN capacity, never the overloaded member's.
  const openLoad = (s: ReturnType<typeof createSocietyScheduler>, memberId: string): number =>
    s.listAssignments({ memberId, open: true }).length;
  const overloadedPair = (capA: number, capB: number, work: number) => {
    const s = createSocietyScheduler({ societyId: `soc-cap-${capA}-${capB}`, nowIso: fixedNow, idGen: seqIdGen("cap") });
    s.spawn({ process: { id: "A" }, capacity: capA });
    s.admit("A");
    s.spawn({ process: { id: "B" }, capacity: capB });
    s.admit("B");
    for (let i = 0; i < work; i += 1) s.assign({ id: `w${i}`, description: `t${i}` }, { memberId: "A", withinCapacity: false });
    return s;
  };

  it("rebalance lets a big idle member absorb everything above a small member's capacity", () => {
    const s = overloadedPair(1, 3, 3);
    s.rebalance();
    expect({ A: openLoad(s, "A"), B: openLoad(s, "B") }).toEqual({ A: 1, B: 2 });
  });

  it("rebalance never pushes a small target above its own capacity", () => {
    const s = overloadedPair(3, 1, 5);
    s.rebalance();
    expect(openLoad(s, "B")).toBeLessThanOrEqual(1);
    expect({ A: openLoad(s, "A"), B: openLoad(s, "B") }).toEqual({ A: 4, B: 1 });
  });

  it("scaleDown removes idle/paused members first, leaving busy members and their work intact", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.scaleUp(3, (i) => ({ process: { id: `m${i + 1}` } }));
    s.assign({ id: "w1", description: "keep" }, { memberId: "m1", withinCapacity: false });
    const results = s.scaleDown(2);
    expect(results.every((r) => r.disposition === "removed")).toBe(true);
    expect(s.listMembers().map((m) => m.process.id)).toEqual(["m1"]);
    expect(s.listAssignments({ open: true })).toHaveLength(1);
  });

  it("scaleDown reassigns open work to a busy member with spare capacity", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.scaleUp(2, (i) => ({ process: { id: `m${i + 1}` }, capacity: 2 }));
    s.assign({ id: "w1", description: "first" }, { memberId: "m1" });
    s.assign({ id: "w2", description: "second" }, { memberId: "m2" });
    const [result] = s.scaleDown(1);
    expect(result?.disposition).toBe("reassigned");
    expect(result?.reassigned?.[0]?.from.id).toBe("m1");
    expect(result?.reassigned?.[0]?.to.id).toBe("m2");
    expect(s.listMembers().map((m) => m.process.id)).toEqual(["m2"]);
    expect(
      s
        .listAssignments({ open: true })
        .map((a) => `${a.workItem.id}->${a.memberId}`)
        .sort(),
    ).toEqual(["w1->m2", "w2->m2"]);
  });

  it("scaleDown is fail-closed and atomic: a batch that would strand work removes nobody", () => {
    const s = createSocietyScheduler({ societyId: "soc-1" });
    s.scaleUp(2, (i) => ({ process: { id: `m${i + 1}` } }));
    s.assign({ id: "w1", description: "critical" }, { memberId: "m1" });
    const before = s.getLedger().length;
    expectCode(() => s.scaleDown(2), "DESCALE_REFUSED");
    // Validated before any mutation: both members stay, the work is untouched, no event was written.
    expect(s.listMembers().map((m) => m.process.id)).toEqual(["m1", "m2"]);
    expect(s.getLedger()).toHaveLength(before);
    expect(s.listAssignments({ open: true }).map((a) => a.workItem.id)).toEqual(["w1"]);
    expect(s.listAssignments({ status: "dropped" })).toHaveLength(0);
  });

  it("SocietySchedulerError carries a stable code and details and is guardable", () => {
    const err = new SocietySchedulerError("UNKNOWN_MEMBER", "nope", { processId: "x" });
    expect(isSocietySchedulerError(err)).toBe(true);
    expect(err.code).toBe("UNKNOWN_MEMBER");
    expect(err.details?.processId).toBe("x");
    expect(err instanceof Error).toBe(true);
  });
});

describe("roster capacity (known issue: A roster's capacity is advisory)", () => {
  it("assign prefers a member with spare capacity over a less-loaded full one", () => {
    const s = createSocietyScheduler({ societyId: "soc-cap" });
    s.spawn({ process: { id: "small" }, capacity: 1 });
    s.admit("small");
    s.spawn({ process: { id: "big" }, capacity: 3 });
    s.admit("big");
    s.assign({ id: "w1", description: "a" }, { memberId: "small" });
    s.assign({ id: "w2", description: "b" }, { memberId: "big" });
    // small: 1/1 (full), big: 1/3 (spare). Least-loaded alone would tie and pick small.
    expect(s.assign({ id: "w3", description: "c" }).memberId).toBe("big");
  });

  it("allows explicit oversubscription while enforcing capacity by default", () => {
    const s = createSocietyScheduler({ societyId: "soc-cap" });
    s.scaleUp(2, (i) => ({ process: { id: `m${i + 1}` }, capacity: 1 }));
    s.assign({ id: "w1", description: "a" });
    s.assign({ id: "w2", description: "b" });
    expect(s.assign({ id: "w3", description: "c" }, { withinCapacity: false }).memberId).toBe("m1");
    expectCode(() => s.assign({ id: "w4", description: "d" }, { withinCapacity: true }), "CAPACITY_EXCEEDED");
    expectCode(() => s.assign({ id: "w5", description: "e" }, { memberId: "m2", withinCapacity: true }), "CAPACITY_EXCEEDED");
    expect(s.listAssignments({ open: true })).toHaveLength(3);
  });

  it("removal hands work to a member with spare capacity first", () => {
    const s = createSocietyScheduler({ societyId: "soc-cap" });
    s.spawn({ process: { id: "leaving" }, capacity: 1 });
    s.admit("leaving");
    s.spawn({ process: { id: "full" }, capacity: 1 });
    s.admit("full");
    s.spawn({ process: { id: "roomy" }, capacity: 4 });
    s.admit("roomy");
    s.assign({ id: "w-full", description: "a" }, { memberId: "full" });
    s.assign({ id: "w-roomy", description: "b" }, { memberId: "roomy" });
    s.assign({ id: "w-leave", description: "c" }, { memberId: "leaving" });
    s.remove("leaving");
    const moved = s.listAssignments({ open: true }).find((a) => a.workItem.id === "w-leave");
    expect(moved?.memberId).toBe("roomy");
  });

  it("setCapacity changes a member's recorded capacity and records a schedule event", () => {
    const s = createSocietyScheduler({ societyId: "soc-cap" });
    s.scaleUp(1, () => ({ process: { id: "m1" }, capacity: 1 }));
    const updated = s.setCapacity("m1", 3);
    expect(updated.capacity).toBe(3);
    expect(s.listMembers()[0]?.capacity).toBe(3);
    expect(s.getLedger().at(-1)?.scheduleAction).toBe("set_capacity");
    expect(s.snapshot().members[0]?.capacity).toBe(3);
    expectCode(() => s.setCapacity("m1", 0), "INVALID_ARGUMENT");
    expectCode(() => s.setCapacity("nobody", 2), "UNKNOWN_MEMBER");
  });
});
