// Run policies in one process (W5): a busy thread's multitask strategy, queued runs (a delay, an enqueue, the
// max-concurrent-runs limit), cancel on disconnect, durability, rollback and "Run again", over the real routes,
// the real runner and the SQLite dev store. The models are function models (deterministic); the `slow` entry's
// model answers when the test opens its gate.
import { afterEach, describe, expect, it } from "vitest";
import { StudioClientError, type StudioModeFrame, type StudioRunView } from "@omega/studio-protocol";
import { DECLINED, readFrames, startW5, type W5Server } from "../../e2e/run-protocol-project.js";

const servers: W5Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); });
async function start(options: Parameters<typeof startW5>[0] = {}): Promise<W5Server> {
  const server = await startW5(options);
  servers.push(server);
  return server;
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value).slice(0, 200)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const running = (w5: W5Server, runId: string) => until(() => w5.client.getRun(runId), (run) => run.status === "running" && run.steps.length > 0, "running");

describe("Studio run policies (function models, deterministic)", { timeout: 40_000 }, () => {
  it("multitask reject refuses a busy thread with 409 thread_busy; enqueue starts only after the busy run ends", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "slow" });
    const first = await w5.client.runOnThread(thread.id, { input: "one" }, { background: true });
    await running(w5, first.id);
    const refused = await refusal(w5.client.runOnThread(thread.id, { input: "two", multitaskStrategy: "reject" }));
    expect([refused.status, refused.code]).toEqual([409, "thread_busy"]);
    const queued = await w5.client.runOnThread(thread.id, { input: "three", multitaskStrategy: "enqueue" }, { background: true });
    expect(queued.status).toBe("queued");
    expect(await w5.client.getThread(thread.id)).toMatchObject({ status: "busy" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await w5.client.getRun(queued.id)).status).toBe("queued");
    w5.gate.open();
    const firstDone = await w5.client.join(first.id);
    w5.gate.open();
    const second = await until(() => w5.client.join(queued.id), (run) => run.status === "succeeded", "the enqueued run", 20_000);
    expect(firstDone.status).toBe("succeeded");
    expect(Date.parse(second.startedAt)).toBeGreaterThan(Date.parse(firstDone.endedAt!));
    expect(second.policy).toMatchObject({ multitaskStrategy: "enqueue", durability: "sync" });
  });

  it("multitask interrupt cancels the busy run and keeps it; rollback deletes it and leaves a tombstone", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "slow" });
    const first = await w5.client.runOnThread(thread.id, { input: "one" }, { background: true });
    await running(w5, first.id);
    const second = await w5.client.runOnThread(thread.id, { input: "two", multitaskStrategy: "interrupt" }, { background: true });
    expect((await w5.client.getRun(first.id)).status).toBe("cancelled");
    w5.gate.open();
    expect((await w5.client.join(second.id)).status).toBe("succeeded");
    await running(w5, (await w5.client.runOnThread(thread.id, { input: "three" }, { background: true })).id);
    const busy = (await w5.client.threadRuns(thread.id)).runs[0]!.id;
    const third = await w5.client.runOnThread(thread.id, { input: "four", multitaskStrategy: "rollback" }, { background: true });
    const gone = await refusal(w5.client.getRun(busy));
    expect([gone.status, gone.details?.rolledBack]).toEqual([404, true]);
    w5.gate.open();
    expect((await w5.client.join(third.id)).status).toBe("succeeded");
    expect((await w5.client.threadRuns(thread.id)).runs.map((run) => run.id)).toEqual([third.id, second.id, first.id]);
    expect((await w5.client.threadHistory(thread.id, { limit: 200 })).items.some((item) => item.runId === busy)).toBe(false);
  });

  it("afterSeconds keeps a run queued at least that long; a queued run cancels without ever starting", async () => {
    const w5 = await start();
    const asked = Date.now();
    const delayed = await w5.client.run({ entry: "talk", input: "later", afterSeconds: 1 }, { background: true });
    expect(delayed).toMatchObject({ status: "queued", policy: { afterSeconds: 1 } });
    const started = await until(() => w5.client.getRun(delayed.id), (run) => run.status !== "queued", "the delayed start", 20_000);
    expect(Date.now() - asked).toBeGreaterThanOrEqual(1_000);
    expect(Date.parse(started.startedAt) - Date.parse(delayed.createdAt)).toBeGreaterThanOrEqual(1_000);
    expect((await w5.client.join(delayed.id)).status).toBe("succeeded");
    const never = await w5.client.run({ entry: "talk", input: "never", afterSeconds: 60 }, { background: true });
    expect((await w5.client.cancel(never.id))).toMatchObject({ status: "cancelled", steps: [] });
    expect(w5.devStore.events.count(never.id)).toBe(0);
  });

  it("--max-concurrent-runs: a run beyond the limit waits queued and starts when a slot frees", async () => {
    const w5 = await start({ maxConcurrentRuns: 1 });
    const first = await w5.client.run({ entry: "slow", input: "one" }, { background: true });
    const second = await w5.client.run({ entry: "slow", input: "two" }, { background: true });
    expect([first.status, second.status]).toEqual(["running", "queued"]);
    w5.gate.open();
    await w5.client.join(first.id);
    await running(w5, second.id);
    w5.gate.open();
    expect((await w5.client.join(second.id)).status).toBe("succeeded");
  });

  it("onDisconnect cancel: the run is cancelled when its last stream goes away; continue lets it finish", async () => {
    const w5 = await start();
    for (const onDisconnect of ["cancel", "continue"] as const) {
      const run = await w5.client.run({ entry: "slow", input: onDisconnect, onDisconnect }, { background: true });
      const controller = new AbortController();
      const stream = w5.client.streamRun(run.id, { signal: controller.signal, onFrame: () => undefined });
      await running(w5, run.id);
      controller.abort();
      await stream.done;
      if (onDisconnect === "continue") w5.gate.open();
      const ended = await until(() => w5.client.getRun(run.id), (view) => view.status !== "running", "the run's end");
      expect([onDisconnect, ended.status]).toEqual([onDisconnect, onDisconnect === "cancel" ? "cancelled" : "succeeded"]);
    }
  });

  it("onDisconnect cancel counts the request that started the run and waits for it: its client going away mid-run cancels the run", async () => {
    const w5 = await start();
    for (const onDisconnect of ["cancel", "continue"] as const) {
      const before = new Set((await w5.client.listRuns()).runs.map((run) => run.id));
      const controller = new AbortController();
      const request = fetch(`${w5.server.url}/studio/v1/runs`, {
        method: "POST", signal: controller.signal, headers: { authorization: `Bearer ${w5.server.token}`, "content-type": "application/json" },
        body: JSON.stringify({ entry: "slow", input: onDisconnect, onDisconnect })
      }).catch(() => undefined);
      const found = await until(async () => (await w5.client.listRuns()).runs.find((run) => !before.has(run.id)), (run) => run !== undefined, "the run");
      await running(w5, found!.id);
      controller.abort();
      await request;
      if (onDisconnect === "continue") w5.gate.open();
      const ended = await until(() => w5.client.getRun(found!.id), (view) => view.status !== "running", "the run's end");
      expect([onDisconnect, ended.status]).toEqual([onDisconnect, onDisconnect === "cancel" ? "cancelled" : "succeeded"]);
    }
  });

  it("a synchronous Continue counts too: its client going away mid-run cancels an onDisconnect cancel run", async () => {
    const w5 = await start();
    const paused = await w5.client.run({ entry: "slow", input: "pause", onDisconnect: "cancel", breakpoints: { before: ["work"] } });
    expect(paused.status).toBe("paused");
    const controller = new AbortController();
    const request = fetch(`${w5.server.url}/studio/v1/runs/${paused.id}/continue`, {
      method: "POST", signal: controller.signal, headers: { authorization: `Bearer ${w5.server.token}`, "content-type": "application/json" }, body: "{}"
    }).catch(() => undefined);
    await until(() => w5.client.getRun(paused.id), (view) => view.status === "running", "the continued run");
    controller.abort();
    await request;
    const ended = await until(() => w5.client.getRun(paused.id), (view) => view.status !== "running", "the run's end");
    expect(ended.status).toBe("cancelled");
  });

  it("a waiting request whose client stays is answered 200 with the run as it ended, for a run start and a Continue alike", async () => {
    const w5 = await start();
    const post = (route: string, body: unknown) => fetch(`${w5.server.url}${route}`, {
      method: "POST", headers: { authorization: `Bearer ${w5.server.token}`, "content-type": "application/json" }, body: JSON.stringify(body)
    });
    const opening = setInterval(() => w5.gate.open(), 50);
    try {
      const started = await post("/studio/v1/runs", { entry: "slow", input: "stay", onDisconnect: "cancel" });
      expect([started.status, ((await started.json()) as StudioRunView).status]).toEqual([200, "succeeded"]);
      const paused = await w5.client.run({ entry: "slow", input: "pause", onDisconnect: "cancel", breakpoints: { before: ["work"] } });
      const continued = await post(`/studio/v1/runs/${paused.id}/continue`, {});
      expect([continued.status, ((await continued.json()) as StudioRunView).status]).toEqual([200, "succeeded"]);
    } finally { clearInterval(opening); }
  });

  it("durability exit stores no checkpoint while the run executes (followers here still see them); at its end the log and index agree", async () => {
    const w5 = await start();
    const run = await w5.client.run({ entry: "slow", input: "exit", durability: "exit" }, { background: true });
    await running(w5, run.id);
    const stored = () => w5.devStore.events.list(run.id).map((item) => item.event).filter((event) => event.kind === "workflow.checkpointed");
    const during = stored();
    expect(during.length).toBeGreaterThan(0);
    for (const event of during) expect(event).toMatchObject({ checkpointSaved: false, checkpointId: expect.any(String) });
    expect(during.some((event) => "checkpoint" in event)).toBe(false);
    const values = (open: Promise<Array<{ data: string }>>) => open.then((frames) => frames.map((frame) => JSON.parse(frame.data) as StudioModeFrame)
      .filter((frame) => frame.mode === "values").map((frame) => frame.data));
    const live = values(readFrames((onFrame) => w5.client.streamRunModes(run.id, ["values"], { onFrame, lastEventId: "0" })));
    w5.gate.open();
    expect((await w5.client.join(run.id)).status).toBe("succeeded");
    const checkpoints = [...(await w5.client.checkpoints(run.id, { limit: 200 })).items].reverse()
      .map((item) => ({ checkpointId: item.checkpoint.id, superstep: item.checkpoint.superstep, values: item.checkpoint.state }));
    expect(checkpoints.length).toBeGreaterThan(during.length);
    expect(stored().every((event) => typeof (event.checkpoint as { state?: unknown } | undefined)?.state === "object" && !("checkpointSaved" in event)))
      .toBe(true);
    expect(await live).toEqual(checkpoints);
    expect(await values(readFrames((onFrame) => w5.client.streamRunModes(run.id, ["values"], { onFrame, lastEventId: "0" })))).toEqual(checkpoints);
  });

  it("durability exit writes no checkpoint while the run executes; sync writes each as it happens; both keep them at the end", async () => {
    const w5 = await start();
    const saved = async (durability: "exit" | "sync") => {
      const run = await w5.client.run({ entry: "slow", input: durability, durability }, { background: true });
      await running(w5, run.id);
      const during = w5.devStore.index.get(run.id)!.checkpoints.length;
      w5.gate.open();
      const ended: StudioRunView = await w5.client.join(run.id);
      return { during, after: ended.checkpoints.length, policy: ended.policy?.durability };
    };
    const exit = await saved("exit");
    const sync = await saved("sync");
    expect(exit).toMatchObject({ during: 0, policy: "exit" });
    expect(sync).toMatchObject({ policy: "sync" });
    expect(sync.during).toBeGreaterThan(0);
    expect(exit.after).toBe(sync.after);
  });

  it("Run again on a failed run starts a new run with the same input on the same thread; the old run stays inspectable", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "flaky" });
    const failed = await w5.client.runOnThread(thread.id, { input: { decline: true } });
    expect(failed.status).toBe("failed");
    expect(failed.steps.find((step) => step.nodeId === "charge")).toMatchObject({ status: "failed", attempts: 2, error: DECLINED });
    const again = await w5.client.rerun(failed.id);
    expect(again).toMatchObject({ status: "failed", threadId: thread.id, entryId: "flaky", policy: { rerunOf: failed.id } });
    expect(again.id).not.toBe(failed.id);
    expect(again.steps.find((step) => step.nodeId === "input")?.input).toEqual({ decline: true });
    expect(await w5.client.getRun(failed.id)).toMatchObject({ id: failed.id, status: "failed" });
    expect((await w5.client.threadRuns(thread.id)).runs.map((run) => run.id)).toEqual([again.id, failed.id]);
    expect((await refusal(w5.client.rerun("no-such-run"))).status).toBe(404);
  });
});

