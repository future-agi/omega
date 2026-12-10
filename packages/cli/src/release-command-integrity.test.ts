// Known issue #80, "Evidence files are trusted as given": `omega release create` checks the sha256 digest of
// every evidence file it reads and refuses one edited after it was written. For the flags whose producers record a
// digest, a file with no digest (stripped, null, or never written) is refused too unless --allow-unverified-evidence
// is passed; for every other flag it is read. Either way the record lists it. Case and issue counts come from the
// results a file lists, and the --json output records a digest.
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "@omega/core";
import { releaseCommand, type ReleaseCommandIo } from "./release-command.js";
import * as releaseModule from "./release-command.js";
import { RELEASE_SUBCOMMAND_FLAGS } from "./release-flag-table.js";

function digest(value: Record<string, unknown>): string {
  const plain = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  delete plain.integrity;
  return createHash("sha256").update(canonicalJson(plain)).digest("hex");
}

function stamped(value: Record<string, unknown>): Record<string, unknown> {
  return { ...value, integrity: { algorithm: "sha256", digest: digest(value) } };
}

async function* emptyStdin(): AsyncIterable<Buffer | string> {
  // No stdin content is needed.
}

async function create(args: string[], fetch?: typeof globalThis.fetch): Promise<{ code: number; out: string }> {
  const chunks: string[] = [];
  const io: ReleaseCommandIo = {
    stdout: { write(chunk: string): void { chunks.push(chunk); } },
    stdin: emptyStdin(),
    ...(fetch !== undefined ? { fetch } : {})
  };
  const code = await releaseCommand(["create", ...args], io);
  return { code, out: chunks.join("") };
}

