// Omega Agent Harness OS - Phase 5D (Dissent And Integration) tests.
//
// The law under test: a society's final answer is not believed on internal consensus alone.
// Dissent is CAPTURED durably (5D.1), contradictions are SURFACED (5D.2), the integrator's
// synthesis receipt cannot pass unaddressed dissent and must carry a minority report for every
// overrule (5D.3/5D.4), and the synthesis is CHECKED against reality by a REAL reality harness
// running a REAL child process (5D.5) - the register + receipt are the claim, the harness is the
// check. Durability is proven the Article XI way: real temp files, a fresh register on the same
// path (restart), and a torn final line.

import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createDissentRegister,
  OMEGA_DISSENT_RECORD_PROTOCOL,
  type DissentRegister,
  type DissentSeverity
} from "./harness-os/society/dissent.js";
import {
  buildSynthesisReceipt,
  defaultSynthesisContract,
  OMEGA_SYNTHESIS_RECEIPT_PROTOCOL,
  verifySynthesis,
  type SynthesisReceipt
} from "./harness-os/society/integration.js";
import {
  isSocietySchedulerError,
  SocietySchedulerError,
  type SocietyEvent,
  type SocietySchedulerErrorCode
} from "./harness-os-society-scheduler.js";
import { createCommandOracle, createRealityHarness } from "./harness-os-reality-harness.js";
import type { GroundTruthSubject } from "./harness-os-contracts.js";

