import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DurableRunController, FileDurableRunStore, InMemoryDurableRunLeaseStore, InMemoryDurableRunStore,
  InMemoryOmegaDurableTaskJournalStore, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type OmegaRuntimeOptions, type AgentSpec, type ModelRequest, type ModelResponse, type ToolResult
} from "./index.js";

const agent: AgentSpec = {
  id: "turn-agent", name: "Turn fixture", instructions: "Record two steps and answer.",
  model: "turn-script", tools: ["record_step"], sandbox: { mode: "none" }
};
const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

async function fixture(backend: "memory" | "file", journal?: OmegaRuntimeOptions["journal"]) {
  const directory = backend === "file" ? await mkdtemp(join(tmpdir(), "omega-turn-resume-")) : undefined;
  if (directory) directories.push(directory);
  const memory = new InMemoryDurableRunStore();
  const openStore = () => directory ? new FileDurableRunStore(join(directory, "runs.json")) : memory;
  const leaseStore = new InMemoryDurableRunLeaseStore();
  const calls: number[] = [];
  const effects: number[] = [];
  function runtime(beforeReply?: (step: number) => Promise<void>) {
    return new OmegaRuntime({
      providers: new ProviderRegistry().register({
        id: agent.model, supports: ["text"],
        async generate(request: ModelRequest): Promise<ModelResponse> {
          // Make the next decision from the transcript, not a shared script cursor. A restart is observable.
          const step = 1 + request.messages.filter((message) => message.role === "tool").length;
          calls.push(step);
          await beforeReply?.(step);
          return step >= 3 ? { content: "Both steps recorded." } : {
            content: "", toolCalls: [{ id: `step-${step}`, name: "record_step", arguments: { step } }]
          };
        }
      }),
      tools: new ToolRegistry().register({
        name: "record_step", description: "Append one step to a synthetic ledger.",
        inputSchema: { type: "object", properties: { step: { type: "number" } }, required: ["step"] },
        execute: (args) => { effects.push(Number(args.step)); return { recorded: args.step }; }
      }),
      streaming: "off", maxTurns: 5, ...(journal === undefined ? {} : { journal })
    });
  }
  const controller = (rt = runtime()) => new DurableRunController({ runtime: rt, store: openStore(), leaseStore, heartbeatIntervalMs: 10 });
  return { runtime, controller, calls, effects, leaseStore };
}

type CrashPoint = "before-checkpoint" | "after-checkpoint" | "after-oversize-checkpoint";
async function crashAfterEffect(backend: "memory" | "file", point: CrashPoint, step = 2, journal?: OmegaRuntimeOptions["journal"]) {
  const f = await fixture(backend, journal);
  const rt = f.runtime();
  const run = rt.run.bind(rt);
  const atBoundary = latch();
  // Instrument the exact crash window. Forward the production handler unchanged except for (d),
  // where a large transcript field is injected at the checkpoint boundary to avoid model/context limits.
  rt.run = (spec, input, options = {}) => run(spec, input, {
    ...options,
    onTurnCommitted: async (turn, context) => {
      if (turn.messages.filter((m) => m.role === "tool").length !== step) return options.onTurnCommitted?.(turn, context);
      if (point !== "before-checkpoint") {
        const messages = point === "after-oversize-checkpoint" ? turn.messages.map((message, index) =>
          index === 0 ? { ...message, metadata: { ...message.metadata, padding: "x".repeat(2 * 1024 * 1024) } } : message) : turn.messages;
        await options.onTurnCommitted?.({ ...turn, messages }, context);
      }
      atBoundary.release();
      await new Promise<never>((_, reject) => input.signal!.addEventListener("abort", () => reject(input.signal!.reason), { once: true }));
    }
  });
  const first = f.controller(rt);
  const queued = await first.submit(agent, { input: "Go." });
  const dispatch = first.dispatch(queued.id);
  // If the runtime fails before the boundary, surface the record as an assertion, not a fixture timeout.
  expect(await Promise.race([atBoundary.wait.then(() => "boundary"), dispatch])).toBe("boundary");
  expect(f.effects).toHaveLength(step);
  await f.leaseStore.releaseLease(queued.id);
  expect((await dispatch).status).toBe("running");
  const recovered = await f.controller().dispatchNext({ recoverStaleAfterMs: 0, workerId: "recoverer" });
  expect(recovered).toMatchObject({ id: queued.id, status: "succeeded", output: { content: "Both steps recorded." } });
  return { ...f, recovered: recovered! };
}

