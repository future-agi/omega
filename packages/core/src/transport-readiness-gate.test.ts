import { describe, expect, it } from "vitest";
import {
  OMEGA_TRANSPORT_READINESS_GATE_PROTOCOL,
  evaluateTransportReadiness,
  isOmegaTransportReadinessVerdict,
  omegaTransportReadinessVerdictToJson,
  parseOmegaTransportReadinessVerdict,
  summarizeOmegaTransportReadinessVerdict,
  type OmegaTransportReadinessEvidence,
  type OmegaTransportReadinessEvidenceBundle
} from "./transport-readiness-gate.js";

const FIXED_AT = "2026-06-14T00:00:00.000Z";

/** A passing dimension verdict — the SHAPE the conformance/SLO modules emit (status: "passed"). */
function passing(evidenceRef: string): OmegaTransportReadinessEvidence {
  return { present: true, status: "passed", reasons: [], evidenceRef };
}

/** A fully-passing evidence bundle across all four core dimensions (soak optional, omitted). */
function fullyPassingBundle(): OmegaTransportReadinessEvidenceBundle {
  return {
    conformance: passing("omega://conformance-matrices/cm-1"),
    slo: passing("omega://slo-verdicts/slo-1"),
    security: passing("omega://security-postures/sec-1"),
    interop: passing("omega://interop-runs/asterisk-1")
  };
}

describe("evaluateTransportReadiness — fully passing bundle", () => {
  it("a fully-passing evidence bundle => ready:true with no blockers", () => {
    const verdict = evaluateTransportReadiness(fullyPassingBundle(), { at: FIXED_AT });
    expect(verdict.ready).toBe(true);
    expect(verdict.blockers).toEqual([]);
    expect(verdict.protocol).toBe(OMEGA_TRANSPORT_READINESS_GATE_PROTOCOL);
    expect(verdict.requiredDimensions).toEqual(["conformance", "slo", "security", "interop"]);
    for (const dimension of ["conformance", "slo", "security", "interop"] as const) {
      expect(verdict.byDimension[dimension].ok).toBe(true);
      expect(verdict.byDimension[dimension].state).toBe("passed");
    }
  });

  it("carries evidence refs through by dimension", () => {
    const verdict = evaluateTransportReadiness(fullyPassingBundle(), { at: FIXED_AT });
    expect(verdict.byDimension.interop.evidenceRef).toBe("omega://interop-runs/asterisk-1");
  });
});

describe("evaluateTransportReadiness — fail-closed on a single MISSING dimension (negatives)", () => {
  it("missing conformance => ready:false with the conformance blocker", () => {
    const bundle = fullyPassingBundle();
    delete (bundle as Record<string, unknown>).conformance;
    const verdict = evaluateTransportReadiness(bundle, { at: FIXED_AT });
    expect(verdict.ready).toBe(false);
    expect(verdict.byDimension.conformance.state).toBe("missing");
    expect(verdict.blockers.some((b) => b.startsWith("conformance:"))).toBe(true);
    // The OTHER dimensions still pass — only conformance blocks.
    expect(verdict.byDimension.slo.ok).toBe(true);
    expect(verdict.byDimension.security.ok).toBe(true);
    expect(verdict.byDimension.interop.ok).toBe(true);
  });

  it("missing SLO => ready:false with the SLO blocker", () => {
    const bundle = fullyPassingBundle();
    delete (bundle as Record<string, unknown>).slo;
    const verdict = evaluateTransportReadiness(bundle, { at: FIXED_AT });
    expect(verdict.ready).toBe(false);
    expect(verdict.byDimension.slo.state).toBe("missing");
    expect(verdict.blockers.some((b) => b.startsWith("slo:"))).toBe(true);
  });

  it("missing security posture => ready:false with the TLS/auth blocker", () => {
    const bundle = fullyPassingBundle();
    delete (bundle as Record<string, unknown>).security;
    const verdict = evaluateTransportReadiness(bundle, { at: FIXED_AT });
    expect(verdict.ready).toBe(false);
    expect(verdict.byDimension.security.state).toBe("missing");
    expect(verdict.blockers.some((b) => b.startsWith("security:") && /TLS/.test(b))).toBe(true);
  });

  it("missing interop evidence => ready:false with the real-infra interop blocker", () => {
    const bundle = fullyPassingBundle();
    delete (bundle as Record<string, unknown>).interop;
    const verdict = evaluateTransportReadiness(bundle, { at: FIXED_AT });
    expect(verdict.ready).toBe(false);
    expect(verdict.byDimension.interop.state).toBe("missing");
    expect(verdict.blockers.some((b) => b.startsWith("interop:") && /Asterisk|FreeSWITCH|SFU/.test(b))).toBe(true);
  });
});

