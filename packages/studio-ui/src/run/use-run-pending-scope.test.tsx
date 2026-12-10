// Run action pending state belongs to the run it started on, and settles only on that run's stream movement or timer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChangeRun, StudioRunStatus, StudioRunView } from "@omega/studio-protocol/client";
import { Composer } from "../input/Composer.js";
import { ActionHost, controls, deferred } from "../presets/actions.test-helpers.js";
import { ACTION_SETTLE_MS, useRun, type RunControls } from "./useRun.js";

const h = vi.hoisted(() => ({
  api: {
    getRun: vi.fn(),
    cancel: vi.fn(),
    runOnThread: vi.fn(),
    run: vi.fn(),
    continueRun: vi.fn(),
    rerun: vi.fn(),
    streamRun: vi.fn()
  },
  runs: {} as Record<string, StudioChangeRun>,
  removedRuns: new Set<string>()
}));

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/registry.js", async () => ({ reduceRunEvent: (await import("./run-model.js")).applyRunEvent }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const connection = {
    get api() { return h.api; },
    info: undefined,
    call: <T,>(work: (api: typeof h.api) => Promise<T>) => work(h.api),
    report: vi.fn()
  };
  const value = { connection, epoch: 0, gate: { kind: "ready" as const } };
  return { useConnection: () => value, useOptionalConnection: () => value };
});
vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => ({
    project: { runs: h.runs, threads: {}, interrupts: {} },
    ready: true,
    live: true,
    failure: undefined,
    pending: [],
    decisions: [],
    known: {},
    removedThreads: new Set<string>(),
    removedRuns: h.removedRuns,
    keptRuns: new Map<string, readonly string[]>(),
    version: 0,
    record: () => undefined,
    leaving: new Set<string>(),
    setLeaving: () => undefined
  })
}));

const AT = "2026-11-30T00:00:00.000Z";
const storedRun = (id: string, status: StudioRunStatus, attempt = 1, threadId: string | null = `thread-${id}`): StudioChangeRun => ({
  id, threadId, entryId: "entry-1", status, toolCallWaiting: false, attempt, lastCheckpointId: "cp-1", updatedAt: AT
});
const runView = (id: string, status: StudioRunStatus, threadId: string | null = `thread-${id}`): StudioRunView => ({
  id, workflowId: "entry-1", traceId: `trace-${id}`, entryId: "entry-1", threadId, status,
  createdAt: AT, updatedAt: AT, startedAt: AT, endedAt: status === "running" || status === "queued" ? null : AT,
  output: null, supersteps: 1, checkpoints: [], steps: []
});

let host: ActionHost | undefined;
let shownRunId: string | undefined;
let shownThreadId = "thread-b";
let runControls!: RunControls;
const showRun = vi.fn();

function Probe() {
  runControls = useRun("entry-1", shownRunId, showRun);
  return (
    <Composer
      entryId="entry-1"
      agent="Agent"
      schema={null}
      lastInput={{ question: "next" }}
      phase={{ kind: "idle" }}
      onSend={(input) => runControls.start(input, { kind: "thread", threadId: shownThreadId })}
      onCancel={runControls.cancel}
      onContinue={runControls.continueRun}
      busy={runControls.busy}
      problem={runControls.problem}
    />
  );
}

function submitComposer(target: ActionHost): void {
  const form = controls(target.tree, "input-editor")[0];
  expect(form).toBeDefined();
  (form!.props as { onSubmit?: (event: { preventDefault(): void }) => void }).onSubmit!({ preventDefault() {} });
  target.render();
}

beforeEach(() => {
  vi.clearAllMocks();
  shownRunId = undefined;
  shownThreadId = "thread-b";
  h.runs = {};
  h.removedRuns = new Set<string>();
  h.api.getRun.mockImplementation(async (id: string) => {
    const stored = h.runs[id];
    return runView(id, stored?.status ?? "succeeded", stored?.threadId ?? `thread-${id}`);
  });
  h.api.streamRun.mockImplementation(() => ({ done: new Promise<void>(() => undefined) }));
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { activeElement: null, querySelector: () => null }));
});

afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useRun pending action scope", () => {
  it("reads idle on run B with the same change-stream key while run A action is in flight and sends Run on B", async () => {
    h.runs = {
      "run-a": storedRun("run-a", "succeeded", 1, "thread-a"),
      "run-b": storedRun("run-b", "succeeded", 1, "thread-b")
    };
    const pendingCancel = deferred<StudioRunView>();
    h.api.cancel.mockReturnValueOnce(pendingCancel.promise);
    h.api.runOnThread.mockResolvedValueOnce(runView("run-b-2", "running", "thread-b"));

    shownRunId = "run-a";
    host = new ActionHost(() => <Probe />);
    await host.settle();
    expect(runControls.busy).toBe(false);

    runControls.cancel();
    host.render();
    expect(runControls.busy).toBe(true);

    shownRunId = "run-b";
    host.render();
    await host.settle();
    expect(runControls.busy).toBe(false);

    submitComposer(host);
    await host.settle();
    expect(h.api.runOnThread).toHaveBeenCalledTimes(1);
    expect(h.api.runOnThread).toHaveBeenCalledWith("thread-b", { input: { question: "next" } }, { background: true });

    pendingCancel.resolve(runView("run-a", "cancelled", "thread-a"));
    await host.settle();
  });

  it("reads idle on run B with the same change-stream key during run A settle window and sends Run on B", async () => {
    h.runs = {
      "run-a": storedRun("run-a", "succeeded", 1, "thread-a"),
      "run-b": storedRun("run-b", "succeeded", 1, "thread-b")
    };
    h.api.cancel.mockResolvedValueOnce(runView("run-a", "cancelled", "thread-a"));
    h.api.runOnThread.mockResolvedValueOnce(runView("run-b-2", "running", "thread-b"));

    shownRunId = "run-a";
    host = new ActionHost(() => <Probe />);
    await host.settle();

    runControls.cancel();
    await host.settle();
    expect(runControls.busy).toBe(true);

    shownRunId = "run-b";
    host.render();
    await host.settle();
    expect(runControls.busy).toBe(false);

    submitComposer(host);
    await host.settle();
    expect(h.api.runOnThread).toHaveBeenCalledTimes(1);
    expect(h.api.runOnThread).toHaveBeenCalledWith("thread-b", { input: { question: "next" } }, { background: true });
  });

  it("keeps run A settle active across a visit to run B with a different key and clears it on the timer", async () => {
    vi.useFakeTimers();
    h.runs = {
      "run-a": storedRun("run-a", "succeeded", 1, "thread-a"),
      "run-b": storedRun("run-b", "failed", 2, "thread-b")
    };
    h.api.cancel.mockResolvedValueOnce(runView("run-a", "cancelled", "thread-a"));

    shownRunId = "run-a";
    host = new ActionHost(() => <Probe />);
    await host.settle();

    runControls.cancel();
    await host.settle();
    expect(runControls.busy).toBe(true);

    shownRunId = "run-b";
    host.render();
    await host.settle();
    expect(runControls.busy).toBe(false);

    shownRunId = "run-a";
    host.render();
    await host.settle();
    expect(runControls.busy).toBe(true);

    vi.advanceTimersByTime(ACTION_SETTLE_MS);
    host.render();
    expect(runControls.busy).toBe(false);
  });

  it("keeps busy on the shown run while its change-stream key matches and clears when that run moves", async () => {
    h.runs = { "run-a": storedRun("run-a", "running", 1, "thread-a") };
    h.api.cancel.mockResolvedValueOnce(runView("run-a", "cancelled", "thread-a"));

    shownRunId = "run-a";
    host = new ActionHost(() => <Probe />);
    await host.settle();

    runControls.cancel();
    await host.settle();
    expect(runControls.busy).toBe(true);

    h.runs = { "run-a": storedRun("run-a", "cancelled", 1, "thread-a") };
    host.render();
    expect(runControls.busy).toBe(false);
  });

  it("sends Run in another new conversation right after a start from a new conversation", async () => {
    h.api.runOnThread.mockResolvedValueOnce(runView("run-new-1", "running", "thread-b"));
    h.api.runOnThread.mockResolvedValueOnce(runView("run-new-2", "running", "thread-c"));

    shownRunId = undefined;
    host = new ActionHost(() => <Probe />);
    await host.settle();

    submitComposer(host);
    await host.settle();
    expect(h.api.runOnThread).toHaveBeenCalledTimes(1);

    shownThreadId = "thread-c";
    host.render();
    expect(runControls.busy).toBe(false);
    submitComposer(host);
    await host.settle();
    expect(h.api.runOnThread).toHaveBeenCalledTimes(2);
  });

  it("clears busy on the shown run after ACTION_SETTLE_MS when the stream does not move, and reads idle with no run shown", async () => {
    vi.useFakeTimers();
    shownRunId = undefined;
    host = new ActionHost(() => <Probe />);
    await host.settle();
    expect(runControls.busy).toBe(false);

    h.runs = { "run-a": storedRun("run-a", "running", 1, "thread-a") };
    h.api.cancel.mockResolvedValueOnce(runView("run-a", "cancelled", "thread-a"));
    shownRunId = "run-a";
    host.render();
    await host.settle();

    runControls.cancel();
    await host.settle();
    expect(runControls.busy).toBe(true);

    vi.advanceTimersByTime(ACTION_SETTLE_MS - 1);
    host.render();
    expect(runControls.busy).toBe(true);

    vi.advanceTimersByTime(1);
    host.render();
    expect(runControls.busy).toBe(false);
  });
});
