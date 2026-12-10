import { describe, expect, it } from "vitest";
import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  buildAdversarialVerifyPrompt,
  adversarialVerificationAbstentionClaim,
  adversarialVerificationReceiptToJson,
  createModelAdversarialVerifier,
  modelDeclineClaim,
  parseAdversarialVerifyResult,
  verificationEvidenceUnobtainable
} from "./adversarial-verify.js";

describe("buildAdversarialVerifyPrompt", () => {
  it("instructs the verifier to refute and embeds task + solution", () => {
    const p = buildAdversarialVerifyPrompt({
      task: "count tokens in dataset",
      claimedSolution: "42",
      evidence: "tool output: counted 41 records"
    });
    expect(p).toContain("ADVERSARIAL VERIFIER");
    expect(p).toContain("count tokens in dataset");
    expect(p).toContain("42");
    expect(p).toContain("counted 41 records");
    expect(p).toContain("self-written verifier");
    expect(p).toContain("Only the last observed state counts");
    expect(p).toContain("stale pre-mutation proof");
    expect(p).toContain("restores the contract-required final state");
    expect(p).toContain("finite denylist");
    expect(p).toContain("Do not invent production, deployment, restart-persistence, external-network, DNS");
    expect(p).toContain("Respect the task environment's abstractions");
    expect(p).toContain("never replace an explicitly named transport, API, CLI, hostname, identity, path, or caller boundary");
    expect(p).toContain("A missing unrequested enhancement is not a flaw");
    expect(p).toContain("the task's postcondition, not automatically the initial state");
    expect(p).toContain("never expand the contract to manufacture doubt");
    expect(p).toContain("VERDICT: WRONG");
    expect(p.toLowerCase()).toContain("default to wrong");
  });
});

describe("parseAdversarialVerifyResult", () => {
  it("accepts a clear CORRECT verdict", () => {
    const r = parseAdversarialVerifyResult("VERDICT: CORRECT\nThe answer fully solves it.");
    expect(r.verdict).toBe("likely_correct");
    expect(r.accept).toBe(true);
  });
  it("rejects WRONG and captures the flaw", () => {
    const r = parseAdversarialVerifyResult("VERDICT: WRONG\nFLAW: it counted lines, not tokens");
    expect(r.verdict).toBe("likely_wrong");
    expect(r.accept).toBe(false);
    expect(r.refutation).toBe("it counted lines, not tokens");
  });
  it("fail-closed: an unparseable/uncertain verdict does NOT accept", () => {
    expect(parseAdversarialVerifyResult("hmm not sure").accept).toBe(false);
    expect(parseAdversarialVerifyResult("VERDICT: UNCERTAIN").accept).toBe(false);
    expect(parseAdversarialVerifyResult("VERDICT: UNCERTAIN").refutation).toBeTruthy();
  });
});

describe("createModelAdversarialVerifier", () => {
  it("calls the model with the skeptic prompt and parses the verdict", async () => {
    let seenPrompt = "";
    const v = createModelAdversarialVerifier({
      generate: async (prompt) => { seenPrompt = prompt; return "VERDICT: WRONG\nFLAW: wrong output path"; }
    });
    const r = await v.verify({ task: "write /out/x", claimedSolution: "wrote /tmp/x" });
    expect(seenPrompt).toContain("ADVERSARIAL VERIFIER");
    expect(r.accept).toBe(false);
    expect(r.refutation).toBe("wrong output path");
    expect(r.protocol).toBe(OMEGA_ADVERSARIAL_VERIFY_PROTOCOL);
  });
  it("fail-open by default when the verifier throws (a flaky verifier never blocks a real solution)", async () => {
    const v = createModelAdversarialVerifier({ generate: async () => { throw new Error("boom"); } });
    expect((await v.verify({ task: "t", claimedSolution: "s" })).accept).toBe(true);
  });
  it("fail-closed on error when configured to block", async () => {
    const v = createModelAdversarialVerifier({ generate: async () => { throw new Error("boom"); }, onError: "block" });
    expect((await v.verify({ task: "t", claimedSolution: "s" })).accept).toBe(false);
  });
});

