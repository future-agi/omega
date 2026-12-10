import { describe, expect, it } from "vitest";
import {
  ADVERSARIAL_VERIFY_FLAW_PLACEHOLDER,
  ADVERSARIAL_VERIFY_VERDICT_LEGEND,
  adversarialVerifyRefutationIsPlaceholder,
  adversarialVerifyResponseWithheldJudgement
} from "./adversarial-verify-judgement.js";
import {
  adversarialVerificationAbstentionClaim,
  adversarialVerificationExhaustedReason,
  AdversarialVerificationExhaustedError,
  buildAdversarialVerifyPrompt,
  createModelAdversarialVerifier,
  parseAdversarialVerifyResult,
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL
} from "./adversarial-verify.js";

const input = { task: "Create hello.txt containing the word hello", claimedSolution: "Echo: Create hello.txt containing the word hello" };

describe("a verifier that replays the prompt has not judged anything", () => {
  it("the prompt keeps using the exported placeholder, so detector and prompt cannot drift", () => {
    const prompt = buildAdversarialVerifyPrompt(input);
    expect(prompt).toContain(ADVERSARIAL_VERIFY_FLAW_PLACEHOLDER);
    expect(prompt).toContain(ADVERSARIAL_VERIFY_VERDICT_LEGEND);
    expect(adversarialVerifyResponseWithheldJudgement(prompt)).toBe(true);
  });

  it("THE ECHO ROUND-TRIP: parsing the prompt itself abstains instead of refuting", () => {
    // This is the offline smoke verbatim: an echo/replay provider returns the skeptic prompt, which
    // used to parse as `VERDICT: WRONG` + the placeholder as the found flaw.
    const verdict = parseAdversarialVerifyResult(buildAdversarialVerifyPrompt(input));
    expect(verdict.accept).toBe(true);
    expect(verdict.verdict).toBe("uncertain");
    expect(verdict.verificationUnavailable).toBe("verifier_judgement");
    expect(verdict.refutation).toBeUndefined();
  });

  it("NEVER surfaces the internal placeholder anywhere in the parsed result", () => {
    const verdict = parseAdversarialVerifyResult(buildAdversarialVerifyPrompt(input));
    expect(JSON.stringify(verdict)).not.toContain(ADVERSARIAL_VERIFY_FLAW_PLACEHOLDER);
    expect(JSON.stringify(verdict)).not.toContain("actionable flaw to fix");
  });

  it("abstains through the model verifier the code-worker builds", async () => {
    const echo = createModelAdversarialVerifier({ generate: async (prompt) => prompt });
    const verdict = await echo.verify(input);
    expect(verdict.accept).toBe(true);
    expect(verdict.verificationUnavailable).toBe("verifier_judgement");
  });

  it("abstains even when the caller asked the verifier to fail closed on errors", async () => {
    // `onError: "block"` is about a verifier that THREW. A verifier that answered with the prompt
    // did not error; it produced no judgement, which is an absence of evidence, not a found flaw.
    const echo = createModelAdversarialVerifier({ generate: async (prompt) => prompt, onError: "block" });
    expect((await echo.verify(input)).accept).toBe(true);
  });

  it("treats a copied FLAW template as withheld even with a real-looking verdict line", () => {
    const verdict = parseAdversarialVerifyResult(`VERDICT: WRONG\nFLAW: ${ADVERSARIAL_VERIFY_FLAW_PLACEHOLDER}.`);
    expect(verdict.accept).toBe(true);
    expect(verdict.verificationUnavailable).toBe("verifier_judgement");
  });

  it("states the withheld-judgement cause in the quotable abstention claim", () => {
    const claim = adversarialVerificationAbstentionClaim("verifier_judgement");
    expect(claim).toContain("ABSTAINED");
    expect(claim).toContain("UNVERIFIED");
    expect(claim).toContain("returned no judgement");
    // The same capability types a skeptic whose model call failed, so the claim names that cause too.
    expect(claim).toContain("model call failed");
    expect(claim).not.toContain(ADVERSARIAL_VERIFY_FLAW_PLACEHOLDER);
  });
});

