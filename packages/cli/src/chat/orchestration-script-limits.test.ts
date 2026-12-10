import { OMEGA_FAN_OUT_MAX_CONCURRENCY } from "@omega/core";
import { describe, expect, it } from "vitest";

const load = () => import("./orchestration-script-limits.js");

describe("resolveOrchestrationScriptLimits", () => {
  it("uses the defaults and the hard maxima as ceilings when no env is set", async () => {
    const { resolveOrchestrationScriptLimits, ORCHESTRATION_SCRIPT_DEFAULTS, ORCHESTRATION_SCRIPT_MAXIMA } = await load();
    expect(ORCHESTRATION_SCRIPT_DEFAULTS).toEqual({ maxConcurrency: 4, maxAgents: 100, maxItems: 256, stepTimeoutMs: 1000 });
    expect(ORCHESTRATION_SCRIPT_MAXIMA).toEqual({ maxConcurrency: 32, maxAgents: 1000, maxItems: 4096, stepTimeoutMs: 5000 });
    expect(ORCHESTRATION_SCRIPT_MAXIMA.maxConcurrency).toBe(OMEGA_FAN_OUT_MAX_CONCURRENCY);
    expect(resolveOrchestrationScriptLimits({})).toEqual({
      maxConcurrency: 4, maxAgents: 100, maxItems: 256, stepTimeoutMs: 1000,
      ceilings: { maxConcurrency: 32, maxAgents: 1000, maxItems: 4096 }
    });
  });

  it("lets tool input lower a cap and clamps input above the ceiling", async () => {
    const { resolveOrchestrationScriptLimits } = await load();
    const limits = resolveOrchestrationScriptLimits(
      { OMEGA_ORCHESTRATION_SCRIPT_CONCURRENCY: "2", OMEGA_ORCHESTRATION_SCRIPT_MAX_AGENTS: "20" },
      { maxConcurrency: 8, maxAgents: 5, maxItems: 9999 }
    );
    expect(limits).toMatchObject({ maxConcurrency: 2, maxAgents: 5, maxItems: 4096 });
    expect(limits.ceilings).toEqual({ maxConcurrency: 2, maxAgents: 20, maxItems: 4096 });
  });

  it.each([
    ["OMEGA_ORCHESTRATION_SCRIPT_CONCURRENCY", "64"],
    ["OMEGA_ORCHESTRATION_SCRIPT_CONCURRENCY", "0"],
    ["OMEGA_ORCHESTRATION_SCRIPT_MAX_AGENTS", "5000"],
    ["OMEGA_ORCHESTRATION_SCRIPT_MAX_AGENTS", "1.5"],
    ["OMEGA_ORCHESTRATION_SCRIPT_MAX_ITEMS", "abc"],
    ["OMEGA_ORCHESTRATION_SCRIPT_MAX_ITEMS", "4097"]
  ])("throws a RangeError naming %s=%s", async (name, value) => {
    const { resolveOrchestrationScriptLimits } = await load();
    expect(() => resolveOrchestrationScriptLimits({ [name]: value })).toThrow(RangeError);
    expect(() => resolveOrchestrationScriptLimits({ [name]: value })).toThrow(new RegExp(name));
  });

  it("bounds the per-evaluation timeout to 100-5000 ms", async () => {
    const { resolveOrchestrationScriptLimits } = await load();
    expect(resolveOrchestrationScriptLimits({}, { stepTimeoutMs: 50 }).stepTimeoutMs).toBe(100);
    expect(resolveOrchestrationScriptLimits({}, { stepTimeoutMs: 9000 }).stepTimeoutMs).toBe(5000);
  });

  it("names the cap, its value, the ceiling and the env var in a cap message", async () => {
    const { resolveOrchestrationScriptLimits, orchestrationCapMessage } = await load();
    const limits = resolveOrchestrationScriptLimits({}, { maxAgents: 5 });
    const message = orchestrationCapMessage("maxAgents", limits);
    expect(message).toContain("maxAgents");
    expect(message).toContain("5");
    expect(message).toContain("1000");
    expect(message).toContain("OMEGA_ORCHESTRATION_SCRIPT_MAX_AGENTS");
  });
});

describe("ORCHESTRATION_CHILD_OS_LIMITS and the wall-clock bound", () => {
  it("pins the OS limits of the confined child", async () => {
    const { ORCHESTRATION_CHILD_OS_LIMITS, ORCHESTRATION_CHILD_WALL_CLOCK_MS } = await load();
    expect(ORCHESTRATION_CHILD_OS_LIMITS).toEqual({
      cpuSeconds: 60,
      addressSpaceBytes: 512 * 1024 * 1024,
      openFiles: 32,
      processes: 8,
      memoryBytes: 256 * 1024 * 1024
    });
    expect(Object.isFrozen(ORCHESTRATION_CHILD_OS_LIMITS)).toBe(true);
    expect(ORCHESTRATION_CHILD_WALL_CLOCK_MS).toBe(60 * 60_000);
  });
});

describe("orchestrationScriptsSwitchedOff", () => {
  it.each(["0", "false", "off", "no", "OFF", " No ", "False"])("is off for OMEGA_ORCHESTRATION_SCRIPTS=%j", async (value) => {
    const { orchestrationScriptsSwitchedOff } = await load();
    expect(orchestrationScriptsSwitchedOff({ OMEGA_ORCHESTRATION_SCRIPTS: value }, [])).toBe(true);
  });

  it.each([undefined, "", "1", "true", "on", "yes", "00", "disabled"])("is not off for OMEGA_ORCHESTRATION_SCRIPTS=%j", async (value) => {
    const { orchestrationScriptsSwitchedOff } = await load();
    expect(orchestrationScriptsSwitchedOff({ OMEGA_ORCHESTRATION_SCRIPTS: value }, ["node", "omega"])).toBe(false);
  });

  it("is off for --no-orchestration-scripts whatever the env says", async () => {
    const { orchestrationScriptsSwitchedOff } = await load();
    expect(orchestrationScriptsSwitchedOff({ OMEGA_ORCHESTRATION_SCRIPTS: "1" }, ["node", "omega", "--orchestration-scripts", "--no-orchestration-scripts"])).toBe(true);
    expect(orchestrationScriptsSwitchedOff({}, ["--no-orchestration-scripts=1"])).toBe(false);
  });
});
