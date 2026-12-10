import { describe, expect, it } from "vitest";
import { longHorizonProfile, type HarnessProfile } from "./profiles.js";
import { createHarnessRuntimeComposition } from "./runtime-composition.js";

const fingerprint = (profile: HarnessProfile): string => createHarnessRuntimeComposition({ profile }).provenance.profileFingerprint;

describe("HarnessProfile.contextOverflowRefillFraction", () => {
  it("moves the profile fingerprint only when set away from 0.5, so a profile that keeps the default keeps its fingerprint", () => {
    const plain = fingerprint(longHorizonProfile());
    expect(fingerprint(longHorizonProfile({}))).toBe(plain);
    expect(fingerprint(longHorizonProfile({ contextOverflowRefillFraction: 0.5 }))).toBe(plain);
    expect(fingerprint(longHorizonProfile({ contextOverflowRefillFraction: 0.75 }))).not.toBe(plain);
    expect(fingerprint(longHorizonProfile({ contextOverflowRefillFraction: 0.75 }))).not.toBe(fingerprint(longHorizonProfile({ contextOverflowRefillFraction: 0.6 })));
  });
});
