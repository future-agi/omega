import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool, type AgentSpec, type ModelProvider, type ModelRequest, type OmegaRuntimeRunOptions } from "./index.js";

// Intersection so the file collects before the public fields exist.
type DeadlineOptions = OmegaRuntimeRunOptions & {
  readonly deadline?: { readonly inMs?: number; readonly at?: number; readonly now?: () => number };
  readonly deadlineFinishNudge?: boolean;
};

const FINISH_NOW = "Finish now: give your final answer or run your last command.";
const TOTAL = 1_000_000; // 1000 s.
const lookup = defineTool({ name: "lookup", description: "Look up.", inputSchema: { type: "object" }, execute: () => ({ ok: true }) });
const spec: AgentSpec = { id: "dl", name: "Deadline", instructions: "Look up.", model: "dl-model", tools: ["lookup"], sandbox: { mode: "none" } };

/** Five requests: four tool calls, then the answer. Before request n is answered the clock moves to `at[n]` of TOTAL. */
function harness(at: readonly number[], extra: ConstructorParameters<typeof OmegaRuntime>[0] = {}) {
  let t = 0;
  const seen: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "dl-model", supports: ["text"],
    async generate(request) {
      seen.push(request);
      t = (at[seen.length - 1] ?? at.at(-1) ?? 0) * TOTAL;
      return seen.length < at.length
        ? { content: "again", toolCalls: [{ id: `c${seen.length}`, name: "lookup", arguments: { n: seen.length } }] }
        : { content: "done" };
    }
  };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(lookup), streaming: "off", maxTurns: 10, ...extra });
  const run = (options: DeadlineOptions) => runtime.run(spec, { input: "go" }, { ...options, deadline: options.deadline === undefined ? undefined : { inMs: TOTAL, now: () => t, ...options.deadline } } as OmegaRuntimeRunOptions);
  return { seen, run };
}
const nudges = (request: ModelRequest) => request.messages.filter((m) => m.role === "system" && m.content === FINISH_NOW).length;
const efforts = (seen: ModelRequest[]) => seen.map((r) => r.reasoningEffort);

describe("run deadline awareness", () => {
  // Request 1 at 0%, 2 at 0.75 (after 1's answer), 3 to 5 at 0.9: 100 s left.
  const clock = [0.75, 0.9, 0.9, 0.9, 0.9];

  it("sends one finish-now message at 90%", async () => {
    const { seen, run } = harness(clock);
    await run({ deadline: {} });
    expect(seen).toHaveLength(5);
    expect(seen.map(nudges)).toEqual([0, 0, 1, 0, 0]);
  });

  it("changes nothing without a deadline", async () => {
    const { seen, run } = harness(clock);
    await run({});
    expect(efforts(seen)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(seen.map(nudges)).toEqual([0, 0, 0, 0, 0]);
    for (const request of seen) expect(request.signal).toBeUndefined();
  });

  it("never changes a pinned effort, and still nudges", async () => {
    const { seen, run } = harness(clock);
    await run({ deadline: {}, modelSettings: { reasoningEffort: "high" } });
    expect(efforts(seen)).toEqual(["high", "high", "high", "high", "high"]);
    expect(seen.map(nudges)).toEqual([0, 0, 1, 0, 0]);
  });

  it("keeps running at 99.95% as with no deadline", async () => {
    const { seen, run } = harness([0.9995, 0.9995]);
    const output = await run({ deadline: {} });
    expect(seen).toHaveLength(2);
    expect(output.content).toBe("done");
    expect(output.stopReason).toBeUndefined();
  });

  it("never ends the run before the deadline has passed", async () => {
    const { seen, run } = harness([0.95, 0.95, 0.95]);
    const output = await run({ deadline: {} });
    expect(seen).toHaveLength(3);
    expect(output.stopReason).toBeUndefined();
  });

  it("leaves the model-call limit alone", async () => {
    const { seen, run } = harness(clock, { maxModelCalls: 2, onModelCallLimit: "finish" } as ConstructorParameters<typeof OmegaRuntime>[0]);
    const output = await run({ deadline: {} });
    expect(seen).toHaveLength(2);
    expect(output.stopReason).toBe("model_call_limit");
  });

  it("rejects a bad deadline before any model call", async () => {
    const { seen, run } = harness(clock);
    await expect(run({ deadline: { inMs: -1 } })).rejects.toThrow(RangeError);
    await expect(run({ deadline: { at: 5, inMs: 5 } })).rejects.toThrow(TypeError);
    expect(seen).toHaveLength(0);
  });
});

describe("run deadline defaults", () => {
  const clock = [0.75, 0.9, 0.9, 0.9, 0.9];
  // The memory timestamps in message metadata are wall-clock times and differ between two runs.
  const withoutNudge = (request: ModelRequest) => JSON.stringify({ ...request, messages: request.messages.filter((m) => !(m.role === "system" && m.content === FINISH_NOW)) }).replace(/"omegaMemory\w+AtMs":\d+/g, "");

  it("leaves effort alone by default and still sends the finish-now message once", async () => {
    const { seen, run } = harness(clock);
    await run({ deadline: {} });
    expect(efforts(seen)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(seen.map(nudges)).toEqual([0, 0, 1, 0, 0]);
  });

  it("sends requests equal to a run without a deadline, apart from the finish-now message", async () => {
    const plain = harness(clock);
    await plain.run({});
    const timed = harness(clock);
    await timed.run({ deadline: {} });
    expect(timed.seen.map(withoutNudge)).toEqual(plain.seen.map(withoutNudge));
    for (const request of timed.seen) expect(request.signal).toBeUndefined();
  });

  it("deadlineFinishNudge: false turns the finish-now message off", async () => {
    const { seen, run } = harness(clock);
    await run({ deadline: {}, deadlineFinishNudge: false });
    expect(seen.map(nudges)).toEqual([0, 0, 0, 0, 0]);
  });

  it("ends the run with the answer so far once the deadline has passed", async () => {
    // Request 1 at 0%; request 2 would start at 100%: no time is left, so the answer in hand is delivered.
    const { seen, run } = harness([1, 1]);
    const output = await run({ deadline: {} });
    expect(seen).toHaveLength(1);
    expect(output.content).toBe("again");
    expect(output.stopReason).toBe("deadline");
  });

  it("records run.deadline_reached when a passed deadline ends the run with its answer", async () => {
    const trace = new InMemoryTraceSink();
    const { run } = harness([1, 1], { trace });
    const output = await run({ deadline: {} });
    expect(output.stopReason).toBe("deadline");
    const kinds = trace.events.map((event) => event.kind as string);
    expect(kinds.filter((kind) => kind === "run.deadline_reached")).toHaveLength(1);
    expect(kinds).not.toContain("run.failed");
  });

  it("a run with no deadline records the trace kinds of a plain run", async () => {
    const trace = new InMemoryTraceSink();
    const { run } = harness([0, 0], { trace });
    await run({});
    expect(trace.events.map((event) => event.kind as string)).toEqual([
      "run.started", "agent.contract.evaluated", "run.checkpointed", "model.requested", "model.responded",
      "tool.started", "tool.finished", "model.requested", "model.responded", "run.finished"
    ]);
  });
});
