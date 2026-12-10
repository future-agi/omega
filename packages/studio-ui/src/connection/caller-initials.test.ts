// A person's initials come from whole words: a last word the server cut at its name cap ("Re…") gives no letter. Deterministic unit
// checks; not browser evidence.
import { describe, expect, it } from "vitest";
import { initials } from "./caller-initials.js";

describe("initials from whole words", () => {
  it("skips the fragment the server's cap left at the end of a long name", () => {
    const shortened = initials("Maximilian Alexander Wellington-Fairbanks Senior Director of Re…");
    expect(shortened.startsWith("M")).toBe(true);
    expect(shortened).toHaveLength(2);
    expect(shortened.endsWith("R")).toBe(false);
  });
  it("keeps the letters of a whole name and of an id", () => {
    expect(initials("Ada Lovelace")).toBe("AL");
    expect(initials("robin")).toBe("R");
    expect(initials("u_8f2c41", true)).toBe("U8");
  });
});