const tmpDirs: string[] = [];
function scratchFile(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-society-dissent-"));
  tmpDirs.push(dir);
  return path.join(dir, name);
}
afterAll(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const SOCIETY = "soc-dissent-1";
const ALICE = { id: "proc-alice", kind: "worker" as const };
const BOB = { id: "proc-bob", kind: "worker" as const };
const INTEGRATOR = { id: "proc-integrator", kind: "agent" as const };

function expectCode(fn: () => unknown, code: SocietySchedulerErrorCode): SocietySchedulerError {
  try {
    fn();
  } catch (err) {
    expect(isSocietySchedulerError(err)).toBe(true);
    expect((err as SocietySchedulerError).code).toBe(code);
    return err as SocietySchedulerError;
  }
  throw new Error(`expected a SocietySchedulerError with code ${code}, but no error was thrown`);
}

async function expectCodeAsync(fn: () => Promise<unknown>, code: SocietySchedulerErrorCode): Promise<void> {
  try {
    await fn();
  } catch (err) {
    expect(isSocietySchedulerError(err)).toBe(true);
    expect((err as SocietySchedulerError).code).toBe(code);
    return;
  }
  throw new Error(`expected a SocietySchedulerError with code ${code}, but no error was thrown`);
}

function raiseTrio(register: DissentRegister): void {
  register.raise({
    id: "d-note",
    raisedBy: ALICE,
    targetClaim: "the report formatting is inconsistent",
    grounds: "section three uses a different date format",
    severity: "note"
  });
  register.raise({
    id: "d-objection",
    raisedBy: ALICE,
    targetClaim: "the migration is backward compatible",
    grounds: "executed check on the v1 client failed against the new schema",
    severity: "objection",
    evidenceRefs: ["sha256:abc123"]
  });
  register.raise({
    id: "d-veto",
    raisedBy: BOB,
    targetClaim: "ship the release today",
    grounds: "the rollback path was never exercised end to end",
    severity: "veto-request",
    threadId: "thread-7"
  });
}

describe("5D.1 dissent capture - durable raise/resolve with rehydration", () => {
  it("raises, hard-restarts from the same file, and every record (incl. the veto-request) survives", () => {
    const filePath = scratchFile("dissent.jsonl");
    raiseTrio(createDissentRegister({ societyId: SOCIETY, filePath }));

    // Restart: a brand-new register on the same path (the old one is simply dropped, as after a kill).
    const reborn = createDissentRegister({ societyId: SOCIETY, filePath });
    expect(reborn.listOpen().map((r) => r.id)).toEqual(["d-note", "d-objection", "d-veto"]);
    expect(reborn.openVetoRequests().map((r) => r.id)).toEqual(["d-veto"]);

    const objection = reborn.get("d-objection");
    expect(objection?.protocol).toBe(OMEGA_DISSENT_RECORD_PROTOCOL);
    expect(objection?.raisedBy.id).toBe("proc-alice");
    expect(objection?.raisedBy.protocol).toBe("omega-agent-process-ref/v0");
    expect(objection?.evidenceRefs).toEqual(["sha256:abc123"]);
    expect(objection?.claimKeyBasis).toBe("token-fingerprint");
    expect(reborn.get("d-veto")?.threadId).toBe("thread-7");
  });

  it("persists resolutions across restart and tolerates a torn final line (kill mid-write)", () => {
    const filePath = scratchFile("dissent.jsonl");
    const register = createDissentRegister({ societyId: SOCIETY, filePath });
    raiseTrio(register);
    const resolved = register.resolve("d-objection", {
      how: "claim revised: migration gated behind a v1 compatibility shim",
      byIntegrator: INTEGRATOR
    });
    expect(resolved.status).toBe("resolved");
    expect(resolved.resolution?.byIntegrator.id).toBe("proc-integrator");

    // Torn tail: a hard kill mid-append leaves a half-written line; rehydration must skip it.
    appendFileSync(filePath, '{"type":"dissent.raised","record":{"id":"d-torn"', "utf8");

    const reborn = createDissentRegister({ societyId: SOCIETY, filePath });
    expect(reborn.get("d-objection")?.status).toBe("resolved");
    expect(reborn.get("d-objection")?.resolution?.how).toContain("compatibility shim");
    expect(reborn.listOpen().map((r) => r.id)).toEqual(["d-note", "d-veto"]);
    expect(reborn.get("d-torn")).toBeUndefined();
  });

  it("refuses to rehydrate another society's log (fail-closed on wiring bugs, not silent drops)", () => {
    const filePath = scratchFile("dissent.jsonl");
    raiseTrio(createDissentRegister({ societyId: SOCIETY, filePath }));
    expectCode(() => createDissentRegister({ societyId: "soc-other", filePath }), "INVALID_ARGUMENT");
  });

  it("throws typed errors on blank claim/grounds, bad severity, missing raiser, duplicate id", () => {
    const register = createDissentRegister({ societyId: SOCIETY });
    const base = { raisedBy: ALICE, targetClaim: "claim", grounds: "grounds", severity: "note" as DissentSeverity };
    expectCode(() => register.raise({ ...base, targetClaim: "  " }), "MISSING_FIELD");
    expectCode(() => register.raise({ ...base, grounds: "" }), "MISSING_FIELD");
    expectCode(() => register.raise({ ...base, severity: "loud" as DissentSeverity }), "INVALID_ARGUMENT");
    expectCode(() => register.raise({ ...base, raisedBy: { id: " " } }), "MISSING_FIELD");
    register.raise({ ...base, id: "dup-1" });
    expectCode(() => register.raise({ ...base, id: "dup-1" }), "INVALID_ARGUMENT");
  });

  it("projects raise/resolve through the FROZEN dissent event kind (action rides in payload)", () => {
    const events: SocietyEvent[] = [];
    const register = createDissentRegister({ societyId: SOCIETY, onEvent: (event) => events.push(event) });
    raiseTrio(register);
    register.resolve("d-note", { how: "formatting normalized", byIntegrator: INTEGRATOR });
    expect(events).toHaveLength(4);
    expect(events.every((event) => event.kind === "dissent")).toBe(true);
    expect(events[0]?.payload?.action).toBe("raise");
    expect(events[0]?.sender.id).toBe("proc-alice");
    expect(events[3]?.payload?.action).toBe("resolve");
    expect(events[3]?.sender.id).toBe("proc-integrator");
    expect(events[3]?.payload?.dissentId).toBe("d-note");
  });
});

describe("5D.2 contradiction surfacing - fingerprint pairing between member positions", () => {
  it("pairs two members with the same claim and materially conflicting grounds", () => {
    const register = createDissentRegister({ societyId: SOCIETY });
    register.raise({
      id: "c-a",
      raisedBy: ALICE,
      targetClaim: "the api rate limit is high enough",
      grounds: "measured limit reached 100 requests per second under load",
      severity: "objection"
    });
    register.raise({
      id: "c-b",
      raisedBy: BOB,
      targetClaim: "the api rate limit is high enough",
      grounds: "measured limit reached 500 requests per second under load",
      severity: "objection"
    });
    const pairs = register.contradictions();
    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.basis).toBe("claim-key"); // identical claim text => identical fingerprint key
    expect([pairs[0]?.a.id, pairs[0]?.b.id].sort()).toEqual(["c-a", "c-b"]);
  });

  it("does NOT pair the same member, corroborating grounds, or a pure elaboration", () => {
    const register = createDissentRegister({ societyId: SOCIETY });
    const claim = "deploy pipeline is stable this week";
    // Same member twice - self-revision, not a contradiction.
    register.raise({ id: "s-1", raisedBy: ALICE, targetClaim: claim, grounds: "flaky smoke checks on monday", severity: "note" });
    register.raise({ id: "s-2", raisedBy: ALICE, targetClaim: claim, grounds: "green smoke checks since tuesday", severity: "note" });
    // Different member, identical grounds - corroboration.
    register.raise({ id: "s-3", raisedBy: BOB, targetClaim: claim, grounds: "flaky smoke checks on monday", severity: "note" });
    // Different member, pure elaboration (adds tokens, drops none) - not a conflict.
    register.raise({
      id: "s-4",
      raisedBy: { id: "proc-carol" },
      targetClaim: claim,
      grounds: "flaky smoke checks on monday afternoon specifically",
      severity: "note"
    });
    const pairIds = register
      .contradictions()
      .map((pair) => [pair.a.id, pair.b.id].sort().join("+"));
    expect(pairIds).not.toContain("s-1+s-2");
    expect(pairIds).not.toContain("s-1+s-3");
    expect(pairIds).not.toContain("s-1+s-4");
  });

  it("pairs across different claim texts via an explicit shared claimKey (the precise path)", () => {
    const register = createDissentRegister({ societyId: SOCIETY });
    register.raise({
      id: "k-a",
      raisedBy: ALICE,
      targetClaim: "checkout latency meets the SLO",
      grounds: "p99 measured at 120ms in staging",
      severity: "objection",
      claimKey: "slo.checkout.latency"
    });
    register.raise({
      id: "k-b",
      raisedBy: BOB,
      targetClaim: "we are violating the checkout latency budget",
      grounds: "p99 measured at 900ms in production",
      severity: "objection",
      claimKey: "slo.checkout.latency"
    });
    const pairs = register.contradictions();
    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.claimKey).toBe("slo.checkout.latency");
    expect(pairs[0]?.basis).toBe("claim-key");
  });
});

