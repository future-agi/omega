// Known issue #80: the CLI masks credential values in what it prints. A producer that records a sha256 digest
// in its --json output masks first and digests what it prints, so masking never turns its own output into a
// file that reads as edited.
import { afterEach, describe, expect, it } from "vitest";
import { verifyOmegaEvidenceIntegrity } from "@omega/core";

const NAME = "OMEGA_INTEGRITY_MASK_TEST_API_KEY";
const SECRET = "sk-integrity-mask-test-0123456789abcdef";

afterEach(() => {
  delete process.env[NAME];
});

describe("evidence digests are taken over masked output (known issue #80)", () => {
  it("masks a credential value before recording the digest", async () => {
    process.env[NAME] = SECRET;
    const mod = (await import("./environment-variable-name.js")) as Record<string, unknown>;
    expect(typeof mod.withMaskedEvidenceIntegrity).toBe("function");
    const stamp = mod.withMaskedEvidenceIntegrity as (value: unknown) => Record<string, unknown>;
    const stamped = stamp({ action: "eval", provider: "echo", note: `key ${SECRET} was set`, score: 1 });
    expect(JSON.stringify(stamped)).not.toContain(SECRET);
    expect(stamped.integrity).toMatchObject({ algorithm: "sha256" });
    expect(verifyOmegaEvidenceIntegrity(stamped).state).toBe("verified");
  });

  it("stamps a value with nothing to mask the same as withOmegaEvidenceIntegrity", async () => {
    const mod = (await import("./environment-variable-name.js")) as Record<string, unknown>;
    expect(typeof mod.withMaskedEvidenceIntegrity).toBe("function");
    const { withOmegaEvidenceIntegrity } = await import("@omega/core");
    const value = { action: "eval", provider: "echo", score: 1 };
    expect((mod.withMaskedEvidenceIntegrity as (value: unknown) => unknown)(value)).toEqual(withOmegaEvidenceIntegrity(value));
  });
});
