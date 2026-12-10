import { describe, expect, it } from "vitest";

import { normalizeKeyCombos, parseComputerAction, type ComputerAction } from "./actions.js";
import { ComputerUseController } from "./controller.js";
import { computerActionRisk, decideComputerAction, type ComputerUsePolicy } from "./policy.js";
import { describeComputerAction } from "./session-record.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

const screen = { width: 1280, height: 800 };
const decide = (action: ComputerAction, policy: ComputerUsePolicy) => decideComputerAction({ action, policy, takeoverActive: false, desktopApps: [] });

const hold: ComputerAction = { type: "hold_key", key: "a", duration: 1 };
const down: ComputerAction = { type: "left_mouse_down" };
const up: ComputerAction = { type: "left_mouse_up", x: 1, y: 2 };
const ctrlScroll: ComputerAction = { type: "scroll", x: 1, y: 2, direction: "down", amount: 1, modifiers: ["ctrl"] };
const shiftClick: ComputerAction = { type: "click", x: 1, y: 2, button: "left", clicks: 1, modifiers: ["shift"] };

describe("a policy written before the new inputs existed", () => {
  it("denies the new variants of the action types it denies", () => {
    const observeOnly: ComputerUsePolicy = { deniedActions: ["click", "drag", "move", "type", "key", "scroll", "open_app"] };
    for (const action of [hold, down, up, ctrlScroll, shiftClick]) expect(decide(action, observeOnly).verdict).toBe("deny");
    expect(decide({ type: "cursor_position" }, observeOnly).verdict).toBe("allow");

    expect(decide(hold, { deniedActions: ["key"] })).toMatchObject({ verdict: "deny", reason: "'key' actions are not allowed by this policy" });
    expect(decide(ctrlScroll, { deniedActions: ["key"] }).verdict).toBe("deny");
    expect(decide({ ...ctrlScroll, modifiers: [] } as ComputerAction, { deniedActions: ["key"] }).verdict).toBe("allow");
    for (const denied of ["click", "drag"] as const) {
      expect(decide(down, { deniedActions: [denied] }).verdict).toBe("deny");
      expect(decide(up, { deniedActions: [denied] }).verdict).toBe("deny");
    }
  });

  it("keeps the risk it set for the older type as a floor", () => {
    expect(computerActionRisk(hold, { risk: { key: "high" } })).toBe("high");
    expect(decide(hold, { risk: { key: "high" } }).verdict).toBe("ask");
    expect(computerActionRisk(down, { risk: { click: "critical" } })).toBe("critical");
    expect(computerActionRisk(up, { risk: { drag: "high" } })).toBe("high");
    expect(computerActionRisk(ctrlScroll, { risk: { key: "high", scroll: "low" } })).toBe("high");
    expect(computerActionRisk(hold, { risk: { hold_key: "low" } })).toBe("medium");
  });

  it("refuses a denied hold before the desktop sees any input", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { deniedActions: ["key", "click"] } });
    for (const action of [hold, down, up]) await expect(controller.perform(action)).rejects.toThrow(/not allowed/);
    expect(desktop.performed).toEqual([]);
  });
});

describe("modifier-held scroll", () => {
  it("is at least medium risk, so a medium threshold asks about it", () => {
    expect(computerActionRisk({ type: "scroll", x: 1, y: 2, direction: "down", amount: 1 })).toBe("low");
    expect(computerActionRisk(ctrlScroll)).toBe("medium");
    expect(decide(ctrlScroll, { approvalThreshold: "medium" }).verdict).toBe("ask");
    expect(computerActionRisk({ ...ctrlScroll, modifiers: ["super"] })).toBe("high");
  });
});

describe("key names", () => {
  it("refuses a keysym that names no key", () => {
    for (const keys of ["Retun", "ctrl+Retun", "Return Escpe", "NotARealKeyName"]) {
      expect(() => normalizeKeyCombos(keys)).toThrow(/not a key name/);
      expect(() => parseComputerAction({ type: "key", keys }, screen)).toThrow(/not a key name/);
    }
  });

  it("keeps the aliases and raw keysyms that already worked", () => {
    expect(normalizeKeyCombos("Enter cmd+s PageDown arrowup ESC CTRL+A")).toEqual(["Return", "super+s", "Next", "Up", "Escape", "ctrl+A"]);
    expect(normalizeKeyCombos("Control_L+Alt_L+Delete Shift_L+Tab alt+F4 f5 KP_Enter ctrl+minus BackSpace Page_Up")).toEqual([
      "Control_L+Alt_L+Delete", "Shift_L+Tab", "alt+F4", "F5", "KP_Enter", "ctrl+minus", "BackSpace", "Page_Up"
    ]);
  });
});

describe("modifier lists", () => {
  it("reads only the indexed entries the length counts, not a caller's iterator", () => {
    const modifiers = ["shift"];
    Object.defineProperty(modifiers, Symbol.iterator, {
      value: function* () { yield* ["shift", "ctrl", "alt", "super", "Hyper_L"]; }
    });
    expect(parseComputerAction({ type: "click", x: 1, y: 2, modifiers }, screen)).toEqual({
      type: "click", x: 1, y: 2, button: "left", clicks: 1, modifiers: ["shift"]
    });
  });

  it("refuses an entry that is not plain data", () => {
    const modifiers: string[] = [];
    let reads = 0;
    Object.defineProperty(modifiers, 0, { enumerable: true, get: () => (reads++ === 0 ? "shift" : "super") });
    expect(() => parseComputerAction({ type: "scroll", x: 1, y: 2, direction: "up", modifiers }, screen)).toThrow(/modifier/);
  });
});

describe("the session record's pointer press description", () => {
  it("names a position only when the action itself carries one", () => {
    const inherited = Object.assign(Object.create({ x: 5, y: 6 }) as object, { type: "left_mouse_down" }) as ComputerAction;
    expect(describeComputerAction(inherited)).toBe("left_mouse_down");
    expect(describeComputerAction({ type: "left_mouse_up", x: 5, y: 6 })).toBe("left_mouse_up 5,6");
  });
});
