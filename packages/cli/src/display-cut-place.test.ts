import { afterEach, describe, expect, it } from "vitest";
import { cutForDisplay } from "./display-cut.js";
const NAME = "OPENAI_API_KEY",
  VALUE = "b9Xk2Qv7Lm4Rt8Zp1Wd6Nc3Yb5Hf0JsT"; // made up
const before = process.env[NAME];
afterEach(() => {
  if (before === undefined) delete process.env[NAME];
  else process.env[NAME] = before;
});
describe("the place of a cut", () => {
  it.each(["b", "q"])(
    "an ordinary text is cut at the same place when its last letter is %s",
    (letter) => {
      process.env[NAME] = VALUE;
      const text = `The ${"word ".repeat(11)}${letter} and the rest of the message goes on for a while`;
      expect(cutForDisplay(text, 60)).toBe(text.slice(0, 60));
    },
  );
  it("a value that the cut ends inside leaves none of its characters, at every place", () => {
    process.env[NAME] = VALUE;
    for (let at = 20; at <= 60; at += 1) {
      const text = `${"-".repeat(at)}${VALUE} and the rest of the message goes on for a while`;
      const shown = cutForDisplay(text, 60);
      expect(shown, String(at)).not.toMatch(/b|9X/u);
      expect(shown.includes("[redacted]"), String(at)).toBe(at < 60);
    }
  });
});
