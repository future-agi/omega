// @vitest-environment jsdom
// The workflow page says "Recorded in" only once the shown run has ended (succeeded, failed or cancelled). A run that is
// paused at a breakpoint, interrupted or waiting on a person has not ended, so the page says nothing about where it was
// recorded then. Deterministic component interactions against a fake connection and a fake Studio server; not browser
// evidence.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioPresetCatalog } from "@omega/studio-protocol/client";
import { fixture, fresh, project, runItem, api as projectApi } from "../projects/projects.test-helpers.js";

const f = vi.hoisted(() => ({
  story: undefined as undefined | Record<string, unknown>, open: undefined as unknown,
  runId: undefined as string | undefined, status: "succeeded" as string
}));
const ENTRY = "checkout";
const catalog: StudioPresetCatalog = {
  protocol: "studio-presets/1", entryId: ENTRY, defaultPresetId: null, presets: [],
  options: { agents: [], contextSchema: null, nodes: [], problems: [] }
};

vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  const { fakeConnection: base, api: real } = await import("../projects/projects.test-helpers.js");
  const client = Object.assign(Object.create(real), {
    presets: async () => catalog,
    send: async (method: string, path: string, ...rest: unknown[]) => path.includes("/studio/v1/projects") || path.includes("/studio/v1/runs")
      ? (projectApi.send as (...a: unknown[]) => unknown).call(projectApi, method, path, ...rest) : { models: [] },
    getThread: async () => ({})
  });
  const info = { server: { name: "omega dev" }, capabilities: ["presets"], store: { deletesRuns: true } };
  const connection = { ...base, get info() { return info; }, call: <T,>(work: (c: typeof client) => Promise<T>) => work(client) };
  const value = { connection, epoch: 1, gate: { kind: "ready", info } };
  return { ...actual, useConnection: () => value, useOptionalConnection: () => value, useLive: () => true };
});
vi.mock("./hooks.js", async (original) => ({ ...(await original<typeof import("./hooks.js")>()), useMediaQuery: () => true, useLoad: () => ({ state: "loading" }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: {}, runs: {} } }) }));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({
  ACTION_SETTLE_MS: 3000,
  useRun: () => ({
    start: () => undefined, problem: undefined, gone: undefined,
    model: f.runId === undefined ? undefined : { runId: f.runId, status: f.status, nodes: {}, executions: [], checkpoints: [], view: undefined, replayed: false }
  })
}));
vi.mock("../run/shown-run.js", () => ({ useShownRun: (model: unknown) => model }));
vi.mock("../editor/node-editors.js", () => ({ useNodeEditors: () => ({}) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({ beforeSend: undefined }) }));
vi.mock("../breakpoints/Breakpoints.js", () => ({ useEntryBreakpoints: () => ({ set: { before: [], after: [] }, sendable: () => undefined }) }));
vi.mock("../fork/plan-preview.js", async (original) => ({ ...(await original<typeof import("../fork/plan-preview.js")>()), usePlanPreview: () => undefined }));
vi.mock("../graph/map-overlay.js", () => ({ useMapOverlay: () => ({}) }));
vi.mock("./useShownTotals.js", () => ({ useShownTotals: () => undefined }));
vi.mock("./header-slot.js", () => ({ useHeaderSlot: () => null }));
vi.mock("../threads/ThreadsRail.js", () => ({ ThreadsRail: () => null, requestRailOpen: () => undefined }));
vi.mock("./run-drawer.js", () => ({ RunDrawerHost: () => null, useRunDrawer: () => ({ open: undefined }) }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../story/StoryColumn.js", async () => {
  const { createElement } = await import("react");
  return { StoryColumn: (props: Record<string, unknown>) => { f.story = props; return createElement("div", { "data-testid": "composer-foot" }, props["composerExtra"] as never); } };
});

vi.setConfig({ testTimeout: 30_000 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let unmount: (() => void) | undefined;
let page: HTMLElement;

async function settle(): Promise<void> {
  const { act } = await import("react");
  for (let turn = 0; turn < 6; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
async function load(): Promise<HTMLElement> {
  unmount?.();
  vi.resetModules();
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { EntryView } = await import("./EntryView.js");
  page = document.createElement("div");
  document.body.append(page);
  const root = createRoot(page);
  unmount = () => { act(() => root.unmount()); page.remove(); unmount = undefined; };
  await act(async () => root.render(createElement(EntryView, {
    route: { kind: "entry", entryId: ENTRY, runId: f.runId, xray: 0 }, entryId: ENTRY, theme: "light", navigate() {}, onThreadChange() {}
  } as never)));
  await settle();
  return page;
}

beforeEach(() => {
  fresh();
  window.localStorage.clear();
  f.story = undefined; f.runId = undefined; f.status = "succeeded";
  fixture.projects = [project("proj_1", "Support triage")];
  fixture.runs = [runItem("run_9", "succeeded", "proj_1", { entryId: ENTRY })];
});
afterEach(() => { unmount?.(); vi.restoreAllMocks(); });

async function waitAWhile(): Promise<void> {
  const { act } = await import("react");
  for (let wait = 0; wait < 20; wait++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
}

describe("a workflow run that has not ended", () => {
  for (const status of ["paused", "interrupted", "waiting"]) {
    it(`says nothing about where it was recorded while ${status}`, async () => {
      f.runId = "run_9"; f.status = status;
      await load();
      await waitAWhile();
      expect(page.querySelector('[data-testid="run-project"]') === null, `run-project shown for status ${status}`).toBe(true);
    });
  }
  it("says it once the run was cancelled", async () => {
    f.runId = "run_9"; f.status = "cancelled";
    await load();
    const { act } = await import("react");
    for (let wait = 0; wait < 60 && page.querySelector('[data-testid="run-project"]') === null; wait++) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    }
    expect(page.querySelector('[data-testid="run-project"]') !== null, "run-project missing for status cancelled").toBe(true);
  });
});
