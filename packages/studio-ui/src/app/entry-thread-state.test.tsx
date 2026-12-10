import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import type { GraphRoute } from "../router/routes.js";
import { DEFAULT_RUN_OPTIONS } from "../run-options/run-options.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
import { EntryView } from "./EntryView.js";
import type { useWorkspaceActions } from "./workspace-actions.js";

const points = { before: [], after: ["read"] };
const preset = { id: "sample", version: 2 };
const start = vi.fn();
let beforeSend: (() => Promise<boolean>) | undefined;
let runProblem: string | undefined;
let info: { capabilities: string[]; limits?: { maxBodyBytes: number } };
const connection = { get info() { return info; } };
let sendPoints = true;
let savedSet: { before: string[]; after: string[] } = points;
let settings: Parameters<typeof useWorkspaceActions>[0];
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./hooks.js", async (original) => ({ ...(await original<typeof import("./hooks.js")>()), useMediaQuery: () => true, useLoad: (key: string) => key.startsWith("entry:") ? { state: "ready", value: { id: "editor", kind: "workflow", label: "Editor", source: { module: "m.ts", export: null }, status: "ready", loadError: null, runnable: true, default: true, fingerprint: "f" } } : { state: "loading" } }));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({ ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }), useLive: () => true }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { chat: { id: "chat", name: "Chat", runCount: 1, lastRunId: "r1", lastRunStatus: "succeeded" } }, runs: {} } }) }));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({ ACTION_SETTLE_MS: 3000, useRun: () => ({ start, problem: runProblem }) }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({ chosen: null, ref: preset }) }));
vi.mock("../editor/node-editors.js", () => ({ useNodeEditors: () => ({}) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({ beforeSend }) }));
vi.mock("../breakpoints/Breakpoints.js", () => ({ useEntryBreakpoints: () => ({ set: savedSet, sendable: () => sendPoints ? points : undefined }) }));
vi.mock("../fork/plan-preview.js", async (original) => ({ ...(await original<typeof import("../fork/plan-preview.js")>()), usePlanPreview: () => undefined }));
vi.mock("../graph/map-overlay.js", () => ({ useMapOverlay: () => ({}) }));
vi.mock("./useShownTotals.js", () => ({ useShownTotals: () => undefined }));
vi.mock("./header-slot.js", () => ({ useHeaderSlot: () => null }));
vi.mock("./workspace-actions.js", () => ({ useWorkspaceActions: (input: typeof settings) => { settings = input; return { actions: [], sheet: null }; } }));
vi.mock("./run-drawer.js", () => ({ RunDrawerHost: () => null, useRunDrawer: () => ({ open: undefined }) }));

function storyProps(tree: ReactNode): StoryColumnProps | undefined {
  for (const element of Children.toArray(tree)) {
    if (!isValidElement<{ children?: ReactNode }>(element)) continue;
    if (element.type === StoryColumn) return element.props as StoryColumnProps;
    const found = storyProps(element.props.children);
    if (found) return found;
  }
  return undefined;
}
let host: ActionHost;
let story: StoryColumnProps;
const entryId = "editor";
function mount() {
  const route: GraphRoute = { kind: "thread", threadId: "chat", runId: undefined, xray: 0 };
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  function Probe() {
    story = storyProps(EntryView({ route, entryId, theme: "light", navigate() {}, onThreadChange() {} }))!;
    return null;
  }
  host = new ActionHost(() => <Probe />);
  host.render();
}
afterEach(() => { host?.unmount(); vi.unstubAllGlobals(); start.mockClear(); sendPoints = true; savedSet = points; beforeSend = undefined; runProblem = undefined; });

it("a workflow conversation offers the saved-state start and sends it with the next turn", async () => {
  info = { capabilities: [] };
  mount();
  expect(settings.canSeedFromThreadState).toBe(true);
  settings.setRunOptions({ ...DEFAULT_RUN_OPTIONS, fromThreadState: true });
  host.render();
  await story.onSend("hi");
  expect(start).toHaveBeenCalledWith("hi", { kind: "thread", threadId: "chat" }, expect.objectContaining({ fromThreadState: true }));
});