describe("5D.3/5D.4 synthesis receipt - fail-closed dissent accounting + mandatory minority report", () => {
  function baseInput(register: DissentRegister) {
    return {
      societyId: SOCIETY,
      integrator: INTEGRATOR,
      synthesis: { text: "final recommendation: ship behind the compatibility shim" },
      inputsConsidered: ["assign-1", "artifact-9"],
      register
    };
  }

  it("REFUSES to synthesize past an open objection or veto-request (typed, ids named)", () => {
    const register = createDissentRegister({ societyId: SOCIETY });
    raiseTrio(register);
    const err = expectCode(() => buildSynthesisReceipt(baseInput(register)), "UNADDRESSED_DISSENT");
    expect(err.details?.dissentIds).toEqual(["d-objection", "d-veto"]);
    // Disposing only ONE of the two blocking dissents still refuses.
    expectCode(
      () =>
        buildSynthesisReceipt({
          ...baseInput(register),
          dissentsConsidered: [{ dissentId: "d-objection", disposition: "accepted" }]
        }),
      "UNADDRESSED_DISSENT"
    );
  });

  it("an open note does NOT block, but overruling without a minority report DOES", () => {
    const register = createDissentRegister({ societyId: SOCIETY });
    raiseTrio(register);
    const dispositions = [
      { dissentId: "d-objection", disposition: "accepted" as const },
      { dissentId: "d-veto", disposition: "overruled" as const, grounds: "rollback exercised in rig 4 today" }
    ];
    // d-note is open but non-blocking; the failure must be the missing minority report, not the note.
    expectCode(
      () => buildSynthesisReceipt({ ...baseInput(register), dissentsConsidered: dispositions }),
      "MISSING_MINORITY_REPORT"
    );
    const receipt = buildSynthesisReceipt({
      ...baseInput(register),
      dissentsConsidered: dispositions,
      minorityReports: [
        {
          dissentId: "d-veto",
          raisedBy: BOB,
          position: "the rollback path was never exercised end to end",
          whyNotAdopted: "rollback was exercised in rig 4 before synthesis"
        }
      ]
    });
    expect(receipt.protocol).toBe(OMEGA_SYNTHESIS_RECEIPT_PROTOCOL);
    expect(receipt.integrator.id).toBe("proc-integrator");
    expect(receipt.dissentsConsidered).toHaveLength(2);
    expect(receipt.minorityReports).toHaveLength(1);
    // The receipt is the CLAIM: the register keeps the veto-request OPEN until an attributed resolve.
    expect(register.openVetoRequests().map((r) => r.id)).toEqual(["d-veto"]);
  });

  it("auto-carries a carried-unresolved dissent into the minority report from its register record", () => {
    const register = createDissentRegister({ societyId: SOCIETY });
    raiseTrio(register);
    register.resolve("d-veto", { how: "rollback drill completed, veto withdrawn", byIntegrator: INTEGRATOR });
    const receipt = buildSynthesisReceipt({
      ...baseInput(register),
      dissentsConsidered: [{ dissentId: "d-objection", disposition: "carried-unresolved" }]
    });
    expect(receipt.minorityReports).toHaveLength(1);
    expect(receipt.minorityReports[0]?.dissentId).toBe("d-objection");
    expect(receipt.minorityReports[0]?.raisedBy.id).toBe("proc-alice");
    expect(receipt.minorityReports[0]?.position).toContain("v1 client failed");
  });

  it("validates register/societyId pairing, unknown dissents, duplicate + illegal dispositions", () => {
    const register = createDissentRegister({ societyId: SOCIETY });
    expectCode(() => buildSynthesisReceipt({ ...baseInput(register), societyId: "soc-other" }), "INVALID_ARGUMENT");
    expectCode(
      () =>
        buildSynthesisReceipt({
          ...baseInput(register),
          dissentsConsidered: [{ dissentId: "ghost", disposition: "accepted" }]
        }),
      "UNKNOWN_DISSENT"
    );
    register.raise({ id: "d-x", raisedBy: ALICE, targetClaim: "claim x", grounds: "grounds x", severity: "note" });
    expectCode(
      () =>
        buildSynthesisReceipt({
          ...baseInput(register),
          dissentsConsidered: [
            { dissentId: "d-x", disposition: "accepted" },
            { dissentId: "d-x", disposition: "overruled" }
          ]
        }),
      "INVALID_ARGUMENT"
    );
    expectCode(
      () =>
        buildSynthesisReceipt({
          ...baseInput(register),
          dissentsConsidered: [{ dissentId: "d-x", disposition: "ignored" as never }]
        }),
      "INVALID_ARGUMENT"
    );
    expectCode(() => buildSynthesisReceipt({ ...baseInput(register), synthesis: {} }), "MISSING_FIELD");
  });

  it("projects the build through the FROZEN integration event kind", () => {
    const events: SocietyEvent[] = [];
    const register = createDissentRegister({ societyId: SOCIETY });
    const receipt = buildSynthesisReceipt({
      ...baseInput(register),
      onEvent: (event) => events.push(event)
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe("integration");
    expect(events[0]?.sender.id).toBe("proc-integrator");
    expect(events[0]?.payload?.synthesisReceiptId).toBe(receipt.id);
  });
});

describe("5D.5 reality check on synthesis - a REAL harness with a REAL executed command oracle", () => {
  function builtReceipt(): SynthesisReceipt {
    const register = createDissentRegister({ societyId: SOCIETY });
    register.raise({
      id: "d-1",
      raisedBy: ALICE,
      targetClaim: "the fix resolves the flake",
      grounds: "reproduced the flake once after the fix",
      severity: "objection"
    });
    return buildSynthesisReceipt({
      societyId: SOCIETY,
      integrator: INTEGRATOR,
      synthesis: { text: "the fix resolves the flake", data: { fixed: true } },
      inputsConsidered: ["artifact-run-1"],
      dissentsConsidered: [{ dissentId: "d-1", disposition: "overruled", grounds: "500 clean re-runs after the fix" }],
      minorityReports: [
        {
          dissentId: "d-1",
          raisedBy: ALICE,
          position: "reproduced the flake once after the fix",
          whyNotAdopted: "the single repro predated the final patch revision"
        }
      ],
      register
    });
  }

  it("returns promotable ONLY on a passing receipt (real child process exits 0)", async () => {
    const seen: GroundTruthSubject[] = [];
    const reality = createRealityHarness({
      oracles: [
        createCommandOracle({
          id: "exec-check",
          commandOf: (ctx) => {
            seen.push(ctx.subject);
            return { command: [process.execPath, "-e", "process.exit(0)"] };
          }
        })
      ]
    });
    const receipt = builtReceipt();
    const result = await verifySynthesis({ reality }, receipt);
    expect(result.receipt.status).toBe("passed");
    expect(result.promotable).toBe(true);
    expect(result.receipt.verifier.kind).toBe("execution");
    // The synthesis was the CLAIM handed to reality: subject kind society, receipt id in metadata.
    expect(seen[0]?.kind).toBe("society");
    expect(seen[0]?.id).toBe(SOCIETY);
    expect(seen[0]?.metadata?.synthesisReceiptId).toBe(receipt.id);
    expect(seen[0]?.metadata?.minorityReports).toBe(1);
  });

  it("a failing execution yields a failed receipt and promotable=false (never throws)", async () => {
    const reality = createRealityHarness({
      oracles: [
        createCommandOracle({
          id: "exec-check",
          commandOf: () => ({ command: [process.execPath, "-e", "process.exit(2)"] })
        })
      ]
    });
    const result = await verifySynthesis({ reality }, builtReceipt());
    expect(result.receipt.status).toBe("failed");
    expect(result.promotable).toBe(false);
  });

  it("no satisfying oracle => oracle_insufficient, not promotable (consensus can never stand in)", async () => {
    const reality = createRealityHarness(); // zero oracles registered - the society's own view is NOT one
    const result = await verifySynthesis({ reality }, builtReceipt());
    expect(result.receipt.status).toBe("oracle_insufficient");
    expect(result.promotable).toBe(false);
  });

  it("default contract demands society/medium/(execution|model_judge|custom); caller contract wins", async () => {
    const contract = defaultSynthesisContract();
    expect(contract.subjectKind).toBe("society");
    expect(contract.requiredTrustTier).toBe("medium");
    expect([...contract.allowedOracleKinds].sort()).toEqual(["custom", "execution", "model_judge"]);

    // A weak-tier oracle does not satisfy the default medium bar - fail-closed insufficiency.
    const reality = createRealityHarness({
      oracles: [
        createCommandOracle({
          id: "weak-exec",
          trustTier: "weak",
          commandOf: () => ({ command: [process.execPath, "-e", "process.exit(0)"] })
        })
      ]
    });
    const insufficient = await verifySynthesis({ reality }, builtReceipt());
    expect(insufficient.receipt.status).toBe("oracle_insufficient");
    expect(insufficient.promotable).toBe(false);
  });

  it("refuses verification of a hand-built receipt that overrules without a minority entry", async () => {
    const receipt = builtReceipt();
    const stripped: SynthesisReceipt = { ...receipt, minorityReports: [] };
    const reality = createRealityHarness();
    await expectCodeAsync(() => verifySynthesis({ reality }, stripped), "MISSING_MINORITY_REPORT");
    await expectCodeAsync(
      () => verifySynthesis({ reality: undefined as never }, receipt),
      "MISSING_FIELD"
    );
    await expectCodeAsync(
      () => verifySynthesis({ reality }, { protocol: "bogus" } as never),
      "INVALID_ARGUMENT"
    );
  });
});

describe("veto-requests are never silently dropped", () => {
  it("an unresolved veto-request stays visible across restart, blocks synthesis, and only an attributed resolve clears it", () => {
    const filePath = scratchFile("veto.jsonl");
    const register = createDissentRegister({ societyId: SOCIETY, filePath });
    register.raise({
      id: "veto-1",
      raisedBy: BOB,
      targetClaim: "ship now",
      grounds: "data loss repro attached",
      severity: "veto-request",
      evidenceRefs: ["artifact-repro"]
    });

    // Restart: still open, still surfaced on the dedicated view.
    const reborn = createDissentRegister({ societyId: SOCIETY, filePath });
    expect(reborn.openVetoRequests().map((r) => r.id)).toEqual(["veto-1"]);

    // It blocks synthesis until disposed...
    expectCode(
      () =>
        buildSynthesisReceipt({
          societyId: SOCIETY,
          integrator: INTEGRATOR,
          synthesis: { text: "ship" },
          register: reborn
        }),
      "UNADDRESSED_DISSENT"
    );

    // ...and there is no path that loses it: resolving a ghost throws, resolving twice throws.
    expectCode(() => reborn.resolve("ghost", { how: "x", byIntegrator: INTEGRATOR }), "UNKNOWN_DISSENT");
    const resolved = reborn.resolve("veto-1", { how: "repro fixed and re-verified", byIntegrator: INTEGRATOR });
    expect(resolved.resolution?.byIntegrator.id).toBe("proc-integrator");
    expectCode(() => reborn.resolve("veto-1", { how: "again", byIntegrator: INTEGRATOR }), "DISSENT_ALREADY_RESOLVED");
    expect(reborn.openVetoRequests()).toEqual([]);
    // The resolved record is retained (attributed), not deleted.
    expect(reborn.get("veto-1")?.status).toBe("resolved");
  });
});
