import { expect, it } from "vitest";
import { truncateText } from "./utils.js";

it("shortens a text before a character that does not fit, never in the middle of it", () => {
  // A face, a flag, a family, a hand with a skin tone and a letter with its accent: each stands across the cut.
  for (const character of [
    "\u{1F600}",
    "\u{1F1E9}\u{1F1EA}",
    "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}",
    "\u{1F44B}\u{1F3FD}",
    "e\u0301",
  ])
    expect(truncateText(`${"a".repeat(9)}${character} and more`, 10)).toBe(`${"a".repeat(9)}…`);
  expect(truncateText("a plain sentence", 7)).toBe("a plain…");
  expect(truncateText("short", 5)).toBe("short");
});
