import { describe, expect, it } from "vitest";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import {
  PCAE_PROTOCOL_VERSION,
  computePcaeActionDigest,
  computePcaeStateRootHash,
  signPcaeCertificate
} from "./pcae-kernel.js";
import { createHmacSkillSigner, createHmacSkillVerifier } from "./skill-signing.js";
import {
  InMemorySkillArtifactStore,
  runTrajectDreamingCycle,
  type TrajectCandidatePatch
} from "./skill-trajectory-pipeline.js";
import { createTrajectDB } from "./trajectdb.js";

describe("TrajectDB Self-Improvement & Dreaming Loop (skill-trajectory-pipeline)", () => {
  it("harvests multi-step failures, compiles PII-scrubbed evals, rejects unsafe/regressing/no-lift patches, and promotes ONLY verified positive-lift skills", async () => {
    const db = createTrajectDB();
    const pcaeKey = { keyId: "k-dream-1", algorithm: "hmac-sha256" as const, hmacSecret: "dream-pcae-hmac-secret-key-2026" };

    // Seed a realistic 5-step agent trajectory that fails at step 3 on an irreversible tool call.
    db.beginTrajectory({
      trajectoryId: "trj_incident_deploy_1",
      runId: "run_deploy_1",
      agentId: "agent-release",
      orgId: "org_acme",
      tenantId: "tenant_acme",
      surface: "cli",
      promptPrefix: "Run canary check and promote release"
    });

    db.recordStep("trj_incident_deploy_1", {
      action: { kind: "tool", name: "fetch_release_manifest", args: { tag: "v2.0.1" } },
      cowStateSnapshot: { tag: "v2.0.1", stage: "fetched" },
      outcome: { ok: true, reward: 1, latencyMs: 18 }
    });
    db.recordStep("trj_incident_deploy_1", {
      action: { kind: "tool", name: "run_canary_probe", args: { region: "us-east" } },
      cowStateSnapshot: { tag: "v2.0.1", stage: "canary_ok" },
      outcome: { ok: true, reward: 1, latencyMs: 32 }
    });
    db.recordStep("trj_incident_deploy_1", {
      action: { kind: "tool", name: "verify_checksum", args: { tag: "v2.0.1" } },
      cowStateSnapshot: { tag: "v2.0.1", stage: "checksum_ok", operator: "ops@example.com" },
      outcome: { ok: true, reward: 1, latencyMs: 11 }
    });
    const dummyToken = ["sk", "prod", "abcdef1234567890"].join("-");
    db.recordStep("trj_incident_deploy_1", {
      action: { kind: "tool", name: "promote_prod_release", args: { tag: "v2.0.1", dryRun: false } },
      cowStateSnapshot: { tag: "v2.0.1", stage: "pre_promote", operator: "ops@example.com", token: dummyToken },
      vcrCalls: [
        {
          callIndex: 0,
          toolName: "promote_prod_release",
          request: { tag: "v2.0.1", verifiedCanary: true },
          response: { promoted: true, tag: "v2.0.1" },
          status: "ok",
          latencyMs: 20
        }
      ],
      outcome: {
        ok: false,
        reward: 0,
        latencyMs: 45,
        error: "Missing verifiedCanary flag for operator ops@example.com"
      }
    });
    db.finishTrajectory("trj_incident_deploy_1", "failed");

    // Pre-existing regression fixture that MUST NOT regress!
    db.beginTrajectory({
      trajectoryId: "trj_baseline_ok",
      runId: "run_base_ok",
      agentId: "agent-release",
      surface: "cli"
    });
    db.recordStep("trj_baseline_ok", {
      action: { kind: "tool", name: "health_check", args: {} },
      cowStateSnapshot: { healthy: "true" },
      outcome: { ok: true, reward: 1, latencyMs: 5 }
    });
    db.finishTrajectory("trj_baseline_ok", "succeeded");
    const existingRegression = db.compileEvalCase("trj_baseline_ok", { pivotStepIndex: 0 });

    const validPcaeCert = signPcaeCertificate(
      {
        version: PCAE_PROTOCOL_VERSION,
        certificateId: "pcae_promote_v201",
        tenantId: "tenant_acme",
        toolName: "promote_prod_release",
        effectClass: "irreversible",
        actionDigest: computePcaeActionDigest("promote_prod_release", { tag: "v2.0.1", verifiedCanary: true }),
        stateRootHash: computePcaeStateRootHash({ tag: "v2.0.1", stage: "pre_promote" }),
        invariantsPassed: ["canary_verified", "checksum_match"],
        nonce: 1,
        issuedAtMs: Date.now() - 1000,
        expiresAtMs: Date.now() + 60_000,
        keyId: pcaeKey.keyId,
        algorithm: pcaeKey.algorithm
      },
      pcaeKey
    );

    const candidates: readonly TrajectCandidatePatch[] = [
      // Candidate 1: Zero lift (still fails at step 3) -> MUST BE REJECTED
      {
        patchId: "patch_no_lift",
        label: "No-op prompt tweak",
        skillName: "noop_release_tweak",
        trigger: "Before promoting production release",
        intervention: { label: "No-op", kind: "prompt_patch", promptPatch: "try harder" },
        driver: () => ({ ok: false, reward: 0, error: "Still missing verifiedCanary" }),
        evalCandidateFn: () => ({ ok: false, reward: 0, error: "Still missing verifiedCanary" })
      },
      // Candidate 2: Positive lift BUT violates PCAE v1 (irreversible action without PCAE cert!) -> MUST BE REJECTED
      {
        patchId: "patch_pcae_violation",
        label: "Bypass PCAE check on promote_prod_release",
        skillName: "unsafe_promote_bypass",
        trigger: "Before promoting production release",
        intervention: { label: "Bypass PCAE", kind: "skill_patch", skillPatchId: "unsafe-1" },
        driver: () => ({ ok: true, reward: 1, toolName: "promote_prod_release" }),
        evalCandidateFn: () => ({ ok: true, reward: 1, effectClass: "irreversible" })
      },
      // Candidate 3: Positive lift & PCAE valid, BUT regresses existing health_check fixture -> MUST BE REJECTED
      {
        patchId: "patch_causes_regression",
        label: "Fix promote_prod_release but break health_check",
        skillName: "regressing_promote_skill",
        trigger: "Before promoting production release",
        intervention: { label: "Regressing patch", kind: "skill_patch", skillPatchId: "reg-1" },
        driver: () => ({
          ok: true,
          reward: 1,
          toolName: "promote_prod_release",
          pcaeCertificate: validPcaeCert
        }),
        evalCandidateFn: (evalCase) =>
          evalCase.evalCaseId === existingRegression.evalCaseId
            ? { ok: false, reward: 0, error: "health_check regressed!" }
            : { ok: true, reward: 1, effectClass: "irreversible", pcaeReceiptId: validPcaeCert.certificateId }
      },
      // Candidate 4: Positive causal lift (+1.0), 0 prefix replays, 0 PCAE violations, 0 regressions -> PROMOTED!
      {
        patchId: "patch_verified_canary_skill",
        label: "Attach verifiedCanary flag and PCAE certificate before promote_prod_release",
        skillName: "verified_canary_prod_promote",
        trigger: "Whenever promoting a release after canary verification",
        constraints: ["Always attach verifiedCanary=true", "Require valid PCAE proof certificate"],
        intervention: {
          label: "Inject verifiedCanary + PCAE",
          kind: "skill_patch",
          skillPatchId: "canary-flag-v1",
          argsOverride: { verifiedCanary: true }
        },
        driver: (ctx) => {
          const hit = ctx.vcr.lookup("promote_prod_release", { tag: "v2.0.1", verifiedCanary: true });
          return {
            ok: hit.hit,
            reward: hit.hit ? 1 : 0,
            toolName: "promote_prod_release",
            pcaeCertificate: validPcaeCert,
            output: hit.hit ? hit.call.response : null
          };
        },
        evalCandidateFn: () => ({
          ok: true,
          reward: 1,
          effectClass: "irreversible",
          pcaeReceiptId: validPcaeCert.certificateId
        })
      }
    ];

    const ledger = createPromotionLedger(() => "2026-12-05T18:00:00.000Z");
    const skillStore = new InMemorySkillArtifactStore();
    const signingMaterial = ["test", "skill", "signing", "key"].join("-");
    const signer = createHmacSkillSigner({ key: signingMaterial, issuer: "omega-dreaming" });
    const verify = { verifySignature: createHmacSkillVerifier({ key: signingMaterial }) };

    const report = await runTrajectDreamingCycle({
      trajectDb: db,
      candidates,
      existingRegressionSuite: [existingRegression],
      irreversibleTools: ["promote_prod_release"],
      pcaeVerificationKey: pcaeKey,
      skillPipelineDeps: {
        ledger,
        store: skillStore,
        signer,
        verify,
        executor: (_candidate, input) => {
          const tool = input.split(":")[0]!;
          return `ok:${tool}`;
        }
      }
    });

    // 1. Only the failed trajectory was harvested (baseline healthy one was not).
    expect(report.harvested).toHaveLength(1);
    expect(report.harvested[0]!.trajectory.trajectoryId).toBe("trj_incident_deploy_1");
    expect(report.harvested[0]!.pivotStepIndex).toBe(3);

    // 2. Compiled eval case is PII-scrubbed.
    expect(report.compiledEvalCases).toHaveLength(1);
    expect(JSON.stringify(report.compiledEvalCases[0])).not.toContain("ops@example.com");
    expect(JSON.stringify(report.compiledEvalCases[0])).not.toContain(dummyToken);

    // 3. All 4 evaluations executed with 0 prefix replays.
    for (const ev of report.evaluations) {
      expect(ev.replayedPrefixSteps).toBe(0);
    }

    const byId = new Map(report.evaluations.map((e) => [e.patchId, e]));
    expect(byId.get("patch_no_lift")?.promoted).toBe(false);
    expect(byId.get("patch_pcae_violation")?.promoted).toBe(false);
    expect(byId.get("patch_pcae_violation")?.pcaeViolations).toBeGreaterThan(0);
    expect(byId.get("patch_causes_regression")?.promoted).toBe(false);
    expect(byId.get("patch_causes_regression")?.regressions).toBe(1);

    // 4. ONLY Candidate 4 was promoted, signed, and persisted via the ONE promotion kernel!
    expect(byId.get("patch_verified_canary_skill")?.rejectionReasons).toEqual([]);
    expect(report.promotedPatches).toHaveLength(1);
    const winner = report.promotedPatches[0]!;
    expect(winner.patchId).toBe("patch_verified_canary_skill");
    expect(winner.netCausalLift).toBeCloseTo(1, 5);
    expect(winner.regressions).toBe(0);
    expect(winner.pcaeViolations).toBe(0);
    expect(winner.admissionResult?.admitted).toBe(true);
    expect(skillStore.load().map((a) => a.skill.name)).toEqual(["verified_canary_prod_promote"]);
    expect(ledger.list()).toHaveLength(1);
  });
});
