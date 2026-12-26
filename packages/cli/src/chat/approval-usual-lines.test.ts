import { expect, it } from "vitest";
import { withUsualLines } from "./approval-runs-lines.js";
import type { CardYes } from "./types.js";

const YES: CardYes = {
  place: "shop",
  brief: "all edits in shop",
  again: "all edits",
  chatFirst: true,
  takesBack: true,
};

it("a command and a change to a file keep the order yes, no, and the yes that covers more", () => {
  for (const tool of ["shell", "terminal_exec", "file_write", undefined])
    expect(withUsualLines(YES, tool)).toEqual({
      place: "shop",
      brief: "all edits in shop",
      again: "all edits",
    });
});

it("the question about pages keeps its own", () => {
  expect(withUsualLines(YES, "web_fetch")).toBe(YES);
});
