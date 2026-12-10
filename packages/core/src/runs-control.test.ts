import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DurableRunController,
  EchoModelProvider,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  RUN_CONTROL_SCHEMA,
  durableRunControlFromTraceEvent,
  runOmegaDurableTaskEpoch,
  type AgentSpec,
  type DurableRunResumeOptions,
  type OmegaDurableTaskStepDefinition,
  type RunControlActor,
  type RunInput,
  type RunOutput,
  type TraceEvent
} from "./index.js";

const agent: AgentSpec = { id: "runctl-agent", name: "Run control fixture", instructions: "Synthetic work.", model: "echo" };
const nikhil: RunControlActor = { kind: "user", display: "Nikhil", id: "user_1" };
const OPERATOR: RunControlActor = { kind: "operator", display: "operator" };

function controller(trace = new InMemoryTraceSink()): DurableRunController {
  return new DurableRunController({
    trace,
    store: new InMemoryDurableRunStore(),
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), memory: new InMemoryMemoryStore() })
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const output = (input: RunInput): RunOutput => ({
  id: "synthetic-output", agentId: agent.id, sessionId: input.sessionId ?? "synthetic-session", traceId: "synthetic-trace",
  content: "done", messages: [], toolResults: [], learningItems: [], memoriesWritten: []
});

/** A two-step journaled task whose first step waits for its gate, so a pause lands as a request on a claimed run. */
function steppedRuntime() {
  const started = deferred();
  const gate = deferred();
  const runtime = {
    run: async (_agent: AgentSpec, input: RunInput): Promise<RunOutput> => {
      const steps: OmegaDurableTaskStepDefinition[] = [
        { stepId: "one", stepKind: "activity", handler: async () => { started.resolve(); await gate.promise; return { result: { n: 1 } }; } },
        { stepId: "two", stepKind: "activity", handler: () => ({ result: { n: 2 } }) }
      ];
      await runOmegaDurableTaskEpoch({ taskId: "task-runctl", epochId: "epoch-1", steps, journal: new InMemoryOmegaDurableTaskJournalStore() });
      return output(input);
    }
  } as unknown as OmegaRuntime;
  return { runtime, started, gate };
}

