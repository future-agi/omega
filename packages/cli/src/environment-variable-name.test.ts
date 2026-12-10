import { describe, expect, it } from "vitest";
import {
  NOT_A_VARIABLE_NAME,
  environmentVariableNameForMessage,
  hasSecretShape,
  isEnvironmentVariableName,
  looksLikeGeneratedToken,
  looksLikeSecretArgument,
  maskSecretShapes
} from "./environment-variable-name.js";

// The helper the CLI's credential-name messages and `omega first-run evidence` use to tell an
// environment variable NAME from a secret VALUE passed in its place.

const KEY = "sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A";

describe("environment variable names versus secret values", () => {
  it("accepts variable names", () => {
    for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "MY_KEY_2", "S3_BUCKET", "omega_token", "_PRIVATE", "GITHUBTOKEN"]) {
      expect(isEnvironmentVariableName(name), name).toBe(true);
    }
  });

  it("refuses values shaped like secrets and anything that is not a name", () => {
    for (const value of [KEY, "AKIAIOSFODNN7EXAMPLE", `ghp_${"a1B2".repeat(9)}`, "JBSWY3DPEHPK3PXP", "abc_9f8e7d6c5b4a3f2e1d0c9b8a", "", "1ABC", "A B", "api_key=x", "A".repeat(129)]) {
      expect(isEnvironmentVariableName(value), value).toBe(false);
    }
  });

  it("shows a name in a message and replaces anything else", () => {
    expect(environmentVariableNameForMessage("OPENAI_API_KEY")).toBe("OPENAI_API_KEY");
    expect(environmentVariableNameForMessage(KEY)).toBe(NOT_A_VARIABLE_NAME);
    expect(NOT_A_VARIABLE_NAME).toBe("(the value given failed the variable-name checks, so it is not shown)");
    expect(NOT_A_VARIABLE_NAME).not.toContain(KEY);
  });

  it("finds secret shapes in a ref and leaves ordinary refs alone", () => {
    for (const ref of [KEY, "token=abcdefgh", "https://ada:Pa55w0rd-9xQ@ci.example.com/runs/1"]) expect(hasSecretShape(ref), ref).toBe(true);
    for (const ref of ["results/eval.json", "trace_cli_1", ".omega/results/simulation.json", "https://ci.example.com/runs/1"]) expect(hasSecretShape(ref), ref).toBe(false);
  });

  it("tells a bare generated token from paths, Omega ids, UUIDs, SHAs and hex trace ids", () => {
    for (const value of ["JBSWY3DPEHPK3PXP", "Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4", "abcdefgh12345678xyz"]) expect(looksLikeGeneratedToken(value), value).toBe(true);
    for (const value of [
      "4bf92f3577b34da6a3ce929d0e0e4736", "9fceb02d0ae598e95dc970b74767f19372d61af8", "rel_9f8e7d6c5b4a3f2e1d0c", "trace_cli_1",
      "results/eval.json", "1b4e28ba-2fa1-11d2-883f-0016d3cca427", "GOOGLEAPPLICATIONCREDENTIALS", "short1234"
    ]) expect(looksLikeGeneratedToken(value), value).toBe(false);
    expect(looksLikeSecretArgument(KEY)).toBe(true);
    expect(looksLikeSecretArgument(" JBSWY3DPEHPK3PXP ")).toBe(true);
    expect(looksLikeSecretArgument("results/eval.json")).toBe(false);
  });

  it("masks known shapes and generated tokens in text, and leaves the rest", () => {
    expect(maskSecretShapes(`not found locally: JBSWY3DPEHPK3PXP, ${KEY}, results/eval.json`)).toBe("not found locally: [redacted], [redacted], results/eval.json");
    expect(maskSecretShapes("trace 4bf92f3577b34da6a3ce929d0e0e4736 ok")).toBe("trace 4bf92f3577b34da6a3ce929d0e0e4736 ok");
    for (const kept of ["not found locally: results/benchmark20261101.json (looked for a result file)", "/var/folders/j8/abcd1234efgh5678ijkl9012mnop34/T/x", "run_01HF8Z5K3Q9V7N2M4X6B8C0D1E.json"]) {
      expect(maskSecretShapes(kept), kept).toBe(kept);
    }
    expect(maskSecretShapes("seed JBSWY3DPEHPK3PXP.")).toBe("seed [redacted].");
    expect(maskSecretShapes("selected=JBSWY3DPEHPK3PXP passed=true")).toBe("selected=[redacted] passed=true");
    expect(maskSecretShapes("release status=JBSWY3DPEHPK3PXP")).toBe("release status=[redacted]");
    expect(maskSecretShapes("trace: results/benchmark20261101.json")).toBe("trace: results/benchmark20261101.json");
    for (const [text, masked] of [
      ["[JBSWY3DPEHPK3PXP]", "[[redacted]]"], ["{JBSWY3DPEHPK3PXP}", "{[redacted]}"], ["<JBSWY3DPEHPK3PXP>", "<[redacted]>"],
      ["seed=JBSWY3DPEHPK3PXP&x=1", "seed=[redacted]&x=1"], ["Unexpected token 'J', \"[JBSWY3DPEHPK3PXP]\" is not valid JSON", "Unexpected token 'J', \"[[redacted]]\" is not valid JSON"]
    ] as const) expect(maskSecretShapes(text), text).toBe(masked);
    for (const kept of ["eval-20261101T120000Z.json", "results/JBSWY3DPEHPK3PXP.json"]) expect(maskSecretShapes(kept), kept).toBe(kept);
    // A backslash does not link a token to anything: an escaped line ending or tab copied with a value stays masked.
    for (const [text, masked] of [["JBSWY3DPEHPK3PXP\\n", "[redacted]\\n"], ["JBSWY3DPEHPK3PXP\\t", "[redacted]\\t"]] as const) {
      expect(maskSecretShapes(text), text).toBe(masked);
    }
    for (const [text, masked] of [["JBSWY3DPEHPK3PXP..", "[redacted].."], ["JBSWY3DPEHPK3PXP...", "[redacted]..."], ["see JBSWY3DPEHPK3PXP.", "see [redacted]."]] as const) {
      expect(maskSecretShapes(text), text).toBe(masked);
    }
  });
});
