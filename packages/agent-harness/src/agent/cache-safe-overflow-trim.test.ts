import { describe, expect, it } from "vitest";
import { longHorizonProfile, type HarnessProfile } from "./profiles.js";
import { createHarnessRuntimeComposition } from "./runtime-composition.js";

const fingerprint = (profile: HarnessProfile): string => createHarnessRuntimeComposition({ profile }).provenance.profileFingerprint;

describe("HarnessProfile.cacheSafeOverflowTrim", () => {
  it("moves the profile fingerprint only when false, so a profile that keeps the default keeps its fingerprint", () => {
    const plain = fingerprint(longHorizonProfile());
    expect(fingerprint(longHorizonProfile({ cacheSafeOverflowTrim: true }))).toBe(plain);
    expect(fingerprint(longHorizonProfile({ cacheSafeOverflowTrim: false }))).not.toBe(plain);
  });
});
