import { describe, expect, it } from "vitest";
import { isToolName } from "./mcp-assistants.js";

// The mount's id pattern, as the entry checks in mcp.ts write it; isToolName must agree with it on every name.
const PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

describe("isToolName", () => {
  it("agrees with the mount id pattern on legal, illegal and boundary names", () => {
    const names = ["a", "Z9", "0", "preset_0f8a", "a.b-c_d", "a".repeat(64), "a".repeat(65), "", "_a", ".a", "-a", "a b", "a/b", "a\n", "é", "a:é", "a\u0000",
      "A-Z_a.z0", "a@", "a[", "a`", "a{", "a/", "a:", "a0".repeat(32), "preset_" + "x".repeat(57), "preset_" + "x".repeat(58)];
    for (const name of names) expect(isToolName(name), JSON.stringify(name)).toBe(PATTERN.test(name));
  });
  it("is false for a non-string", () => {
    expect(isToolName(undefined as unknown as string)).toBe(false);
    expect(isToolName(7 as unknown as string)).toBe(false);
  });
});
