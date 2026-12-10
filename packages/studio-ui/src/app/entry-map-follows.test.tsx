// S7a: the map pane shows the turn being read. It follows the newest turn while the reader is on it (a turn that comes
// from Slack or after a deployment resumes moves it), stays on an earlier turn the reader picked, and follows the turn
// the reader scrolls to (StoryColumn's onReadTurn) unless a step, a node or a drawer is open. EntryView is called as a
// function inside ActionHost, as entry-checkpoint-diff.test.tsx does; only its props and navigate calls are read.
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioEntry, StudioRunView, StudioStreamMode } from "@omega/studio-protocol/client";
import { useEventRead } from "../events/useEventRead.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { runFromView } from "../run/run-model.js";
import type { GraphRoute } from "../router/routes.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
import { EntryView } from "./EntryView.js";
import { RunDrawerHost, type RunDrawerHostProps } from "./run-drawer.js";

const h = vi.hoisted(() => ({ width: 1440, lastRunId: "run-1", navigate: vi.fn(), send: vi.fn(),
  start: vi.fn(), cancel: vi.fn(), continueRun: vi.fn(), refresh: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./hooks.js", async (original) => ({
  ...(await original<typeof import("./hooks.js")>()),
  useMediaQuery: (query: string) => query.includes("1280") ? h.width >= 1280 : query.includes("1024") ? h.width >= 1024 : h.width < 600,
  useLoad: (key: string) => key.startsWith("entry:") ? { state: "ready", value: entry } : { state: "loading" }
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }), useLive: () => true
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...(await original<typeof import("../changes/ProjectProvider.js")>()), useProject: () => ({ project: { threads: { thread: { lastRunId: h.lastRunId } }, runs: {} } })
}));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({ ACTION_SETTLE_MS: 3_000,
  useRun: () => ({ model: runFromView(selected), gone: undefined, start: h.start, cancel: h.cancel, continueRun: h.continueRun, refresh: h.refresh }) }));
