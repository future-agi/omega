// EntryView keeps an other-run continue in continuingRuns while in flight and during ACTION_SETTLE_MS after settle,
// blocks presses across that window, and clears pending timers on unmount.
import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioRunStatus, StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import type { GraphRoute } from "../router/routes.js";
import { ACTION_SETTLE_MS } from "../run/useRun.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
import { EntryView } from "./EntryView.js";

const h = vi.hoisted(() => ({
  continueRun: vi.fn<StudioClient["continueRun"]>(),
  shownContinue: vi.fn(),
  isContinuing: vi.fn<(runId: string) => boolean>(() => false)
}));
const connection = {
  info: { capabilities: ["runs"] },
  call: <T,>(work: (api: Pick<StudioClient, "continueRun">) => Promise<T>) => work({ continueRun: h.continueRun })
};

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./hooks.js", async (original) => ({ ...(await original<typeof import("./hooks.js")>()), useMediaQuery: () => true, useLoad: () => ({ state: "loading" }) }));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }), useLive: () => true
}));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: {}, runs: {} } }) }));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({
  ACTION_SETTLE_MS: 3_000,
  useRun: () => ({
    model: undefined, gone: undefined, reconnecting: false, problem: undefined, busy: false,
    start: vi.fn(), cancel: vi.fn(), continueRun: h.shownContinue, isContinuing: h.isContinuing, runAgain: vi.fn(), refresh: vi.fn()
  })
}));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({ chosen: null, ref: undefined }) }));
vi.mock("../editor/node-editors.js", () => ({ useNodeEditors: () => ({}) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("../breakpoints/Breakpoints.js", () => ({ useEntryBreakpoints: () => ({ set: { before: [], after: [] }, sendable: () => undefined }) }));
vi.mock("../fork/plan-preview.js", async (original) => ({ ...(await original<typeof import("../fork/plan-preview.js")>()), usePlanPreview: () => undefined }));
vi.mock("../graph/map-overlay.js", () => ({ useMapOverlay: () => ({}) }));
vi.mock("./useShownTotals.js", () => ({ useShownTotals: () => undefined }));
vi.mock("./header-slot.js", () => ({ useHeaderSlot: () => null }));
vi.mock("./workspace-actions.js", () => ({ useWorkspaceActions: () => ({ actions: [], sheet: null }) }));
vi.mock("./run-drawer.js", () => ({ RunDrawerHost: () => null, useRunDrawer: () => ({ open: undefined }) }));

const AT = "2026-11-30T00:00:00.000Z";
const runView = (id: string, status: StudioRunStatus): StudioRunView => ({
  id, workflowId: "editor", traceId: `trace-${id}`, entryId: "editor", threadId: "chat", status,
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
let story: StoryColumnProps;
let shownRunId = "shown_run";
const entryId = "editor";
const noop = () => undefined;

function Probe() {
  const route: GraphRoute = { kind: "thread", threadId: "chat", runId: shownRunId, xray: 0 };
  story = storyProps(EntryView({ route, entryId, theme: "light", navigate: noop, onThreadChange: noop }))!;
  return null;
}

function mount(runId = "shown_run") {
  shownRunId = runId;
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  host = new ActionHost(() => <Probe />);
}

afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  h.continueRun.mockReset();
  h.shownContinue.mockReset();
  h.isContinuing.mockReset();
  h.isContinuing.mockReturnValue(false);
});

/** A paused run goes on without a question (run/ContinueAgain.tsx): these cases are about the requests. */
const PAUSED = { status: "paused" } as StudioRunView;

describe("EntryView continueRun settle window and continuingRuns", () => {
  it("holds continuingRuns in flight and through ACTION_SETTLE_MS after resolve before allowing a second send", async () => {
    vi.useFakeTimers();
    const first = deferred<StudioRunView>();
    const second = deferred<StudioRunView>();
    h.continueRun.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    mount("shown_run");

    expect(story.continuingRuns?.has("other_run")).toBe(false);

    story.onContinue("other_run", PAUSED);
    host!.render();
    expect(h.continueRun).toHaveBeenCalledTimes(1);
    expect(h.continueRun).toHaveBeenCalledWith("other_run", {}, { background: true });
    expect(story.continuingRuns?.has("other_run")).toBe(true);
    expect(story.continuingRuns?.has("shown_run")).toBe(false);

    first.resolve(runView("other_run", "running"));
    await host!.settle();

    expect(story.continuingRuns?.has("other_run")).toBe(true);
    story.onContinue("other_run", PAUSED);
    expect(h.continueRun).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(ACTION_SETTLE_MS - 1);
    host!.render();
    expect(story.continuingRuns?.has("other_run")).toBe(true);
    story.onContinue("other_run", PAUSED);
    expect(h.continueRun).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    host!.render();
    expect(story.continuingRuns?.has("other_run")).toBe(false);

    story.onContinue("other_run", PAUSED);
    host!.render();
    expect(h.continueRun).toHaveBeenCalledTimes(2);
    expect(h.continueRun).toHaveBeenNthCalledWith(2, "other_run", {}, { background: true });
    expect(story.continuingRuns?.has("other_run")).toBe(true);

    second.resolve(runView("other_run", "running"));
    await host!.settle();
  });

  it("holds continuingRuns through ACTION_SETTLE_MS after failure and clears pending timers on unmount", async () => {
    vi.useFakeTimers();
    const failed = deferred<StudioRunView>();
    const retry = deferred<StudioRunView>();
    h.continueRun.mockReturnValueOnce(failed.promise).mockReturnValueOnce(retry.promise);
    mount("shown_run");
    const timersBefore = vi.getTimerCount();

    story.onContinue("other_run", PAUSED);
    host!.render();
    expect(story.continuingRuns?.has("other_run")).toBe(true);

    failed.reject(new Error("temporary"));
    await host!.settle();

    expect(vi.getTimerCount()).toBe(timersBefore + 1);
    expect(story.continuingRuns?.has("other_run")).toBe(true);
    story.onContinue("other_run", PAUSED);
    expect(h.continueRun).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(ACTION_SETTLE_MS);
    host!.render();
    expect(story.continuingRuns?.has("other_run")).toBe(false);

    story.onContinue("other_run", PAUSED);
    host!.render();
    expect(h.continueRun).toHaveBeenCalledTimes(2);

    retry.resolve(runView("other_run", "running"));
    await host!.settle();
    expect(vi.getTimerCount()).toBe(timersBefore + 1);

    host!.unmount();
    expect(vi.getTimerCount()).toBe(timersBefore);
  });

  it("blocks the shown-run branch when EntryView already tracks that run as continuing", async () => {
    vi.useFakeTimers();
    const pending = deferred<StudioRunView>();
    h.continueRun.mockReturnValueOnce(pending.promise);
    mount("shown_run");

    story.onContinue("other_run", PAUSED);
    host!.render();
    expect(h.continueRun).toHaveBeenCalledTimes(1);

    shownRunId = "other_run";
    host!.render();
    story.onContinue("other_run", PAUSED);
    expect(h.shownContinue).not.toHaveBeenCalled();

    pending.resolve(runView("other_run", "running"));
    await host!.settle();
    story.onContinue("other_run", PAUSED);
    expect(h.shownContinue).not.toHaveBeenCalled();

    vi.advanceTimersByTime(ACTION_SETTLE_MS);
    host!.render();
    story.onContinue("other_run", PAUSED);
    expect(h.shownContinue).toHaveBeenCalledTimes(1);
  });
});
