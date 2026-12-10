import { describe, it, expect } from "vitest";
import {
  OMEGA_VERIFIED_HANDOFF_PROTOCOL,
  makeVerifiedHandoff,
  buildReconciliationPrompt,
  type VerifiedHandoff,
  type ScoredHandoff,
  type Refutation,
} from "./verified-handoff.js";

describe("OMEGA_VERIFIED_HANDOFF_PROTOCOL", () => {
  it("is the stable protocol tag", () => {
    expect(OMEGA_VERIFIED_HANDOFF_PROTOCOL).toBe("omega-verified-handoff/v0");
  });
});

describe("makeVerifiedHandoff — normalization + the mutual-exclusion invariant", () => {
  it("round-trips a verified scoredHandoff's fields verbatim", () => {
    const scoredHandoff: ScoredHandoff = {
      verificationCommand: "python3 check.py /app/results.json",
      observedOutput: "OK residual=0.01",
      reason: "re-applied the reported fit; curve matches the data",
    };
    const h = makeVerifiedHandoff({ verified: true, scoredHandoff });
    expect(h.verified).toBe(true);
    expect(h.scoredHandoff).toEqual(scoredHandoff);
    // verified=true carries NO refutation (the invariant), even if one is supplied.
    expect(h.refutation).toBeUndefined();
  });

  it("drops a refutation passed alongside verified=true (verified carries no refutation)", () => {
    const h = makeVerifiedHandoff({
      verified: true,
      scoredHandoff: { verificationCommand: "make test" },
      refutation: { role: "red-teamer", reason: "stale", evidence: "x" },
    });
    expect(h.verified).toBe(true);
    expect(h.refutation).toBeUndefined();
    expect(h.scoredHandoff?.verificationCommand).toBe("make test");
  });

  it("round-trips an unverified refutation's fields verbatim", () => {
    const refutation: Refutation = {
      role: "verified-tree",
      reason: "reported gamma=30 gives a residual ~9x the noise; curve far too broad",
      evidence: "expected ~2900, deliverable reported 1450",
    };
    const h = makeVerifiedHandoff({ verified: false, refutation });
    expect(h.verified).toBe(false);
    expect(h.refutation).toEqual(refutation);
    // unverified ⇒ no scoredHandoff, even if one is supplied.
    expect(h.scoredHandoff).toBeUndefined();
  });

  it("drops a scoredHandoff passed alongside verified=false", () => {
    const h = makeVerifiedHandoff({
      verified: false,
      scoredHandoff: { verificationCommand: "make test" },
      refutation: { reason: "wrong axis units" },
    });
    expect(h.scoredHandoff).toBeUndefined();
    expect(h.refutation?.reason).toBe("wrong axis units");
  });

  it("treats an empty/command-less scoredHandoff as no handoff", () => {
    const h = makeVerifiedHandoff({ verified: true, scoredHandoff: { observedOutput: "ok" } });
    expect(h.verified).toBe(true);
    expect(h.scoredHandoff).toBeUndefined();
  });

  it("treats a content-less refutation as no refutation", () => {
    const h = makeVerifiedHandoff({ verified: false, refutation: { role: "verifier" } });
    expect(h.refutation).toBeUndefined();
  });

  it("only attaches optional fields that are present (no literal-undefined keys)", () => {
    const h = makeVerifiedHandoff({
      verified: true,
      scoredHandoff: { verificationCommand: "ls /app/out" },
    });
    expect("observedOutput" in (h.scoredHandoff as ScoredHandoff)).toBe(false);
    expect("reason" in (h.scoredHandoff as ScoredHandoff)).toBe(false);
  });
});

describe("buildReconciliationPrompt — PASS path (verified + scoredHandoff)", () => {
  const h = makeVerifiedHandoff({
    verified: true,
    scoredHandoff: {
      verificationCommand: "python3 verify_peak.py /app/results.json",
      observedOutput: "PASS center=2900",
      reason: "re-fit the model and matched the peak",
    },
  });

  it("instructs the finalizer to RE-RUN the exact check rather than re-derive", () => {
    const p = buildReconciliationPrompt(h, "current deliverable: /app/results.json");
    expect(p).toContain("python3 verify_peak.py /app/results.json");
    expect(p).toContain("RE-RUN");
    expect(p).toContain("Do NOT start over or re-derive");
    expect(p).toContain("emit the proof");
    expect(p).toContain("current deliverable: /app/results.json");
  });

  it("carries the verified reason + observed output forward", () => {
    const p = buildReconciliationPrompt(h, "ctx");
    expect(p).toContain("re-fit the model and matched the peak");
    expect(p).toContain("PASS center=2900");
  });

  it("preserves a MULTI-LINE command VERBATIM (newlines intact — re-run fidelity)", () => {
    const cmd = "python3 - <<'EOF'\nimport json\nassert json.load(open('/app/results.json'))['ok']\nEOF";
    const ml = makeVerifiedHandoff({ verified: true, scoredHandoff: { verificationCommand: cmd } });
    const p = buildReconciliationPrompt(ml, "ctx");
    expect(p).toContain(cmd); // newlines + indentation must survive, not be collapsed to one line
  });
});

describe("buildReconciliationPrompt — FAIL path (refutation)", () => {
  const h = makeVerifiedHandoff({
    verified: false,
    refutation: {
      role: "verified-tree",
      reason: "axis still in nm, must be cm^-1",
      evidence: "converted value should be ~2900 cm^-1, not 1450",
    },
  });

  it("contains the refutation AND the instruction to re-run the check", () => {
    const p = buildReconciliationPrompt(h, "current deliverable text");
    // the refutation itself is carried forward...
    expect(p).toContain("axis still in nm, must be cm^-1");
    expect(p).toContain("converted value should be ~2900 cm^-1, not 1450");
    expect(p).toContain("verified-tree");
    // ...and the reconcile-and-prove-by-re-running instruction is present.
    expect(p).toContain("RE-RUNNING");
    expect(p).toContain("STRONG SIGNAL");
    expect(p).toContain("Do NOT emit proof while the refutation stands");
  });

  it("never frames the refutation as ground truth (a verifier can be wrong)", () => {
    const p = buildReconciliationPrompt(h, "ctx");
    expect(p).toContain("not ground truth");
    expect(p.toLowerCase()).toContain("rebut");
  });
});

describe("buildReconciliationPrompt — verified=true carries no refutation in the prompt", () => {
  it("emits the proof block and never the refutation block", () => {
    const h: VerifiedHandoff = makeVerifiedHandoff({
      verified: true,
      scoredHandoff: { verificationCommand: "make test" },
      refutation: { reason: "this must be discarded", evidence: "discarded too" },
    });
    const p = buildReconciliationPrompt(h, "ctx");
    expect(p).toContain("VERIFIED HANDOFF");
    expect(p).not.toContain("REFUTATION");
    expect(p).not.toContain("this must be discarded");
  });
});

describe("buildReconciliationPrompt — empty handoff", () => {
  it("returns just the current context when there is nothing to reconcile", () => {
    const h = makeVerifiedHandoff({ verified: false });
    expect(buildReconciliationPrompt(h, "only the context")).toBe(
      "--- YOUR CURRENT DELIVERABLE / CONTEXT ---\nonly the context",
    );
  });
});
