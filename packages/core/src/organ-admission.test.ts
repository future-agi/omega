/**
 * Phase 9C — deterministic organ admission. FALSIFIABLE, deterministic, offline: the organ's declared
 * checks are shell-shaped commands executed via a STUB `ExecutePort` whose exit codes we control, so the
 * pass/fail verdict is fully determined by the fixture. Pins the contract:
 *   - all declared checks pass -> receipt-backed kernel PROMOTE -> organ registered, decision durable,
 *     monitoring + retirement obligations attached (9C.5);
 *   - any failing check -> kernel REFUSE (fail-closed) -> NOT registered, refusal durable;
 *   - a self-authored grader (producer == check-harness id) is vetoed even when every check passes;
 *   - a spec with no checks / missing fields refuses fail-closed.
 */

import { describe, expect, it } from "vitest";
import {
  admitOrgan,
  InMemoryOrganRegistry,
  ORGAN_CHECK_VERIFIER_ID,
  type OrganAdmissionDeps,
  type OrganSpec
} from "./organ-admission.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import type { ExecutePort, ExecuteResult } from "./executed-reality-gate.js";

const NOW = "2026-07-02T00:00:00.000Z";
const PRODUCER = "agent-organ-forge-1";

/** An ExecutePort that passes every command except those whose text contains a `failToken`. */
function execWithFailures(failToken?: string): ExecutePort {
  return async (command): Promise<ExecuteResult> => {
    const fail = failToken !== undefined && command.includes(failToken);
    return { exitCode: fail ? 1 : 0, stdout: "", stderr: fail ? "check failed" : "", timedOut: false };
  };
}

function organSpec(over: Partial<OrganSpec> = {}): OrganSpec {
  return {
    name: "reading_organ",
    version: "1.0.0",
    description: "A capability module that reads and normalizes documents",
    capability: "structured document reading",
    implementationRef: "packages/core/src/reading-organ.ts",
    producedByAgentId: PRODUCER,
    checks: [
      { id: "unit", command: "node --test reading-organ.unit.js" },
      { id: "smoke", command: "node reading-organ.smoke.js" }
    ],
    monitoring: { signal: "reading_organ.error_rate", windowMs: 3_600_000 },
    retirementRef: "rollback://reading_organ@0.0.0",
    ...over
  };
}

function makeDeps(over: Partial<OrganAdmissionDeps> = {}): OrganAdmissionDeps {
  return {
    ledger: createPromotionLedger(() => NOW),
    execute: execWithFailures(),
    registry: new InMemoryOrganRegistry(),
    nowIso: () => NOW,
    ...over
  };
}

describe("9C deterministic organ admission through the ONE kernel", () => {
  it("PROMOTE: all declared checks pass -> organ registered, decision durable, obligations attached", async () => {
    const deps = makeDeps();
    const res = await admitOrgan(organSpec(), deps);

    expect(res.admitted).toBe(true);
    expect(res.decision?.decision).toBe("promote");
    expect(res.checkResults?.every((c) => c.passed)).toBe(true);

    // The receipt is honest fresh execution: strong tier, execution oracle, verifier != producer.
    expect(res.receipt?.status).toBe("passed");
    expect(res.receipt?.verifier.id).toBe(ORGAN_CHECK_VERIFIER_ID);
    expect(res.receipt?.verifier.trustTier).toBe("strong");

    // Registered ONLY on promote; the decision is durable in the ledger.
    expect(deps.registry.get("reading_organ")).toBeDefined();
    expect(deps.ledger.size()).toBe(1);
    expect(deps.ledger.list()[0]!.decision.decision).toBe("promote");

    // 9C.5 — monitoring + retirement rules ride on the decision as 2B.5 obligations.
    expect(res.decision?.obligations?.monitor).toEqual({ signal: "reading_organ.error_rate", windowMs: 3_600_000 });
    expect(res.decision?.obligations?.rollbackRef).toBe("rollback://reading_organ@0.0.0");
  });

  it("REFUSE: a failing declared check is not admitted, organ NOT registered, refusal durable", async () => {
    const deps = makeDeps({ execute: execWithFailures("smoke") }); // the smoke check exits 1
    const res = await admitOrgan(organSpec(), deps);

    expect(res.admitted).toBe(false);
    expect(res.decision?.decision).toBe("reject");
    expect(res.receipt?.status).toBe("failed");
    expect(res.receipt?.checks.some((c) => c.id === "check:smoke" && c.status === "failed")).toBe(true);
    expect(res.reason).toContain("refused");
    // Fail-closed: nothing registered; the refusal is durable.
    expect(deps.registry.get("reading_organ")).toBeUndefined();
    expect(deps.registry.list()).toHaveLength(0);
    expect(deps.ledger.size()).toBe(1);
    expect(deps.ledger.list()[0]!.decision.decision).toBe("reject");
  });

  it("REFUSE (kernel veto): a self-authored grader (producer == check-harness id) is rejected even when checks pass", async () => {
    const deps = makeDeps(); // all checks WOULD pass -> proves the veto is the KERNEL's, not the checks
    const res = await admitOrgan(organSpec({ producedByAgentId: ORGAN_CHECK_VERIFIER_ID }), deps);

    expect(res.admitted).toBe(false);
    expect(res.decision?.decision).toBe("reject");
    const report = res.decision?.metadata?.promotionPolicy as { reasonCodes?: string[] } | undefined;
    expect(report?.reasonCodes).toContain("self_authored_grader");
    expect(deps.registry.list()).toHaveLength(0);
    expect(deps.ledger.size()).toBe(1);
  });

  it("REFUSE: an organ with NO executable checks cannot be verified -> durable reject, not registered", async () => {
    const deps = makeDeps();
    const res = await admitOrgan(organSpec({ checks: [] }), deps);

    expect(res.admitted).toBe(false);
    expect(res.decision?.decision).toBe("reject");
    expect(res.receipt?.status).toBe("failed");
    expect(deps.registry.list()).toHaveLength(0);
    expect(deps.ledger.size()).toBe(1);
  });

  it("REFUSE (structural): a spec missing implementationRef refuses fail-closed BEFORE the kernel", async () => {
    const deps = makeDeps();
    const res = await admitOrgan(organSpec({ implementationRef: "  " }), deps);

    expect(res.admitted).toBe(false);
    expect(res.decision).toBeUndefined(); // never decided
    expect(res.reason).toContain("missing name / version / implementationRef");
    expect(deps.registry.list()).toHaveLength(0);
    expect(deps.ledger.size()).toBe(0); // no kernel call
  });
});
