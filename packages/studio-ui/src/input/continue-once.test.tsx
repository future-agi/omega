// One Continue press sends one continueRun request per run, and ComposerBar disables Continue while busy.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChangeRun, StudioRunStatus, StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { useRun, type RunControls } from "../run/useRun.js";
import { ComposerBar } from "./ComposerBar.js";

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
vi.mock("../app/registry.js", async () => ({ reduceRunEvent: (await import("../run/run-model.js")).applyRunEvent }));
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
const storedRun = (id: string, status: StudioRunStatus, attempt = 1): StudioChangeRun => ({
  id, threadId: `thread-${id}`, entryId: "entry-1", status, toolCallWaiting: false, attempt, lastCheckpointId: "cp-1", updatedAt: AT
});
const runView = (id: string, status: StudioRunStatus): StudioRunView => ({
  id, workflowId: "entry-1", traceId: `trace-${id}`, entryId: "entry-1", threadId: `thread-${id}`, status,
  createdAt: AT, updatedAt: AT, startedAt: AT, endedAt: status === "running" || status === "queued" ? null : AT,
  output: null, supersteps: 1, checkpoints: [], steps: []
});

let host: ActionHost | undefined;
let shownRunId: string | undefined;
let runControls!: RunControls;
const showRun = vi.fn();

function Probe() {
  runControls = useRun("entry-1", shownRunId, showRun);
  return (
    <ComposerBar
      agent="Agent"
      phase={{ kind: "paused", before: "draft" }}
      onCancel={runControls.cancel}
      onContinue={runControls.continueRun}
      busy={runControls.busy}
      problem={runControls.problem}
    />
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  shownRunId = undefined;
  h.runs = {};
  h.removedRuns = new Set<string>();
  h.api.getRun.mockImplementation(async (id: string) => {
    const stored = h.runs[id];
    return runView(id, stored?.status ?? "paused");
  });
  h.api.streamRun.mockImplementation(() => ({ done: new Promise<void>(() => undefined) }));
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { activeElement: null, querySelector: () => null }));
});

afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.unstubAllGlobals();
});

