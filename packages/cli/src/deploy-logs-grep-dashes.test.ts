import { describe, expect, it } from "vitest";
import { parseDeployArgs } from "./deploy-command.js";

// --grep=<text> may search for text that starts with "--"; a bare --grep followed by an option still has no value.
const base = ["logs", "--control-plane", "https://cp.example.test", "--token-file", "/fixed/token", "--name", "support-bot"];

describe("omega deploy logs --grep with leading dashes", () => {
  it("accepts --grep=--verbose as the literal text --verbose", () => {
    const parsed = parseDeployArgs([...base, "--grep=--verbose"], "/", {});
    expect(Object.hasOwn(parsed, "grep") ? (parsed as { grep?: string }).grep : undefined).toBe("--verbose");
  });
  it("still refuses --grep followed by another option", () => {
    expect(() => parseDeployArgs([...base, "--grep", "--json"], "/", {})).toThrow("--grep requires a value");
  });
});
