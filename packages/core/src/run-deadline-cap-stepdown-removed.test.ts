import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool, type AgentSpec, type ModelProvider, type ModelRequest, type OmegaRuntimeRunOptions } from "./index.js";

// The run-deadline call cap and effort step-down are not in this release: a run that still passes
// `deadlineCallCap` or `deadlineEffortStepDown` runs as one with the plain deadline. The deadline itself and
// its 90% finish-now message stay as they are (the controls below).
type RemovedToggles = OmegaRuntimeRunOptions & {
  readonly deadline?: { readonly inMs?: number; readonly at?: number; readonly now?: () => number };
  readonly deadlineEffortStepDown?: boolean;
  readonly deadlineCallCap?: boolean;
  readonly deadlineCounters?: Record<string, number>;
};

const FINISH_NOW = "Finish now: give your final answer or run your last command.";
const TOTAL = 1_000_000;
const lookup = defineTool({ name: "lookup", description: "Look up.", inputSchema: { type: "object" }, execute: () => ({ ok: true }) });
const spec: AgentSpec = { id: "dl", name: "Deadline", instructions: "Look up.", model: "dl-model", tools: ["lookup"], sandbox: { mode: "none" } };

/** Requests answered with tool calls until the last, which answers "done". Before request n is answered the clock moves to `at[n]` of TOTAL. */
function harness(at: readonly number[]) {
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
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(lookup), streaming: "off", maxTurns: 10 });
  const run = (options: RemovedToggles) => runtime.run(spec, { input: "go" }, { ...options, deadline: { inMs: TOTAL, now: () => t } } as OmegaRuntimeRunOptions);
  return { seen, run };
}
const nudges = (request: ModelRequest) => request.messages.filter((m) => m.role === "system" && m.content === FINISH_NOW).length;

describe("RED: the run-deadline call cap is not in this release", () => {
  it("RED-CAP-1: deadlineCallCap: true gives each model call the run's own signal", async () => {
    const { seen, run } = harness([0.75, 0.9, 0.9, 0.9, 0.9]);
    await run({ deadlineCallCap: true });
    expect(seen).toHaveLength(5);
    // The run passes no signal of its own, so a call that got the run's own signal has none.
    expect(seen.map((request) => request.signal)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it("RED-CAP-2: deadlineCallCap: true does not cut a call that runs past the time left less the margin", async () => {
    let abortedWhenDone: boolean | undefined;
    const provider: ModelProvider = {
      id: "dl-model", supports: ["text"],
      generate: (request) => new Promise((resolve, reject) => {
        request.signal?.addEventListener("abort", () => reject(request.signal?.reason));
        setTimeout(() => { abortedWhenDone = request.signal?.aborted === true; resolve({ content: "done" }); }, 1_100);
      })
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(lookup), streaming: "off" });
    // 1.2 s: with the cap the call had 1 s and was cut; with the plain deadline it runs to its answer at 1.1 s.
    const outcome = await runtime.run(spec, { input: "go" }, { deadline: { inMs: 1_200 }, deadlineCallCap: true } as RemovedToggles as OmegaRuntimeRunOptions)
      .then((output) => ({ content: output.content, error: undefined }), (error: unknown) => ({ content: undefined, error: (error as { name?: string }).name }));
    expect(outcome).toEqual({ content: "done", error: undefined });
    expect(abortedWhenDone).toBe(false);
  });
});

describe("RED: the run-deadline effort step-down is not in this release", () => {
  it("RED-STEP-1: deadlineEffortStepDown: true leaves the effort unchanged from 70% on", async () => {
    const { seen, run } = harness([0.75, 0.9, 0.9, 0.9, 0.9]);
    await run({ deadlineEffortStepDown: true });
    expect(seen.map((request) => request.reasoningEffort)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it("RED-COUNT-1: deadlineCounters carries only deadlineNudgeFired", async () => {
    const counters: Record<string, number> = {};
    const { run } = harness([0.75, 0.9, 0.9, 0.9, 0.9]);
    await run({ deadlineCallCap: true, deadlineEffortStepDown: true, deadlineCounters: counters });
    expect(counters).toEqual({ deadlineNudgeFired: 1 });
  });
});

describe("CONTROL: the deadline and its finish-now message stay as they are", () => {
  it("CONTROL-1: the 90% finish-now message is sent once", async () => {
    const { seen, run } = harness([0.75, 0.9, 0.9, 0.9, 0.9]);
    await run({});
    expect(seen.map(nudges)).toEqual([0, 0, 1, 0, 0]);
  });

  it("CONTROL-2: a run past its deadline ends with the answer in hand", async () => {
    // Request 1 answers with a tool call and moves the clock past the deadline: no second call is sent.
    const { seen, run } = harness([1.5, 1.5]);
    const output = await run({});
    expect(seen).toHaveLength(1);
    expect(output.content).toBe("again");
    expect(output.stopReason).toBe("deadline");
  });
});
