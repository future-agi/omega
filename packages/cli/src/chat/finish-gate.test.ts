import { describe, expect, it } from "vitest";
import { augmentArgsWithConfig, pickChatConfig } from "./config.js";
import {
  chatFinishGateSetting,
  chatReliabilityGuardOption,
  withoutNoFinishGateFlag,
} from "./finish-gate.js";

describe("the finish gate's settings", () => {
  it("takes the launch flag off the arguments, but not out of the prompt", () => {
    expect(withoutNoFinishGateFlag(["--json", "--no-finish-gate", "fix it"])).toEqual([
      "--json",
      "fix it",
    ]);
    expect(withoutNoFinishGateFlag(["--json", "fix it"])).toBeUndefined();
    expect(withoutNoFinishGateFlag(["--", "--no-finish-gate"])).toBeUndefined();
    expect(withoutNoFinishGateFlag(["--no-finish-gate", "--", "--no-finish-gate"])).toEqual([
      "--",
      "--no-finish-gate",
    ]);
  });

  it("is read from the environment, then from the config's arguments", () => {
    expect(chatFinishGateSetting([], {})).toBeUndefined();
    expect(chatFinishGateSetting(["--no-finish-gate"], {})).toBe("off");
    expect(chatFinishGateSetting(["--finish-gate-on"], {})).toBe("on");
    expect(chatFinishGateSetting(["--finish-gate-on"], { OMEGA_FINISH_GATE: " OFF " })).toBe("off");
    expect(chatFinishGateSetting(["--no-finish-gate"], { OMEGA_FINISH_GATE: "perhaps" })).toBe(
      "off",
    );
  });

  it("gives the runtime nothing when off, and the reminder about unchecked changes only when on", () => {
    expect(chatReliabilityGuardOption([], { OMEGA_FINISH_GATE: "off" })).toEqual({});
    expect(chatReliabilityGuardOption([], {})).toEqual({
      reliabilityGuard: { remindUnchecked: false },
    });
    expect(chatReliabilityGuardOption([], { OMEGA_FINISH_GATE: "on" })).toEqual({
      reliabilityGuard: { remindUnchecked: true },
    });
  });

  it.each([
    ["off", ["--no-finish-gate"], "off"],
    ["on", ["--finish-gate-on"], "on"],
    ["sometimes", [], undefined],
  ] as const)("config %s", (value, args, setting) => {
    const added = augmentArgsWithConfig([], pickChatConfig({ finishGate: value }), {});
    expect(added).toEqual(args);
    expect(chatFinishGateSetting(added, {})).toBe(setting);
  });

  it("counts only a config's own value, not one it inherits", () => {
    const usual = { reliabilityGuard: { remindUnchecked: false } };
    for (const value of ["off", "on"] as const) {
      const inherited = augmentArgsWithConfig([], Object.create({ finishGate: value }), {});
      expect(inherited).toEqual([]);
      expect(chatReliabilityGuardOption(inherited, {})).toEqual(usual);
      Object.defineProperty(Object.prototype, "finishGate", { value, configurable: true });
      try {
        expect(augmentArgsWithConfig([], {}, {})).toEqual([]);
        expect(augmentArgsWithConfig([], pickChatConfig({}), {})).toEqual([]);
        expect(augmentArgsWithConfig([], { finishGate: "off" }, {})).toEqual(["--no-finish-gate"]);
      } finally {
        Reflect.deleteProperty(Object.prototype, "finishGate");
      }
    }
  });
});
