// @vitest-environment jsdom
// The page of a run a rollback deleted says so, with the time in house style ("This run was rolled back at 11:05 AM"),
// and links the fork that came from it (a run of the same thread whose parent is the rolled-back run). It shows no other
// run's turns or decision under that run's address: the story is told the routed run is gone. A run deleted with its
// thread, or one the server never knew, keeps its plain words. Deterministic component test with a mocked run hook and
// story; not browser evidence.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioPresetCatalog } from "@omega/studio-protocol/client";

const f = vi.hoisted(() => ({
  story: undefined as undefined | Record<string, unknown>,
  gone: undefined as string | undefined, goneAt: undefined as string | undefined, goneThreadId: undefined as string | undefined,
  threads: {} as Record<string, unknown>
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
  const info = { server: { name: "omega dev" }, capabilities: ["presets"], store: { deletesRuns: true } };
  const connection = { ...base, get info() { return info; }, call: <T,>(work: (c: typeof client) => Promise<T>) => work(client) };
  const value = { connection, epoch: 1, gate: { kind: "ready", info } };
  return { ...actual, useConnection: () => value, useOptionalConnection: () => value, useLive: () => true };
});
vi.mock("./hooks.js", async (original) => ({ ...(await original<typeof import("./hooks.js")>()), useMediaQuery: () => true, useLoad: () => ({ state: "loading" }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: f.threads, runs: {} } }) }));
vi.mock("../drift/DevEvents.js", async (original) => ({ ...(await original<typeof import("../drift/DevEvents.js")>()), useDevState: () => ({ generation: 1 }) }));
vi.mock("../run/useRun.js", () => ({
  ACTION_SETTLE_MS: 3000,
  useRun: () => ({ start: () => undefined, problem: undefined, gone: f.gone, goneAt: f.goneAt, goneThreadId: f.goneThreadId, model: undefined })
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
  return { StoryColumn: (props: Record<string, unknown>) => { f.story = props; return createElement("div", { "data-testid": "story-mock" }); } };
});

vi.setConfig({ testTimeout: 30_000 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let unmount: (() => void) | undefined;

async function load(): Promise<HTMLElement> {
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
    route: { kind: "thread", threadId: "thread_1", runId: "run_gone", xray: 0 }, entryId: ENTRY, theme: "light", navigate() {}, onThreadChange() {}
  } as never)));
  for (let turn = 0; turn < 6; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return page;
}

const today1105 = () => { const at = new Date(); at.setHours(11, 5, 0, 0); return at.toISOString(); };
const thread = (runs: readonly Record<string, unknown>[]) => ({
  id: "thread_1", name: "thread_1", entryId: ENTRY, metadata: {}, status: "waiting", runs, runCount: runs.length,
  lastRunId: "run_fork", lastRunStatus: "waiting", createdAt: today1105(), updatedAt: today1105()
});

beforeEach(() => {
  window.localStorage.clear();
  f.story = undefined; f.gone = undefined; f.goneAt = undefined; f.goneThreadId = undefined;
  f.threads = { thread_1: thread([{ id: "run_1", status: "succeeded", toolCallWaiting: false }, { id: "run_fork", status: "waiting", toolCallWaiting: false, parentRunId: "run_gone", relation: "fork" }]) };
});
afterEach(() => { unmount?.(); vi.restoreAllMocks(); });

describe("a rolled-back run's page", () => {
  it("says when it was rolled back, in house style, and links the fork that came from it", async () => {
    f.gone = "rolled-back"; f.goneAt = today1105(); f.goneThreadId = "thread_1";
    const page = await load();
    const notice = page.querySelector('[data-testid="run-gone"]');
    expect(notice?.getAttribute("data-gone")).toBe("rolled-back");
    expect(notice?.textContent).toContain("This run was rolled back at 11:05 AM.");
    const time = notice?.querySelector("time");
    expect(time?.getAttribute("dateTime")).toBe(f.goneAt);
    expect(notice?.textContent).not.toContain(f.goneAt!);
    expect(notice?.textContent).not.toContain("run_gone");
    const link = notice?.querySelector("a");
    expect(link?.textContent).toBe("Open the fork that came from it");
    expect(link?.getAttribute("href")).toContain("run_fork");
    expect(link?.getAttribute("href")).toContain("thread_1");
  });

  it("names no fork when none came from it", async () => {
    f.gone = "rolled-back"; f.goneAt = today1105(); f.goneThreadId = "thread_1";
    f.threads = { thread_1: thread([{ id: "run_1", status: "succeeded", toolCallWaiting: false }]) };
    const page = await load();
    const notice = page.querySelector('[data-testid="run-gone"]');
    expect(notice?.textContent).toContain("This run was rolled back at 11:05 AM.");
    expect(notice?.querySelector("a")).toBeNull();
  });

  it("tells the story the routed run is gone, so it shows no other run's turns or decision", async () => {
    f.gone = "rolled-back"; f.goneAt = today1105(); f.goneThreadId = "thread_1";
    await load();
    expect(f.story?.["goneRun"]).toBe(true);
  });

  it("keeps the plain words and values for a deleted or unknown run", async () => {
    f.gone = "deleted";
    let page = await load();
    expect(page.querySelector('[data-testid="run-gone"]')?.getAttribute("data-gone")).toBe("deleted");
    expect(f.story?.["goneRun"]).toBe(true);
    f.gone = "not-found";
    page = await load();
    expect(page.querySelector('[data-testid="run-gone"]')?.getAttribute("data-gone")).toBe("not-found");
  });

  it("tells the story nothing is gone while the run reads", async () => {
    await load();
    expect(f.story?.["goneRun"]).toBeFalsy();
  });
});
