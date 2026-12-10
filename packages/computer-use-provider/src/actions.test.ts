import { describe, expect, it } from "vitest";

import { ComputerActionError, normalizeKeyCombos, parseComputerAction } from "./actions.js";

const screen = { width: 1280, height: 800 };

describe("parseComputerAction", () => {
  it("accepts every action kind with its defaults filled in", () => {
    expect(parseComputerAction({ type: "screenshot" }, screen)).toEqual({ type: "screenshot" });
    expect(parseComputerAction({ type: "click", x: 10, y: 20 }, screen)).toEqual({ type: "click", x: 10, y: 20, button: "left", clicks: 1 });
    expect(parseComputerAction({ type: "click", x: 10, y: 20, button: "right", clicks: 2 }, screen)).toEqual({ type: "click", x: 10, y: 20, button: "right", clicks: 2 });
    expect(parseComputerAction({ type: "move", x: 0, y: 0 }, screen)).toEqual({ type: "move", x: 0, y: 0 });
    expect(parseComputerAction({ type: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } }, screen)).toEqual({
      type: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, button: "left"
    });
    expect(parseComputerAction({ type: "type", text: "hello" }, screen)).toEqual({ type: "type", text: "hello" });
    expect(parseComputerAction({ type: "key", keys: "ctrl+s" }, screen)).toEqual({ type: "key", keys: "ctrl+s" });
    expect(parseComputerAction({ type: "scroll", x: 5, y: 6, direction: "down" }, screen)).toEqual({ type: "scroll", x: 5, y: 6, direction: "down", amount: 3 });
    expect(parseComputerAction({ type: "wait" }, screen)).toEqual({ type: "wait", ms: 1000 });
    expect(parseComputerAction({ type: "open_app", app: "editor" }, screen)).toEqual({ type: "open_app", app: "editor" });
  });

  it("refuses coordinates outside the screen, naming the screen size", () => {
    expect(() => parseComputerAction({ type: "click", x: 1280, y: 10 }, screen)).toThrow(
      "x must be an integer from 0 to 1279 (the screen is 1280x800); got 1280"
    );
    expect(() => parseComputerAction({ type: "move", x: 3, y: -1 }, screen)).toThrow("y must be an integer from 0 to 799");
    expect(() => parseComputerAction({ type: "click", x: 1.5, y: 1 }, screen)).toThrow(ComputerActionError);
    expect(() => parseComputerAction({ type: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 900 } }, screen)).toThrow("to.y must be an integer");
  });

  it("refuses unknown kinds, bad buttons, oversized text and long waits", () => {
    expect(() => parseComputerAction({ type: "teleport" }, screen)).toThrow("unknown action type 'teleport'");
    expect(() => parseComputerAction({ type: "click", x: 1, y: 1, button: "back" }, screen)).toThrow("button must be one of left, right, middle");
    expect(() => parseComputerAction({ type: "type", text: "" }, screen)).toThrow("text must be a non-empty string");
    expect(() => parseComputerAction({ type: "type", text: "x".repeat(2001) }, screen)).toThrow("at most 2000 characters");
    expect(() => parseComputerAction({ type: "wait", ms: 60_000 }, screen)).toThrow("ms must be an integer from 0 to 10000");
    expect(() => parseComputerAction({ type: "scroll", x: 1, y: 1, direction: "sideways" }, screen)).toThrow("direction must be one of up, down, left, right");
    expect(() => parseComputerAction(null, screen)).toThrow("an action must be an object");
  });
});

describe("normalizeKeyCombos", () => {
  it("maps common spellings to X keysyms, one combo per space-separated chord", () => {
    expect(normalizeKeyCombos("ctrl+s")).toEqual(["ctrl+s"]);
    expect(normalizeKeyCombos("Control+Shift+T")).toEqual(["ctrl+shift+T"]);
    expect(normalizeKeyCombos("cmd+a")).toEqual(["super+a"]);
    expect(normalizeKeyCombos("Enter")).toEqual(["Return"]);
    expect(normalizeKeyCombos("esc")).toEqual(["Escape"]);
    expect(normalizeKeyCombos("ctrl+x ctrl+s")).toEqual(["ctrl+x", "ctrl+s"]);
    expect(normalizeKeyCombos("PageDown")).toEqual(["Next"]);
    expect(normalizeKeyCombos("arrowup")).toEqual(["Up"]);
    expect(normalizeKeyCombos("F5")).toEqual(["F5"]);
    expect(normalizeKeyCombos("alt+F4")).toEqual(["alt+F4"]);
  });

  it("refuses characters a keysym cannot hold and too many chords", () => {
    expect(() => normalizeKeyCombos("ctrl+;rm")).toThrow("not a key name");
    expect(() => normalizeKeyCombos("")).toThrow("keys must name at least one key");
    expect(() => normalizeKeyCombos("a b c d e f g h i")).toThrow("at most 8 chords");
    expect(() => normalizeKeyCombos("ctrl+")).toThrow("not a key name");
  });
});
