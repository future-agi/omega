// Serve runtime fixture, the double-texting entries: what the trials measure, inside the worker process that
// runs the project's code.
//   hold:           input -> hold (tool) -> final. The tool counts itself in, waits HOLD_MS or until its run is
//                   cancelled (it honours the run's signal), and counts itself out. No model.
//   overlap-report: input -> report (tool) -> final. It returns the counts since the last report and resets them.
// `maxConcurrent` above 1 means two runs' holds executed at the same moment in this worker.
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";

const HOLD_MS = Number(process.env.SERVE_DOUBLE_TEXTING_HOLD_MS ?? "250");

interface Counters { maxConcurrent: number; started: number; finished: number; aborted: number }
const fresh = (): Counters => ({ maxConcurrent: 0, started: 0, finished: 0, aborted: 0 });
/** Holds executing now (never reset: a hold that outlives a report still counts against the next one). */
let current = 0;
let counts: Counters = fresh();

function wait(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) { resolve(false); return; }
    const stop = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(true); }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

export const hold = tool({
  name: "hold",
  description: "Hold the run for a moment, counting how many holds execute at once.",
  inputSchema: { type: "object", additionalProperties: true },
  execute: async (_args: unknown, context: { signal?: AbortSignal }) => {
    current += 1;
    counts.started += 1;
    counts.maxConcurrent = Math.max(counts.maxConcurrent, current);
    const concurrentAtStart = current;
    try {
      const completed = await wait(HOLD_MS, context.signal);
      if (completed) counts.finished += 1; else counts.aborted += 1;
      return { held: HOLD_MS, completed, concurrentAtStart };
    } finally {
      current -= 1;
    }
  }
});

export const readCounters = tool({
  name: "read_counters",
  description: "Read and reset the hold counters of this worker.",
  inputSchema: { type: "object", additionalProperties: true },
  execute: async () => {
    const before = counts;
    counts = fresh();
    return { ...before, executingNow: current, pid: process.pid };
  }
});

export const workflow = defineWorkflow({
  id: "hold",
  name: "Hold",
  steps: [inputStep("input"), toolStep("hold", hold, { arguments: {} }), outputStep("final")]
});

export const report = defineWorkflow({
  id: "overlap-report",
  name: "Overlap report",
  steps: [inputStep("input"), toolStep("report", readCounters, { arguments: {} }), outputStep("final")]
});

export const app = createOmega({ trace: new InMemoryTraceSink() });
