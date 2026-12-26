import { describe, expect, it } from "vitest";
import { messageBoxAtBottom } from "./message-box.js";
import { sanitizeTuiPreferences } from "./preferences.js";
import { resolveTuiSlash } from "./slash.js";

const terminal = { isTTY: true, rows: 40 };
const saved = { messageBox: "bottom" };

describe("messageBoxAtBottom", () => {
  it("is what /message-box saved", () => {
    expect(sanitizeTuiPreferences({ messageBox: "bottom" })).toEqual({ messageBox: "bottom" });
    expect(sanitizeTuiPreferences({ messageBox: "top" })).toEqual({});
    expect(
      ["", " on", " off", " status"].map((word) => resolveTuiSlash(`/message-box${word}`)),
    ).toEqual(["toggle", "on", "off", "status"].map((mode) => ({ kind: "messageBox", mode })));
  });
  it("opens at the bottom when that was chosen, for one start or for all", () => {
    expect(messageBoxAtBottom([], saved, terminal, {})).toBe(true);
    expect(messageBoxAtBottom(["--fullscreen"], undefined, terminal, {})).toBe(true);
  });
  it("opens as always when nothing or the terminal's scrolling was chosen", () => {
    for (const choice of [undefined, {}, { messageBox: "end" }, { messageBox: true }]) {
      expect(messageBoxAtBottom([], choice, terminal, {})).toBe(false);
    }
  });
  it("opens as always where it cannot work, or where a reader follows what is printed", () => {
    expect(messageBoxAtBottom([], saved, { rows: 40 }, {})).toBe(false);
    expect(messageBoxAtBottom([], saved, terminal, { TERM: "dumb" })).toBe(false);
    expect(messageBoxAtBottom([], saved, { isTTY: true, rows: 9 }, {})).toBe(false);
    expect(
      messageBoxAtBottom(
        [],
        { ...saved, motion: "off", theme: "plain", skin: "mono" },
        terminal,
        {},
      ),
    ).toBe(false);
  });
});
