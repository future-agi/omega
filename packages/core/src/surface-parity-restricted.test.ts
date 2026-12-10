// A `restricted` browser origin policy must restrict something. With no deny entry and no
// IP-literal block it would make an unrestricted or allowlist-only surface look restricted.

import { describe, expect, it } from "vitest";

import { createSurfaceParityAttestation, knownSurfaceFact, type SurfaceParityFacts } from "./surface-parity-attestation.js";

function attest(browserOriginPolicy: unknown) {
  const facts: SurfaceParityFacts = {
    promptHash: knownSurfaceFact("prompt-hash"),
    toolInventoryHash: knownSurfaceFact("tool-hash"),
    approvalMode: knownSurfaceFact("never"),
    browserOriginPolicy: knownSurfaceFact(browserOriginPolicy as never),
    sandboxClass: knownSurfaceFact("local"),
    sandboxRestrictions: knownSurfaceFact({
      commandDenylist: [],
      forbiddenPaths: [],
      inheritEnv: false,
      confineShell: "off"
    }),
    organPosture: knownSurfaceFact("flagship"),
    verifier: knownSurfaceFact({
      mode: "none",
      isolationUnavailable: "not-applicable",
      implementationId: "not-applicable"
    }),
    memoryMode: knownSurfaceFact("fixture"),
    societyMode: knownSurfaceFact("off"),
    maxTurns: knownSurfaceFact(6)
  };
  return createSurfaceParityAttestation({
    surface: { id: "fixture-surface", presentationMode: "fixture-presentation/v1", transportMode: "fixture-transport/v1" },
    facts
  });
}

describe("restricted browserOriginPolicy", () => {
  for (const allowedOriginCount of [null, 2]) {
    it(`refuses a restricted policy with no deny entry and no IP-literal block (allowedOriginCount ${allowedOriginCount})`, () => {
      expect(() =>
        attest({ kind: "restricted", allowedOriginCount, deniedOriginCount: 0, ipLiteralsBlocked: false })
      ).toThrow(TypeError);
      expect(() =>
        attest({ kind: "restricted", allowedOriginCount, deniedOriginCount: 0, ipLiteralsBlocked: false })
      ).toThrow(/needs a deny entry or the IP-literal block/);
    });

    it(`accepts a deny entry without the IP-literal block (allowedOriginCount ${allowedOriginCount})`, () => {
      const value = { kind: "restricted", allowedOriginCount, deniedOriginCount: 1, ipLiteralsBlocked: false } as const;
      expect(attest(value).facts.browserOriginPolicy).toEqual({ known: true, value });
    });

    it(`accepts the IP-literal block without a deny entry (allowedOriginCount ${allowedOriginCount})`, () => {
      const value = { kind: "restricted", allowedOriginCount, deniedOriginCount: 0, ipLiteralsBlocked: true } as const;
      expect(attest(value).facts.browserOriginPolicy).toEqual({ known: true, value });
    });
  }

  it("still refuses an unknown key", () => {
    expect(() =>
      attest({ kind: "restricted", allowedOriginCount: null, deniedOriginCount: 1, ipLiteralsBlocked: false, origins: ["https://a.test"] })
    ).toThrow(/carries only kind/);
  });
});
