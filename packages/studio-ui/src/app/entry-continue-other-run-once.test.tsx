// EntryView guards continueRun for non-shown runs with an in-flight set: one press sends one request per run, and a press after it settles and the settle window passes sends again.
import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioRunStatus, StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost, deferred } from "../presets/actions.test-helpers.js";
import type { GraphRoute } from "../router/routes.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
import { EntryView } from "./EntryView.js";

// The settle window useRun.ts holds a continued run for (ACTION_SETTLE_MS, mocked below with the same value).
const SETTLE_MS = 3_000;

const h = vi.hoisted(() => ({
  continueRun: vi.fn<StudioClient["continueRun"]>(),
  shownContinue: vi.fn()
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
  ACTION_SETTLE_MS: 3000,
  useRun: () => ({
    model: undefined, gone: undefined, reconnecting: false, problem: undefined, busy: false,
    start: vi.fn(), cancel: vi.fn(), continueRun: h.shownContinue, runAgain: vi.fn(), refresh: vi.fn()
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
const entryId = "editor";

function mount(runId = "shown_run") {
  const route: GraphRoute = { kind: "thread", threadId: "chat", runId, xray: 0 };
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  function Probe() {
    story = storyProps(EntryView({ route, entryId, theme: "light", navigate() {}, onThreadChange() {} }))!;
    return null;
  }
  host = new ActionHost(() => <Probe />);
}

afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.unstubAllGlobals();
  h.continueRun.mockReset();
  h.shownContinue.mockReset();
});

/** A paused run goes on without a question (run/ContinueAgain.tsx): these cases are about the requests. */
const PAUSED = { status: "paused" } as StudioRunView;

describe("EntryView continueRun for non-shown runs", () => {
  it("sends one continueRun request for two same-tick presses on another run, and sends again after it resolves", async () => {
    const first = deferred<StudioRunView>();
    const second = deferred<StudioRunView>();
    h.continueRun.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    mount("shown_run");

    story.onContinue("other_run", PAUSED);
    story.onContinue("other_run", PAUSED);
    expect(h.continueRun).toHaveBeenCalledTimes(1);
    expect(h.continueRun).toHaveBeenCalledWith("other_run", {}, { background: true });
    expect(h.shownContinue).not.toHaveBeenCalled();

    // A re-render while the request is in flight keeps the guard active.
    host!.render();
    story.onContinue("other_run", PAUSED);
    expect(h.continueRun).toHaveBeenCalledTimes(1);

    first.resolve(runView("other_run", "running"));
    await host!.settle();
    await new Promise((done) => setTimeout(done, SETTLE_MS + 100));
    host!.render();

    story.onContinue("other_run", PAUSED);
    expect(h.continueRun).toHaveBeenCalledTimes(2);
    expect(h.continueRun).toHaveBeenNthCalledWith(2, "other_run", {}, { background: true });

    second.resolve(runView("other_run", "running"));
    await host!.settle();
  }, 15_000);

  it("clears the guard on failure so a later press can send again", async () => {
    const failed = deferred<StudioRunView>();
    const retry = deferred<StudioRunView>();
    h.continueRun.mockReturnValueOnce(failed.promise).mockReturnValueOnce(retry.promise);
    mount("shown_run");

    story.onContinue("other_run", PAUSED);
    story.onContinue("other_run", PAUSED);
    expect(h.continueRun).toHaveBeenCalledTimes(1);

    failed.reject(new Error("temporary"));
    await host!.settle();
    await new Promise((done) => setTimeout(done, SETTLE_MS + 100));
    host!.render();

    story.onContinue("other_run", PAUSED);
    expect(h.continueRun).toHaveBeenCalledTimes(2);

    retry.resolve(runView("other_run", "running"));
    await host!.settle();
  }, 15_000);

  it("tracks in-flight runs independently and routes the shown run through useRun.continueRun", async () => {
    const pendingA = deferred<StudioRunView>();
    const pendingB = deferred<StudioRunView>();
    h.continueRun.mockReturnValueOnce(pendingA.promise).mockReturnValueOnce(pendingB.promise);
    mount("shown_run");

    story.onContinue("other_a", PAUSED);
    story.onContinue("other_b", PAUSED);
    story.onContinue("other_a", PAUSED);
    expect(h.continueRun).toHaveBeenCalledTimes(2);
    expect(h.continueRun).toHaveBeenNthCalledWith(1, "other_a", {}, { background: true });
    expect(h.continueRun).toHaveBeenNthCalledWith(2, "other_b", {}, { background: true });

    story.onContinue("shown_run", PAUSED);
    expect(h.shownContinue).toHaveBeenCalledTimes(1);
    expect(h.continueRun).toHaveBeenCalledTimes(2);

    pendingA.resolve(runView("other_a", "running"));
    await host!.settle();

    // Resolving other_a leaves other_b guarded.
    story.onContinue("other_b", PAUSED);
    expect(h.continueRun).toHaveBeenCalledTimes(2);

    pendingB.resolve(runView("other_b", "running"));
    await host!.settle();
  });
});
