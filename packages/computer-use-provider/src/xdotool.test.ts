import { describe, expect, it } from "vitest";

import { xdotoolCommand } from "./xdotool.js";

describe("xdotoolCommand", () => {
  it("moves before every click so the app sees the pointer arrive", () => {
    expect(xdotoolCommand({ type: "click", x: 10, y: 20, button: "left", clicks: 1 })).toEqual(
      ["xdotool", "mousemove", "--sync", "10", "20", "click", "--repeat", "1", "--delay", "80", "1"]
    );
    expect(xdotoolCommand({ type: "click", x: 5, y: 6, button: "right", clicks: 2 })).toEqual(
      ["xdotool", "mousemove", "--sync", "5", "6", "click", "--repeat", "2", "--delay", "80", "3"]
    );
  });

  it("drags with the button held across the move", () => {
    expect(xdotoolCommand({ type: "drag", from: { x: 1, y: 2 }, to: { x: 30, y: 40 }, button: "left" })).toEqual([
      "xdotool", "mousemove", "--sync", "1", "2", "mousedown", "1", "sleep", "0.05",
      "mousemove", "--sync", "16", "21", "sleep", "0.05", "mousemove", "--sync", "30", "40", "sleep", "0.05", "mouseup", "1"
    ]);
  });

  it("types text after an end-of-options marker so a leading dash is text", () => {
    expect(xdotoolCommand({ type: "type", text: "-rf hello" })).toEqual(["xdotool", "type", "--delay", "12", "--", "-rf hello"]);
  });

  it("presses normalized chords and scrolls with wheel buttons", () => {
    expect(xdotoolCommand({ type: "key", keys: "cmd+s Enter" })).toEqual(["xdotool", "key", "--clearmodifiers", "--delay", "40", "--", "super+s", "Return"]);
    expect(xdotoolCommand({ type: "scroll", x: 100, y: 200, direction: "down", amount: 3 })).toEqual(
      ["xdotool", "mousemove", "--sync", "100", "200", "click", "--repeat", "3", "--delay", "40", "5"]
    );
    expect(xdotoolCommand({ type: "scroll", x: 1, y: 1, direction: "left", amount: 1 })?.at(-1)).toBe("6");
    expect(xdotoolCommand({ type: "move", x: 7, y: 8 })).toEqual(["xdotool", "mousemove", "--sync", "7", "8"]);
  });

  it("has no command for actions the provider carries out itself", () => {
    expect(xdotoolCommand({ type: "wait", ms: 10 })).toBeUndefined();
    expect(xdotoolCommand({ type: "screenshot" })).toBeUndefined();
    expect(xdotoolCommand({ type: "open_app", app: "editor" })).toBeUndefined();
  });
});
