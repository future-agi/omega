// @vitest-environment jsdom
// A run's page reads what belongs to the run (its totals, its trace tree for the subagents count) only once the run
// itself was read: a link to a run that is gone (rolled back, deleted) answers 404 to those reads too, on every load.
// Deterministic component test with a mocked run hook; not browser evidence.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioPresetCatalog } from "@omega/studio-protocol/client";

const f = vi.hoisted(() => ({
  model: undefined as unknown, gone: undefined as string | undefined,
  totals: [] as (string | undefined)[], traced: [] as string[]
}));
const ENTRY = "support";
const catalog: StudioPresetCatalog = {
  protocol: "studio-presets/1", entryId: ENTRY, defaultPresetId: null, presets: [],
  options: { agents: [], contextSchema: null, nodes: [], problems: [] }
};

vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  const { fakeConnection: base, api: real } = await import("../projects/projects.test-helpers.js");
  const client = Object.assign(Object.create(real), { presets: async () => catalog, send: async () => ({ models: [] }), getThread: async () => ({}) });
  const info = { server: { name: "omega dev" }, capabilities: ["presets", "trace", "run-totals"], store: { deletesRuns: true } };
  const connection = { ...base, get info() { return info; }, call: <T,>(work: (c: typeof client) => Promise<T>) => work(client) };
  const value = { connection, epoch: 1, gate: { kind: "ready", info } };
  return { ...actual, useConnection: () => value, useOptionalConnection: () => value, useLive: () => true };
});
vi.mock("./hooks.js", async (original) => ({ ...(await original<typeof import("./hooks.js")>()), useMediaQuery: () => true, useLoad: () => ({ state: "loading" }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: {}, runs: {} } }) }));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({
  ACTION_SETTLE_MS: 3000,
  useRun: () => ({ start: () => undefined, problem: undefined, gone: f.gone, model: f.model })
}));
vi.mock("../run/shown-run.js", () => ({ useShownRun: (model: unknown) => model }));
vi.mock("../editor/node-editors.js", () => ({ useNodeEditors: () => ({}) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({ beforeSend: undefined }) }));
vi.mock("../breakpoints/Breakpoints.js", () => ({ useEntryBreakpoints: () => ({ set: { before: [], after: [] }, sendable: () => undefined }) }));
vi.mock("../fork/plan-preview.js", async (original) => ({ ...(await original<typeof import("../fork/plan-preview.js")>()), usePlanPreview: () => undefined }));
vi.mock("../graph/map-overlay.js", () => ({ useMapOverlay: () => ({}) }));
vi.mock("./useShownTotals.js", () => ({ useShownTotals: (runId: string | undefined) => { f.totals.push(runId); return undefined; } }));
vi.mock("../subagents/subagent-chip-loader.js", async (original) => ({
  ...(await original<typeof import("../subagents/subagent-chip-loader.js")>()),
  SubagentsRunningReader: ({ runIds }: { runIds: readonly string[] }) => { f.traced.push(...runIds); return null; }
}));
vi.mock("./header-slot.js", () => ({ useHeaderSlot: () => null }));
vi.mock("../threads/ThreadsRail.js", () => ({ ThreadsRail: () => null, requestRailOpen: () => undefined }));
vi.mock("./run-drawer.js", () => ({ RunDrawerHost: () => null, useRunDrawer: () => ({ open: undefined }) }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../story/StoryColumn.js", async () => {
  const { createElement } = await import("react");
  return { StoryColumn: () => createElement("div", { "data-testid": "story-mock" }) };
});

vi.setConfig({ testTimeout: 30_000 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let unmount: (() => void) | undefined;

async function load(): Promise<void> {
  unmount?.();
  vi.resetModules();
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { EntryView } = await import("./EntryView.js");
  const page = document.createElement("div");
  document.body.append(page);
  const root = createRoot(page);
  unmount = () => { act(() => root.unmount()); page.remove(); unmount = undefined; };
  await act(async () => root.render(createElement(EntryView, {
    route: { kind: "thread", threadId: "thread_1", runId: "run_x", xray: 0 }, entryId: ENTRY, theme: "light", navigate() {}, onThreadChange() {}
  } as never)));
  for (let turn = 0; turn < 6; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

beforeEach(() => { window.localStorage.clear(); f.model = undefined; f.gone = undefined; f.totals.length = 0; f.traced.length = 0; });
afterEach(() => { unmount?.(); vi.restoreAllMocks(); });

describe("a run's own reads on its page", () => {
  it("wait while the run itself is not read yet", async () => {
    await load();
    expect(f.totals.length).toBeGreaterThan(0);
    expect(f.totals.every((runId) => runId === undefined)).toBe(true);
    expect(f.traced).toEqual([]);
  });

  it("are made once the run was read", async () => {
    f.model = { runId: "run_x", status: "succeeded", nodes: {}, executions: [], checkpoints: [], view: undefined, replayed: false };
    await load();
    expect(f.totals).toContain("run_x");
    expect(f.traced).toContain("run_x");
  });

  it("are not made for a run that is gone", async () => {
    f.gone = "rolled-back";
    await load();
    expect(f.totals.every((runId) => runId === undefined)).toBe(true);
    expect(f.traced).toEqual([]);
  });
});
