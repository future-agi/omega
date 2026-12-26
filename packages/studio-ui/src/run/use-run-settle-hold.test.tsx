// useRun holds an action's run while its request is in flight and for ACTION_SETTLE_MS after it resolves, and EntryView wires isContinuing to StoryColumn across runs.
import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChangeRun, StudioRunStatus, StudioRunView } from "@omega/studio-protocol/client";
import { EntryView } from "../app/EntryView.js";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import type { GraphRoute } from "../router/routes.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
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

const connection = {
  get api() { return h.api; },
  info: { capabilities: ["runs"] },
  call: <T,>(work: (api: typeof h.api) => Promise<T>) => work(h.api),
  report: vi.fn()
};

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/hooks.js", async (original) => ({ ...(await original<typeof import("../app/hooks.js")>()), useMediaQuery: () => true, useLoad: () => ({ state: "loading" }) }));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" as const } }),
  useLive: () => true
}));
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
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({ chosen: null, ref: undefined }) }));
vi.mock("../editor/node-editors.js", () => ({ useNodeEditors: () => ({}) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("../breakpoints/Breakpoints.js", () => ({ useEntryBreakpoints: () => ({ set: { before: [], after: [] }, sendable: () => undefined }) }));
vi.mock("../fork/plan-preview.js", async (original) => ({ ...(await original<typeof import("../fork/plan-preview.js")>()), usePlanPreview: () => undefined }));
vi.mock("../graph/map-overlay.js", () => ({ useMapOverlay: () => ({}) }));
vi.mock("../app/useShownTotals.js", () => ({ useShownTotals: () => undefined }));
vi.mock("../app/header-slot.js", () => ({ useHeaderSlot: () => null }));
vi.mock("../app/workspace-actions.js", () => ({ useWorkspaceActions: () => ({ actions: [], sheet: null }) }));
vi.mock("../app/run-drawer.js", () => ({ RunDrawerHost: () => null, useRunDrawer: () => ({ open: undefined }) }));

const AT = "2026-11-30T00:00:00.000Z";
const storedRun = (id: string, status: StudioRunStatus, attempt = 1): StudioChangeRun => ({
  id, threadId: "chat", entryId: "entry-1", status, toolCallWaiting: false, attempt, lastCheckpointId: "cp-1", updatedAt: AT
});
const runView = (id: string, status: StudioRunStatus): StudioRunView => ({
  id, workflowId: "entry-1", traceId: `trace-${id}`, entryId: "entry-1", threadId: "chat", status,
  createdAt: AT, updatedAt: AT, startedAt: AT, endedAt: status === "running" || status === "queued" ? null : AT,
  output: null, supersteps: 1, checkpoints: [], steps: []
});

function storyProps(tree: ReactNode): StoryColumnProps | undefined {
  for (const element of Children.toArray(tree)) {
    if (!isValidElement<{ children?: ReactNode }>(element)) continue;
    if (element.type === StoryColumn) return element.props as StoryColumnProps;
    const found = storyProps(element.props.children);
    if (found) return found;
  }
  return undefined;
}

let host: ActionHost | undefined;
let shownRunId: string | undefined;
let runControls!: RunControls;
let story: StoryColumnProps;
const showRun = vi.fn();
const noop = () => undefined;

function RunProbe() {
  runControls = useRun("entry-1", shownRunId, showRun);
  return null;
}

function EntryProbe() {
  const route: GraphRoute = { kind: "thread", threadId: "chat", runId: shownRunId, xray: 0 };
  story = storyProps(EntryView({ route, entryId: "entry-1", theme: "light", navigate: noop, onThreadChange: noop }))!;
  return null;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.api.cancel.mockReset();
  h.api.continueRun.mockReset();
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A paused run goes on without a question (run/ContinueAgain.tsx): these cases are about the requests. */
const PAUSED = { status: "paused" } as StudioRunView;

describe("useRun settle hold after request resolves", () => {
  it("keeps the run busy for ACTION_SETTLE_MS after an action resolves at ACTION_SETTLE_MS - 1 ms when the change stream does not move", async () => {
    vi.useFakeTimers();
    h.runs = { "run-a": storedRun("run-a", "running", 1) };
    const pending = deferred<StudioRunView>();
    h.api.cancel.mockReturnValueOnce(pending.promise);

    shownRunId = "run-a";
    host = new ActionHost(() => <RunProbe />);
    await host.settle();
    expect(runControls.busy).toBe(false);

    runControls.cancel();
    host.render();
    expect(runControls.busy).toBe(true);

    vi.advanceTimersByTime(ACTION_SETTLE_MS - 1);
    host.render();
    expect(runControls.busy).toBe(true);

    pending.resolve(runView("run-a", "cancelled"));
    await host.settle();
    expect(runControls.busy).toBe(true);

    vi.advanceTimersByTime(1);
    host.render();
    expect(runControls.busy).toBe(true);

    vi.advanceTimersByTime(ACTION_SETTLE_MS - 2);
    host.render();
    expect(runControls.busy).toBe(true);

    vi.advanceTimersByTime(1);
    host.render();
    expect(runControls.busy).toBe(false);
  });

  it("keeps the run busy through a request slower than ACTION_SETTLE_MS and for ACTION_SETTLE_MS after it resolves", async () => {
    vi.useFakeTimers();
    h.runs = { "run-a": storedRun("run-a", "running", 1) };
    const pending = deferred<StudioRunView>();
    h.api.cancel.mockReturnValueOnce(pending.promise);

    shownRunId = "run-a";
    host = new ActionHost(() => <RunProbe />);
    await host.settle();

    runControls.cancel();
    host.render();
    expect(runControls.busy).toBe(true);

    vi.advanceTimersByTime(ACTION_SETTLE_MS + 1);
    host.render();
    expect(runControls.busy).toBe(true);

    pending.resolve(runView("run-a", "cancelled"));
    await host.settle();
    expect(runControls.busy).toBe(true);

    vi.advanceTimersByTime(ACTION_SETTLE_MS - 1);
    host.render();
    expect(runControls.busy).toBe(true);

    vi.advanceTimersByTime(1);
    host.render();
    expect(runControls.busy).toBe(false);
  });

  it("restarts the hold for continueRun after ACTION_SETTLE_MS - 1 ms and clears early when the change stream moves", async () => {
    vi.useFakeTimers();
    h.runs = { "run-a": storedRun("run-a", "paused", 1) };
    const pending = deferred<StudioRunView>();
    h.api.continueRun.mockReturnValueOnce(pending.promise);

    shownRunId = "run-a";
    host = new ActionHost(() => <RunProbe />);
    await host.settle();

    runControls.continueRun();
    host.render();

    vi.advanceTimersByTime(ACTION_SETTLE_MS - 1);
    host.render();
    expect(runControls.busy).toBe(true);
    expect(runControls.isContinuing("run-a")).toBe(true);

    pending.resolve(runView("run-a", "running"));
    await host.settle();

    vi.advanceTimersByTime(1);
    host.render();
    expect(runControls.busy).toBe(true);
    expect(runControls.isContinuing("run-a")).toBe(true);

    h.runs = { "run-a": storedRun("run-a", "running", 2) };
    host.render();
    expect(runControls.busy).toBe(false);
    expect(runControls.isContinuing("run-a")).toBe(false);
    await host.settle();
  });

  it("clears awaiting immediately on failure after ACTION_SETTLE_MS - 1 ms", async () => {
    vi.useFakeTimers();
    h.runs = { "run-a": storedRun("run-a", "paused", 1) };
    const pending = deferred<StudioRunView>();
    h.api.continueRun.mockReturnValueOnce(pending.promise);

    shownRunId = "run-a";
    host = new ActionHost(() => <RunProbe />);
    await host.settle();

    runControls.continueRun();
    host.render();

    vi.advanceTimersByTime(ACTION_SETTLE_MS - 1);
    host.render();
    expect(runControls.busy).toBe(true);

    pending.reject(new Error("temporary"));
    await host.settle();
    expect(runControls.busy).toBe(false);
    expect(runControls.isContinuing("run-a")).toBe(false);
    expect(runControls.problem).toBe("temporary");
  });
});

describe("EntryView StoryColumn isContinuing wiring", () => {
  it("reports a run continued while shown as continuing after moving away through flight and the post-resolve hold", async () => {
    vi.useFakeTimers();
    h.runs = {
      "run-a": storedRun("run-a", "paused", 1),
      "run-b": storedRun("run-b", "paused", 1)
    };
    const first = deferred<StudioRunView>();
    const second = deferred<StudioRunView>();
    h.api.continueRun.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    shownRunId = "run-a";
    host = new ActionHost(() => <EntryProbe />);
    await host.settle();

    story.onContinue("run-a", PAUSED);
    host.render();

    shownRunId = "run-b";
    host.render();
    await host.settle();

    expect(story.busy).toBe(false);
    expect(story.continuingRuns?.has("run-a")).toBe(false);
    expect(story.isContinuing?.("run-a")).toBe(true);
    expect(story.isContinuing?.("run-b")).toBe(false);

    vi.advanceTimersByTime(ACTION_SETTLE_MS - 1);
    host.render();
    expect(story.isContinuing?.("run-a")).toBe(true);

    first.resolve(runView("run-a", "running"));
    await host.settle();

    vi.advanceTimersByTime(1);
    host.render();
    expect(story.isContinuing?.("run-a")).toBe(true);
    expect(story.isContinuing?.("run-b")).toBe(false);

    vi.advanceTimersByTime(ACTION_SETTLE_MS - 2);
    host.render();
    expect(story.isContinuing?.("run-a")).toBe(true);

    vi.advanceTimersByTime(1);
    host.render();
    expect(story.isContinuing?.("run-a")).toBe(false);

    story.onContinue("run-a", PAUSED);
    host.render();
    expect(h.api.continueRun).toHaveBeenCalledTimes(2);
    expect(story.continuingRuns?.has("run-a")).toBe(true);
    expect(story.isContinuing?.("run-a")).toBe(true);
    expect(story.isContinuing?.("run-b")).toBe(false);

    second.resolve(runView("run-a", "running"));
    await host.settle();

    vi.advanceTimersByTime(ACTION_SETTLE_MS);
    host.render();
    expect(story.continuingRuns?.has("run-a")).toBe(false);
    expect(story.isContinuing?.("run-a")).toBe(false);
  });
});
