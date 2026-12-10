import { describe, expect, it } from "vitest";
import { chatRichEnabled, createDefaultChatOperatorState, formatOperatorOneLine, operatorSnapshot } from "../operator-state.js";
import { applyTuiDisplayPreferences } from "./display-preferences.js";

describe("applyTuiDisplayPreferences (F30 — the screen's settings are the ones receipts report)", () => {
  it("writes theme, vim (and the keymap that names it), verbose and raw into the operator state", () => {
    const state = createDefaultChatOperatorState();
    expect(formatOperatorOneLine(operatorSnapshot(state))).toContain("theme=auto");
    applyTuiDisplayPreferences(state, { theme: "nebula", vim: true, verbose: true, raw: true });
    const line = formatOperatorOneLine(operatorSnapshot(state));
    expect(line).toContain("theme=nebula");
    expect(line).toContain("keymap=vim");
    expect(line).toContain("verbose=on");
    expect(line).toContain("raw=on");
    expect(state.vimMode).toBe(true);
  });

  it("turning them back off restores the default keymap and rich rendering", () => {
    const state = createDefaultChatOperatorState();
    applyTuiDisplayPreferences(state, { theme: "plain", vim: true, verbose: true, raw: true });
    expect(chatRichEnabled(true, state)).toBe(false); // a plain / raw screen renders receipts plain too
    applyTuiDisplayPreferences(state, { theme: "forge", vim: false, verbose: false, raw: false });
    expect(state.keymap).toBe("default");
    expect(state.vimMode).toBe(false);
    expect(chatRichEnabled(true, state)).toBe(true);
    expect(formatOperatorOneLine(operatorSnapshot(state))).toContain("theme=forge");
  });

  it("touches nothing but the four display settings", () => {
    const state = createDefaultChatOperatorState();
    state.permissionMode = "plan";
    state.statusline = false;
    state.approvedCommandPrefixes.push("npm test");
    applyTuiDisplayPreferences(state, { theme: "ice", vim: false, verbose: true, raw: false });
    expect(state.permissionMode).toBe("plan");
    expect(state.statusline).toBe(false);
    expect(state.approvedCommandPrefixes).toEqual(["npm test"]);
  });
});
