// EntryView gives MapHead empty words while a reloaded chat's turn is unknown (neither a wrong "Turn 1" nor "Not run yet"),
// then displays the turn StoryColumn reports. Empty chats and entry pages without a run keep "Not run yet".
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioEntry, StudioRunView, StudioStreamMode } from "@omega/studio-protocol/client";
import { useEventRead } from "../events/useEventRead.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { runFromView } from "../run/run-model.js";
import type { GraphRoute } from "../router/routes.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
import { EntryView } from "./EntryView.js";
import { MapHead, type MapHeadProps } from "./MapHead.js";

const h = vi.hoisted(() => ({
  width: 1440,
  threads: {} as Record<string, { readonly lastRunId: string | null }>,
  navigate: vi.fn(),
  send: vi.fn(),
  start: vi.fn(),
  cancel: vi.fn(),
  continueRun: vi.fn(),
  refresh: vi.fn()
}));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./hooks.js", async (original) => ({
  ...(await original<typeof import("./hooks.js")>()),
  useMediaQuery: (query: string) => query.includes("1280") ? h.width >= 1280 : query.includes("1024") ? h.width >= 1024 : h.width < 600,
  useLoad: (key: string) => key.startsWith("entry:") ? { state: "ready", value: entry } : { state: "loading" }
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useLive: () => true
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...(await original<typeof import("../changes/ProjectProvider.js")>()),
  useProject: () => ({ project: { threads: h.threads, runs: {} } })
}));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({
  ACTION_SETTLE_MS: 3_000,
  useRun: (_entryId: string, runId: string | undefined) => ({
    model: runId === undefined ? undefined : runFromView(selected),
    gone: undefined, start: h.start, cancel: h.cancel, continueRun: h.continueRun, refresh: h.refresh
  })
}));
vi.mock("../run/shown-run.js", () => ({ useShownRun: (model: unknown) => model }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({ chosen: null }) }));
vi.mock("../editor/node-editors.js", () => ({ useNodeEditors: () => ({ editor: () => undefined, actions: {}, menu: () => undefined }) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("../breakpoints/Breakpoints.js", async (original) => ({ ...(await original<typeof import("../breakpoints/Breakpoints.js")>()), useEntryBreakpoints: () => ({}) }));
vi.mock("../fork/plan-preview.js", async (original) => ({ ...(await original<typeof import("../fork/plan-preview.js")>()), usePlanPreview: () => undefined }));
vi.mock("../graph/map-overlay.js", async (original) => ({
  ...(await original<typeof import("../graph/map-overlay.js")>()),
  useMapOverlay: () => ({ statuses: undefined, taken: new Set() })
}));
vi.mock("./useShownTotals.js", () => ({ useShownTotals: () => undefined }));
vi.mock("./header-slot.js", () => ({ useHeaderSlot: () => null }));
vi.mock("./useEntryKeys.js", () => ({ useEntryKeys: () => undefined }));
vi.mock("./useModalFocus.js", async (original) => ({
  ...(await original<typeof import("./useModalFocus.js")>()),
  useModalFocus: () => undefined
}));
vi.mock("../story/StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("../story/RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("../story/AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../events/useEventRead.js", async (original) => ({
  ...(await original<typeof import("../events/useEventRead.js")>()),
  useEventRead: vi.fn((_runId: string | undefined, _modes: readonly StudioStreamMode[]): ReturnType<typeof useEventRead> => ({
    rows: [], dropped: 0, window: undefined, binding: undefined, state: "reading", retry: undefined
  }))
}));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));
vi.mock("./workspace-actions.js", async (original) => ({
  ...(await original<typeof import("./workspace-actions.js")>()),
  useWorkspaceActions: () => ({ actions: [], sheet: null })
}));

const connection = {
  info: { capabilities: ["runs", "trace"] },
  call: vi.fn(<T,>(work: (api: Pick<StudioClient, "send">) => Promise<T>) => work({ send: h.send }))
};
const at = "2026-11-30T00:00:00Z";
const selected: StudioRunView = {
  id: "run-5", workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread", status: "succeeded",
  createdAt: at, updatedAt: at, startedAt: at, endedAt: at, output: null, supersteps: 0, checkpoints: [], steps: []
};
const entry: StudioEntry = {
  id: "entry", label: "Entry", kind: "team", source: { module: "./entry.ts", export: "default" }, status: "ready",
  loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture"
};

let route: GraphRoute;
let host: ActionHost | undefined;
let tree: ReactElement;

function elements(node: ReactNode): ReactElement<Record<string, unknown> & { children?: ReactNode }>[] {
  return Children.toArray(node).flatMap((child) => isValidElement<Record<string, unknown> & { children?: ReactNode }>(child) ? [child, ...elements(child.props.children)] : []);
}
function propsOf<P>(type: unknown): P {
  const found = elements(tree).find((element) => element.type === type);
  expect(found).toBeDefined();
  return found!.props as P;
}
function Probe() {
  tree = EntryView({ route, entryId: "entry", navigate: h.navigate, theme: "light", onThreadChange() {} });
  return null;
}
const head = () => propsOf<MapHeadProps>(MapHead);
const story = () => propsOf<StoryColumnProps>(StoryColumn);

beforeEach(() => {
  vi.clearAllMocks();
  h.width = 1440;
  h.threads = { thread: { lastRunId: "run-5" } };
  route = { kind: "thread", threadId: "thread", runId: "run-5", xray: 0 };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: new URL("http://studio.test/"), innerHeight: 900 }));
  vi.stubGlobal("document", new EventTarget());
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("EntryView map head while turn is unknown", () => {
  it("shows empty words on a reloaded chat run before StoryColumn reports the turn, then shows Turn 5 of 5", () => {
    host = new ActionHost(() => createElement(Probe));
    expect(head().where).toBe("");
    expect(head().latest).toBeUndefined();

    story().onWhere?.("Turn 5 of 5 (latest)", undefined);
    host.render();
    expect(head().where).toBe("Turn 5 of 5 (latest)");
    expect(head().latest).toBeUndefined();
  });

  it("shows empty words on a thread route while the conversation loads, then Not run yet once it is ready", () => {
    h.threads = {};
    route = { kind: "thread", threadId: "thread", runId: undefined, xray: 0 };
    host = new ActionHost(() => createElement(Probe));
    story().onReady?.(false);
    host.render();
    expect(head().where).toBe("");
    expect(head().latest).toBeUndefined();

    story().onReady?.(true);
    host.render();
    expect(head().where).toBe("Not run yet");
  });

  it("keeps Not run yet on an empty thread and on an entry page without a run", () => {
    h.threads = { empty: { lastRunId: null } };
    route = { kind: "thread", threadId: "empty", runId: undefined, xray: 0 };
    host = new ActionHost(() => createElement(Probe));
    story().onReady?.(true);
    host.render();
    expect(head().where).toBe("Not run yet");

    route = { kind: "entry", entryId: "entry", runId: undefined, xray: 0 };
    host.render();
    expect(head().where).toBe("Not run yet");
  });

  it("offers Jump to latest beside an older turn and navigates to the latest run", () => {
    route = { kind: "thread", threadId: "thread", runId: "run-1", xray: 0 };
    host = new ActionHost(() => createElement(Probe));
    story().onWhere?.("Turn 1 of 5 (older)", "run-5");
    host.render();
    expect(head().where).toBe("Turn 1 of 5 (older)");
    expect(head().latest).toBeTypeOf("function");

    head().latest!();
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "thread", threadId: "thread", runId: "run-5", xray: 0 }));
  });
});