async function inTmp(body: (dir: string, baseArgs: string[]) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-release-integrity-"));
  try {
    const specPath = path.join(dir, "omega.agent.json");
    await writeFile(specPath, `${JSON.stringify({
      id: "agent_release_integrity",
      name: "Release Integrity Agent",
      instructions: "Ship only verified evidence.",
      model: "echo",
      sandbox: { mode: "none" }
    }, null, 2)}\n`, "utf8");
    await body(dir, ["--spec", specPath, "--store", path.join(dir, "releases.json"), "--policy", "development"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const EVAL = {
  provider: "echo",
  id: "support-smoke",
  name: "Support smoke",
  passed: true,
  score: 1,
  passedCases: 2,
  failedCases: 0,
  cases: [
    { id: "greeting", passed: true, score: 1 },
    { id: "refund", passed: true, score: 1 }
  ]
};

const ALLOW = "--allow-unverified-evidence";

function integrityOf(json: { evidenceIntegrity?: unknown }): unknown {
  return json.evidenceIntegrity;
}

describe("omega release create verifies evidence files (known issue #80)", () => {
  it("reads an eval result whose digest matches and reports it verified", async () => {
    await inTmp(async (dir, base) => {
      const evalPath = path.join(dir, "eval.json");
      await writeFile(evalPath, `${JSON.stringify(stamped(EVAL), null, 2)}\n`, "utf8");
      const result = await create([...base, "--eval-result", evalPath, "--json"]);
      expect(result.code).toBe(0);
      const json = JSON.parse(result.out);
      const expected = { allowUnverified: false, files: [{ flag: "--eval-result", path: evalPath, state: "verified" }], unverified: [] };
      expect(integrityOf(json)).toEqual(expected);
      expect(json.release.metadata).toMatchObject({ evidenceIntegrity: expected });
    });
  });

  it("refuses an eval result edited after it was written", async () => {
    await inTmp(async (dir, base) => {
      const evalPath = path.join(dir, "eval.json");
      const edited = stamped({ ...EVAL, passed: false, score: 0.5, passedCases: 1, failedCases: 1 });
      await writeFile(evalPath, `${JSON.stringify({ ...edited, passed: true, score: 1, passedCases: 2, failedCases: 0 }, null, 2)}\n`, "utf8");
      await expect(create([...base, "--eval-result", evalPath, "--json"])).rejects.toThrow(/integrity/i);
    });
  });

  it("refuses an edited eval result even with --allow-unverified-evidence", async () => {
    await inTmp(async (dir, base) => {
      const evalPath = path.join(dir, "eval.json");
      const edited = stamped({ ...EVAL, passed: false, score: 0.5 });
      await writeFile(evalPath, `${JSON.stringify({ ...edited, passed: true, score: 1 }, null, 2)}\n`, "utf8");
      await expect(create([...base, "--eval-result", evalPath, ALLOW, "--json"])).rejects.toThrow(/integrity/i);
    });
  });

  it("refuses an eval result whose digest was stripped, naming the flag, the file and the opt-out", async () => {
    await inTmp(async (dir, base) => {
      const evalPath = path.join(dir, "eval.json");
      const stripped: Record<string, unknown> = { ...stamped(EVAL), passed: true };
      delete stripped.integrity;
      await writeFile(evalPath, `${JSON.stringify(stripped, null, 2)}\n`, "utf8");
      const refusal = create([...base, "--eval-result", evalPath, "--json"]);
      await expect(refusal).rejects.toThrow(/unverified/i);
      await expect(refusal).rejects.toThrow(evalPath);
      await expect(refusal).rejects.toThrow(/--eval-result/);
      await expect(refusal).rejects.toThrow(/--allow-unverified-evidence/);
    });
  });

  it("refuses an eval result whose integrity field is null", async () => {
    await inTmp(async (dir, base) => {
      const evalPath = path.join(dir, "eval.json");
      await writeFile(evalPath, `${JSON.stringify({ ...EVAL, integrity: null }, null, 2)}\n`, "utf8");
      await expect(create([...base, "--eval-result", evalPath, "--json"])).rejects.toThrow(/unverified/i);
    });
  });

  it("refuses an unverified framework check result read inside the record's own fields", async () => {
    await inTmp(async (dir, base) => {
      const checkPath = path.join(dir, "framework.check.json");
      await writeFile(checkPath, `${JSON.stringify({ action: "framework.check", result: { passed: true, files: 3, errors: 0, warnings: 0, issues: [] } }, null, 2)}\n`, "utf8");
      await expect(create([...base, "--framework-check-result", checkPath, "--json"])).rejects.toThrow(/--framework-check-result/);
    });
  });

  it("reads an unverified eval result with --allow-unverified-evidence and records it on the release", async () => {
    await inTmp(async (dir, base) => {
      const evalPath = path.join(dir, "eval.json");
      await writeFile(evalPath, `${JSON.stringify(EVAL, null, 2)}\n`, "utf8");
      const result = await create([...base, "--eval-result", evalPath, ALLOW, "--json"]);
      expect(result.code).toBe(0);
      const json = JSON.parse(result.out);
      const expected = {
        allowUnverified: true,
        files: [{ flag: "--eval-result", path: evalPath, state: "unverified" }],
        unverified: [{ flag: "--eval-result", path: evalPath }]
      };
      expect(integrityOf(json)).toEqual(expected);
      expect(json.release.metadata).toMatchObject({ evidenceIntegrity: expected });

      const text = await create([...base, "--eval-result", evalPath, ALLOW]);
      expect(text.out).toMatch(/unverified evidence: .*eval\.json \(--eval-result\)/i);
    });
  });

  it("records a file read late in the record's fields on the record's metadata", async () => {
    await inTmp(async (dir, base) => {
      const checkPath = path.join(dir, "framework.check.json");
      await writeFile(checkPath, `${JSON.stringify(stamped({ action: "framework.check", result: { passed: true, files: 3, errors: 0, warnings: 0, issues: [] } }), null, 2)}\n`, "utf8");
      const json = JSON.parse((await create([...base, "--framework-check-result", checkPath, "--json"])).out);
      expect(json.release.metadata.evidenceIntegrity.files).toEqual([{ flag: "--framework-check-result", path: checkPath, state: "verified" }]);
    });
  });

  it("records the same file under each flag it was passed to", async () => {
    await inTmp(async (dir, base) => {
      const evalPath = path.join(dir, "eval.json");
      await writeFile(evalPath, `${JSON.stringify(stamped(EVAL), null, 2)}\n`, "utf8");
      const json = JSON.parse((await create([...base, "--eval-result", evalPath, "--simulation-result", evalPath, "--json"])).out);
      expect(json.evidenceIntegrity.files).toEqual([
        { flag: "--eval-result", path: evalPath, state: "verified" },
        { flag: "--simulation-result", path: evalPath, state: "verified" }
      ]);
    });
  });

  it("names the evidence flag when the same path is also another flag's value", async () => {
    await inTmp(async (dir, base) => {
      const evalPath = path.join(dir, "eval.json");
      await writeFile(evalPath, `${JSON.stringify(EVAL, null, 2)}\n`, "utf8");
      const refusal = create([...base, "--label", evalPath, "--eval-result", evalPath, "--json"]);
      await expect(refusal).rejects.toThrow(/\(--eval-result\)/);
      const json = JSON.parse((await create([...base, "--label", evalPath, "--eval-result", evalPath, ALLOW, "--json"])).out);
      expect(json.evidenceIntegrity.files).toEqual([{ flag: "--eval-result", path: evalPath, state: "unverified" }]);
    });
  });

  it("refuses unverified evidence before sending anything to a release server", async () => {
    await inTmp(async (dir, base) => {
      const evalPath = path.join(dir, "eval.json");
      await writeFile(evalPath, `${JSON.stringify(EVAL, null, 2)}\n`, "utf8");
      let sent = 0;
      const fetch = (async () => {
        sent += 1;
        return new Response(JSON.stringify({ release: { status: "ready" } }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof globalThis.fetch;
      await expect(create([...base, "--release-server", "http://127.0.0.1:9", "--eval-result", evalPath, "--json"], fetch)).rejects.toThrow(/unverified/i);
      expect(sent).toBe(0);
    });
  });

  it("recomputes eval case counts from the listed cases, not the summary counts", async () => {
    await inTmp(async (dir, base) => {
      const evalPath = path.join(dir, "eval.json");
      await writeFile(evalPath, `${JSON.stringify(stamped({
        ...EVAL,
        cases: [{ id: "greeting", passed: true, score: 1 }, { id: "refund", passed: false, score: 0 }]
      }), null, 2)}\n`, "utf8");
      const json = JSON.parse((await create([...base, "--eval-result", evalPath, "--json"])).out);
      expect(json.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "eval_suite", passed: false, summary: "support-smoke: 1/2 cases passed" })
      ]));
    });
  });

  it("recomputes framework check errors from the listed issues, not the summary counts", async () => {
    await inTmp(async (dir, base) => {
      const checkPath = path.join(dir, "framework.check.json");
      await writeFile(checkPath, `${JSON.stringify(stamped({
        action: "framework.check",
        result: {
          passed: true,
          files: 3,
          errors: 0,
          warnings: 0,
          issues: [{ severity: "error", path: "$.files[1]", message: "Missing file." }]
        }
      }), null, 2)}\n`, "utf8");
      const json = JSON.parse((await create([...base, "--framework-check-result", checkPath, "--json"])).out);
      expect(json.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "framework_bundle_check", passed: false, metadata: expect.objectContaining({ errors: 1 }) })
      ]));
    });
  });

  it("records a digest of its own --json output", async () => {
    await inTmp(async (_dir, base) => {
      const json = JSON.parse((await create([...base, "--json"])).out) as Record<string, unknown>;
      expect(json.integrity).toEqual({ algorithm: "sha256", digest: digest(json) });
    });
  });
});

