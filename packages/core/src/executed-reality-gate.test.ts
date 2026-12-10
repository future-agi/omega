import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import { runExecutedRealityGate, executedRealityProof, parseRealityVerdict, extractAuthoredScript, buildVerifierAuthoringPrompt, type ExecutePort, type ExecuteResult } from "./executed-reality-gate.js";
import { returnWithProof } from "./proof-gate.js";

// A REAL execute port: runs the verifier-authored script via bash and reports exactly what happened. This is
// what proves the gate verifies BY EXECUTION (not opinion) — the verdict comes from real stdout, not a stub.
const bashExecute: ExecutePort = async (script): Promise<ExecuteResult> => {
  const r = spawnSync("bash", ["-lc", script], { encoding: "utf8", timeout: 20000 });
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.signal === "SIGTERM" };
};

// A mock verifier model that returns a fixed authored check (wrapped in a fenced block, like a real model would).
function mockModel(authoredScript: string | null): ModelProvider {
  return {
    id: "mock-verifier",
    supports: ["text"] as const,
    async generate(_req: ModelRequest): Promise<ModelResponse> {
      return { content: authoredScript === null ? "I cannot write a check." : "```bash\n" + authoredScript + "\n```" };
    },
  };
}

describe("executed-reality-gate (general verification primitive)", () => {
  let dir: string;
  let goodDeliverable: string;
  let badDeliverable: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "omega-reality-gate-"));
    // Two "deliverables": a correct transform (x -> x*2) and a wrong one (x -> x*3). The verifier agent does
    // NOT know which is correct from us — it learns the contract ("double the input") and authors a check.
    goodDeliverable = join(dir, "good.sh");
    badDeliverable = join(dir, "bad.sh");
    writeFileSync(goodDeliverable, '#!/usr/bin/env bash\necho $(( $1 * 2 ))\n');
    writeFileSync(badDeliverable, '#!/usr/bin/env bash\necho $(( $1 * 3 ))\n');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // The check the agent authors from the contract "double the input": run the deliverable on its OWN inputs and
  // assert output == input*2 (its own comparison), printing the required verdict line. Path injected per case.
  const authoredCheckFor = (deliverable: string) =>
    `fail=0\n` +
    `for x in 0 1 7 50; do\n` +
    `  out=$(bash "${deliverable}" "$x")\n` +
    `  exp=$(( x * 2 ))\n` +
    `  if [ "$out" != "$exp" ]; then echo "MISMATCH input=$x got=$out expected=$exp"; fail=1; fi\n` +
    `done\n` +
    `if [ "$fail" = "0" ]; then echo "REALITY_VERDICT: PASS"; else echo "REALITY_VERDICT: FAIL: deliverable does not double its input"; fi\n`;

  it("PASS: agent authors a check, framework executes it against a correct deliverable", async () => {
    const res = await runExecutedRealityGate({
      instruction: "Write a program that doubles its integer argument.",
      deliverableContext: `the deliverable is the shell script at ${goodDeliverable}`,
      model: mockModel(authoredCheckFor(goodDeliverable)),
      execute: bashExecute,
    });
    expect(res.verdict).toBe("pass");
    expect(res.authoredCheck).toContain(goodDeliverable);
  });

  it("FAIL: the SAME authored check rejects a wrong deliverable (verdict comes from real execution)", async () => {
    const res = await runExecutedRealityGate({
      instruction: "Write a program that doubles its integer argument.",
      deliverableContext: `the deliverable is the shell script at ${badDeliverable}`,
      model: mockModel(authoredCheckFor(badDeliverable)),
      execute: bashExecute,
    });
    expect(res.verdict).toBe("fail");
    expect(res.evidence).toMatch(/MISMATCH/); // RAW evidence of the actual failure, not a prescribed fix
  });

  it("INSUFFICIENT: agent produces no check script", async () => {
    const res = await runExecutedRealityGate({
      instruction: "anything", model: mockModel(null), execute: bashExecute,
    });
    expect(res.verdict).toBe("insufficient");
  });

  it("INSUFFICIENT (fail-closed): the executed check emits no verdict line", async () => {
    const res = await runExecutedRealityGate({
      instruction: "anything", model: mockModel('echo "ran but said nothing decisive"'), execute: bashExecute,
    });
    expect(res.verdict).toBe("insufficient");
  });

  it("INSUFFICIENT (fail-closed): the execute port throws", async () => {
    const res = await runExecutedRealityGate({
      instruction: "anything", model: mockModel("echo hi"),
      execute: async () => { throw new Error("sandbox unavailable"); },
    });
    expect(res.verdict).toBe("insufficient");
    expect(res.evidence).toContain("execution error");
  });

  it("INSUFFICIENT: a PASS marker cannot override a nonzero or timed-out execution", async () => {
    for (const result of [
      { exitCode: 7, stdout: "REALITY_VERDICT: PASS\n", stderr: "failed", timedOut: false },
      { exitCode: 0, stdout: "REALITY_VERDICT: PASS\n", stderr: "", timedOut: true }
    ]) {
      const res = await runExecutedRealityGate({
        instruction: "anything",
        model: mockModel('#!/usr/bin/env bash\necho "REALITY_VERDICT: PASS"'),
        execute: async () => result
      });
      expect(res.verdict).toBe("insufficient");
      expect(res.evidence).toMatch(/did not (?:complete successfully|produce a trustworthy stdout verdict)/);
    }
  });

  it("INSUFFICIENT: verdict injection before the final stdout line or on stderr is rejected", async () => {
    for (const result of [
      { exitCode: 0, stdout: "REALITY_VERDICT: PASS\nREALITY_VERDICT: FAIL: later evidence\n", stderr: "" },
      { exitCode: 0, stdout: "REALITY_VERDICT: PASS\ntrailing output\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "REALITY_VERDICT: PASS\n" }
    ]) {
      const res = await runExecutedRealityGate({
        instruction: "anything",
        model: mockModel('#!/usr/bin/env bash\necho "REALITY_VERDICT: PASS"'),
        execute: async () => result
      });
      expect(res.verdict).toBe("insufficient");
    }
  });

  it("helpers: extractAuthoredScript unwraps a fenced block; parseRealityVerdict reads the verdict", () => {
    expect(extractAuthoredScript("```python\nprint(1)\n```")).toBe("print(1)");
    expect(parseRealityVerdict("noise\nREALITY_VERDICT: FAIL: x differs")?.verdict).toBe("fail");
    expect(parseRealityVerdict("REALITY_VERDICT: PASS")?.verdict).toBe("pass");
    expect(parseRealityVerdict("REALITY_VERDICT: PASS\nREALITY_VERDICT: FAIL")).toBeUndefined();
    expect(parseRealityVerdict("REALITY_VERDICT: PASS: child said REALITY_VERDICT: FAIL")).toBeUndefined();
    expect(parseRealityVerdict("REALITY_VERDICT: PASS\ntrailing")).toBeUndefined();
    expect(parseRealityVerdict("no verdict here")).toBeUndefined();
  });

  it("authoring prompt: includes spec-provided examples + the use-ONLY-spec-provided instruction when examples are passed", () => {
    const prompt = buildVerifierAuthoringPrompt({
      instruction: "Produce /app/regexes.json, a JSON list of regexes that classify inputs.",
      examples: [{ description: "matches an email", input: "a@b.com", expected: "match" }]
    });
    // the concrete spec case is listed verbatim
    expect(prompt).toContain("SPEC-PROVIDED EXAMPLE CASES");
    expect(prompt).toContain("a@b.com");
    expect(prompt).toContain("match");
    expect(prompt).toContain("matches an email");
    // it MUST apply the actual deliverable to each example, and may ONLY use spec-provided cases (never invent)
    expect(prompt).toMatch(/applies the ACTUAL deliverable/);
    expect(prompt).toMatch(/use ONLY the spec-provided cases above/i);
    expect(prompt).toMatch(/NEVER invent example inputs/i);
  });

  it("authoring prompt: appends the DATA DELIVERABLE application-check block (heading + skeleton + MUST/NEVER rules) when examples are passed", () => {
    const prompt = buildVerifierAuthoringPrompt({
      instruction: "Produce /app/regexes.json, an ordered JSON list of [pattern, replacement] regex pairs.",
      examples: [{ description: "collapses whitespace", input: "a  b", expected: "a b" }]
    });
    // the clearly-marked block that converts `insufficient` churn into a real PASS/FAIL on DATA deliverables
    expect(prompt).toContain("DATA DELIVERABLE — AUTHOR AN APPLICATION CHECK");
    // the verbatim generic skeleton the model fills in (load -> apply -> assert)
    expect(prompt).toContain('data = load("<deliverable path>")');
    expect(prompt).toContain("for ex in spec_examples:");
    expect(prompt).toContain("result = apply(data, ex.input)");
    expect(prompt).toContain("assert result == ex.expected");
    // the firm rule: with an example AND a deliverable you MUST author the application check, never abstain
    expect(prompt).toMatch(/you MUST author and run this application check/);
    expect(prompt).toMatch(/NEVER invent/);
  });

  it("authoring prompt: is byte-identical to today when examples are empty or absent", () => {
    const base = { instruction: "Produce /app/regexes.json, a JSON list of regexes that classify inputs." };
    const without = buildVerifierAuthoringPrompt(base);
    const emptyArray = buildVerifierAuthoringPrompt({ ...base, examples: [] });
    expect(emptyArray).toBe(without);
    expect(without).not.toContain("SPEC-PROVIDED EXAMPLE CASES");
    expect(without).toContain("READ-ONLY VERIFICATION RULE");
    expect(without).toContain("never create the");
  });

  it("guard composition: the executed-reality gate is a Proof — returnWithProof releases a good result, downgrades a bad one", async () => {
    // The gate becomes a Proof; the universal guard enforces "no return without passing executed proof".
    const goodGated = await returnWithProof<string>({
      produce: () => goodDeliverable,
      proof: executedRealityProof<string>(
        { instruction: "Write a program that doubles its integer argument.", model: mockModel(authoredCheckFor(goodDeliverable)), execute: bashExecute },
        (path) => `the deliverable is the shell script at ${path}`,
      ),
    });
    expect(goodGated.proven).toBe(true);

    const badGated = await returnWithProof<string>({
      produce: () => badDeliverable,
      proof: executedRealityProof<string>(
        { instruction: "Write a program that doubles its integer argument.", model: mockModel(authoredCheckFor(badDeliverable)), execute: bashExecute },
        (path) => `the deliverable is the shell script at ${path}`,
      ),
    });
    expect(badGated.proven).toBe(false); // the wrong deliverable is NOT released as success
  });
});
