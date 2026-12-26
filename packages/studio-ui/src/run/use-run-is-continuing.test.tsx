// useRun.isContinuing reports true while a run's continue is in flight or awaiting settlement, and EntryView's continue guards honor it across runs.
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

describe("useRun isContinuing", () => {
  it("returns true while a continue is in flight and during the awaiting window, and false for other runs and after settle", async () => {
    vi.useFakeTimers();
    h.runs = {
      "run-a": storedRun("run-a", "paused", 1),
      "run-b": storedRun("run-b", "paused", 1)
    };
    const pending = deferred<StudioRunView>();
    h.api.continueRun.mockReturnValueOnce(pending.promise);

    shownRunId = "run-a";
    host = new ActionHost(() => <RunProbe />);
    await host.settle();
    expect(runControls.isContinuing("run-a")).toBe(false);
    expect(runControls.isContinuing("run-b")).toBe(false);

    runControls.continueRun();
    expect(runControls.isContinuing("run-a")).toBe(true);
    expect(runControls.isContinuing("run-b")).toBe(false);

    host.render();
    expect(runControls.isContinuing("run-a")).toBe(true);
    expect(runControls.isContinuing("run-b")).toBe(false);

    pending.resolve(runView("run-a", "running"));
    await host.settle();
    expect(runControls.isContinuing("run-a")).toBe(true);
    expect(runControls.isContinuing("run-b")).toBe(false);

    shownRunId = "run-b";
    host.render();
    await host.settle();
    expect(runControls.busy).toBe(false);
    expect(runControls.isContinuing("run-a")).toBe(true);
    expect(runControls.isContinuing("run-b")).toBe(false);

    vi.advanceTimersByTime(ACTION_SETTLE_MS - 1);
    host.render();
    expect(runControls.isContinuing("run-a")).toBe(true);

    vi.advanceTimersByTime(1);
    host.render();
    expect(runControls.isContinuing("run-a")).toBe(false);
    expect(runControls.isContinuing("run-b")).toBe(false);
  });

  it("clears isContinuing when the change stream moves the run or when continueRun fails", async () => {
    h.runs = { "run-a": storedRun("run-a", "paused", 1) };
    h.api.continueRun.mockResolvedValueOnce(runView("run-a", "running"));

    shownRunId = "run-a";
    host = new ActionHost(() => <RunProbe />);
    await host.settle();

    runControls.continueRun();
    await host.settle();
    expect(runControls.isContinuing("run-a")).toBe(true);

    h.runs = { "run-a": storedRun("run-a", "paused", 2) };
    host.render();
    await host.settle();
    expect(runControls.isContinuing("run-a")).toBe(false);

    h.api.continueRun.mockRejectedValueOnce(new Error("temporary"));
    runControls.continueRun();
    await host.settle();
    expect(runControls.isContinuing("run-a")).toBe(false);
  });
});

describe("EntryView and useRun continue guard agreement", () => {
  it("drops an other-run Continue in EntryView while useRun holds that run in flight or awaiting settlement", async () => {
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
    expect(h.api.continueRun).toHaveBeenCalledTimes(1);
    expect(h.api.continueRun).toHaveBeenCalledWith("run-a", { checkpointId: "cp-1" }, { background: true });

    shownRunId = "run-b";
    host.render();
    await host.settle();

    // Still in flight on useRun: EntryView's other-run branch sends nothing.
    story.onContinue("run-a", PAUSED);
    expect(h.api.continueRun).toHaveBeenCalledTimes(1);

    first.resolve(runView("run-a", "running"));
    await host.settle();

    // In useRun's awaiting window: EntryView's other-run branch sends nothing.
    story.onContinue("run-a", PAUSED);
    expect(h.api.continueRun).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(ACTION_SETTLE_MS - 1);
    host.render();
    story.onContinue("run-a", PAUSED);
    expect(h.api.continueRun).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    host.render();
    story.onContinue("run-a", PAUSED);
    expect(h.api.continueRun).toHaveBeenCalledTimes(2);
    expect(h.api.continueRun).toHaveBeenNthCalledWith(2, "run-a", {}, { background: true });

    second.resolve(runView("run-a", "running"));
    await host.settle();
  });

  it("drops a shown-run Continue in EntryView when EntryView already started continuing that run, without blocking other runs", async () => {
    vi.useFakeTimers();
    h.runs = {
      "run-a": storedRun("run-a", "paused", 1),
      "run-b": storedRun("run-b", "paused", 1)
    };
    const firstA = deferred<StudioRunView>();
    const firstB = deferred<StudioRunView>();
    h.api.continueRun.mockReturnValueOnce(firstA.promise).mockReturnValueOnce(firstB.promise);

    shownRunId = "run-b";
    host = new ActionHost(() => <EntryProbe />);
    await host.settle();

    story.onContinue("run-a", PAUSED);
    host.render();
    expect(h.api.continueRun).toHaveBeenCalledTimes(1);
    expect(h.api.continueRun).toHaveBeenCalledWith("run-a", {}, { background: true });

    // An unrelated run is unaffected.
    story.onContinue("run-b", PAUSED);
    host.render();
    expect(h.api.continueRun).toHaveBeenCalledTimes(2);
    expect(h.api.continueRun).toHaveBeenNthCalledWith(2, "run-b", { checkpointId: "cp-1" }, { background: true });

    shownRunId = "run-a";
    host.render();
    await host.settle();

    story.onContinue("run-a", PAUSED);
    expect(h.api.continueRun).toHaveBeenCalledTimes(2);

    firstA.resolve(runView("run-a", "running"));
    firstB.resolve(runView("run-b", "running"));
    await host.settle();

    story.onContinue("run-a", PAUSED);
    expect(h.api.continueRun).toHaveBeenCalledTimes(2);
  });
});
