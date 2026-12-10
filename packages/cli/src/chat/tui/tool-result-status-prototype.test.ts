import { describe, expect, it } from "vitest";
import { deriveToolResultState, deriveTuiToolState } from "./tool-result-status.js";

describe("NPR tool result receipt ownership", () => {
  it.each(["exitCode", "exit_code", "code", "status"])("ignores inherited numeric %s failure", (key) => {
    const content = Object.create({ [key]: 7 });
    expect(deriveToolResultState({ name: "shell", ok: true, content })).toBe("ok");
  });

  it.each(["exitCode", "exit_code", "code"])("does not let inherited %s success mask an own failure", (key) => {
    const content = Object.assign(Object.create({ [key]: 0 }), { status: "exit code 7" });
    expect(deriveToolResultState({ name: "shell", ok: true, content })).toBe("failed");
  });

  it.each([
    ["shell", "exit code 1"],
    ["terminal_exec", "exit code 7"],
    ["web_fetch", "curl exit 22"],
  ])("ignores inherited textual status for %s", (name, status) => {
    const content = Object.create({ status });
    expect(deriveToolResultState({ name, ok: true, content })).toBe("ok");
  });

  it("does not invoke an inherited status accessor", () => {
    const content = Object.create({ get status(): never { throw new Error("prototype status was read"); } });
    expect(deriveToolResultState({ name: "shell", ok: true, content })).toBe("ok");
    expect(deriveToolResultState({ name: "web_fetch", ok: true, content })).toBe("ok");
  });

  it.each(["raw", "output"] as const)("ignores polluted Object.prototype status on a parsed %s receipt", (field) => {
    const prior = Object.getOwnPropertyDescriptor(Object.prototype, "status");
    let state: string;
    try {
      Object.defineProperty(Object.prototype, "status", { configurable: true, value: "exit code 7" });
      state = deriveTuiToolState({ name: "shell", state: "ok", [field]: "{}" });
    } finally {
      if (prior === undefined) Reflect.deleteProperty(Object.prototype, "status");
      else Object.defineProperty(Object.prototype, "status", prior);
    }
    expect(state!).toBe("ok");
  });

  it.each(["exitCode", "exit_code", "code", "status"])("still recognizes own numeric %s codes", (key) => {
    for (const code of [0, "0", 7, "7"]) {
      const content = Object.assign(Object.create({ [key]: 99 }), { [key]: code });
      expect(deriveToolResultState({ name: "shell", ok: true, content })).toBe(Number(code) === 0 ? "ok" : "failed");
    }
  });

  it.each([["shell", "exit code 7"], ["web_fetch", "curl exit 22"]])("still recognizes an own textual %s failure", (name, status) => {
    expect(deriveToolResultState({ name, ok: true, content: { status } })).toBe("failed");
  });
});
