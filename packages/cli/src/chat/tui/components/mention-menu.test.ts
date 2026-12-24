import { describe, expect, it } from "vitest";
import { keyBehindEnter, mentionEnterSends, mentionEnterWaits, mentionMenuAction } from "./mention-menu.js";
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

describe("mentionEnterWaits", () => {
  it.each([
    ["the start of a file", "@src/ma", ["@src/main.ts", "@src/map.ts"]],
    ["the start of the only file", "@src/mai", ["@src/main.ts"]],
    ["the start of a skill", "@read", ["@reader"]],
    ["a bare @", "@", ["@app.ts", "@src/"]],
  ])("waits for %s", (_name, token, matches) => {
    expect(mentionEnterWaits(token, matches, false)).toBe(true);
  });

  it.each([
    ["no file at all", "@types/node", []],
    ["a file", "@src/main.ts", ["@src/main.ts", "@src/main.tsx"]],
    ["lines of a file", "@src/main.ts:3-9", ["@src/main.ts:3-9"]],
    ["a folder", "@src", ["@src/"]],
    ["a folder whose name another one starts with", "@src", ["@src-gen/", "@src/"]],
    ["a folder with its slash", "@src/", ["@src/main.ts"]],
    ["a skill in another case", "@Reader", ["@reader"]],
  ])("does not wait for %s", (_name, token, matches) => {
    expect(mentionEnterWaits(token, matches, false)).toBe(false);
  });

  it("waits when an arrow walked the list, unless the list is empty", () => {
    expect(mentionEnterWaits("@src/main.ts", ["@src/main.ts", "@src/main.tsx"], true)).toBe(true);
    expect(mentionEnterWaits("@bob", [], true)).toBe(false);
  });
});

describe("keyBehindEnter", () => {
  it.each([
    ["Esc", "", { escape: true }, false, "back"],
    ["Ctrl-C", "c", { ctrl: true }, true, "back"],
    ["Backspace", "", { backspace: true }, false, "back"],
    ["Alt+Backspace", "", { backspace: true, meta: true }, false, "back"],
    ["an arrow to the left", "", { leftArrow: true }, false, "back"],
    ["Enter", "", { return: true }, false, "wait"],
    ["Ctrl+Enter", "", { return: true, ctrl: true }, false, "wait"],
    ["an arrow down", "", { downArrow: true }, false, "wait"],
    ["Shift+Enter", "", { return: true, shift: true }, false, "send"],
    ["Tab", "", { tab: true }, false, "send"],
    ["Ctrl-R", "r", { ctrl: true }, true, "send"],
    ["Alt+t", "t", { meta: true }, true, "send"],
    ["text", "and", {}, true, "send"],
  ] as const)("%s", (_name, input, key, typed, does) => {
    expect(keyBehindEnter(input, key, typed)).toBe(does);
  });

  it("an Esc that ends vim INSERT does not take the message back", () => {
    expect(keyBehindEnter("", { escape: true }, false, true)).toBe("send");
    expect(keyBehindEnter("", { backspace: true }, false, true)).toBe("back");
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
