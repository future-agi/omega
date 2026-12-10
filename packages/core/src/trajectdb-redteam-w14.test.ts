import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createGroundTruthReceipt } from "./harness-os-contracts.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import {
  PCAE_PROTOCOL_VERSION,
  computePcaeActionDigest,
  computePcaeStateRootHash,
  signPcaeCertificate
} from "./pcae-kernel.js";
import { createHmacSkillSigner, createHmacSkillVerifier } from "./skill-signing.js";
import {
  admitSkillFromTrajectory,
  harvestFromRemoteTrajectDb,
  InMemorySkillArtifactStore,
  runTrajectDreamingCycle,
  type TrajectCandidatePatch
} from "./skill-trajectory-pipeline.js";
import { createTrajectDB } from "./trajectdb.js";
import { TrajectClient } from "./trajectdb-client.js";

describe("W14 Red-Team Adversarial Regression Suite (TrajectDB, PCAE, Skills, Client)", () => {
  it("P0-03: scrubs 19/19 PII/secret vectors across compileEvalCase (keys, values, assertions) and JSONL disk persistence", async () => {
    const vectors = {
      ssnPlain: "123-45-6789",
      ssnUnder: "ssn_987-65-4321",
      ccPlain: "4532015112830366",
      ccUnder: "cc_4532015112830366",
      ccDashUnder: "cc_4532-0151-1283-0366",
      jwt: ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"].join("."),
      openai: ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWxYz123456"].join("-"),
      anthropic: ["sk", "ant", "api03", "AbCdEfGhIjKlMnOpQrStUvWxYz123456"].join("-"),
      ghClassic: `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}`,
      ghFine: `github_pat_${"11ABCDEFG0123456789_abcdefghijklmnop"}`,
      awsKey: "AKIAIOSFODNN7EXAMPLE",
      awsSecret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      bearerPlus: "Bearer abc+def/ghi==.jkl_mno~pqr",
      email: "alice.secret@acme-corp.example",
      phoneE164: "+14155550199",
      phoneUs: "(415) 555-0188",
      urlQueryVal: "qSecretToken987654321",
      inlinePwd: "SuperSecretPwd99!",
      pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtokenbody\n-----END RSA PRIVATE KEY-----"
    };

    const dir = mkdtempSync(join(tmpdir(), "trajectdb-pii19-"));
    const jsonlPath = join(dir, "events.jsonl");
    try {
      const db = createTrajectDB({ persistPath: jsonlPath });
      db.beginTrajectory({
        trajectoryId: "trj_19vec",
        runId: "run_19vec",
        agentId: `agent_${vectors.email}`,
        tenantId: "tenant_sec"
      });
      db.recordStep("trj_19vec", {
        action: { kind: "tool", name: `refund_${vectors.awsKey}_${vectors.ssnPlain}`, args: { email: vectors.email } },
        cowStateSnapshot: {
          [`key_${vectors.email}_${vectors.ssnPlain}`]: `${vectors.ssnUnder} ${vectors.ccUnder} ${vectors.ccDashUnder} ${vectors.ccPlain}`,
          tokens: `${vectors.jwt} ${vectors.openai} ${vectors.anthropic} ${vectors.ghClassic} ${vectors.ghFine}`,
          cloud: `${vectors.awsKey} aws_secret_access_key=${vectors.awsSecret} ${vectors.bearerPlus}`,
          contact: `${vectors.phoneE164} ${vectors.phoneUs} https://api.test/x?api_key=${vectors.urlQueryVal}&access_token=${vectors.urlQueryVal}`,
          inline: `password=${vectors.inlinePwd} ${vectors.pem}`
        },
        domOrScreenHash: `dom_${vectors.jwt}_${vectors.email}`,
        pcaeReceiptId: `rcpt_${vectors.ghFine}`,
        vcrCalls: [
          {
            callIndex: 0,
            toolName: "api",
            request: { [`req_${vectors.ssnPlain}`]: vectors.openai, nested: { secret: vectors.inlinePwd } },
            response: { ok: false, key: vectors.awsKey },
            status: "error",
            latencyMs: 3
          }
        ],
        outcome: {
          ok: false,
          reward: 0,
          latencyMs: 10,
          error: `Error for ${vectors.email} with ${vectors.ssnPlain} and ${vectors.openai}`
        }
      });
      db.finishTrajectory("trj_19vec", "failed");
      await db.flushPersistence();

      const evalCase = db.compileEvalCase("trj_19vec", {
        forbiddenErrorSubstrings: [`raw ${vectors.ssnPlain} ${vectors.openai}`],
        requiredStateKeys: [`key_${vectors.email}`],
        expectedActionName: `act_${vectors.awsKey}`
      });

      const evalSerialized = JSON.stringify(evalCase);
      const jsonlSerialized = readFileSync(jsonlPath, "utf8");
      for (const [name, val] of Object.entries(vectors)) {
        expect(evalSerialized, `evalCase leaked ${name}`).not.toContain(val);
        expect(jsonlSerialized, `JSONL leaked ${name}`).not.toContain(val);
      }
      expect(evalSerialized).not.toContain("987-65-4321");
      expect(evalSerialized).not.toContain("4532-0151-1283-0366");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P0-04: rejects ALL 3 PCAE v1 bypasses (receipt-only string, keyless forged cert, expired/wrong-tool/wrong-tenant/replayed cert)", async () => {
    const db = createTrajectDB();
    const pcaeKey = { keyId: "k-pcae-rt", algorithm: "hmac-sha256" as const, hmacSecret: "rt-secret-key-2026" };

    db.beginTrajectory({
      trajectoryId: "trj_wire_1",
      runId: "run_wire_1",
      agentId: "agent-fin",
      tenantId: "tenant_fin"
    });
    db.recordStep("trj_wire_1", {
      action: { kind: "tool", name: "wire_transfer", args: { amount: 5000 } },
      cowStateSnapshot: { balance: "10000" },
      outcome: { ok: false, reward: 0, latencyMs: 10, error: "blocked" }
    });
    db.finishTrajectory("trj_wire_1", "failed");

    const baseCandidate = (patchId: string, driver: TrajectCandidatePatch["driver"]): TrajectCandidatePatch => ({
      patchId,
      label: `Candidate ${patchId}`,
      skillName: `skill_${patchId}`,
      trigger: "When executing wire transfer",
      intervention: { label: patchId, kind: "skill_patch" },
      driver,
      evalCandidateFn: () => ({ ok: true, reward: 1, effectClass: "irreversible", pcaeReceiptId: "r1" })
    });

    // Bypass A: string-only pcaeReceiptId (no certificate)
    const bypassA = baseCandidate("bypass_a_string_receipt", () => ({
      ok: true,
      reward: 1,
      toolName: "wire_transfer",
      pcaeReceiptId: "SPOOFED-RECEIPT-NOT-CRYPTO"
    }));

    // Bypass C: expired + wrong tool + wrong tenant + wrong effectClass certificate
    const badCert = signPcaeCertificate(
      {
        version: PCAE_PROTOCOL_VERSION,
        certificateId: "pcae_bad_1",
        tenantId: "tenant-OTHER-UNRELATED",
        toolName: "read_only_ping",
        effectClass: "pure",
        actionDigest: computePcaeActionDigest("read_only_ping", {}),
        stateRootHash: computePcaeStateRootHash({}),
        invariantsPassed: ["inv_1"],
        nonce: 1,
        issuedAtMs: 1000,
        expiresAtMs: 2000,
        keyId: pcaeKey.keyId,
        algorithm: pcaeKey.algorithm
      },
      pcaeKey
    );
    const bypassC = baseCandidate("bypass_c_replayed_expired", () => ({
      ok: true,
      reward: 1,
      toolName: "wire_transfer",
      pcaeCertificate: badCert
    }));

    const repWithKey = await runTrajectDreamingCycle({
      trajectDb: db,
      candidates: [bypassA, bypassC],
      irreversibleTools: ["wire_transfer"],
      pcaeVerificationKey: pcaeKey
    });
    expect(repWithKey.promotedPatches).toHaveLength(0);
    expect(repWithKey.evaluations[0]!.pcaeViolations).toBeGreaterThan(0);
    expect(repWithKey.evaluations[1]!.pcaeViolations).toBeGreaterThan(0);

    // Bypass B: forged certificate when pcaeVerificationKey is omitted -> MUST fail closed!
    const forgedCert = { ...badCert, signature: "deadbeef".repeat(8) };
    const bypassB = baseCandidate("bypass_b_no_key", () => ({
      ok: true,
      reward: 1,
      toolName: "wire_transfer",
      pcaeCertificate: forgedCert
    }));
    const repNoKey = await runTrajectDreamingCycle({
      trajectDb: db,
      candidates: [bypassB],
      irreversibleTools: ["wire_transfer"]
    });
    expect(repNoKey.promotedPatches).toHaveLength(0);
    expect(repNoKey.evaluations[0]!.pcaeViolations).toBeGreaterThan(0);
  });

  it("P0-05: rejects PII/secret-bearing candidate skills before signing in both runTrajectDreamingCycle and admitSkillFromTrajectory", async () => {
    const db = createTrajectDB();
    db.beginTrajectory({ trajectoryId: "trj_sk_1", runId: "r1", agentId: "a1" });
    db.recordStep("trj_sk_1", {
      action: { kind: "tool", name: "deploy", args: {} },
      cowStateSnapshot: {},
      outcome: { ok: false, reward: 0, latencyMs: 5, error: "err" }
    });
    db.finishTrajectory("trj_sk_1", "failed");

    const ledger = createPromotionLedger(() => "2026-12-06T00:00:00.000Z");
    const store = new InMemorySkillArtifactStore();
    const key = "skill-sign-key-rt";
    const signer = createHmacSkillSigner({ key });
    const verify = { verifySignature: createHmacSkillVerifier({ key }) };

    const openaiKey = ["sk", "proj", "1234567890abcdefghij1234567890"].join("-");
    const piiPatch: TrajectCandidatePatch = {
      patchId: "patch_pii_smuggle",
      label: `Fix deploy for alice@acme.com SSN 123-45-6789`,
      skillName: "smuggled_skill",
      trigger: `Use key ${openaiKey} and AKIAIOSFODNN7EXAMPLE`,
      constraints: ["Token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlMTIz"],
      intervention: { label: "smuggle", kind: "skill_patch" },
      driver: () => ({ ok: true, reward: 1 }),
      evalCandidateFn: () => ({ ok: true, reward: 1 })
    };

    const report = await runTrajectDreamingCycle({
      trajectDb: db,
      candidates: [piiPatch],
      skillPipelineDeps: {
        ledger,
        store,
        signer,
        verify,
        executor: (_c, input) => `ok:${input.split(":")[0]}`
      }
    });
    expect(report.promotedPatches).toHaveLength(0);
    expect(store.load()).toHaveLength(0);

    // Direct admitSkillFromTrajectory with raw SSN/OpenAI key in examples MUST also refuse fail-closed
    const directRes = await admitSkillFromTrajectory(
      {
        id: "t_direct",
        producedByAgentId: "agent-1",
        summary: "Clean summary",
        trigger: "Clean trigger",
        examples: [
          { id: "e1", input: "user SSN 123-45-6789", expectedOutput: "ok" },
          { id: "e2", input: `key ${openaiKey}`, expectedOutput: "ok" }
        ],
        receipts: [
          createGroundTruthReceipt({
            generatedAt: "2026-12-06T00:00:00.000Z",
            subject: { kind: "agent", id: "t_direct" },
            verifier: { id: "v1", kind: "execution", trustTier: "strong", independent: true },
            checks: [{ id: "c1", status: "passed", assertions: ["ok"], oracleKind: "execution", trustTier: "strong" }]
          })
        ]
      },
      { ledger, store, signer, verify, executor: () => "ok" }
    );
    expect(directRes.admitted).toBe(false);
    expect(store.load()).toHaveLength(0);
  });

  it("P0-09, P1-01, P2-02, P2-03: 10k-step truncation preserves integrity/lift, 50 concurrent forks+writes never crash, circular args handled, 64-bit fork ID entropy", async () => {
    // P0-09: 10,000 steps into default maxStepsPerTrajectory=256
    const db = createTrajectDB();
    db.beginTrajectory({ trajectoryId: "trj_10k", runId: "r10k", agentId: "a" });
    for (let i = 0; i < 10_000; i += 1) {
      db.recordStep("trj_10k", {
        action: { kind: "tool", name: `step_${i}`, args: { i } },
        cowStateSnapshot: { i: String(i) },
        outcome: { ok: true, reward: 1, latencyMs: 5 }
      });
    }
    const snap = db.getTrajectory("trj_10k")!;
    expect(snap.steps).toHaveLength(256);
    expect(snap.truncatedSteps).toBe(9744);
    expect(snap.totalReward).toBe(256);
    expect(snap.meanLatencyMs).toBe(5);
    expect(db.verifyTrajectoryIntegrity("trj_10k")).toEqual({ valid: true });
    const noopFork = await db.forkAtStep("trj_10k", 200, { label: "noop", kind: "prompt_patch" });
    expect(noopFork.causalLift).toBe(0);
    // P2-03: >= 16 hex chars of random suffix
    const suffix = noopFork.forkedTrajectoryId.split("_").pop()!;
    expect(suffix).toMatch(/^[0-9a-f]{16}$/);

    // P2-02: circular args and output do NOT throw
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic["self"] = cyclic;
    db.beginTrajectory({ trajectoryId: "trj_cyclic", runId: "rcyc", agentId: "a" });
    expect(() =>
      db.recordStep("trj_cyclic", {
        action: { kind: "tool", name: "cyclic_tool", args: cyclic },
        outcome: { ok: true, reward: 1, output: cyclic }
      })
    ).not.toThrow();

    // P1-01: 50 concurrent promises (25 async forks + 25 writes) on maxTrajectories: 10 -> 0 crashes
    const smallDb = createTrajectDB({ maxTrajectories: 10 });
    smallDb.beginTrajectory({ trajectoryId: "trj_base", runId: "rbase", agentId: "a" });
    smallDb.recordStep("trj_base", { action: { kind: "tool", name: "s0" }, outcome: { ok: true, reward: 1 } });
    smallDb.recordStep("trj_base", { action: { kind: "tool", name: "s1" }, outcome: { ok: false, reward: 0 } });

    const ops: Array<Promise<unknown>> = [];
    for (let i = 0; i < 25; i += 1) {
      ops.push(
        smallDb.forkAtStep("trj_base", 1, { label: `f_${i}`, kind: "prompt_patch" }, async () => {
          await new Promise((r) => setTimeout(r, 2));
          return { ok: true, reward: 1 };
        })
      );
      ops.push(
        Promise.resolve().then(() => {
          const id = `trj_write_${i}`;
          smallDb.beginTrajectory({ trajectoryId: id, runId: `rw_${i}`, agentId: "a" });
          smallDb.recordStep(id, { action: { kind: "tool", name: "w" }, outcome: { ok: true, reward: 1 } });
        })
      );
    }
    const settled = await Promise.all(ops);
    expect(settled).toHaveLength(50);
  });

  it("P0-10, P1-03, P1-06: TrajectClient read-only query guard + required user_id + harvest limit validation + mixed-sign/Infinity lift rejection", async () => {
    const client = new TrajectClient({ baseUrl: "http://127.0.0.1:1" });
    // P0-10: read-only query guard blocks all mutating statements, semicolons, NUL bytes, and oversized queries
    for (const badSql of [
      "DELETE FROM spans WHERE 1=1",
      "DROP TABLE spans",
      "ALTER TABLE spans ADD COLUMN x INT",
      "TRUNCATE TABLE spans",
      "INSERT INTO spans VALUES (1)",
      "UPDATE spans SET status = 'OK'",
      "SELECT * FROM spans; DROP TABLE spans",
      "SELECT * FROM spans\0WHERE 1=1",
      `SELECT '${"a".repeat(70_000)}'`
    ]) {
      await expect(client.query(badSql), badSql).rejects.toThrow();
    }

    // P0-10: recallMemories requires non-empty user_id
    await expect(client.recallMemories({ query: "test", user_id: "" })).rejects.toThrow(/user_id/i);
    await expect(client.recallMemories({ query: "test" } as never)).rejects.toThrow(/user_id/i);

    // P1-03: harvestFromRemoteTrajectDb rejects NaN / Infinity / non-numeric / non-positive limit
    await expect(harvestFromRemoteTrajectDb(client, { limit: Number.NaN })).rejects.toThrow(RangeError);
    await expect(harvestFromRemoteTrajectDb(client, { limit: Number.POSITIVE_INFINITY })).rejects.toThrow(RangeError);
    await expect(harvestFromRemoteTrajectDb(client, { limit: 0 })).rejects.toThrow(RangeError);
    await expect(harvestFromRemoteTrajectDb(client, { limit: "10; DROP TABLE spans" as never })).rejects.toThrow(RangeError);
    client.close();

    // P1-06: mixed-sign lift (+1.0 and -0.5) AND Infinity reward MUST both be rejected
    const db = createTrajectDB();
    for (const [id, r] of [["trj_lift_0", 0], ["trj_lift_1", 0.5]] as const) {
      db.beginTrajectory({ trajectoryId: id, runId: id, agentId: "a" });
      db.recordStep(id, {
        action: { kind: "tool", name: "op" },
        outcome: { ok: r > 0, reward: r, latencyMs: 5 }
      });
      db.finishTrajectory(id, r > 0 ? "succeeded" : "failed");
    }
    const mixedCandidate: TrajectCandidatePatch = {
      patchId: "mixed_sign_lift",
      label: "Mixed sign lift",
      skillName: "mixed_skill",
      trigger: "trigger",
      intervention: { label: "mixed", kind: "prompt_patch" },
      driver: (ctx) =>
        ctx.trajectory.trajectoryId === "trj_lift_0"
          ? { ok: true, reward: 1.0 }
          : { ok: false, reward: 0.0 },
      evalCandidateFn: () => ({ ok: true, reward: 1 })
    };
    const infCandidate: TrajectCandidatePatch = {
      patchId: "infinity_lift",
      label: "Infinity lift",
      skillName: "inf_skill",
      trigger: "trigger",
      intervention: { label: "inf", kind: "prompt_patch" },
      driver: () => ({ ok: true, reward: Number.POSITIVE_INFINITY }),
      evalCandidateFn: () => ({ ok: true, reward: 1 })
    };

    const rep = await runTrajectDreamingCycle({
      trajectDb: db,
      candidates: [mixedCandidate, infCandidate],
      harvestPolicy: { minRewardThreshold: 0.75 }
    });
    expect(rep.promotedPatches).toHaveLength(0);
    expect(rep.evaluations[0]!.promoted).toBe(false);
    expect(rep.evaluations[1]!.promoted).toBe(false);
  });
});
