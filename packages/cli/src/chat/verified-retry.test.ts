import { describe, expect, it } from "vitest";
import {
  OMEGA_VERIFIED_RETRY_ENV,
  shouldRunVerifiedRetry,
  verifiedRetryEnabled,
  verifiedRetryInstruction,
  verifiedRetryReceipt,
} from "./verified-retry.js";
import type { SourceDiversityGateResult } from "@omega/core";

const singleSourceGate: SourceDiversityGateResult = {
  singleSource: true,
  origins: ["fixture.example"],
  researchCalls: 3,
  computeObserved: false,
  certifiedRecomputeEvidence: false,
  recomputeEvidence: false,
};

const noOriginGate: SourceDiversityGateResult = {
  ...singleSourceGate,
  origins: [],
};

function decision(over: Partial<Parameters<typeof shouldRunVerifiedRetry>[0]> = {}) {
  return {
    enabled: true,
    singleSource: true,
    diversityBounceRan: true,
    alreadyRetried: false,
    toolsAvailable: true,
    ...over,
  };
}

describe("verifiedRetryEnabled", () => {
  it("is on only for an explicit 1", () => {
    expect(verifiedRetryEnabled({ [OMEGA_VERIFIED_RETRY_ENV]: "1" })).toBe(true);
    expect(verifiedRetryEnabled({ [OMEGA_VERIFIED_RETRY_ENV]: " 1 " })).toBe(true);
    expect(verifiedRetryEnabled({ [OMEGA_VERIFIED_RETRY_ENV]: "0" })).toBe(false);
    expect(verifiedRetryEnabled({})).toBe(false);
  });
});

describe("shouldRunVerifiedRetry", () => {
  it("runs once when the settled answer is still unverified after the diversity bounce", () => {
    expect(shouldRunVerifiedRetry(decision())).toBe(true);
  });
  it("never fires without the env gate", () => {
    expect(shouldRunVerifiedRetry(decision({ enabled: false }))).toBe(false);
  });
  it("requires the diversity gate's bounce to have run first (ordered escalation)", () => {
    expect(shouldRunVerifiedRetry(decision({ diversityBounceRan: false }))).toBe(false);
  });
  it("never fires twice in one turn", () => {
    expect(shouldRunVerifiedRetry(decision({ alreadyRetried: true }))).toBe(false);
  });
  it("does not re-word an answer it cannot re-research (no tools left)", () => {
    expect(shouldRunVerifiedRetry(decision({ toolsAvailable: false }))).toBe(false);
  });
  it("stays silent once the answer verifies", () => {
    expect(shouldRunVerifiedRetry(decision({ singleSource: false }))).toBe(false);
  });
});

describe("verified retry copy", () => {
  it("receipt names the evidence basis and the one bounded retry", () => {
    expect(verifiedRetryReceipt(singleSourceGate)).toContain("one successfully opened source origin");
    expect(verifiedRetryReceipt(singleSourceGate)).toContain("Re-researching once from different sources");
    expect(verifiedRetryReceipt(noOriginGate)).toContain("no successfully opened source page");
  });
  it("instruction names the already-used origins so the retry must find DIFFERENT sources", () => {
    const instruction = verifiedRetryInstruction(singleSourceGate);
    expect(instruction).toContain("[verified-answer retry]");
    expect(instruction).toContain("could not be verified");
    expect(instruction).toContain("already used: fixture.example");
    expect(instruction).toContain("exact required response format");
    expect(verifiedRetryInstruction(noOriginGate)).toContain("already used: none");
  });
});
