// A worker that recovers stale runs must keep its own running runs fresher than that threshold,
// or a sibling worker with the same threshold takes a live run and its agent runs twice.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DurableRunController, DurableRunWorker, InMemoryDurableRunStore } from "./runs.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { OmegaRuntime } from "./runtime.js";
import type { AgentSpec, RunInput, RunOutput } from "./types.js";

const START = Date.parse("2026-11-19T00:00:00.000Z");
const THRESHOLD_MS = 600;
const agent: AgentSpec = { id: "slow-agent", name: "Slow agent", instructions: "Synthetic work.", model: "synthetic" };

function output(sessionId: string): RunOutput {
  return {
    id: "synthetic-output", agentId: agent.id, sessionId, traceId: "synthetic-trace",
    content: "done", messages: [], toolResults: [], learningItems: [], memoriesWritten: []
  };
}

function gatedRuntime() {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const begun = new Promise<void>((done) => { started = done; });
  const run = vi.fn(async (_agent: AgentSpec, input: RunInput) => {
    started();
    await gate;
    return output(input.sessionId ?? "synthetic-session");
  });
  return { runtime: { run } as unknown as OmegaRuntime, run, release, begun };
}

/** The sibling's runtime finishes at once, so a wrongful takeover fails the assertions instead of hanging. */
function immediateRuntime() {
  const run = vi.fn(async (_agent: AgentSpec, input: RunInput) => output(input.sessionId ?? "synthetic-session"));
  return { runtime: { run } as unknown as OmegaRuntime, run };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("stale recovery between workers with the same threshold and the default heartbeat", () => {
  it("dispatchNext keeps its run fresh, so a sibling's dispatchNext does not take the live run", async () => {
    const store = new InMemoryDurableRunStore();
    const slow = gatedRuntime();
    const first = new DurableRunController({ store, runtime: slow.runtime, trace: new InMemoryTraceSink() });
    const queued = await first.submit(agent, { input: "outlives the threshold" });
    const pending = first.dispatchNext({ workerId: "worker-a", recoverStaleAfterMs: THRESHOLD_MS });
    try {
      await slow.begun;
      await vi.advanceTimersByTimeAsync(THRESHOLD_MS * 2);
      const sibling = immediateRuntime();
      const second = new DurableRunController({ store, runtime: sibling.runtime, trace: new InMemoryTraceSink() });
      expect(await second.dispatchNext({ workerId: "worker-b", recoverStaleAfterMs: THRESHOLD_MS })).toBeUndefined();
      expect(sibling.run).not.toHaveBeenCalled();
      expect((await store.get(queued.id))?.checkpoints).toEqual([]);
      slow.release();
      expect((await pending)?.status).toBe("succeeded");
      expect(slow.run).toHaveBeenCalledTimes(1);
    } finally {
      slow.release();
      await pending.catch(() => undefined);
    }
  });

  it("a DurableRunWorker keeps its run fresh, so a sibling DurableRunWorker does not run the agent again", async () => {
    const store = new InMemoryDurableRunStore();
    const slow = gatedRuntime();
    const first = new DurableRunController({ store, runtime: slow.runtime, trace: new InMemoryTraceSink() });
    await first.submit(agent, { input: "outlives the threshold" });
    const pending = new DurableRunWorker({ controller: first, workerId: "worker-a", recoverStaleAfterMs: THRESHOLD_MS }).runOnce();
    try {
      await slow.begun;
      await vi.advanceTimersByTimeAsync(THRESHOLD_MS * 2);
      const sibling = immediateRuntime();
      const second = new DurableRunController({ store, runtime: sibling.runtime, trace: new InMemoryTraceSink() });
      expect(await new DurableRunWorker({ controller: second, workerId: "worker-b", recoverStaleAfterMs: THRESHOLD_MS }).runOnce()).toBeUndefined();
      expect(sibling.run).not.toHaveBeenCalled();
      slow.release();
      expect((await pending)?.status).toBe("succeeded");
      expect(slow.run).toHaveBeenCalledTimes(1);
    } finally {
      slow.release();
      await pending.catch(() => undefined);
    }
  });
});
