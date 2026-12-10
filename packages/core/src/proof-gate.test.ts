import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { returnWithProof, allProofs, runProof, commandProof, nonVacuousProof, type Proof, type CommandExecutor } from "./proof-gate.js";

// A real shell executor — the command-proofing layer runs the agent's verification command against reality.
const shellExecutor: CommandExecutor = async (command) => {
  const r = spawnSync("bash", ["-lc", command], { encoding: "utf8", timeout: 15000 });
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.signal === "SIGTERM" };
};

describe("proof-gate (no result returns as success without executed proof)", () => {
  it("releases a result as proven only when its proof passes", async () => {
    const gated = await returnWithProof<number>({
      produce: () => 42,
      proof: (n) => ({ proven: n === 42, evidence: `value=${n}` }),
    });
    expect(gated.proven).toBe(true);
    expect(gated.value).toBe(42);
    expect(gated.attempts).toBe(1);
  });

  it("DOWNGRADES a confident-but-wrong result: a failing proof is never returned as success", async () => {
    const gated = await returnWithProof<{ ok: true }>({
      produce: () => ({ ok: true }), // the producer CLAIMS success…
      proof: () => ({ proven: false, evidence: "executed check disagrees with the claim" }), // …but proof refutes it
    });
    expect(gated.proven).toBe(false); // not released as success
    expect(gated.evidence).toContain("disagrees");
  });

  it("retries with the proof's evidence fed back, fixing the SPECIFIC failure", async () => {
    const seen: (string | undefined)[] = [];
    const gated = await returnWithProof<number>({
      maxAttempts: 3,
      produce: ({ attempt, lastEvidence }) => {
        seen.push(lastEvidence);
        return attempt < 2 ? 1 : 100; // wrong on attempt 1, corrected on attempt 2 (after seeing the evidence)
      },
      proof: (n) => ({ proven: n >= 100, evidence: n >= 100 ? "ok" : `too small: ${n}` }),
    });
    expect(gated.proven).toBe(true);
    expect(gated.attempts).toBe(2);
    expect(seen[0]).toBeUndefined(); // attempt 1 has no prior evidence
    expect(seen[1]).toContain("too small"); // attempt 2 SAW why attempt 1 failed
  });

  it("fail-closed: a proof that THROWS is treated as not proven", async () => {
    const outcome = await runProof<number>(() => { throw new Error("cannot run check"); }, 1);
    expect(outcome.proven).toBe(false);
    expect(outcome.evidence).toContain("failed to execute");
  });

  it("allProofs: every proof must pass; an EMPTY proof set is rejected (no proof = no success)", async () => {
    const empty = await runProof(allProofs<number>([]), 1);
    expect(empty.proven).toBe(false);
    expect(empty.evidence).toContain("no proof supplied");

    const both = allProofs<number>([
      (n) => ({ proven: n > 0, evidence: "positive" }),
      (n) => ({ proven: n < 10, evidence: "small" }),
    ]);
    expect((await runProof(both, 5)).proven).toBe(true);
    expect((await runProof(both, 50)).proven).toBe(false); // second proof fails
  });

  it("command-proofing layer: a result returns ONLY if the agent's verification COMMAND passes (real shell)", async () => {
    // The producer authors a verification command per result; the layer runs it and gates the return.
    type Work = { value: number; verify: string | undefined };
    const proof = commandProof<Work>({ executor: shellExecutor, verificationCommandOf: (w) => w.verify });

    // (1) A passing verification command → proven.
    const ok = await returnWithProof<Work>({ produce: () => ({ value: 4, verify: "test $((2+2)) -eq 4" }), proof });
    expect(ok.proven).toBe(true);

    // (2) A FAILING verification command (non-zero exit) → NOT proven, even though the producer "finished".
    const bad = await returnWithProof<Work>({ produce: () => ({ value: 5, verify: "test $((2+2)) -eq 5" }), proof });
    expect(bad.proven).toBe(false);
    expect(bad.evidence).toContain("exit 1");

    // (3) NO verification command supplied → rejected (this is the filter-js "verification missing" case).
    const missing = await returnWithProof<Work>({ produce: () => ({ value: 1, verify: undefined }), proof });
    expect(missing.proven).toBe(false);
    expect(missing.evidence).toContain("no verification command");
    expect(missing.failure).toBe("missing"); // structured classification, not string-parsing
  });

  it("structured outcomes + provenance: failure kinds and command facts are carried, not parsed from strings", async () => {
    type Work = { verify: string };
    const proof = commandProof<Work>({ executor: shellExecutor, verificationCommandOf: (w) => ({ command: w.verify, authoredBy: "reviewer-agent" }) });

    const ok = await proof({ verify: "true" });
    expect(ok.proven).toBe(true);
    expect(ok.provenance?.exitCode).toBe(0);
    expect(ok.provenance?.command).toBe("true");
    expect(ok.provenance?.authoredBy).toBe("reviewer-agent");
    expect(typeof ok.provenance?.durationMs).toBe("number");

    const fail = await proof({ verify: "exit 3" });
    expect(fail.proven).toBe(false);
    expect(fail.failure).toBe("nonzero_exit");
    expect(fail.provenance?.exitCode).toBe(3);

    // non-vacuity failure is classified "vacuous" with mutationAttempted provenance.
    const cell = { v: 1 };
    const vac = nonVacuousProof<typeof cell>(() => ({ proven: true, evidence: "always" }), { mutate: (c) => { c.v = 0; }, restore: (c) => { c.v = 1; } });
    const vres = await vac(cell);
    expect(vres.failure).toBe("vacuous");
    expect(vres.provenance?.mutationAttempted).toBe(true);
  });

  it("non-vacuity gate: a REAL proof (tells good from broken) is trusted; a VACUOUS proof is rejected", async () => {
    // The deliverable is a mutable cell standing in for an artifact (a file, a result). mutate/restore corrupt
    // and restore it. A real proof reads the artifact; a vacuous proof ignores it and always passes.
    const artifact = { value: 4 };
    const realProof: Proof<typeof artifact> = (a) => ({ proven: a.value === 4, evidence: `value=${a.value}` });
    const vacuousProof: Proof<typeof artifact> = () => ({ proven: true, evidence: "always true" });
    const mutate = (a: typeof artifact) => { a.value = -999; };
    const restore = (a: typeof artifact) => { a.value = 4; };

    // The real proof passes on the artifact AND fails on the mutant → trusted, and the artifact is restored.
    const realGated = nonVacuousProof(realProof, { mutate, restore });
    const okReal = await realGated(artifact);
    expect(okReal.proven).toBe(true);
    expect(okReal.evidence).toContain("NON-VACUOUS");
    expect(artifact.value).toBe(4); // restored

    // The vacuous proof passes on BOTH the artifact and the mutant → rejected as proving nothing.
    const vacGated = nonVacuousProof(vacuousProof, { mutate, restore });
    const badVac = await vacGated(artifact);
    expect(badVac.proven).toBe(false);
    expect(badVac.evidence).toContain("VACUOUS PROOF REJECTED");
    expect(artifact.value).toBe(4); // restored even though it was deemed vacuous
  });

  it("is GENERAL across task types: the SAME guard gates a text deliverable and a numeric fit", async () => {
    // (A) A text/structure task: proof = the deliverable reproduces a required marker.
    const text = await returnWithProof<string>({
      produce: () => "<p>kept</p>",
      proof: (html) => ({ proven: !html.includes("<script"), evidence: "no script tag" }),
    });
    expect(text.proven).toBe(true);

    // (B) A numeric-fit task — the proof is CALLER-SUPPLIED (not a core component): it rejects a fit whose peak
    // lies OUTSIDE the data domain (the raman wrong-coordinate bug), proving the guard catches that class too.
    const dataDomain = { min: 200, max: 6000 };
    const fitProof: Proof<{ x0: number }> = (fit) => ({
      proven: fit.x0 >= dataDomain.min && fit.x0 <= dataDomain.max,
      evidence: `x0=${fit.x0} vs data domain [${dataDomain.min}, ${dataDomain.max}]`,
    });
    const wrongUnits = await returnWithProof({ produce: () => ({ x0: 16226 }), proof: fitProof });
    expect(wrongUnits.proven).toBe(false); // 16226 is outside the data → caught without knowing the true answer
    const correct = await returnWithProof({ produce: () => ({ x0: 1580 }), proof: fitProof });
    expect(correct.proven).toBe(true);
  });
});