// The ruling on known issue #80: only evidence whose producers record a digest is refused without one. Every
// other family's file with no digest is read and reported as unverified; an edited file is refused in every family.
const DEPLOYMENT_TARGET = { id: "prod-runtime", kind: "local_server", status: "ready", endpoint: "http://127.0.0.1:8787" };

describe("omega release create reports unverified evidence of families that are not yet enforced (known issue #80)", () => {
  it("pins the evidence flags whose files must carry a digest, each one a flag create reads", () => {
    const pinned = (releaseModule as Record<string, unknown>).DIGEST_REQUIRED_EVIDENCE_FLAGS as ReadonlySet<string> | undefined;
    expect([...(pinned ?? [])].sort()).toEqual([
      "--app-proof-evidence",
      "--eval-result",
      "--framework-check-result",
      "--model-provider-proof",
      "--model-provider-proof-receipt",
      "--model-provider-smoke",
      "--model-provider-smoke-evidence",
      "--optimization-result",
      "--proof-evidence",
      "--realtime-provider-conformance",
      "--realtime-provider-conformance-evidence",
      "--realtime-provider-evidence",
      "--robot-provider-conformance",
      "--robotics-adapter-conformance",
      "--robotics-provider-conformance",
      "--robotics-provider-conformance-evidence",
      "--robotics-provider-evidence",
      "--simulation-result",
      "--workflow-eval-result",
      "--workflow-optimization-result",
      "--workflow-runtime-provider-conformance",
      "--workflow-runtime-provider-conformance-evidence",
      "--workflow-runtime-provider-evidence"
    ]);
    for (const flag of pinned ?? []) {
      expect(RELEASE_SUBCOMMAND_FLAGS.create!.valueFlags, flag).toContain(flag);
    }
  });

  it("reads a hand-written deployment target with no digest without --allow-unverified-evidence, and reports it unverified", async () => {
    await inTmp(async (dir, base) => {
      const targetPath = path.join(dir, "deployment.json");
      await writeFile(targetPath, `${JSON.stringify(DEPLOYMENT_TARGET, null, 2)}\n`, "utf8");
      const result = await create([...base, "--deployment-target", targetPath, "--json"]);
      expect(result.code).toBe(0);
      const json = JSON.parse(result.out);
      const expected = {
        allowUnverified: false,
        files: [{ flag: "--deployment-target", path: targetPath, state: "unverified" }],
        unverified: [{ flag: "--deployment-target", path: targetPath }]
      };
      expect(integrityOf(json)).toEqual(expected);
      expect(json.release.metadata).toMatchObject({ evidenceIntegrity: expected });
    });
  });

  it("reads a deployment target list written as a JSON array, which cannot carry a digest, and reports it unverified", async () => {
    await inTmp(async (dir, base) => {
      const targetPath = path.join(dir, "deployments.json");
      await writeFile(targetPath, `${JSON.stringify([DEPLOYMENT_TARGET], null, 2)}\n`, "utf8");
      const result = await create([...base, "--deployment-target", targetPath, "--json"]);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out).evidenceIntegrity.unverified).toEqual([{ flag: "--deployment-target", path: targetPath }]);
    });
  });

  it("prints that an unverified file of a family that is not yet enforced is reported, not refused", async () => {
    await inTmp(async (dir, base) => {
      const targetPath = path.join(dir, "deployment.json");
      await writeFile(targetPath, `${JSON.stringify(DEPLOYMENT_TARGET, null, 2)}\n`, "utf8");
      const result = await create([...base, "--deployment-target", targetPath]);
      expect(result.out).toMatch(/Unverified evidence: .*deployment\.json \(--deployment-target\): no sha256 digest; reported, not yet enforced/);
    });
  });

  // Passes before this change too: a mismatch was already refused for every family.
  it("refuses an edited deployment target, though its family is not yet enforced", async () => {
    await inTmp(async (dir, base) => {
      const targetPath = path.join(dir, "deployment.json");
      const edited = stamped({ ...DEPLOYMENT_TARGET, status: "degraded" });
      await writeFile(targetPath, `${JSON.stringify({ ...edited, status: "ready" }, null, 2)}\n`, "utf8");
      await expect(create([...base, "--deployment-target", targetPath, "--json"])).rejects.toThrow(/integrity/i);
      await expect(create([...base, "--deployment-target", targetPath, ALLOW, "--json"])).rejects.toThrow(/integrity/i);
    });
  });
});