const kinds = (events: readonly TraceEvent[], runId: string) => events.filter((event) => event.runId === runId).map((event) => event.kind);
const controls = (events: readonly TraceEvent[], runId: string) => events.filter((event) => event.runId === runId && event.kind === "run.control");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("DurableRunController run control records (omega.run-control/v1)", () => {
  it("cancel records one run.control event after run.cancelled, with the actor on both", async () => {
    const trace = new InMemoryTraceSink();
    const runs = controller(trace);
    const queued = await runs.submit(agent, { input: "cancel me" });

    const cancelled = await runs.cancel(queued.id, "Superseded by a newer task", { ticket: "t-1" }, { actor: nikhil });

    expect(cancelled.status).toBe("cancelled");
    expect(kinds(trace.events, queued.id)).toEqual(["run.queued", "run.checkpointed", "run.cancelled", "run.control"]);
    const cancelledEvent = trace.events.find((event) => event.kind === "run.cancelled");
    expect(cancelledEvent?.data).toEqual({ reason: "Superseded by a newer task", ticket: "t-1", actor: nikhil });
    const [event] = controls(trace.events, queued.id);
    expect(event?.data).toEqual({
      control: {
        schema: RUN_CONTROL_SCHEMA, scope: "run", target: queued.id, action: "cancel", actor: nikhil,
        reason: "Superseded by a newer task", at: expect.any(String),
        result: { status: "applied", affected: [{ runId: queued.id, from: "queued", to: "cancelled" }] }
      }
    });
    expect(Date.parse((event!.data["control"] as { at: string }).at)).not.toBeNaN();
    expect(durableRunControlFromTraceEvent(event!)).toEqual(event!.data["control"]);
  });

  it("cancel without an actor records the operator actor and the default reason", async () => {
    const trace = new InMemoryTraceSink();
    const runs = controller(trace);
    const queued = await runs.submit(agent, { input: "cancel me" });

    await runs.cancel(queued.id);

    const control = durableRunControlFromTraceEvent(controls(trace.events, queued.id)[0]!);
    expect(control).toMatchObject({ action: "cancel", actor: OPERATOR, reason: "Cancelled by operator.", result: { status: "applied" } });
    expect(trace.events.find((event) => event.kind === "run.cancelled")?.data).toEqual({ reason: "Cancelled by operator.", actor: OPERATOR });
  });

  it("a second cancel of the same run is a noop: no new event, the record returned as stored", async () => {
    const trace = new InMemoryTraceSink();
    const runs = controller(trace);
    const queued = await runs.submit(agent, { input: "cancel me twice" });
    const first = await runs.cancel(queued.id, "first", undefined, { actor: nikhil });
    const before = trace.events.length;

    const second = await runs.cancel(queued.id, "second", undefined, { actor: nikhil });

    expect(second).toEqual(first);
    expect(trace.events.length).toBe(before);
    expect(controls(trace.events, queued.id)).toHaveLength(1);
  });

  it("cancel of a succeeded run records nothing", async () => {
    const trace = new InMemoryTraceSink();
    const runs = controller(trace);
    const done = await runs.start(agent, { input: "finish" });
    const before = trace.events.length;

    expect((await runs.cancel(done.id, undefined, undefined, { actor: nikhil })).status).toBe("succeeded");
    expect(trace.events.length).toBe(before);
  });

  it("pause of a queued run records run.control after run.paused, with the actor on run.paused", async () => {
    const trace = new InMemoryTraceSink();
    const runs = controller(trace);
    const queued = await runs.submit(agent, { input: "pause me" });

    const paused = await runs.pause(queued.id, "hold for review", undefined, { actor: nikhil });

    expect(paused.status).toBe("paused");
    expect(kinds(trace.events, queued.id)).toEqual(["run.queued", "run.checkpointed", "run.paused", "run.control"]);
    expect(trace.events.find((event) => event.kind === "run.paused")?.data).toEqual({ reason: "hold for review", actor: nikhil });
    expect(durableRunControlFromTraceEvent(controls(trace.events, queued.id)[0]!)).toMatchObject({
      scope: "run", target: queued.id, action: "pause", actor: nikhil, reason: "hold for review",
      result: { status: "applied", affected: [{ runId: queued.id, from: "queued", to: "paused" }] }
    });
  });

  it("pause of a paused run keeps its run.paused event and records no run.control (noop)", async () => {
    const trace = new InMemoryTraceSink();
    const runs = controller(trace);
    const queued = await runs.submit(agent, { input: "pause me twice" });
    await runs.pause(queued.id, "first", undefined, { actor: nikhil });

    await runs.pause(queued.id, "second", undefined, { actor: nikhil });

    expect(kinds(trace.events, queued.id)).toEqual([
      "run.queued", "run.checkpointed", "run.paused", "run.control", "run.checkpointed", "run.paused"
    ]);
  });

  it("pause of a running run records the request with its actor; the honoured pause carries the actor on run.paused", async () => {
    const trace = new InMemoryTraceSink();
    const stepped = steppedRuntime();
    const runs = new DurableRunController({ trace, store: new InMemoryDurableRunStore(), runtime: stepped.runtime });
    const queued = await runs.submit(agent, { input: "go" });
    const dispatching = runs.dispatch(queued.id);
    await stepped.started.promise;

    const requested = await runs.pause(queued.id, "hold for review", undefined, { actor: nikhil });

    expect(requested.status).toBe("running");
    expect(requested.metadata).toMatchObject({ pauseRequest: { reason: "hold for review", actor: nikhil } });
    const recorded = controls(trace.events, queued.id);
    expect(recorded).toHaveLength(1);
    expect(durableRunControlFromTraceEvent(recorded[0]!)).toMatchObject({
      action: "pause", actor: nikhil, reason: "hold for review",
      result: { status: "applied", affected: [{ runId: queued.id, from: "running", to: "paused" }] }
    });

    stepped.gate.resolve();
    const parked = await dispatching;
    expect(parked.status).toBe("paused");
    expect(trace.events.filter((event) => event.kind === "run.paused").map((event) => event.data)).toEqual([
      { reason: "hold for review", actor: nikhil }
    ]);
    expect(controls(trace.events, queued.id)).toHaveLength(1);
  });

  it("resume of a paused run records the actor on run.resumed and one run.control", async () => {
    const trace = new InMemoryTraceSink();
    const runs = controller(trace);
    const submitted = await runs.submit(agent, { input: "resume me" }, { paused: true, reason: "Needs review" });
    const options: DurableRunResumeOptions = { actor: nikhil, metadata: { ticket: "t-2" } };

    const finished = await runs.resume(submitted.id, options);

    expect(finished.status).toBe("succeeded");
    const sequence = kinds(trace.events, submitted.id);
    expect(sequence.slice(0, 7)).toEqual([
      "run.queued", "run.checkpointed", "run.paused", "run.resumed", "run.checkpointed", "run.control", sequence[6]
    ]);
    expect(sequence.filter((kind) => kind === "run.resumed")).toHaveLength(1);
    expect(sequence.filter((kind) => kind === "run.control")).toHaveLength(1);
    expect(trace.events.find((event) => event.kind === "run.resumed")?.data).toMatchObject({ previousStatus: "paused", actor: nikhil });
    expect(trace.events.find((event) => event.kind === "run.checkpointed" && event.data["status"] === "queued")?.data)
      .toEqual({ status: "queued", reason: "Resumed by operator.", ticket: "t-2" });
    expect(durableRunControlFromTraceEvent(controls(trace.events, submitted.id)[0]!)).toMatchObject({
      action: "resume", actor: nikhil, result: { status: "applied", affected: [{ runId: submitted.id, from: "paused", to: "running" }] }
    });
  });

  it("resume of a waiting_for_input run emits run.dispatching and run.resumed, then run.control", async () => {
    const trace = new InMemoryTraceSink();
    const runs = controller(trace);
    const queued = await runs.submit(agent, { input: "need an answer" });
    await runs.waitForInput(queued.id);

    const finished = await runs.resume(queued.id, { input: { input: "the answer" } });

    expect(finished.status).toBe("succeeded");
    const sequence = kinds(trace.events, queued.id);
    expect(sequence.slice(0, 7)).toEqual([
      "run.queued", "run.checkpointed", "run.paused", "run.dispatching", "run.resumed", "run.checkpointed", "run.control"
    ]);
    expect(trace.events.find((event) => event.kind === "run.resumed")?.data).toMatchObject({ previousStatus: "waiting_for_input", actor: OPERATOR });
    expect(durableRunControlFromTraceEvent(controls(trace.events, queued.id)[0]!)).toMatchObject({
      action: "resume", actor: OPERATOR, result: { status: "applied", affected: [{ runId: queued.id, from: "waiting_for_input", to: "running" }] }
    });
  });

  it("a caller abort signal cancels with the system actor", async () => {
    const trace = new InMemoryTraceSink();
    const runs = controller(trace);
    const abort = new AbortController();
    const queued = await runs.submit(agent, { input: "abort me", signal: abort.signal });

    abort.abort();
    for (let i = 0; i < 50 && controls(trace.events, queued.id).length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));

    expect(durableRunControlFromTraceEvent(controls(trace.events, queued.id)[0]!)).toMatchObject({
      action: "cancel", actor: { kind: "system", display: "caller abort signal" }, reason: "Cancelled by the caller's abort signal."
    });
  });

  it("refuses a malformed actor before it changes anything", async () => {
    const trace = new InMemoryTraceSink();
    const runs = controller(trace);
    const queued = await runs.submit(agent, { input: "keep me" });
    const before = trace.events.length;

    const malformed = { kind: "root", display: "x" } as unknown as RunControlActor;
    await expect(runs.cancel(queued.id, undefined, undefined, { actor: malformed })).rejects.toThrow(TypeError);
    await expect(runs.pause(queued.id, undefined, undefined, { actor: { kind: "user", display: "" } })).rejects.toThrow(TypeError);
    expect((await runs.store.get(queued.id))?.status).toBe("queued");
    expect(trace.events.length).toBe(before);
  });

  it("does not read an actor Object.prototype holds", async () => {
    const trace = new InMemoryTraceSink();
    const runs = controller(trace);
    const queued = await runs.submit(agent, { input: "proto" });

    Object.defineProperty(Object.prototype, "actor", { value: nikhil, configurable: true, writable: true });
    try {
      await runs.cancel(queued.id, undefined, undefined, {});
    } finally {
      delete (Object.prototype as { actor?: unknown }).actor;
    }

    expect(durableRunControlFromTraceEvent(controls(trace.events, queued.id)[0]!)?.actor).toEqual(OPERATOR);
  });

  it("durableRunControlFromTraceEvent reads only run.control events with a record", () => {
    expect(durableRunControlFromTraceEvent({ kind: "run.cancelled", data: { reason: "x" } })).toBeUndefined();
    expect(durableRunControlFromTraceEvent({ kind: "run.control", data: { control: "nope" } })).toBeUndefined();
    expect(durableRunControlFromTraceEvent({ kind: "run.control", data: {} })).toBeUndefined();
  });
});