describe("continueRun single-flight guard and Continue button", () => {
  it("sends one continueRun request when continueRun is called twice in the same tick", async () => {
    h.runs = { "run-paused": storedRun("run-paused", "paused", 1) };
    const pending = deferred<StudioRunView>();
    h.api.continueRun.mockReturnValueOnce(pending.promise);

    shownRunId = "run-paused";
    host = new ActionHost(() => <Probe />);
    await host.settle();

    runControls.continueRun();
    runControls.continueRun();
    await host.settle();

    expect(h.api.continueRun).toHaveBeenCalledTimes(1);
    expect(h.api.continueRun).toHaveBeenCalledWith("run-paused", { checkpointId: "cp-1" }, { background: true });

    pending.resolve(runView("run-paused", "running"));
    await host.settle();
  });

  it("ignores a second Continue while a first continueRun is in flight", async () => {
    h.runs = { "run-paused": storedRun("run-paused", "paused", 1) };
    const pending = deferred<StudioRunView>();
    h.api.continueRun.mockReturnValueOnce(pending.promise);

    shownRunId = "run-paused";
    host = new ActionHost(() => <Probe />);
    await host.settle();

    click(host, "run-action");
    expect(runControls.busy).toBe(true);
    expect(h.api.continueRun).toHaveBeenCalledTimes(1);

    // Triggering Continue again while the first call is still in flight (for example via keyboard shortcut) sends nothing.
    runControls.continueRun();
    host.render();
    expect(h.api.continueRun).toHaveBeenCalledTimes(1);

    pending.resolve(runView("run-paused", "running"));
    await host.settle();
  });

  it("keeps continueRun independent across runs and keeps the active run guarded when an earlier run finishes", async () => {
    h.runs = {
      "run-a": storedRun("run-a", "paused", 1),
      "run-b": storedRun("run-b", "paused", 1)
    };
    const pendingA = deferred<StudioRunView>();
    const pendingB = deferred<StudioRunView>();
    h.api.continueRun.mockReturnValueOnce(pendingA.promise).mockReturnValueOnce(pendingB.promise);

    shownRunId = "run-a";
    host = new ActionHost(() => <Probe />);
    await host.settle();
    runControls.continueRun();
    host.render();
    expect(h.api.continueRun).toHaveBeenCalledTimes(1);

    shownRunId = "run-b";
    host.render();
    await host.settle();
    runControls.continueRun();
    host.render();
    expect(h.api.continueRun).toHaveBeenCalledTimes(2);

    pendingA.resolve(runView("run-a", "running"));
    await host.settle();

    runControls.continueRun();
    host.render();
    expect(h.api.continueRun).toHaveBeenCalledTimes(2);

    pendingB.resolve(runView("run-b", "running"));
    await host.settle();
  });

  it("returns at once without entering busy when continueRun is called with no run shown", async () => {
    shownRunId = undefined;
    host = new ActionHost(() => <Probe />);
    await host.settle();

    runControls.continueRun();
    host.render();
    expect(runControls.busy).toBe(false);
    expect(h.api.continueRun).not.toHaveBeenCalled();
  });

  it("disables Continue while ComposerBar is busy and preserves aria-busy", () => {
    const pausedBusy = (
      <ComposerBar agent="Agent" phase={{ kind: "paused", before: "draft" }} onCancel={vi.fn()} onContinue={vi.fn()} busy problem={undefined} />
    );
    host = new ActionHost(() => pausedBusy);
    const pausedButton = controls(host.tree, "run-action")[0];
    expect(pausedButton).toBeDefined();
    expect(pausedButton!.props.disabled).toBe(true);
    expect((pausedButton!.props as { "aria-busy"?: boolean })["aria-busy"]).toBe(true);
    const pausedHtml = renderToStaticMarkup(pausedBusy);
    expect(pausedHtml).toContain('aria-busy="true"');
    expect(pausedHtml).toContain("disabled");

    const interruptedBusy = (
      <ComposerBar agent="Agent" phase={{ kind: "interrupted", during: "draft", cause: undefined }} onCancel={vi.fn()} onContinue={vi.fn()} busy problem={undefined} />
    );
    host.unmount();
    host = new ActionHost(() => interruptedBusy);
    const interruptedButton = controls(host.tree, "run-action")[0];
    expect(interruptedButton).toBeDefined();
    expect(interruptedButton!.props.disabled).toBe(true);
    expect((interruptedButton!.props as { "aria-busy"?: boolean })["aria-busy"]).toBe(true);

    const pausedReady = (
      <ComposerBar agent="Agent" phase={{ kind: "paused", before: "draft" }} onCancel={vi.fn()} onContinue={vi.fn()} busy={false} problem={undefined} />
    );
    const readyHtml = renderToStaticMarkup(pausedReady);
    expect(readyHtml).toContain('aria-busy="false"');
    expect(readyHtml).not.toContain("disabled");
  });

  it("sends a second continueRun after the first settles", async () => {
    h.runs = { "run-paused": storedRun("run-paused", "paused", 1) };
    h.api.continueRun.mockResolvedValue(runView("run-paused", "running"));

    shownRunId = "run-paused";
    host = new ActionHost(() => <Probe />);
    await host.settle();

    runControls.continueRun();
    await host.settle();
    expect(h.api.continueRun).toHaveBeenCalledTimes(1);

    h.runs = { "run-paused": storedRun("run-paused", "paused", 2) };
    host.render();
    await host.settle();
    expect(runControls.busy).toBe(false);

    runControls.continueRun();
    await host.settle();
    expect(h.api.continueRun).toHaveBeenCalledTimes(2);
  });

  it("allows another continueRun after a failed continueRun", async () => {
    h.runs = { "run-paused": storedRun("run-paused", "paused", 1) };
    h.api.continueRun.mockRejectedValueOnce(new Error("temporary")).mockResolvedValueOnce(runView("run-paused", "running"));

    shownRunId = "run-paused";
    host = new ActionHost(() => <Probe />);
    await host.settle();

    runControls.continueRun();
    await host.settle();
    expect(runControls.busy).toBe(false);
    expect(runControls.problem).toBe("temporary");

    runControls.continueRun();
    await host.settle();
    expect(h.api.continueRun).toHaveBeenCalledTimes(2);
    expect(runControls.problem).toBeUndefined();
  });
});