vi.mock("../run/shown-run.js", () => ({ useShownRun: (model: unknown) => model }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({ chosen: null }) }));
vi.mock("../editor/node-editors.js", () => ({ useNodeEditors: () => ({ editor: () => undefined, actions: {}, menu: () => undefined }) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("../breakpoints/Breakpoints.js", async (original) => ({ ...(await original<typeof import("../breakpoints/Breakpoints.js")>()), useEntryBreakpoints: () => ({}) }));
vi.mock("../fork/plan-preview.js", async (original) => ({ ...(await original<typeof import("../fork/plan-preview.js")>()), usePlanPreview: () => undefined }));
vi.mock("../graph/map-overlay.js", async (original) => ({
  ...(await original<typeof import("../graph/map-overlay.js")>()), useMapOverlay: () => ({ statuses: undefined, taken: new Set() })
}));
vi.mock("./useShownTotals.js", () => ({ useShownTotals: () => undefined }));
vi.mock("./header-slot.js", () => ({ useHeaderSlot: () => null }));
vi.mock("./useEntryKeys.js", () => ({ useEntryKeys: () => undefined }));
vi.mock("./useModalFocus.js", async (original) => ({
  ...(await original<typeof import("./useModalFocus.js")>()), useModalFocus: () => undefined
}));
vi.mock("../story/StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("../story/RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("../story/AnswerView.js", () => ({ AnswerView: () => null }));
// Keep the registered Events drawer real; only its stream read is a deterministic fixture.
vi.mock("../events/useEventRead.js", async (original) => ({
  ...(await original<typeof import("../events/useEventRead.js")>()),
  useEventRead: vi.fn((_runId: string | undefined, _modes: readonly StudioStreamMode[]): ReturnType<typeof useEventRead> => ({
    rows: [], dropped: 0, window: undefined, binding: undefined, state: "reading", retry: undefined
  }))
}));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));
vi.mock("./workspace-actions.js", async (original) => ({
  ...(await original<typeof import("./workspace-actions.js")>()), useWorkspaceActions: () => ({ actions: [
    { id: "stopped-turn", group: "turn", label: "Stopped turn action", select: h.start },
    { id: "stopped-agent", group: "agent", label: "Stopped agent action", select: h.start }
  ], sheet: null })
}));

const connection = { info: { capabilities: ["runs", "trace"] },
  call: vi.fn(<T,>(work: (api: Pick<StudioClient, "send">) => Promise<T>) => work({ send: h.send })) };
const at = "2026-11-16T00:00:00Z";
const view: StudioRunView = {
  id: "run-1", workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread", status: "succeeded",
  createdAt: at, updatedAt: at, startedAt: at, endedAt: at, output: null, supersteps: 0, checkpoints: [], steps: []
};
let entry: StudioEntry;
let selected: StudioRunView;
let route: GraphRoute & { kind: "thread" };
let host: ActionHost | undefined;
let tree: ReactElement;
function elements(node: ReactNode): ReactElement<Record<string, unknown> & { children?: ReactNode }>[] {
  return Children.toArray(node).flatMap((child) => isValidElement<Record<string, unknown> & { children?: ReactNode }>(child) ? [child, ...elements(child.props.children)] : []);
}
function propsOf<P>(type: unknown): P {
  const found = elements(tree).find((element) => element.type === type);
  expect(found).toBeDefined(); return found!.props as P;
}
function Probe() {
  tree = EntryView({ route, entryId: "entry", navigate: h.navigate, theme: "light", onThreadChange() {} });
  return null;
}
const story = () => propsOf<StoryColumnProps & { onReadTurn?: (runId: string) => void }>(StoryColumn);
/** The thread's newest run as the project says it, and the page drawn again. */
function arrives(runId: string) { h.lastRunId = runId; host!.render(); }

beforeEach(() => {
  vi.clearAllMocks(); h.width = 1440; h.lastRunId = "run-1"; selected = view;
  route = { kind: "thread", threadId: "thread", runId: "run-1", xray: 0 };
  entry = { id: "entry", label: "Entry", kind: "workflow", source: { module: "./entry.ts", export: "default" }, status: "ready",
    loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture" };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: new URL("http://studio.test/"), innerHeight: 900 }));
  vi.stubGlobal("document", new EventTarget());
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("the map follows the newest turn while the reader is on it", () => {
  it("moves to a turn that arrives later (Slack, a resumed deployment) in place of the one read", () => {
    host = new ActionHost(() => createElement(Probe));
    expect(h.navigate).not.toHaveBeenCalled();
    arrives("run-2");
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ ...route, runId: "run-2" }, { replace: true });
  });

  it("stays on an earlier turn the reader picked", () => {
    h.lastRunId = "run-2";
    host = new ActionHost(() => createElement(Probe));
    arrives("run-3");
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it("stays while a node or a step is open on the newest turn", () => {
    route = { ...route, nodeId: "counter", step: 1 };
    host = new ActionHost(() => createElement(Probe));
    h.navigate.mockClear();
    arrives("run-2");
    expect(h.navigate).not.toHaveBeenCalledWith(expect.objectContaining({ runId: "run-2" }), expect.anything());
  });

  it("stays while a drawer is open over the map", () => {
    host = new ActionHost(() => createElement(Probe));
    propsOf<RunDrawerHostProps>(RunDrawerHost).control.openDrawer("trace"); host.render();
    arrives("run-2");
    expect(h.navigate).not.toHaveBeenCalled();
  });
});

describe("the map follows the turn the reader scrolls to", () => {
  it("shows the turn read, in place of the history entry", () => {
    route = { ...route, runId: "run-2" }; h.lastRunId = "run-2";
    host = new ActionHost(() => createElement(Probe));
    expect(story().onReadTurn).toBeTypeOf("function");
    story().onReadTurn!("run-1");
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({ ...route, runId: "run-1", step: undefined, nodeId: undefined }, { replace: true });
  });

  it("does nothing for the turn the map shows already", () => {
    host = new ActionHost(() => createElement(Probe));
    story().onReadTurn?.("run-1");
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it("keeps the map where it is while a node or a step is open, or a drawer", () => {
    route = { ...route, runId: "run-2", nodeId: "counter" }; h.lastRunId = "run-2";
    host = new ActionHost(() => createElement(Probe));
    h.navigate.mockClear();
    story().onReadTurn?.("run-1");
    expect(h.navigate).not.toHaveBeenCalled();
    route = { kind: "thread", threadId: "thread", runId: "run-2", xray: 0 }; host.render();
    propsOf<RunDrawerHostProps>(RunDrawerHost).control.openDrawer("trace"); host.render();
    h.navigate.mockClear();
    story().onReadTurn?.("run-1");
    expect(h.navigate).not.toHaveBeenCalled();
  });
});
