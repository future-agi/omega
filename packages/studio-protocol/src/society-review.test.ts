import { describe, expect, it } from "vitest";
import { parseStudioSocietyReviewDecision } from "./society-review.js";

describe("the body of a review decision", () => {
  it("takes results to accept and reject, and the verified ones together", () => {
    expect(parseStudioSocietyReviewDecision({ accept: ["a"], reject: ["b"] })).toEqual({
      accept: ["a"],
      reject: ["b"],
      acceptVerified: false,
    });
    expect(parseStudioSocietyReviewDecision({ acceptVerified: true })).toEqual({
      accept: [],
      reject: [],
      acceptVerified: true,
    });
  });

  it.each([
    [null],
    [[]],
    [{}],
    [{ acceptVerified: false }],
    [{ accept: "a" }],
    [{ accept: [1] }],
    [{ reject: [""] }],
    [{ acceptVerified: "yes" }],
    [{ accept: ["a"], force: true }],
    [{ accept: Array.from({ length: 5_001 }, (_, index) => `r${index}`) }],
  ])("refuses %j", (body) => {
    expect(() => parseStudioSocietyReviewDecision(body)).toThrow(TypeError);
  });
});
