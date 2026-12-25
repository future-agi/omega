import { describe, expect, it } from "vitest";
import { coveredPagerKey } from "./approval-covered-pager.js";

describe("coveredPagerKey — a printable key at a card over the transcript pager", () => {
  it("q is the pager's close key: it closes the pager underneath and says so", () => {
    const routed = coveredPagerKey("q");
    expect(routed.closesPager).toBe(true);
    expect(routed.notice).toBe("q closed the transcript under this card · nothing was answered");
  });

  it.each([["j"], ["G"], [" "], ["/"], ["hello"], ["1"]])("%j is a pager key that closes nothing", (text) => {
    const routed = coveredPagerKey(text);
    expect(routed.closesPager).toBe(false);
    expect(routed.notice).toMatch(/for the transcript under this card/u);
  });
});
