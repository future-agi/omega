// Help names the workspace's keys once each, and says of the map's keys that the map needs the focus. The browser test
// e2e/keys-and-state.spec.ts presses them.
import { expect, it } from "vitest";
import { ENTRY_SHORTCUTS, shortcutsIn } from "./useEntryKeys.js";

it("lists every key the workspace reads", () => {
  const keys = ENTRY_SHORTCUTS.map(([key]) => key);
  expect(new Set(keys).size).toBe(keys.length);
  expect(keys).toEqual(
    expect.arrayContaining([
      "Mod+Enter",
      "Mod+.",
      "[ and ]",
      "Home and End",
      "w",
      "d",
      "/",
      "g",
      "m",
      "Shift+T",
      "f",
      "+, - and 0",
      "j and k",
      "Enter",
      "p",
      "b and Shift+B",
      "a and r",
      "\\",
      "Esc",
      "?",
    ]),
  );
  for (const key of ["+, - and 0", "Enter"])
    expect(ENTRY_SHORTCUTS.find(([name]) => name === key)![1]).toContain("the map");
});

// e2e/keys-and-state.spec.ts opens Help in each view and presses keys there.
it("lists in Chat and on a task tree's or a society's screen only what works there", () => {
  const keys = (view: Parameters<typeof shortcutsIn>[0]) => shortcutsIn(view).map(([key]) => key);
  expect(keys("graph")).toEqual(ENTRY_SHORTCUTS.map(([key]) => key));
  expect(keys("chat")).toEqual(["Mod+.", "g", "a and r", "\\", "Alt+S", "Esc", "?"]);
  expect(keys("messages")).toEqual(["Mod+.", "g", "?"]);
  expect(keys("tree")).toEqual([
    "Mod+Enter",
    "Mod+.",
    "[ and ]",
    "Home and End",
    "j and k",
    "\\",
    "Esc",
    "?",
  ]);
});
