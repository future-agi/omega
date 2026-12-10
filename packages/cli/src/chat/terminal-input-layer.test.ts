import { describe, expect, it } from "vitest";
import {
  describeTerminalInputLayer,
  resolveTerminalInputLayer,
  terminalAcceptsKeyboardInput
} from "./terminal-input-layer.js";

describe("terminal input layer (OMEGA-QA-042)", () => {
  it("reports the Ink TUI as having live keyboard input even though readline is not in play", () => {
    // The exact shape the TUI passes: raw-mode keys, no readline.
    const layer = resolveTerminalInputLayer({ isTty: true, usingReadline: false, inputLayer: "ink" });
    expect(layer).toBe("ink");
    expect(terminalAcceptsKeyboardInput(layer)).toBe(true);
    expect(describeTerminalInputLayer(layer)).toContain("live keyboard input");
    expect(describeTerminalInputLayer(layer)).not.toContain("limited");
  });

  it("leaves line mode's readline answer exactly as it was", () => {
    expect(resolveTerminalInputLayer({ isTty: true, usingReadline: true })).toBe("readline");
    expect(describeTerminalInputLayer("readline")).toContain("ready");
  });

  it("still reports a piped or redirected stdin as limited", () => {
    expect(resolveTerminalInputLayer({ isTty: false, usingReadline: false })).toBe("none");
    expect(resolveTerminalInputLayer({ isTty: true, usingReadline: false })).toBe("none");
    expect(terminalAcceptsKeyboardInput("none")).toBe(false);
    expect(describeTerminalInputLayer("none")).toContain("no live keyboard input");
  });
});