describe("durable agent turn boundaries", () => {
  it.each([false, true])("process journal before the first checkpoint (opt-out: %s)", async (optOut) => {
    const dir = await mkdtemp(join(tmpdir(), "omega-process-journal-"));
    directories.push(dir);
    vi.stubEnv("OMEGA_TOOL_JOURNAL_DIR", dir);
    try {
      const { effects, calls } = await crashAfterEffect("memory", "before-checkpoint", 1, optOut ? false : undefined);
      expect(calls).toEqual([1, 1, 2, 3]);
      expect(effects).toEqual(optOut ? [1, 1, 2] : [1, 2]);
    } finally { vi.unstubAllEnvs(); }
  });

  it("keeps the original explicit journal identity but isolates replacement input", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const f = await fixture("memory", { store, runId: "host-task", epochId: "host-epoch" });
    const inTurn = latch();
    const reply = latch();
    const first = f.controller(f.runtime(async (step) => {
      if (step === 1) { inTurn.release(); await reply.wait; }
    }));
    const queued = await first.submit(agent, { input: "First." });
    const dispatch = first.dispatch(queued.id);
    expect(await Promise.race([inTurn.wait.then(() => "first"), dispatch])).toBe("first");
    try { await first.pause(queued.id); } finally { reply.release(); }
    expect((await dispatch).status).toBe("paused");
    expect(await store.list({ taskId: "host-task", epochId: "host-epoch", status: "succeeded" })).toHaveLength(1);
    expect((await f.controller().resume(queued.id, { input: { input: "Replacement." } })).status).toBe("succeeded");
    expect(f.effects).toEqual([1, 1, 2]);
    expect(await store.list({ taskId: "host-task", status: "succeeded" })).toHaveLength(3);
  });

  it.each([false, true])("returns ordered observed tool results after pause (replace input: %s)", async (replace) => {
    const f = await fixture("file");
    const rt = f.runtime();
    const run = rt.run.bind(rt);
    const first = f.controller(rt);
    const job = await first.submit(agent, { input: "Go." });
    const observed: ToolResult[] = [];
    rt.run = (spec, input, options = {}) => run(spec, input, {
      ...options,
      onToolResult: async (result, context) => {
        observed.push(result);
        await first.pause(job.id);
        return options.onToolResult?.(result, context);
      }
    });
    expect((await first.dispatch(job.id)).status).toBe("paused");
    expect(observed).toHaveLength(1);
    const resumed = await f.controller().resume(job.id, replace ? { input: { input: "New task." } } : {});
    expect(resumed.output?.toolResults.map(r => r.content)).toEqual([{ recorded: 1 }, { recorded: 2 }]);
    if (!replace) expect(resumed.output?.toolResults[0]).toEqual(observed[0]);
    expect(f.effects).toEqual(replace ? [1, 1, 2] : [1, 2]);
  });

  it("recovers at turn three without calling the model again for committed turns", async () => {
    const { calls } = await crashAfterEffect("memory", "after-checkpoint");
    expect(calls).toEqual([1, 2, 3]);
  });

  it("replays a journaled side effect when the worker loses its lease before committing its turn", async () => {
    const { effects, calls } = await crashAfterEffect("file", "before-checkpoint");
    expect(effects).toEqual([1, 2]);
    expect(calls).toEqual([1, 2, 2, 3]);
  });

  it("parks a plain agent after turn two and resumes directly to its answer", async () => {
    const f = await fixture("file");
    const inTurn = latch();
    const reply = latch();
    const first = f.controller(f.runtime(async (step) => {
      if (step === 2) { inTurn.release(); await reply.wait; }
    }));
    const queued = await first.submit(agent, { input: "Go." });
    const dispatch = first.dispatch(queued.id);
    expect(await Promise.race([inTurn.wait.then(() => "turn two"), dispatch])).toBe("turn two");
    const peer = f.controller();
    try {
      expect((await peer.pause(queued.id, "review second step")).status).toBe("running");
    } finally { reply.release(); }
    expect(await dispatch).toMatchObject({ status: "paused" });
    expect(f.calls).toEqual([1, 2]);
    expect(f.effects).toEqual([1, 2]);
    expect(await peer.resume(queued.id)).toMatchObject({ status: "succeeded", output: { content: "Both steps recorded." } });
    expect(f.calls).toEqual([1, 2, 3]);
    expect(f.effects).toEqual([1, 2]);
  });

  it.each([false, true])("lets the runtime finish a terminal handoff despite a pending pause (blocked=%s)", async (block) => {
    let calls = 0;
    const checked: string[] = [];
    const runtime = new OmegaRuntime({
      streaming: "off",
      providers: new ProviderRegistry().register({ id: agent.model, supports: ["text"], generate: async () => {
        calls++;
        return { content: "Please transfer.", toolCalls: [
          { id: "step", name: "record_step", arguments: {} },
          { id: "route", name: "omega_handoff", arguments: { agent: "peer", reason: "transfer" } }
        ] };
      } }),
      tools: new ToolRegistry().register({ name: "record_step", description: "Fixture step.",
        inputSchema: { type: "object", properties: {} }, execute: () => ({ ok: true }) }),
      guardrailChecks: [{ id: "check", stages: ["output"], check: ({ text }) => {
        checked.push(text);
        return block ? { action: "block", reason: "fixture" } : { action: "pass" };
      } }]
    });
    const control = new DurableRunController({ runtime, store: new InMemoryDurableRunStore() });
    const job = await control.submit({ ...agent, handoffs: ["peer"], guardrails: [{ id: "check", severity: "block", description: "Fixture" }] }, { input: "Go." });
    const run = runtime.run.bind(runtime);
    runtime.run = (s, i, o) => run(s, i, { ...o, onToolResult: async (result, context) => {
      if (result.name === "record_step") await control.pause(job.id);
      return o?.onToolResult?.(result, context);
    } });
    const end = await control.dispatch(job.id);
    expect(end.status).toBe("succeeded");
    expect(checked).toEqual(["Please transfer."]);
    expect(end.output?.handoff).toEqual(block ? undefined : { toAgentId: "peer", reason: "transfer" });
    expect(calls).toBe(1);
  });

  it("does not checkpoint an unchecked draft after a historical tool turn", async () => {
    const draft = "fixture-only-unchecked-draft";
    const checked: string[] = [];
    let calls = 0;
    const runtime = new OmegaRuntime({
      streaming: "off", providers: new ProviderRegistry().register({ id: agent.model, supports: ["text"], generate: async () => {
        calls++;
        return calls === 1 || calls === 3 ? { content: "", toolCalls: [{ id: `write-${calls}`, name: "file_write", arguments: {} }] }
          : { content: calls === 2 ? draft : "Final." };
      } }),
      guardrailChecks: [{ id: "draft", stages: ["output"], check: ({ text }) => {
        checked.push(text);
        return text.includes(draft) ? { action: "block", reason: "fixture" } : { action: "pass" };
      } }],
      tools: new ToolRegistry().register({ name: "file_write", description: "Fixture write.",
        inputSchema: { type: "object", properties: {} }, execute: () => ({ ok: true }) })
    });
    const run = runtime.run.bind(runtime);
    runtime.run = (s, i, o) => run(s, i, { ...o, verifyBeforeFinish: { maxContinuations: 1 } });
    const control = new DurableRunController({ runtime, store: new InMemoryDurableRunStore() });
    const end = await control.start({ ...agent, tools: ["file_write"], guardrails: [{ id: "draft", severity: "block", description: "Fixture" }] }, { input: "Go." });
    expect(checked).toEqual(["Final."]);
    expect(end).toMatchObject({ status: "succeeded", output: { content: "Final." } });
    expect(JSON.stringify(end.checkpoints)).not.toContain(draft);
  });

  it("records why an oversized turn cannot be resumed and restarts instead of restoring an older turn", async () => {
    const { calls, recovered } = await crashAfterEffect("memory", "after-oversize-checkpoint");
    expect(calls).toEqual([1, 2, 1, 2, 3]);
    expect(recovered.checkpoints.map((c) => c.reason).join("\n")).toMatch(/oversiz|too large|exceed.*(?:byte|limit|size)/i);
  });
});
