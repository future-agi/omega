/**
 * The `xdotool` command line for each input action. Pure: it builds an argument vector and runs
 * nothing, so the mapping is tested without a display.
 *
 * Every pointer action moves first with `--sync` (wait until the pointer is there), so the app under
 * the pointer sees it arrive before the press. Text goes after `--`, so text that starts with a dash
 * is typed, not read as an option.
 */
import { normalizeKeyCombos, type ComputerAction, type ComputerMouseButton, type ComputerScrollDirection } from "./actions.js";

/** The X button number of each mouse button. */
export const XDOTOOL_BUTTON: Readonly<Record<ComputerMouseButton, string>> = { left: "1", middle: "2", right: "3" };
const WHEEL_BUTTON: Readonly<Record<ComputerScrollDirection, string>> = { up: "4", down: "5", left: "6", right: "7" };
/** Delay between the presses of a double or triple click, in milliseconds. */
const CLICK_DELAY_MS = "80";
/** Delay between typed characters, in milliseconds: slow enough for X toolkit text widgets. */
export const XDOTOOL_TYPE_DELAY_MS = 12;
/** Steps a drag takes between its ends, so apps that track motion see it. */
const DRAG_STEPS = 2;

/**
 * The `xdotool` argument vector for a single-command input action. Returns `undefined` for
 * observations, provider-managed actions, and scoped inputs that need independent release commands.
 */
export function xdotoolCommand(action: ComputerAction): string[] | undefined {
  switch (action.type) {
    case "click":
      if (Object.hasOwn(action, "modifiers") && action.modifiers !== undefined) return undefined;
      return [
        "xdotool", "mousemove", "--sync", String(action.x), String(action.y),
        "click", "--repeat", String(action.clicks), "--delay", CLICK_DELAY_MS, XDOTOOL_BUTTON[action.button]
      ];
    case "move":
      return ["xdotool", "mousemove", "--sync", String(action.x), String(action.y)];
    case "drag": {
      const button = XDOTOOL_BUTTON[action.button];
      const argv = ["xdotool", "mousemove", "--sync", String(action.from.x), String(action.from.y), "mousedown", button, "sleep", "0.05"];
      for (let step = 1; step <= DRAG_STEPS; step += 1) {
        const x = Math.round(action.from.x + ((action.to.x - action.from.x) * step) / DRAG_STEPS);
        const y = Math.round(action.from.y + ((action.to.y - action.from.y) * step) / DRAG_STEPS);
        argv.push("mousemove", "--sync", String(x), String(y), "sleep", "0.05");
      }
      argv.push("mouseup", button);
      return argv;
    }
    case "type":
      return ["xdotool", "type", "--delay", String(XDOTOOL_TYPE_DELAY_MS), "--", action.text];
    case "key":
      return ["xdotool", "key", "--clearmodifiers", "--delay", "40", "--", ...normalizeKeyCombos(action.keys)];
    case "scroll":
      if (Object.hasOwn(action, "modifiers") && action.modifiers !== undefined) return undefined;
      return [
        "xdotool", "mousemove", "--sync", String(action.x), String(action.y),
        "click", "--repeat", String(action.amount), "--delay", "40", WHEEL_BUTTON[action.direction]
      ];
    case "cursor_position":
    case "hold_key":
    case "left_mouse_down":
    case "left_mouse_up":
    case "screenshot":
    case "zoom":
    case "wait":
    case "open_app":
    case "open_url":
      return undefined;
  }
}
