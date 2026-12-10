import { describe, expect, it } from "vitest";
import { verificationVerdictLine } from "./verification-verdict-line.js";

describe("verificationVerdictLine", () => {
  it("names each verdict in one plain line", () => {
    expect(verificationVerdictLine("refuted")).toBe("Verification: refuted — the run's verifier rejected this answer");
    expect(verificationVerdictLine("verified")).toBe("Verification: verified — the run's verifier accepted this answer");
    expect(verificationVerdictLine("unverified")).toBe("Verification: unverified — no verifier judged this answer");
  });

  it("prints nothing when no verifier ran or the value is not a verdict", () => {
    for (const value of [undefined, null, "", "passed", { status: "refuted" }]) {
      expect(verificationVerdictLine(value)).toBeUndefined();
    }
  });
});
