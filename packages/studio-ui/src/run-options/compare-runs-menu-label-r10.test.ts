// Round-8 review R8-5: the turn ⋯ item that opens the compare drawer says what it compares, beside Compare checkpoints.
import { describe, expect, it } from "vitest";
import { compareCheckpointsMenuItem, compareRunCheckpointsMenuItem } from "./menu-items.js";

describe("the turn ⋯ compare items", () => {
  it("label the cross-run drawer Compare checkpoints across runs", () => {
    expect(compareRunCheckpointsMenuItem.label).toBe("Compare checkpoints across runs");
    expect(compareCheckpointsMenuItem.label).toBe("Compare saved points");
  });
});
