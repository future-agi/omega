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
vi.mock("./hooks.js", async (original) => ({ ...(await original<typeof import("./hooks.js")>()), useMediaQuery: () => true, useLoad: () => ({ state: "loading" }) }));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({ ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }), useLive: () => true }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: {}, runs: {} } }) }));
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
function mount(kind: "thread" | "new-thread" | "stateless") {
  const route: GraphRoute = kind === "thread" ? { kind, threadId: "chat", runId: undefined, xray: 0 } : { kind: "entry", entryId, runId: undefined, xray: 0 };
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  function Probe() {
    story = storyProps(EntryView({ route, entryId, theme: "light", navigate() {}, onThreadChange() {} }))!;
    return null;
  }
  host = new ActionHost(() => <Probe />);
  settings.setStateless(kind === "stateless");
  settings.setRunOptions({ ...DEFAULT_RUN_OPTIONS, afterSeconds: 3 });
  host.render();
}
afterEach(() => { host?.unmount(); vi.unstubAllGlobals(); start.mockClear(); sendPoints = true; savedSet = points; beforeSend = undefined; runProblem = undefined; });

it("explains that a request is too large before asking for a model key", async () => {
  beforeSend = vi.fn(async () => false);
  info = { capabilities: [], limits: { maxBodyBytes: 1 } };
  mount("thread");
  expect(await story.onSend("input")).toBe(false);
  host.render();
  expect(beforeSend).not.toHaveBeenCalled();
  expect(story.problem).toMatch(/too large/i);
});

it("shows the most recent failure when another run action follows a size warning", async () => {
  runProblem = "Previous action failed";
  info = { capabilities: [], limits: { maxBodyBytes: 1 } };
  mount("thread");
  await story.onSend("input"); host.render();
  expect(story.problem).toMatch(/too large/i);
  runProblem = "Could not replay this turn";
  host.render();
  expect(story.problem).toBe(runProblem);
});

it.each(["thread", "new-thread", "stateless"] as const)("keeps a %s draft and its saved pause points one byte over the limit, but sends at the limit", async (kind) => {
  const input = { message: "Quoted \"雪☃\"\n" };
  const body = { ...(kind === "stateless" ? { entry: entryId } : {}), input, afterSeconds: 3, preset, breakpoints: points };
  const bytes = new TextEncoder().encode(JSON.stringify(body)).byteLength;
  info = { capabilities: [], limits: { maxBodyBytes: bytes - 1 } };
  mount(kind);
  const sent = await story.onSend(input);
  host.render();
  expect(start).not.toHaveBeenCalled();
  expect(sent).toBe(false);
  expect(story.problem).toMatch(/too large/i);
  expect(story.problem).toMatch(/pause points/i);
  info.limits = { maxBodyBytes: bytes };
  await story.onSend(input);
  host.render();
  expect(start).toHaveBeenCalledExactlyOnceWith(input, expect.objectContaining({ kind }), { policy: { afterSeconds: 3 }, preset, breakpoints: points });
  expect(story.problem).toBeUndefined();
});

it("does not suggest removing pause points when none are sent, or block a retry with no advertised limit", async () => {
  sendPoints = false;
  info = { capabilities: [], limits: { maxBodyBytes: 1 } };
  mount("new-thread");
  await story.onSend("input"); host.render();
  expect(start).not.toHaveBeenCalled();
  expect(story.problem).toMatch(/too large/i);
  expect(story.problem).not.toMatch(/pause points/i);
  info = { capabilities: [] };
  await story.onSend("input"); host.render();
  expect(start).toHaveBeenCalledTimes(1);
  expect(story.problem).toBeUndefined();
});

it("retires a size warning once the saved pause points are cleared", async () => {
  info = { capabilities: [], limits: { maxBodyBytes: 1 } };
  mount("thread");
  await story.onSend("input"); host.render();
  expect(story.problem).toMatch(/pause points/i);
  savedSet = { before: [], after: [] }; sendPoints = false;
  host.render();
  expect(story.problem).toBeUndefined();
});
