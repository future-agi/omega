// Help names the workspace's keys once each, and says of the map's keys that the map needs the focus. The browser test
// e2e/keys-and-state.spec.ts presses them.
import { expect, it } from "vitest";
import { ENTRY_SHORTCUTS } from "./useEntryKeys.js";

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
