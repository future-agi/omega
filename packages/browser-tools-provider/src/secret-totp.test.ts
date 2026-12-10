import { describe, expect, it } from "vitest";

import { totpCode } from "./secret-totp.js";

/** RFC 6238 appendix B: the SHA-1 seed is the ASCII string "12345678901234567890"; its base32 form is below. */
const RFC_SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const VECTORS: ReadonlyArray<readonly [seconds: number, eightDigits: string]> = [
  [59, "94287082"],
  [1_111_111_109, "07081804"],
  [1_111_111_111, "14050471"],
  [1_234_567_890, "89005924"],
  [2_000_000_000, "69279037"],
  [20_000_000_000, "65353130"],
];

describe("totpCode (RFC 6238, SHA-1, 30 s)", () => {
  it.each(VECTORS)("matches the RFC test vector at T=%i", (seconds, eight) => {
    expect(totpCode(RFC_SEED, { atMs: seconds * 1000, digits: 8 })).toBe(eight);
    expect(totpCode(RFC_SEED, { atMs: seconds * 1000 })).toBe(eight.slice(2));
  });

  it("holds one code for the whole 30 s step and changes at the boundary", () => {
    expect(totpCode(RFC_SEED, { atMs: 30_000 })).toBe(totpCode(RFC_SEED, { atMs: 59_999 }));
    expect(totpCode(RFC_SEED, { atMs: 59_999 })).not.toBe(totpCode(RFC_SEED, { atMs: 60_000 }));
  });

  it("reads lower case, spaces and padding in the seed", () => {
    expect(totpCode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq====", { atMs: 59_000 })).toBe("287082");
  });

  it("refuses a malformed seed with a fixed message that does not echo it", () => {
    for (const seed of ["", "not base32 !", "1890", "A"]) {
      let message = "";
      try { totpCode(seed, { atMs: 0 }); } catch (error) { message = (error as Error).message; }
      expect(message).toBe("The TOTP seed is not valid base32.");
    }
  });
});
