import { describe, expect, it } from "vitest";
import {
  formatBrowserAutonomyChange,
  formatBrowserAutonomyStatus,
  parseBrowserCommandIntent,
} from "./browser-command-intent.js";
import { resolveTuiSlash } from "./slash.js";

describe("parseBrowserCommandIntent", () => {
  // The P0 itself: a bare `/browser` used to fall through to a toggle.
  it("treats a bare /browser as read-only status", () => {
    expect(parseBrowserCommandIntent("")).toEqual({ kind: "status" });
    expect(parseBrowserCommandIntent("   ")).toEqual({ kind: "status" });
  });

  it("treats a receipt-flag-only /browser as status", () => {
    expect(parseBrowserCommandIntent("", { hasReceiptFlag: true })).toEqual({ kind: "status" });
    expect(parseBrowserCommandIntent("--json", { hasReceiptFlag: true })).toEqual({ kind: "status" });
  });

  it("selects a posture only for a verb that names it", () => {
    for (const verb of ["auto", "on", "autonomous", "AUTO"]) {
      expect(parseBrowserCommandIntent(verb)).toEqual({ kind: "set", autonomy: "auto" });
    }
    for (const verb of ["approve", "ask", "off", "gate"]) {
      expect(parseBrowserCommandIntent(verb)).toEqual({ kind: "set", autonomy: "approve" });
    }
  });

  it("keeps status verbs read-only and toggle explicit", () => {
    for (const verb of ["status", "show", "tools"]) {
      expect(parseBrowserCommandIntent(verb)).toEqual({ kind: "status" });
    }
    expect(parseBrowserCommandIntent("toggle")).toEqual({ kind: "toggle" });
    expect(parseBrowserCommandIntent("flip")).toEqual({ kind: "toggle" });
  });

  it("delegates the registered command's own verbs instead of flipping autonomy", () => {
    for (const verb of ["take", "give", "close", "wat"]) {
      expect(parseBrowserCommandIntent(verb)).toEqual({ kind: "delegate" });
    }
  });

  // The safety property, stated once rather than per-verb: nothing outside the two explicit
  // change intents may mutate the posture, whatever argument arrives.
  it("never returns a mutating intent for an argument it does not recognise", () => {
    const mutating = new Set(["set", "toggle"]);
    for (const tail of ["", "status", "take", "give", "close", "--json", "nonsense", "auto extra"]) {
      const intent = parseBrowserCommandIntent(tail);
      const recognised = ["auto", "on", "autonomous", "approve", "ask", "off", "gate", "toggle", "flip"]
        .includes(tail.trim().toLowerCase().split(/\s+/)[0] ?? "");
      if (!recognised) {
        expect(mutating.has(intent.kind)).toBe(false);
      }
    }
  });
});

describe("/browser routing", () => {
  it("routes a bare /browser to status, not the toggle", () => {
    expect(resolveTuiSlash("/browser")).toEqual({ kind: "browserMode", target: "status" });
  });

  it("routes explicit postures and the explicit toggle", () => {
    expect(resolveTuiSlash("/browser auto")).toEqual({ kind: "browserMode", target: "auto" });
    expect(resolveTuiSlash("/browser approve")).toEqual({ kind: "browserMode", target: "approve" });
    expect(resolveTuiSlash("/browser toggle")).toEqual({ kind: "browserMode", target: "toggle" });
  });

  it("passes the registered command's verbs through to it", () => {
    expect(resolveTuiSlash("/browser take")).toEqual({ kind: "passthrough", text: "/browser take" });
    expect(resolveTuiSlash("/browser close")).toEqual({ kind: "passthrough", text: "/browser close" });
  });
});

describe("browser autonomy copy", () => {
  it("says what the posture is and how to change it, without claiming a change", () => {
    expect(formatBrowserAutonomyStatus("approve")).toContain("browser autonomy: approve");
    expect(formatBrowserAutonomyStatus("approve")).not.toContain("→");
    expect(formatBrowserAutonomyStatus("auto")).toContain("/browser approve");
  });

  it("announces a change with the arrow and the way back", () => {
    expect(formatBrowserAutonomyChange("auto")).toContain("browser autonomy → auto");
    expect(formatBrowserAutonomyChange("auto")).toContain("/browser approve");
    expect(formatBrowserAutonomyChange("approve")).toContain("/browser auto");
  });
});
