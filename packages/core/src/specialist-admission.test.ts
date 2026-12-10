/**
 * Phase 9D — persist specialists only after proof, retire append-only. FALSIFIABLE, deterministic,
 * offline: the specialist's bounded-duty acceptance checks are commands executed via a STUB `ExecutePort`
 * whose exit codes we control. Pins the contract:
 *   - all duty checks pass -> receipt-backed kernel PROMOTE (subject kind agent) -> persisted as reusable;
 *   - an unproven / failing duty -> kernel REFUSE (fail-closed) -> NOT persisted, refusal durable;
 *   - a self-authored grader (spawner == duty-verifier id) is vetoed even when checks pass;
 *   - retirement (9D.5) mints a superseding kernel ROLLBACK decision and marks the entry retired WITHOUT
 *     mutating the admitted record (append-only history: both the promote and the rollback are in the ledger).
 */

import { describe, expect, it } from "vitest";
import {
  admitSpecialist,
  retireSpecialist,
  InMemorySpecialistRegistry,
  SPECIALIST_DUTY_VERIFIER_ID,
  type SpecialistAdmissionDeps,
  type SpecialistRecord
} from "./specialist-admission.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import type { ExecutePort, ExecuteResult } from "./executed-reality-gate.js";

const NOW = "2026-07-02T00:00:00.000Z";
const SPAWNER = "agent-society-lead-1";

function execWithFailures(failToken?: string): ExecutePort {
  return async (command): Promise<ExecuteResult> => {
    const fail = failToken !== undefined && command.includes(failToken);
    return { exitCode: fail ? 1 : 0, stdout: "", stderr: fail ? "duty not discharged" : "", timedOut: false };
  };
}

function specialist(over: Partial<SpecialistRecord> = {}): SpecialistRecord {
  return {
    id: "spec-refund-triage-1",
    role: "refund-triage",
    duty: "classify refund requests and draft a resolution",
    spawnedByAgentId: SPAWNER,
    memoryView: "scope:project/refunds",
    toolGrants: ["read_ticket", "draft_reply"],
    proofChecks: [
      { id: "duty-acceptance", command: "node refund-triage.acceptance.js" },
      { id: "regression", command: "node refund-triage.regression.js" }
    ],
    lineage: { parentAgentId: SPAWNER, societyId: "soc-1", spawnReason: "repeated failure class", failClass: "refund_misroute" },
    evidenceRefs: ["proof://trajectory/abc123"],
    ...over
  };
}

function makeDeps(over: Partial<SpecialistAdmissionDeps> = {}): SpecialistAdmissionDeps {
  return {
    ledger: createPromotionLedger(() => NOW),
    execute: execWithFailures(),
    registry: new InMemorySpecialistRegistry(),
    nowIso: () => NOW,
    ...over
  };
}

