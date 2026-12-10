import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BranchCount, branchCount } from "./BranchCount.js";

describe("the rail's branch indicator", () => {
  it("counts the first line plus each fork or replay", () => {
    expect(branchCount([{}, { relation: "fork" }, { relation: "replay" }, { relation: "copy" }])).toBe(3);
    expect(branchCount([{}])).toBe(1);
  });
  it("says 2 branches in words, and draws nothing for one line", () => {
    expect(renderToStaticMarkup(<BranchCount runs={[{}, { relation: "fork" }]} />)).toContain("2 branches");
    expect(renderToStaticMarkup(<BranchCount runs={[{}]} />)).toBe("");
  });
});
