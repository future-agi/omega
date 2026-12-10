import { describe, expect, it } from "vitest";
import {
  computeLineDiff,
  renderEditDiffCard,
  renderReadOnlyEditDiffCard
} from "./edit-diff.js";

describe("chat edit diff", () => {
  it("returns only the changed middle lines", () => {
    expect(computeLineDiff("same\nold\nkeep\n", "same\nnew\nkeep\n")).toEqual({
      removed: ["old"],
      added: ["new"]
    });
  });

  it("renders interactive and read-only cards from the same diff", () => {
    const diff = computeLineDiff("old\n", "new\n");

    expect(renderEditDiffCard("note.txt", diff, false, false)).toContain("apply this edit? [y]es");
    expect(renderReadOnlyEditDiffCard("note.txt", diff, false, false)).toContain("recent applied edit");
    expect(renderReadOnlyEditDiffCard("fresh.txt", computeLineDiff("", "new\n"), true, false)).toContain("(new file)");
  });

  it("caps long previews and preserves color wrappers when requested", () => {
    const before = Array.from({ length: 25 }, (_, index) => `before-${index}`).join("\n");
    const after = Array.from({ length: 25 }, (_, index) => `after-${index}`).join("\n");
    const rendered = renderEditDiffCard("large.txt", computeLineDiff(before, after), false, true);

    expect(rendered).toContain("\x1b[90m");
    expect(rendered).toContain("5 more removed");
    expect(rendered).toContain("5 more added");
  });
});