describe("9D.4 persist-after-proof through the ONE kernel (subject kind agent)", () => {
  it("PROMOTE: proven bounded duty -> persisted as reusable, decision durable, evidence refs threaded", async () => {
    const deps = makeDeps();
    const res = await admitSpecialist(specialist(), deps);

    expect(res.admitted).toBe(true);
    expect(res.decision?.decision).toBe("promote");
    expect(res.decision?.subject.kind).toBe("agent");
    expect(res.checkResults?.every((c) => c.passed)).toBe(true);
    expect(res.receipt?.status).toBe("passed");
    expect(res.receipt?.verifier.id).toBe(SPECIALIST_DUTY_VERIFIER_ID);
    // Evidence refs are threaded onto the decision as proof-receipt refs (provenance).
    expect(res.decision?.proofReceiptRefs).toContain("proof://trajectory/abc123");

    // Persisted ONLY on promote; admission provenance recorded; the decision is durable.
    const persisted = deps.registry.get("spec-refund-triage-1");
    expect(persisted).toBeDefined();
    expect(persisted?.admissionDecisionId).toBe(res.decision?.id);
    expect(persisted?.retirement).toBeUndefined();
    expect(deps.ledger.size()).toBe(1);
    expect(deps.ledger.list()[0]!.decision.decision).toBe("promote");
  });

  it("REFUSE: a failing duty check is not persisted, refusal durable", async () => {
    const deps = makeDeps({ execute: execWithFailures("regression") }); // the regression check exits 1
    const res = await admitSpecialist(specialist(), deps);

    expect(res.admitted).toBe(false);
    expect(res.decision?.decision).toBe("reject");
    expect(res.receipt?.status).toBe("failed");
    expect(res.receipt?.checks.some((c) => c.id === "duty:regression" && c.status === "failed")).toBe(true);
    expect(deps.registry.list()).toHaveLength(0);
    expect(deps.ledger.size()).toBe(1);
    expect(deps.ledger.list()[0]!.decision.decision).toBe("reject");
  });

  it("REFUSE: an unproven specialist (no duty checks) cannot persist -> durable reject", async () => {
    const deps = makeDeps();
    const res = await admitSpecialist(specialist({ proofChecks: [] }), deps);

    expect(res.admitted).toBe(false);
    expect(res.decision?.decision).toBe("reject");
    expect(deps.registry.list()).toHaveLength(0);
    expect(deps.ledger.size()).toBe(1);
  });

  it("REFUSE (kernel veto): a self-authored grader (spawner == duty-verifier id) is rejected even when checks pass", async () => {
    const deps = makeDeps();
    const res = await admitSpecialist(specialist({ spawnedByAgentId: SPECIALIST_DUTY_VERIFIER_ID }), deps);

    expect(res.admitted).toBe(false);
    expect(res.decision?.decision).toBe("reject");
    const report = res.decision?.metadata?.promotionPolicy as { reasonCodes?: string[] } | undefined;
    expect(report?.reasonCodes).toContain("self_authored_grader");
    expect(deps.registry.list()).toHaveLength(0);
  });

  it("REFUSE (structural): a record missing its role refuses fail-closed BEFORE the kernel", async () => {
    const deps = makeDeps();
    const res = await admitSpecialist(specialist({ role: "  " }), deps);

    expect(res.admitted).toBe(false);
    expect(res.decision).toBeUndefined();
    expect(res.reason).toContain("missing id / role / duty");
    expect(deps.ledger.size()).toBe(0);
  });
});

describe("9D.5 retirement — append-only via the promotion rollback path", () => {
  it("retires a persisted specialist: superseding rollback decision + retired marker, admitted record UNCHANGED", async () => {
    const deps = makeDeps();
    const admit = await admitSpecialist(specialist(), deps);
    expect(admit.admitted).toBe(true);
    const admissionId = admit.decision!.id;

    const retire = await retireSpecialist("spec-refund-triage-1", { reason: "harmful drift observed", actor: "ops-oncall" }, deps);

    expect(retire.retired).toBe(true);
    // The retirement is a NEW superseding decision that reverses the admission (rollbackRef -> admission id).
    expect(retire.decision?.rollbackRef).toBe(admissionId);
    expect(retire.decision?.id).not.toBe(admissionId);

    // Append-only: BOTH the promote and the superseding rollback are in the ledger (history preserved).
    expect(deps.ledger.size()).toBe(2);
    expect(deps.ledger.list().map((e) => e.decision.decision)).toEqual(["promote", "reject"]);

    // The registry entry is marked retired WITHOUT mutating the admitted record or its provenance.
    const persisted = deps.registry.get("spec-refund-triage-1");
    expect(persisted?.retirement).toEqual({
      reason: "harmful drift observed",
      actor: "ops-oncall",
      at: NOW,
      supersedingDecisionId: retire.decision!.id
    });
    expect(persisted?.admissionDecisionId).toBe(admissionId); // unchanged
    expect(persisted?.record.role).toBe("refund-triage"); // admitted record untouched
    expect(persisted?.record.toolGrants).toEqual(["read_ticket", "draft_reply"]);
  });

  it("refuses to retire an unknown or already-retired specialist (no silent second rollback)", async () => {
    const deps = makeDeps();
    expect((await retireSpecialist("nope", { reason: "x", actor: "y" }, deps)).retired).toBe(false);

    await admitSpecialist(specialist(), deps);
    expect((await retireSpecialist("spec-refund-triage-1", { reason: "first", actor: "y" }, deps)).retired).toBe(true);
    const second = await retireSpecialist("spec-refund-triage-1", { reason: "again", actor: "y" }, deps);
    expect(second.retired).toBe(false);
    expect(second.reason).toContain("already retired");
    // Only ONE rollback decision was minted (promote + one rollback = 2 ledger entries, not 3).
    expect(deps.ledger.size()).toBe(2);
  });
});
