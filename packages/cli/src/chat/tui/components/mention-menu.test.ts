import { describe, expect, it } from "vitest";
import { mentionEnterSends, mentionMenuAction } from "./mention-menu.js";
import type { SlashMenuKey } from "./SlashMenu.js";

const k = (partial: Partial<SlashMenuKey> = {}): SlashMenuKey => ({ ...partial });

describe("mentionMenuAction (pure reducer)", () => {
  it("returns none when there are no candidates", () => {
    expect(mentionMenuAction("", k({ downArrow: true }), 0, 0).kind).toBe("none");
  });

  it("↓ moves down clamped to the last row", () => {
    expect(mentionMenuAction("", k({ downArrow: true }), 0, 3)).toEqual({ kind: "move", index: 1 });
    expect(mentionMenuAction("", k({ downArrow: true }), 2, 3)).toEqual({ kind: "move", index: 2 });
  });

  it("↑ moves up clamped to the first row", () => {
    expect(mentionMenuAction("", k({ upArrow: true }), 2, 3)).toEqual({ kind: "move", index: 1 });
    expect(mentionMenuAction("", k({ upArrow: true }), 0, 3)).toEqual({ kind: "move", index: 0 });
  });

  it("Tab / Enter apply the highlighted row (clamped)", () => {
    expect(mentionMenuAction("", k({ tab: true }), 1, 3)).toEqual({ kind: "apply", index: 1 });
    expect(mentionMenuAction("", k({ return: true }), 9, 3)).toEqual({ kind: "apply", index: 2 });
  });

  it("Esc dismisses", () => {
    expect(mentionMenuAction("", k({ escape: true }), 0, 3).kind).toBe("dismiss");
  });

  it("DOES NOT quick-pick on digits — they are path characters that must fall through to editing", () => {
    // This is the deliberate divergence from slashMenuAction: typing `2` while building `@v2` must type
    // the digit, not select the 2nd row.
    expect(mentionMenuAction("2", k(), 0, 5).kind).toBe("none");
    expect(mentionMenuAction("1", k(), 0, 5).kind).toBe("none");
  });

  it("ordinary letters fall through so the path keeps building (and the menu re-filters)", () => {
    expect(mentionMenuAction("a", k(), 0, 5).kind).toBe("none");
    expect(mentionMenuAction("/", k(), 0, 5).kind).toBe("none");
  });
});

describe("mentionEnterSends", () => {
  it("sends when the typed token already IS the highlighted file", () => {
    expect(mentionEnterSends("@README.md", "@README.md")).toBe(true);
  });
  it("applies (does not send) for a prefix, or for a directory, which drills in", () => {
    expect(mentionEnterSends("@READ", "@README.md")).toBe(false);
    expect(mentionEnterSends("@src/", "@src/")).toBe(false);
  });
});
