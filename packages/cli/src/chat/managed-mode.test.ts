import { describe, expect, it } from "vitest";
import { modeInForce, nextPermittedMode } from "./managed-mode.js";
import type { ManagedSettings } from "./managed-settings.js";

const steps = (settings: ManagedSettings): readonly string[] => {
  const seen = ["default" as const, "auto-edit" as const, "plan" as const, "full-access" as const];
  return seen.map((mode) => nextPermittedMode(settings, mode));
};

describe("the permission mode under managed settings", () => {
  it("steps through the three modes when nothing is forbidden", () => {
    expect(steps({})).toEqual(["auto-edit", "plan", "default", "default"]);
  });

  it("never steps to a forbidden mode", () => {
    expect(steps({ modes: { disableAutoEditMode: true } })).toEqual([
      "plan",
      "plan",
      "default",
      "default",
    ]);
    expect(steps({ modes: { allowedModes: ["plan"] } })).toEqual(["plan", "plan", "plan", "plan"]);
    expect(steps({ modes: { allowedModes: ["full-access"] } })).toEqual([
      "plan",
      "plan",
      "plan",
      "full-access",
    ]);
  });

  it("names the mode the approval gate falls back to", () => {
    const noEdits: ManagedSettings = {
      modes: { disableAutoEditMode: true, disableFullAccessMode: true },
    };
    expect(modeInForce(noEdits, "auto-edit")).toBe("default");
    expect(modeInForce(noEdits, "full-access")).toBe("default");
    expect(modeInForce(noEdits, "plan")).toBe("plan");
    expect(modeInForce({ modes: { allowedModes: ["plan"] } }, "default")).toBe("plan");
  });
});