describe("evaluateTransportReadiness — fail-closed on a single FAILED dimension (broken transport)", () => {
  it("a BROKEN transport whose conformance module reports failed => ready:false (prove the negative)", () => {
    // Deliberately-mishandling fake: a transport that drops a required capability, so the
    // conformance module's verdict is status:"failed" with concrete reasons. The gate MUST surface it.
    const bundle = fullyPassingBundle();
    bundle.conformance = {
      present: true,
      status: "failed",
      reasons: ["missing capability: duplex", "missing modality: audio"],
      evidenceRef: "omega://conformance-matrices/broken-1"
    };
    const verdict = evaluateTransportReadiness(bundle, { at: FIXED_AT });
    expect(verdict.ready).toBe(false);
    expect(verdict.byDimension.conformance.state).toBe("failed");
    const blocker = verdict.blockers.find((b) => b.startsWith("conformance:"));
    expect(blocker).toBeDefined();
    expect(blocker).toContain("missing capability: duplex");
    expect(blocker).toContain("missing modality: audio");
  });

  it("a BREACHED SLO verdict => ready:false with the breach reasons surfaced", () => {
    const bundle = fullyPassingBundle();
    bundle.slo = {
      present: true,
      status: "failed",
      reasons: ["p99 latency 480ms exceeds budget 300ms"],
      evidenceRef: "omega://slo-verdicts/breached-1"
    };
    const verdict = evaluateTransportReadiness(bundle, { at: FIXED_AT });
    expect(verdict.ready).toBe(false);
    expect(verdict.byDimension.slo.state).toBe("failed");
    expect(verdict.blockers.some((b) => b.includes("p99 latency 480ms exceeds budget 300ms"))).toBe(true);
  });

  it("a present-but-statusless dimension is treated as failed (fail-closed, no silent pass)", () => {
    const bundle = fullyPassingBundle();
    // present:true but no status — a malformed/incomplete verdict must NOT pass by default.
    bundle.security = { present: true };
    const verdict = evaluateTransportReadiness(bundle, { at: FIXED_AT });
    expect(verdict.ready).toBe(false);
    expect(verdict.byDimension.security.ok).toBe(false);
  });

  it("a blocked status (not passed) blocks readiness", () => {
    const bundle = fullyPassingBundle();
    bundle.interop = { present: true, status: "blocked", reasons: ["SFU unreachable"] };
    const verdict = evaluateTransportReadiness(bundle, { at: FIXED_AT });
    expect(verdict.ready).toBe(false);
    expect(verdict.byDimension.interop.ok).toBe(false);
  });
});

describe("evaluateTransportReadiness — empty / absent bundle is NOT ready by default", () => {
  it("an empty bundle => ready:false, blocked on EVERY required dimension", () => {
    const verdict = evaluateTransportReadiness({}, { at: FIXED_AT });
    expect(verdict.ready).toBe(false);
    expect(verdict.blockers.length).toBe(4);
    for (const dimension of ["conformance", "slo", "security", "interop"] as const) {
      expect(verdict.byDimension[dimension].state).toBe("missing");
      expect(verdict.byDimension[dimension].ok).toBe(false);
    }
    // soak is optional by default => not_required, does not block.
    expect(verdict.byDimension.soak.state).toBe("not_required");
    expect(verdict.byDimension.soak.ok).toBe(true);
  });

  it("undefined-ish bundle still fail-closes (never ready-by-default)", () => {
    const verdict = evaluateTransportReadiness(undefined as unknown as OmegaTransportReadinessEvidenceBundle, {
      at: FIXED_AT
    });
    expect(verdict.ready).toBe(false);
    expect(verdict.blockers.length).toBe(4);
  });
});

