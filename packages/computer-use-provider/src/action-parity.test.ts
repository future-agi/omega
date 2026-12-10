import type { ToolExecutionContext } from "@omega/core";
import { describe, expect, it } from "vitest";

import { MAX_HOLD_KEY_SECONDS, parseComputerAction } from "./actions.js";
import { ComputerUseController } from "./controller.js";
import { parseAnthropicComputerAction } from "./native-anthropic.js";
import { parseOpenAIComputerAction } from "./native-openai.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";
import { createComputerUseTools } from "./tools.js";

const screen = { width: 1280, height: 800 };
const point = { x: 12, y: 34 };
const coordinate = [point.x, point.y];

describe("computer action parity", () => {
  it.each(["cursor_position", "left_mouse_down", "left_mouse_up"])("accepts %s at the current pointer position", (type) => {
    expect(parseComputerAction({ type }, screen)).toEqual({ type });
    expect(parseAnthropicComputerAction(type, {}, screen)).toEqual([{ type }]);
  });

  it("preserves fractional hold durations in seconds and accepts the inclusive cap", () => {
    expect(MAX_HOLD_KEY_SECONDS).toBe(10);
    for (const duration of [0.25, MAX_HOLD_KEY_SECONDS]) {
      const action = { type: "hold_key", key: "a", duration };
      expect(parseComputerAction(action, screen)).toEqual(action);
      expect(parseAnthropicComputerAction("hold_key", { text: "a", duration }, screen)).toEqual([action]);
    }
  });

  it("rejects holds without a finite in-range duration", () => {
    for (const duration of [undefined, "1", -1, NaN, Infinity, 10.001]) {
      expect(() => parseComputerAction({ type: "hold_key", key: "a", duration }, screen)).toThrow(/duration|seconds/i);
      expect(() => parseAnthropicComputerAction("hold_key", { text: "a", duration }, screen)).toThrow(/duration|seconds/i);
    }
  });

  it("refuses an unrecognized held key even when it looks like a keysym", () => {
    const known = { type: "hold_key", key: "F5", duration: 1 };
    expect(parseComputerAction(known, screen)).toEqual(known);
    const key = "NotARealKeyName";
    expect(() => parseComputerAction({ type: "hold_key", key, duration: 1 }, screen)).toThrow();
    expect(() => parseAnthropicComputerAction("hold_key", { text: key, duration: 1 }, screen)).toThrow();
  });

  it("keeps the modifiers on a triple click and normalizes their aliases", () => {
    const expected = { type: "click", ...point, clicks: 3, button: "left", modifiers: ["ctrl", "shift"] };
    expect(parseComputerAction({ type: "click", ...point, clicks: 3, modifiers: ["Control", "Shift"] }, screen)).toEqual(expected);
    expect(parseAnthropicComputerAction("triple_click", { coordinate, text: "Control+Shift" }, screen)).toEqual([expected]);
  });

  it("keeps the modifiers on each scroll action, including both axes of one OpenAI call", () => {
    const down = { type: "scroll", ...point, direction: "down", amount: 1, modifiers: ["alt"] };
    expect(parseComputerAction({ ...down, modifiers: ["Option"] }, screen)).toEqual(down);
    expect(parseAnthropicComputerAction("scroll", { coordinate, scroll_direction: "down", scroll_amount: 1, text: "Option" }, screen)).toEqual([down]);
    expect(parseOpenAIComputerAction({ type: "scroll", ...point, scroll_x: -200, scroll_y: 100, keys: ["ALT"] }, screen)).toEqual([
      down, { ...down, direction: "left", amount: 2 }
    ]);
  });

  it("refuses non-modifiers and malformed modifier lists instead of performing a plain mouse action", () => {
    for (const modifiers of [["shift", "a"], ["NotAModifier"], "shift", [1]]) {
      expect(() => parseComputerAction({ type: "click", ...point, modifiers }, screen)).toThrow();
      expect(() => parseComputerAction({ type: "scroll", ...point, direction: "up", modifiers }, screen)).toThrow();
      expect(() => parseOpenAIComputerAction({ type: "click", ...point, keys: modifiers }, screen)).toThrow();
    }
    expect(() => parseAnthropicComputerAction("scroll", { coordinate, scroll_direction: "down", text: "NotAModifier" }, screen)).toThrow();
  });

  it("still validates coordinates on modifier-held actions", () => {
    expect(() => parseAnthropicComputerAction("triple_click", { coordinate: [screen.width, 0], text: "shift" }, screen)).toThrow(/coordinate|\bx\b/);
    expect(() => parseOpenAIComputerAction({ type: "scroll", x: 0, y: -1, scroll_y: 100, keys: ["ALT"] }, screen)).toThrow(/\by\b/);
  });
});

describe("generic computer mouse tools", () => {
  function setup() {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const tools = createComputerUseTools(controller);
    const click = tools.find((tool) => tool.name === "computer_click")!;
    const scroll = tools.find((tool) => tool.name === "computer_scroll")!;
    return { desktop, click, scroll, context: {} as ToolExecutionContext };
  }

  it("advertises modifiers on click and scroll and passes them to the desktop", async () => {
    const { desktop, click, scroll, context } = setup();
    for (const tool of [click, scroll]) expect(tool.inputSchema.properties).toHaveProperty("modifiers");
    const args = { ...point, modifiers: ["SHIFT"] };
    await click.execute(args, context);
    await scroll.execute({ ...args, direction: "left", amount: 2 }, context);
    expect(desktop.performed).toEqual([
      { type: "click", ...point, button: "left", clicks: 1, modifiers: ["shift"] },
      { type: "scroll", ...point, direction: "left", amount: 2, modifiers: ["shift"] }
    ]);
  });

  it("advertises a click count and performs one action for each count from one through three", async () => {
    const { click, context, desktop } = setup();
    expect(click.inputSchema.properties).toHaveProperty("clicks");
    for (const clicks of [1, 2, 3]) await click.execute({ ...point, clicks }, context);
    expect(desktop.performed).toEqual([1, 2, 3].map((clicks) => ({ type: "click", ...point, button: "left", clicks })));
  });

  it("does not turn an invalid count into a single click", async () => {
    const { click, context, desktop } = setup();
    for (const clicks of [0, 4, 1.5, "3"]) await expect(click.execute({ ...point, clicks }, context)).rejects.toThrow();
    expect(desktop.performed).toEqual([]);
  });
});