describe("verificationEvidenceUnobtainable", () => {
  const base = { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "uncertain" } as const;

  it("is true only for a decline caused by having nothing to execute", () => {
    expect(verificationEvidenceUnobtainable({
      ...base, accept: false, verificationUnavailable: "executable_witness"
    })).toBe(true);
  });

  it("is false for a refutation the verifier actually grounded in evidence", () => {
    expect(verificationEvidenceUnobtainable({
      ...base, verdict: "likely_wrong", accept: false, refutation: "the executed check failed"
    })).toBe(false);
  });

  it("never covers a missing CONTAINMENT capability, whose policy decides on its own", () => {
    // Treating these as unobtainable evidence would let the loop overrule a declared `block` policy,
    // which is a real fail-closed control.
    expect(verificationEvidenceUnobtainable({
      ...base, accept: false, verificationUnavailable: "isolated_attempt"
    })).toBe(false);
    expect(verificationEvidenceUnobtainable({
      ...base, accept: false, verificationUnavailable: "isolated_source_dependencies"
    })).toBe(false);
  });

  it("is false once the verdict already accepts, since nothing is being overruled", () => {
    expect(verificationEvidenceUnobtainable({
      ...base, accept: true, verificationUnavailable: "executable_witness"
    })).toBe(false);
  });

  it("states the missing-witness cause in the quotable abstention claim", () => {
    const claim = adversarialVerificationAbstentionClaim("executable_witness");
    expect(claim).toContain("ABSTAINED");
    expect(claim).toContain("UNVERIFIED");
    expect(claim).toContain("no check the verifier could execute");
  });
});

describe("modelDeclineClaim", () => {
  it("prefers the provider's own explanation for a classifier refusal", () => {
    expect(modelDeclineClaim({
      kind: "classifier_refusal",
      providerReason: "refusal",
      category: "cyber",
      explanation: "This request was declined because it could enable cyber harm."
    })).toBe("This request was declined because it could enable cyber harm.");
  });

  it("falls back to a generic statement when the provider supplied no explanation", () => {
    const claim = modelDeclineClaim({ kind: "classifier_refusal", providerReason: "refusal" });
    expect(claim).toContain("declined");
  });

  it("states the withheld-output fact for content_blocked, since there are no model words", () => {
    const claim = modelDeclineClaim({ kind: "content_blocked", providerReason: "SAFETY" });
    expect(claim).toContain("withheld");
    expect(claim).toContain("SAFETY");
  });
});

describe("adversarialVerificationReceiptToJson", () => {
  it("passes non-declined receipts through unchanged", () => {
    expect(adversarialVerificationReceiptToJson({ status: "verified", mode: "injected" }))
      .toEqual({ status: "verified", mode: "injected" });
  });

  it("omits absent decline fields instead of embedding them as undefined", () => {
    const json = adversarialVerificationReceiptToJson({
      status: "declined",
      mode: "injected",
      decline: { kind: "content_blocked", providerReason: "SAFETY" }
    });
    expect(json).toEqual({
      status: "declined",
      mode: "injected",
      decline: { kind: "content_blocked", providerReason: "SAFETY" }
    });
    expect(Object.keys(json.decline as object)).not.toContain("category");
    expect(Object.keys(json.decline as object)).not.toContain("explanation");
  });

  it("carries category and explanation through when the provider supplied them", () => {
    const json = adversarialVerificationReceiptToJson({
      status: "declined",
      mode: "injected",
      decline: {
        kind: "classifier_refusal",
        providerReason: "refusal",
        category: "cyber",
        explanation: "declined for cyber harm"
      }
    });
    expect(json).toEqual({
      status: "declined",
      mode: "injected",
      decline: {
        kind: "classifier_refusal",
        providerReason: "refusal",
        category: "cyber",
        explanation: "declined for cyber harm"
      }
    });
  });
});
