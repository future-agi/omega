import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BranchCount, branchCount } from "./BranchCount.js";

describe("the rail's branch indicator", () => {
  it("counts the first line plus each fork or replay", () => {
    expect(branchCount([{}, { relation: "fork" }, { relation: "replay" }, { relation: "copy" }])).toBe(3);
    expect(branchCount([{}])).toBe(1);
  });
  it("counts a chat's messages that were edited or answered again, and no message that follows another", () => {
    const said = (id: string, turn: string, after: string | null) => ({ id, chat: { turn, after } });
    expect(branchCount([said("a", "1", null), said("b", "2", "a"), said("c", "3", "b")])).toBe(1);
    expect(branchCount([said("a", "1", null), said("b", "2", null), said("c", "3", "a"), said("d", "3", "a")])).toBe(3);
  });
  it("says 2 branches in words, and draws nothing for one line", () => {
    expect(renderToStaticMarkup(<BranchCount runs={[{}, { relation: "fork" }]} />)).toContain("2 branches");
    expect(renderToStaticMarkup(<BranchCount runs={[{}]} />)).toBe("");
  });
});