// R21 additions only: the existing cases above remain byte-for-byte unchanged.
import { vi } from "vitest";
import { StudioProtocolError } from "@omega/studio-protocol";
import * as runExecutor from "./executor.js";
import * as runCancellation from "./cancel.js";
import { applyMultitaskStrategy } from "./multitask.js";

describe("R21 terminal multitask interruption", { timeout: 40_000 }, () => {
  it("R21-RED-01 interrupt keeps the old run cancelled with a durable reason and refuses Continue without executing a node", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "slow" });
    const first = await w5.client.runOnThread(thread.id, {
      input: "old input", durability: "exit", onDisconnect: "continue", multitaskStrategy: "reject"
    }, { background: true });
    await running(w5, first.id);
    const before = w5.devStore.policies.get(first.id)!;
    const second = await w5.client.runOnThread(thread.id, { input: "new input", multitaskStrategy: "interrupt" }, { background: true });
    try {
      const stopped = await w5.client.getRun(first.id);
      expect(stopped).toMatchObject({ id: first.id, threadId: thread.id, status: "cancelled", policy: { cancellationReason: "interrupted" } });
      // get() issues a fresh SQLite SELECT and JSON.parse, not a cached view or the cancel response.
      const stored = w5.devStore.policies.get(first.id);
      expect(stored).not.toBe(before);
      expect(stored).toEqual({ ...before, cancellationReason: "interrupted" });
      expect(w5.devStore.policies.get(first.id)).toEqual(stored);
      expect(second.id).not.toBe(first.id);
      expect(second.threadId).toBe(thread.id);
      expect(second.policy).not.toHaveProperty("cancellationReason");
      expect(w5.devStore.index.get(second.id)?.input.input).toEqual("new input");
      const events = w5.devStore.events.count(first.id);
      const continued = await fetch(`${w5.server.url}/studio/v1/runs/${first.id}/continue`, {
        method: "POST", headers: { authorization: `Bearer ${w5.server.token}`, "content-type": "application/json" }, body: "{}"
      });
      expect(continued.status).toBe(409);
      expect(await continued.text()).toContain("invalid_run");
      expect(w5.devStore.events.count(first.id)).toBe(events);
      expect((await w5.client.getRun(first.id)).steps).toEqual(stopped.steps);
      expect((await w5.client.getRun(first.id)).status).toBe("cancelled");
      w5.gate.open();
      expect((await w5.client.join(second.id)).status).toBe("succeeded");
    } finally { w5.gate.open(); }
  });

  it("R21-RED-02 rerun-plus-interrupt is refused before signalling an active attempt or linking another run", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "flaky" });
    const failed = await w5.client.runOnThread(thread.id, { input: { decline: true } });
    expect(failed.status).toBe("failed");
    // Keep a real attempt active in its final save (the index remains running). An abort releases
    // the gate so baseline interrupt completes normally, failing an assertion rather than timing out.
    let releaseSave!: () => void;
    let enteredSave!: () => void;
    const held = new Promise<void>((resolve) => { releaseSave = resolve; });
    const saving = new Promise<void>((resolve) => { enteredSave = resolve; });
    let holdNext = true;
    const captured: { signal?: AbortSignal } = {};
    const save = w5.devStore.runs.save.bind(w5.devStore.runs);
    const attempt = runExecutor.runStudioAttempt;
    const saveSpy = vi.spyOn(w5.devStore.runs, "save").mockImplementation(async (record) => {
      if (holdNext) { holdNext = false; enteredSave(); await held; }
      return save(record);
    });
    const attemptSpy = vi.spyOn(runExecutor, "runStudioAttempt").mockImplementation((fixture, options, from) => {
      if (captured.signal === undefined && options.input.signal !== undefined) {
        captured.signal = options.input.signal;
        captured.signal.addEventListener("abort", releaseSave, { once: true });
      }
      return attempt(fixture, options, from);
    });
    let activeId: string | undefined;
    try {
      const active = await w5.client.runOnThread(thread.id, { input: { decline: true } }, { background: true });
      activeId = active.id;
      await saving;
      const before = await w5.client.getRun(active.id);
      const policy = w5.devStore.policies.get(active.id);
      const links = w5.devStore.threads.runsOf(thread.id);
      expect(captured.signal).toBeDefined();
      expect(captured.signal?.aborted).toBe(false);
      expect(w5.devStore.index.get(active.id)?.status).toBe("running");
      const response = await fetch(`${w5.server.url}/studio/v1/runs/${failed.id}/rerun`, {
        method: "POST", headers: { authorization: `Bearer ${w5.server.token}`, "content-type": "application/json", prefer: "respond-async" },
        body: JSON.stringify({ multitaskStrategy: "interrupt" })
      });
      const responseText = await response.text();
      expect(response.status).toBe(409);
      expect(responseText).toContain("invalid_run");
      expect(captured.signal?.aborted).toBe(false);
      expect(w5.devStore.index.get(active.id)?.status).toBe("running");
      expect(await w5.client.getRun(active.id)).toEqual(before);
      expect(w5.devStore.policies.get(active.id)).toEqual(policy);
      expect(w5.devStore.threads.runsOf(thread.id)).toEqual(links);
    } finally {
      releaseSave();
      captured.signal?.removeEventListener("abort", releaseSave);
      attemptSpy.mockRestore();
      saveSpy.mockRestore();
      if (activeId !== undefined) await w5.client.join(activeId);
    }
  });

  // Despite the requested RED-04 identifier, this is a baseline-green negative control: baseline writes no reason anywhere.
  it("R21-CONTROL a rejected multitask cancel records no reason and leaves the old policy intact", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "slow" });
    const first = await w5.client.runOnThread(thread.id, { input: "old input" }, { background: true });
    await running(w5, first.id);
    const policy = w5.devStore.policies.get(first.id);
    // Only the cancel boundary is injected; real SQLite policies and the real multitask loop are used.
    const state = { devStore: w5.devStore, reads: { registry: { active: new Map() } } } as Parameters<typeof applyMultitaskStrategy>[0];
    const cancelSpy = vi.spyOn(runCancellation, "cancelStudioRunWith").mockRejectedValueOnce(
      new StudioProtocolError("run_failed", "Simulated cancel deadline", 503)
    );
    try {
      await expect(applyMultitaskStrategy(state, thread.id, "interrupt")).rejects.toMatchObject({ status: 503, code: "run_failed" });
      expect(cancelSpy).toHaveBeenCalledWith(state, first.id, "interrupt");
      expect(w5.devStore.policies.get(first.id)).toEqual(policy);
      expect(w5.devStore.policies.get(first.id)).not.toHaveProperty("cancellationReason");
      expect(await w5.client.getRun(first.id)).toMatchObject({ status: "running" });
      expect(w5.devStore.threads.runsOf(thread.id)).toEqual([first.id]);
    } finally { cancelSpy.mockRestore(); w5.gate.open(); }
    expect((await w5.client.join(first.id)).status).toBe("succeeded");
  });

  it("R21-CONTROL a run that ends on its own during multitask cancellation records no reason", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "slow" });
    const first = await w5.client.runOnThread(thread.id, { input: "finish normally" }, { background: true });
    await running(w5, first.id);
    const policy = w5.devStore.policies.get(first.id);
    const state = { devStore: w5.devStore, reads: { registry: { active: new Map() } } } as Parameters<typeof applyMultitaskStrategy>[0];
    const cancelSpy = vi.spyOn(runCancellation, "cancelStudioRunWith").mockImplementationOnce(async () => {
      w5.gate.open();
      await w5.client.join(first.id);
      throw new StudioProtocolError("run_not_cancellable", "Run ended before cancel", 409, { status: "succeeded" });
    });
    try {
      expect(await applyMultitaskStrategy(state, thread.id, "interrupt")).toEqual({ afterThread: false, cancelled: [] });
      expect(w5.devStore.policies.get(first.id)).toEqual(policy);
      expect((await w5.client.getRun(first.id)).policy).not.toHaveProperty("cancellationReason");
      expect((await w5.client.getRun(first.id)).status).toBe("succeeded");
    } finally { cancelSpy.mockRestore(); w5.gate.open(); }
  });

  it("R21-CONTROL ordinary cancel stays cancelled without an interruption reason", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "slow" });
    const first = await w5.client.runOnThread(thread.id, { input: "cancel directly" }, { background: true });
    await running(w5, first.id);
    const policy = w5.devStore.policies.get(first.id);
    expect((await w5.client.cancel(first.id)).status).toBe("cancelled");
    expect((await w5.client.getRun(first.id)).policy).not.toHaveProperty("cancellationReason");
    expect(w5.devStore.policies.get(first.id)).toEqual(policy);
  });

  it("R21-CONTROL native rollback still deletes the old run and policy and leaves a tombstone", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "slow" });
    const first = await w5.client.runOnThread(thread.id, { input: "roll back" }, { background: true });
    await running(w5, first.id);
    const next = await w5.client.runOnThread(thread.id, { input: "replacement", multitaskStrategy: "rollback" }, { background: true });
    try {
      const gone = await refusal(w5.client.getRun(first.id));
      expect([gone.status, gone.details?.rolledBack]).toEqual([404, true]);
      expect(w5.devStore.policies.get(first.id)).toBeUndefined();
      expect(w5.devStore.policies.tombstoneOf(first.id)).toMatchObject({ runId: first.id, threadId: thread.id });
      expect(w5.devStore.threads.runsOf(thread.id)).toEqual([next.id]);
      w5.gate.open();
      expect((await w5.client.join(next.id)).status).toBe("succeeded");
    } finally { w5.gate.open(); }
  });

  it("R21-CONTROL plain native Run again still starts a new run on the same thread with the same input", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "flaky" });
    const failed = await w5.client.runOnThread(thread.id, { input: { decline: true } });
    expect(failed.status).toBe("failed");
    const again = await w5.client.rerun(failed.id);
    expect(again.id).not.toBe(failed.id);
    expect(again).toMatchObject({ status: "failed", threadId: thread.id, policy: { rerunOf: failed.id } });
    expect(again.steps.find((step) => step.nodeId === "input")?.input).toEqual({ decline: true });
    expect((await w5.client.getRun(failed.id)).policy).not.toHaveProperty("cancellationReason");
  });

  it("R21-CONTROL interruption does not manufacture a policy row for a run without one", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "slow" });
    const first = await w5.client.runOnThread(thread.id, { input: "legacy policy" }, { background: true });
    await running(w5, first.id);
    w5.devStore.policies.delete(first.id);
    const next = await w5.client.runOnThread(thread.id, { input: "new input", multitaskStrategy: "interrupt" }, { background: true });
    try {
      expect((await w5.client.getRun(first.id)).status).toBe("cancelled");
      expect(w5.devStore.policies.get(first.id)).toBeUndefined();
      expect((await w5.client.getRun(first.id)).policy).toBeUndefined();
      w5.gate.open();
      expect((await w5.client.join(next.id)).status).toBe("succeeded");
    } finally { w5.gate.open(); }
  });
});