describe("evaluateTransportReadiness — policy: soak required + dimension weakening", () => {
  it("when policy requires soak, a fully-passing-core bundle WITHOUT soak is NOT ready", () => {
    const verdict = evaluateTransportReadiness(fullyPassingBundle(), {
      at: FIXED_AT,
      policy: { soak: { required: true } }
    });
    expect(verdict.ready).toBe(false);
    expect(verdict.requiredDimensions).toContain("soak");
    expect(verdict.byDimension.soak.state).toBe("missing");
    expect(verdict.blockers.some((b) => b.startsWith("soak:"))).toBe(true);
  });

  it("when policy requires soak AND soak evidence passes, the bundle is ready", () => {
    const bundle: OmegaTransportReadinessEvidenceBundle = {
      ...fullyPassingBundle(),
      soak: passing("omega://soak-runs/scale-1")
    };
    const verdict = evaluateTransportReadiness(bundle, { at: FIXED_AT, policy: { soak: { required: true } } });
    expect(verdict.ready).toBe(true);
    expect(verdict.blockers).toEqual([]);
    expect(verdict.byDimension.soak.state).toBe("passed");
  });

  it("explicitly weakening a core dimension (required:false) lowers the bar but is honored", () => {
    // A deliberately-weakened policy that drops interop. Missing interop no longer blocks.
    const bundle = fullyPassingBundle();
    delete (bundle as Record<string, unknown>).interop;
    const verdict = evaluateTransportReadiness(bundle, {
      at: FIXED_AT,
      policy: { interop: { required: false } }
    });
    expect(verdict.ready).toBe(true);
    expect(verdict.requiredDimensions).not.toContain("interop");
    expect(verdict.byDimension.interop.required).toBe(false);
    expect(verdict.byDimension.interop.ok).toBe(true);
    expect(verdict.byDimension.interop.state).toBe("not_required");
  });

  it("a weakened-but-present-failing dimension still does not block (transparency only)", () => {
    const bundle = fullyPassingBundle();
    bundle.interop = { present: true, status: "failed", reasons: ["SFU 500"] };
    const verdict = evaluateTransportReadiness(bundle, {
      at: FIXED_AT,
      policy: { interop: { required: false } }
    });
    expect(verdict.ready).toBe(true);
    // State is observed as failed for transparency, but ok:true because not required.
    expect(verdict.byDimension.interop.state).toBe("failed");
    expect(verdict.byDimension.interop.ok).toBe(true);
  });
});

describe("evaluateTransportReadiness — determinism & artifact shape", () => {
  it("is deterministic: same inputs => identical fingerprint and verdict", () => {
    const a = evaluateTransportReadiness(fullyPassingBundle(), { at: FIXED_AT, transportRef: "omega://transports/t-1" });
    const b = evaluateTransportReadiness(fullyPassingBundle(), { at: FIXED_AT, transportRef: "omega://transports/t-1" });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.gateId).toBe(b.gateId);
    expect(omegaTransportReadinessVerdictToJson(a)).toEqual(omegaTransportReadinessVerdictToJson(b));
  });

  it("different evidence => different fingerprint", () => {
    const ready = evaluateTransportReadiness(fullyPassingBundle(), { at: FIXED_AT });
    const broken = evaluateTransportReadiness({}, { at: FIXED_AT });
    expect(ready.fingerprint).not.toBe(broken.fingerprint);
  });

  it("blockers are deduped and stable in order", () => {
    const bundle: OmegaTransportReadinessEvidenceBundle = {
      conformance: { present: true, status: "failed", reasons: ["x", "x"] },
      slo: { present: true, status: "failed", reasons: ["y"] }
    };
    const verdict = evaluateTransportReadiness(bundle, { at: FIXED_AT });
    // conformance + slo + security(missing) + interop(missing) = 4, conformance reason deduped to one line.
    expect(verdict.blockers.length).toBe(4);
    expect(new Set(verdict.blockers).size).toBe(verdict.blockers.length);
    expect(verdict.blockers[0]).toContain("conformance");
  });

  it("round-trips through parse/isOmegaTransportReadinessVerdict", () => {
    const verdict = evaluateTransportReadiness(fullyPassingBundle(), { at: FIXED_AT });
    const json = omegaTransportReadinessVerdictToJson(verdict);
    expect(isOmegaTransportReadinessVerdict(json)).toBe(true);
    expect(parseOmegaTransportReadinessVerdict(json).fingerprint).toBe(verdict.fingerprint);
  });

  it("parse rejects a non-artifact", () => {
    expect(() => parseOmegaTransportReadinessVerdict({ protocol: "nope" })).toThrow();
    expect(isOmegaTransportReadinessVerdict({})).toBe(false);
  });

  it("summary reflects readiness verb", () => {
    const ready = evaluateTransportReadiness(fullyPassingBundle(), { at: FIXED_AT, transportRef: "sip-edge" });
    expect(ready.summary).toContain("is production-ready");
    const notReady = evaluateTransportReadiness({}, { at: FIXED_AT, transportRef: "sip-edge" });
    expect(notReady.summary).toContain("is NOT production-ready");
  });

  it("summarize reports a compact view", () => {
    const verdict = evaluateTransportReadiness({}, { at: FIXED_AT });
    const summary = summarizeOmegaTransportReadinessVerdict(verdict);
    expect(summary.ready).toBe(false);
    expect(summary.blockers).toBe(4);
    expect(summary.failedDimensions).toEqual(["conformance", "slo", "security", "interop"]);
  });
});
