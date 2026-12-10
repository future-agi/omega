import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool, type AgentSpec, type ModelProvider, type OmegaRuntimeRunOptions } from "./index.js";

// The deadline's counters, written into a sink the caller passes as `deadlineCounters`, so they survive a run that rejects.
type Counters = { deadlineNudgeFired: number };
const TOTAL = 1_000_000;
const lookup = defineTool({ name: "lookup", description: "Look up.", inputSchema: { type: "object" }, execute: () => ({ ok: true }) });
const spec: AgentSpec = { id: "dl", name: "Deadline", instructions: "Look up.", model: "dl-model", tools: ["lookup"], sandbox: { mode: "none" } };

/** Tool turns, then the answer; before request n is answered the clock moves to `at[n]` of TOTAL. */
function harness(at: readonly number[], provider?: Partial<ModelProvider>) {
  let t = 0;
  let calls = 0;
  const model: ModelProvider = {
    id: "dl-model", supports: ["text"], ...provider,
    async generate() {
      calls += 1;
      t = (at[calls - 1] ?? at.at(-1) ?? 0) * TOTAL;
      return calls < at.length ? { content: "again", toolCalls: [{ id: `c${calls}`, name: "lookup", arguments: { n: calls } }] } : { content: "done" };
    }
  };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(lookup), streaming: "off", maxTurns: 10 });
  const run = (options: Record<string, unknown>) => {
    const counters: Counters = { deadlineNudgeFired: -1 };
    const done = runtime.run(spec, { input: "go" }, { deadline: { inMs: TOTAL, now: () => t }, deadlineCounters: counters, ...options } as unknown as OmegaRuntimeRunOptions);
    return { counters, done };
  };
  return { run, calls: () => calls };
}
const clock = [0.75, 0.95, 0.95, 0.95];

describe("run deadline counters", () => {
  it("a nudge counts 1", async () => {
    const { run } = harness(clock);
    const { counters, done } = run({});
    await done;
    expect(counters).toEqual({ deadlineNudgeFired: 1 });
  });

  it("counts no nudge when the run ends before 90%", async () => {
    const { run } = harness([0.1, 0.2, 0.3]);
    const { counters, done } = run({});
    await done;
    expect(counters).toEqual({ deadlineNudgeFired: 0 });
  });

  it("the sink is zeroed when the run starts, so it holds integers even when nothing counted", async () => {
    const { run } = harness([0.1]);
    const { counters, done } = run({});
    await done;
    expect(Object.values(counters).every((v) => Number.isInteger(v) && v >= 0)).toBe(true);
  });

  it("without a deadline the sink is not touched", async () => {
    const { run } = harness([0.1]);
    const { counters, done } = run({ deadline: undefined });
    await done;
    expect(counters).toEqual({ deadlineNudgeFired: -1 });
  });

  it("a deadlineCounters that is not an object is a TypeError before any model call", async () => {
    const { run, calls } = harness([0.1]);
    await expect(run({ deadlineCounters: "no" }).done).rejects.toThrow(TypeError);
    expect(calls()).toBe(0);
  });
});
