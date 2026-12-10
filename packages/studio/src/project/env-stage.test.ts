// StudioEnvironment.stage: values held for one child and never written to the target environment. They are declared
// (so every redactor masks them), they conflict with a different value for the same name like an applied one, the
// shell's value wins, and `staged()` is what a child that names them is started with.
import { describe, expect, it } from "vitest";
import { StudioEnvironment } from "./env.js";

describe("StudioEnvironment.stage", () => {
  it("holds the values without writing the target, and declares them", () => {
    const target: NodeJS.ProcessEnv = {};
    const environment = new StudioEnvironment(target);
    environment.stage({ STAGED_NAME: "staged-synthetic-value" }, "LangGraph env");
    expect(Object.hasOwn(target, "STAGED_NAME")).toBe(false);
    expect(environment.staged()).toEqual({ STAGED_NAME: "staged-synthetic-value" });
    expect(environment.secretValues()).toContain("staged-synthetic-value");
  });

  it("lets the shell win: a name the target already has is declared but not staged", () => {
    const environment = new StudioEnvironment({ SHELL_NAME: "shell-synthetic-value" });
    environment.stage({ SHELL_NAME: "staged-synthetic-value" }, "LangGraph env");
    expect(environment.staged()).toEqual({});
    expect(environment.secretValues()).toContain("staged-synthetic-value");
  });

  it("refuses a different value for a name another source already set or staged, setting nothing", () => {
    const environment = new StudioEnvironment({});
    environment.apply({ APPLIED_NAME: "applied-synthetic-value" }, "The project env");
    expect(() => environment.stage({ APPLIED_NAME: "other-synthetic-value" }, "LangGraph env")).toThrow(/already set/);
    environment.stage({ STAGED_NAME: "staged-synthetic-value" }, "LangGraph env");
    expect(() => environment.apply({ STAGED_NAME: "other-synthetic-value" }, "Entry x")).toThrow(/already set/);
    expect(() => environment.stage({ STAGED_NAME: "other-synthetic-value" }, "Another")).toThrow(/already set/);
    expect(environment.staged()).toEqual({ STAGED_NAME: "staged-synthetic-value" });
  });

  it("keeps one load's staged values to its own environment: another environment on the same target never sees them, and staged() is a copy", () => {
    const target: NodeJS.ProcessEnv = {};
    const first = new StudioEnvironment(target);
    const second = new StudioEnvironment(target);
    first.stage({ STAGED_NAME: "staged-synthetic-value" }, "LangGraph env of entry one");
    expect(second.staged()).toEqual({});
    expect(Object.hasOwn(target, "STAGED_NAME")).toBe(false);
    (first.staged() as Record<string, string>)["STAGED_NAME"] = "tampered";
    expect(first.staged()).toEqual({ STAGED_NAME: "staged-synthetic-value" });
  });
});