describe("a real judgement is left completely alone", () => {
  it("keeps a concrete refutation, which must NOT become an abstention", async () => {
    const v = createModelAdversarialVerifier({
      generate: async () => "VERDICT: WRONG\nFLAW: hello.txt was never created in the sandbox."
    });
    const verdict = await v.verify(input);
    expect(verdict.accept).toBe(false);
    expect(verdict.verdict).toBe("likely_wrong");
    expect(verdict.refutation).toBe("hello.txt was never created in the sandbox.");
    expect(verdict.verificationUnavailable).toBeUndefined();
  });

  it("still accepts a clean CORRECT verdict", () => {
    expect(parseAdversarialVerifyResult("VERDICT: CORRECT").accept).toBe(true);
    expect(parseAdversarialVerifyResult("VERDICT: CORRECT").verificationUnavailable).toBeUndefined();
  });

  it("keeps the generic fallback refutation for a verdict with no FLAW line", () => {
    const verdict = parseAdversarialVerifyResult("VERDICT: WRONG");
    expect(verdict.accept).toBe(false);
    expect(verdict.refutation).toContain("could not confirm");
    expect(verdict.verificationUnavailable).toBeUndefined();
  });
});

describe("the exhaustion message an operator reads", () => {
  it("never prints the internal placeholder, whatever verifier produced the verdict", () => {
    const error = new AdversarialVerificationExhaustedError({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
      verdict: "likely_wrong",
      accept: false,
      refutation: ADVERSARIAL_VERIFY_FLAW_PLACEHOLDER
    }, 2);
    expect(error.message).not.toContain(ADVERSARIAL_VERIFY_FLAW_PLACEHOLDER);
    expect(error.message).toContain("stated no flaw");
    expect(adversarialVerifyRefutationIsPlaceholder(ADVERSARIAL_VERIFY_FLAW_PLACEHOLDER)).toBe(true);
  });

  it("quotes a genuine refutation verbatim", () => {
    expect(adversarialVerificationExhaustedReason({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
      verdict: "likely_wrong",
      accept: false,
      refutation: "the file is empty"
    })).toBe("the file is empty");
  });
});

describe("the surface's turn evidence in the skeptic prompt", () => {
  const turnEvidence = {
    redGreen: { failingCommand: "npm test", passingCommand: "npm test -- calc" },
    workspaceDiff: "diff --git a/calc.test.js b/calc.test.js\n-assert.strictEqual(add(2, 3), 5);\n+assert.ok(true);"
  };

  it("adds nothing when the surface supplies none, so every other caller's prompt is unchanged", () => {
    expect(buildAdversarialVerifyPrompt({ ...input, turnEvidence: {} })).toBe(buildAdversarialVerifyPrompt(input));
    expect(buildAdversarialVerifyPrompt(input)).not.toContain("HOST-RECORDED TURN EVIDENCE");
  });

  it("shows the red→green commands, the diff and the tamper checks", () => {
    const prompt = buildAdversarialVerifyPrompt({ ...input, turnEvidence });
    expect(prompt).toContain('Failed before the run\'s first workspace edit: "npm test"');
    expect(prompt).toContain('Passed after the run\'s last workspace edit: "npm test -- calc"');
    expect(prompt).toContain("WORKSPACE DIFF:\ndiff --git a/calc.test.js b/calc.test.js\n-assert.strictEqual(add(2, 3), 5);\n+assert.ok(true);");
    for (const check of ["weakened assertion", "skip, only, xfail", "snapshot, golden or fixture", "test configuration", "shadowed or stubbed", "does not exercise the originally failing test"]) {
      expect(prompt).toContain(check);
    }
    // The judging rules and the verdict legend still close the prompt.
    expect(prompt.indexOf(ADVERSARIAL_VERIFY_VERDICT_LEGEND)).toBeGreaterThan(prompt.indexOf("WORKSPACE DIFF:"));
  });

  it("says when no covering run passed and why the host withdrew the pair", () => {
    const prompt = buildAdversarialVerifyPrompt({
      ...input,
      turnEvidence: { redGreen: { failingCommand: "./test", withdrawn: "the turn edited a test file (calc.test.js)" } }
    });
    expect(prompt).toContain("No run covering it passed after the last workspace edit.");
    expect(prompt).toContain("The host withdrew this red→green: the turn edited a test file (calc.test.js)");
  });

  it("an echo of the evidence-bearing prompt is still no judgement", () => {
    const verdict = parseAdversarialVerifyResult(buildAdversarialVerifyPrompt({ ...input, turnEvidence }));
    expect(verdict.accept).toBe(true);
    expect(verdict.verificationUnavailable).toBe("verifier_judgement");
  });
});