// App proof evidence (createOmegaAppProofReleaseEvidence) and model provider evidence (omega model smoke, conformance
// and kit, and the model provider kit's own command) record a digest now, so those flags refuse a file with none.
const APP_PROOF = {
  proof: { id: "proof_integrity", kind: "omega_app_proof", passed: true, stoppedEarly: false },
  artifact: { id: "app_proof_integrity", kind: "custom", uri: "omega://app-proofs/proof_integrity.json" },
  evalResults: [],
  workflowEvalResults: [],
  simulationResults: []
};
const MODEL_PROVIDER_SMOKE = { id: "model_provider_smoke_integrity", kind: "model_provider_smoke", status: "passed", passed: true };
const NEWLY_ENFORCED: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["--app-proof-evidence", APP_PROOF],
  ["--proof-evidence", APP_PROOF],
  ["--model-provider-smoke", MODEL_PROVIDER_SMOKE],
  ["--model-provider-smoke-evidence", MODEL_PROVIDER_SMOKE],
  ["--model-provider-proof", MODEL_PROVIDER_SMOKE],
  ["--model-provider-proof-receipt", MODEL_PROVIDER_SMOKE]
];

describe("omega release create enforces a digest on app proof and model provider evidence (known issue #80)", () => {
  for (const [flag, evidence] of NEWLY_ENFORCED) {
    it(`reads ${flag} evidence whose digest matches and reports it verified`, async () => {
      await inTmp(async (dir, base) => {
        const filePath = path.join(dir, "evidence.json");
        await writeFile(filePath, `${JSON.stringify(stamped(evidence), null, 2)}\n`, "utf8");
        const result = await create([...base, flag, filePath, "--json"]);
        expect(result.code).toBe(0);
        expect(JSON.parse(result.out).evidenceIntegrity.files).toEqual([{ flag, path: filePath, state: "verified" }]);
      });
    });

    it(`refuses ${flag} evidence whose digest was stripped unless --allow-unverified-evidence, and then lists it`, async () => {
      await inTmp(async (dir, base) => {
        const filePath = path.join(dir, "evidence.json");
        const stripped: Record<string, unknown> = { ...stamped(evidence) };
        delete stripped.integrity;
        await writeFile(filePath, `${JSON.stringify(stripped, null, 2)}\n`, "utf8");
        const refusal = create([...base, flag, filePath, "--json"]);
        await expect(refusal).rejects.toThrow(/unverified/i);
        await expect(refusal).rejects.toThrow(filePath);
        await expect(refusal).rejects.toThrow(`(${flag})`);
        await expect(refusal).rejects.toThrow(/--allow-unverified-evidence/);

        const result = await create([...base, flag, filePath, ALLOW, "--json"]);
        expect(result.code).toBe(0);
        const json = JSON.parse(result.out);
        const expected = { allowUnverified: true, files: [{ flag, path: filePath, state: "unverified" }], unverified: [{ flag, path: filePath }] };
        expect(integrityOf(json)).toEqual(expected);
        expect(json.release.metadata).toMatchObject({ evidenceIntegrity: expected });
        const text = await create([...base, flag, filePath, ALLOW]);
        expect(text.out).toContain(`(${flag}): no sha256 digest, accepted by --allow-unverified-evidence`);
      });
    });

    it(`refuses edited ${flag} evidence even with --allow-unverified-evidence`, async () => {
      await inTmp(async (dir, base) => {
        const filePath = path.join(dir, "evidence.json");
        await writeFile(filePath, `${JSON.stringify({ ...stamped(evidence), id: "edited-after-writing" }, null, 2)}\n`, "utf8");
        await expect(create([...base, flag, filePath, "--json"])).rejects.toThrow(/integrity/i);
        await expect(create([...base, flag, filePath, ALLOW, "--json"])).rejects.toThrow(/integrity/i);
      });
    });
  }
});
