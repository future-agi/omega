import { describe, expect, it } from "vitest";
import { longHorizonProfile, fullProfile, type HarnessProfile } from "./profiles.js";
import { createHarnessRuntimeComposition } from "./runtime-composition.js";

const fingerprint = (profile: HarnessProfile): string => createHarnessRuntimeComposition({ profile }).provenance.profileFingerprint;

describe("HarnessProfile.compactTurnHints", () => {
  it("moves the profile fingerprint only when false, so a profile that keeps the default keeps its fingerprint", () => {
    for (const make of [longHorizonProfile, fullProfile]) {
      const plain = fingerprint(make());
      expect(fingerprint(make({ compactTurnHints: true }))).toBe(plain);
      expect(fingerprint(make({ compactTurnHints: false }))).not.toBe(plain);
    }
  });
});
