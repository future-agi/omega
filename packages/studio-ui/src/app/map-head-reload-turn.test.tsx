// @vitest-environment jsdom
// After a fresh reload of a 5-turn chat, EntryView's map head names the turn the story shows ("Turn 5 of 5 (latest)"),
// with no "(older)" and no "Jump to latest", even while earlier turns are still reading and the selected run arrives
// first. While a thread's turns are loading, the map head shows no turn words, then reads "Not run yet" for a no-runs
// thread or the turn label once loaded. A routed turn stays visible before the thread loads or if getThread fails, and
// picking an older turn keeps "(older)" with Jump to latest.
import { act, useCallback, useState, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChangeRun, StudioRunView, StudioThread } from "@omega/studio-protocol/client";
import { isGraphRoute, type GraphRoute } from "../router/routes.js";
import type { Navigate } from "../router/useRoute.js";
import type { TurnViewProps } from "../story/TurnView.js";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const state = vi.hoisted(() => ({
  connection: undefined as unknown,
  store: undefined as unknown
}));

vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection: state.connection, epoch: 0, gate: { kind: "ready" as const } }),
  useOptionalConnection: () => ({ connection: state.connection, epoch: 0, gate: { kind: "ready" as const } }),
  useLive: () => true
}));
vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => state.store
}));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true, generation: 0 }) }));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("../input/Composer.js", () => ({ Composer: () => null }));
vi.mock("../annotation-queues/ReviewSummary.js", () => ({ ReviewSummary: () => null }));
vi.mock("../story/reading-level.js", () => ({
  useReadingLevel: () => ["answers", () => undefined],
  LEVEL_WORD: { answers: "Answers", steps: "Steps", raw: "Raw" },
  nextLevel: () => "answers"
}));
vi.mock("../story/StopAllTurns.js", () => ({ StopAllTurns: () => null }));
vi.mock("../story/TurnView.js", () => ({
  TurnView: (props: TurnViewProps) => (
    <article
      data-testid="turn"
      data-turn={props.turn.number}
      data-run-id={props.version.runId}
      data-selected={props.selected}
      aria-current={props.selected ? "true" : undefined}
    />
  )
}));
vi.mock("../threads/ThreadsRail.js", () => ({
  requestRailOpen: () => undefined,
  ThreadsRail: () => null
}));
vi.mock("../datasets/DatasetsLink.js", () => ({ DatasetsLink: () => null }));
vi.mock("../projects/ProjectChoice.js", () => ({ ProjectChoice: () => null }));
vi.mock("../projects/ProjectScreens.js", () => ({ LazyRunProjectLink: () => null }));
vi.mock("../projects/project-choice-store.js", () => ({ useKeptProject: () => ["", () => undefined] as const }));
vi.mock("../presets/AssistantChoice.js", () => ({ AssistantChoice: () => null }));
vi.mock("../presets/usePresets.js", () => ({
  usePresets: () => ({
    catalog: undefined, problem: undefined, chosen: null, choose: () => undefined,
    version: null, versionGone: undefined, chooseVersion: () => undefined, ref: undefined,
    write: async () => undefined
  })
}));
vi.mock("../presets/useModelChoice.js", () => ({
  useModelChoice: () => ({ models: undefined, chosen: undefined, choose: () => undefined, body: {} })
}));
vi.mock("../editor/node-editors.js", () => ({
  useNodeEditors: () => ({
    actions: { hasSettings: () => false },
    menu: () => [],
    editor: () => undefined
  })
}));
vi.mock("../breakpoints/Breakpoints.js", () => ({
  BreakpointsScope: ({ children }: { readonly children: ReactNode }) => <>{children}</>,
  useEntryBreakpoints: () => ({
    set: { before: [], after: [] },
    rules: { before: new Set<string>(), after: new Set<string>() },
    toggle: () => undefined,
    sendable: () => undefined
  })
}));
vi.mock("./workspace-actions.js", () => ({
  useWorkspaceActions: () => ({ actions: [], sheet: null, open: () => undefined })
}));
vi.mock("./registry.js", () => ({
  STUDIO_PANELS: [],
  STUDIO_DRAWERS: [],
  reduceRunEvent: (run: unknown) => run
}));
vi.mock("./run-drawer.js", () => ({
  drawerOwnsEscape: () => false,
  RunDrawerHost: () => null,
  useRunDrawer: () => ({ open: undefined, openDrawer: () => undefined, close: () => undefined })
}));
vi.mock("./lazy-chunk.js", async () => {
  const { createContext } = await import("react");
  return {
    ChunkNote: createContext<string | undefined>(undefined),
    importChunk: () => new Promise<never>(() => undefined),
    lazyChunk: () => Object.assign(() => null, { load: async () => undefined }),
    lazyRouteChunk: () => () => null
  };
});

const { EntryView } = await import("./EntryView.js");

const IDS = ["run_1", "run_2", "run_3", "run_4", "run_5"] as const;
const iso = (seconds: number): string => new Date(Date.UTC(2026, 10, 30, 10, 0, seconds)).toISOString();
const viewOf = (id: string, seconds: number): StudioRunView => ({
  id, workflowId: "team", traceId: "", status: "succeeded",
  createdAt: iso(seconds), updatedAt: iso(seconds), startedAt: iso(seconds), endedAt: iso(seconds),
  output: `Answer ${seconds}`, supersteps: 1, steps: [], checkpoints: [], threadId: "thread_5", entryId: "team"
});
const changeRunOf = (id: string, seconds: number): StudioChangeRun => ({
  id, threadId: "thread_5", entryId: "team", status: "succeeded", toolCallWaiting: false,
  attempt: 1, lastCheckpointId: null, updatedAt: iso(seconds)
});
const threadOf = (ids: readonly string[]): StudioThread => ({
  id: "thread_5", entryId: "team", name: "Team chat", metadata: {}, model: null, status: "idle",
  runs: ids.map((id) => ({ id, status: "succeeded", toolCallWaiting: false })),
  runCount: ids.length, lastRunId: ids.at(-1) ?? null, lastRunStatus: ids.length === 0 ? null : "succeeded",
  createdAt: iso(1), updatedAt: iso(ids.length)
});
const noop = () => undefined;

function EntryHarness({ initialRoute }: { readonly initialRoute: GraphRoute }): ReactElement {
  const [route, setRoute] = useState<GraphRoute>(initialRoute);
  const navigate: Navigate = useCallback((next) => {
    if (isGraphRoute(next)) setRoute(next);
  }, []);
  return <EntryView route={route} entryId="team" navigate={navigate} theme="light" onThreadChange={noop} />;
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
let threadDeferred: Deferred<StudioThread>;
let threadRead: () => Promise<StudioThread>;
let runDeferreds: Map<string, Deferred<StudioRunView>>;

function mount(element: ReactElement): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
  return host;
}

const flush = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

beforeEach(() => {
  threadDeferred = deferred<StudioThread>();
  threadRead = () => threadDeferred.promise;
  runDeferreds = new Map(IDS.map((id) => [id, deferred<StudioRunView>()]));
  const pending = new Promise<never>(() => undefined);
  const api = {
    entry: () => pending,
    entryGraph: () => pending,
    entrySchemas: () => pending,
    getThread: () => threadRead(),
    getRun: (id: string) => runDeferreds.get(id)?.promise ?? pending,
    send: () => pending,
    streamRun: () => ({ done: pending })
  };
  state.connection = {
    api,
    info: { capabilities: [] },
    pageLink: (hash: string) => hash,
    call: <T,>(work: (client: typeof api) => Promise<T>) => work(api),
    report: noop
  };
  state.store = {
    project: {
      threads: { thread_5: threadOf(IDS) },
      runs: Object.fromEntries(IDS.map((id, index) => [id, changeRunOf(id, index + 1)]))
    },
    known: {},
    pending: [],
    ready: true,
    failure: undefined,
    removedRuns: new Set<string>()
  };
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(min-width: 1280px)",
    media: query,
    addEventListener: noop,
    removeEventListener: noop
  }));
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = undefined;
  root = undefined;
  vi.unstubAllGlobals();
});

describe("map head turn label after reload", () => {
  it("reads Turn 5 of 5 on a fresh reload of a 5-turn chat while earlier turns are still reading, matching the story", async () => {
    const page = mount(<EntryHarness initialRoute={{ kind: "thread", threadId: "thread_5", runId: "run_5", xray: 0 }} />);
    const where = () => page.querySelector('[data-testid="map-where"]')?.textContent ?? "";
    const selected = () => page.querySelector<HTMLElement>('[data-testid="turn"][data-selected="true"]');

    expect(where()).toBe("Turn 5 of 5 (latest)");
    expect(where().includes("(older)")).toBe(false);
    expect(page.querySelector('[data-testid="map-latest"]')).toBeNull();
    expect(selected()?.dataset.turn).toBe("5");
    expect(selected()?.dataset.runId).toBe("run_5");

    // Selected latest run arrives first while earlier turns are still in flight.
    await act(async () => {
      runDeferreds.get("run_5")!.resolve(viewOf("run_5", 5));
      await flush();
    });

    expect(where()).toBe("Turn 5 of 5 (latest)");
    expect(where().includes("(older)")).toBe(false);
    expect(page.querySelector('[data-testid="map-latest"]')).toBeNull();
    expect(selected()?.dataset.turn).toBe("5");
    expect(selected()?.dataset.runId).toBe("run_5");

    await act(async () => {
      for (const [index, id] of IDS.entries()) {
        if (id !== "run_5") runDeferreds.get(id)!.resolve(viewOf(id, index + 1));
      }
      await flush();
    });

    expect(where()).toBe("Turn 5 of 5 (latest)");
    expect(where().includes("(older)")).toBe(false);
    expect(page.querySelector('[data-testid="map-latest"]')).toBeNull();
    expect(selected()?.dataset.turn).toBe("5");
    expect(selected()?.dataset.runId).toBe("run_5");
  });

  it("shows no turn words in EntryView while the thread is loading, keeps the routed turn visible, then reads Turn 5 of 5 once loaded", async () => {
    state.store = {
      project: { threads: {}, runs: {} },
      known: {},
      pending: [],
      ready: false,
      failure: undefined,
      removedRuns: new Set<string>()
    };
    const page = mount(<EntryHarness initialRoute={{ kind: "thread", threadId: "thread_5", runId: "run_5", xray: 0 }} />);
    const where = () => page.querySelector('[data-testid="map-where"]')?.textContent ?? "";

    expect(where()).toBe("");
    expect(where().includes("Turn 1")).toBe(false);
    expect(where()).not.toBe("Not run yet");
    expect(page.querySelector('[data-testid="map-latest"]')).toBeNull();
    expect(page.querySelector('[data-testid="turn"][data-run-id="run_5"]')).not.toBeNull();

    await act(async () => {
      threadDeferred.resolve(threadOf(IDS));
      await flush();
    });

    expect(where()).toBe("Turn 5 of 5 (latest)");
    expect(where().includes("(older)")).toBe(false);
    expect(page.querySelector('[data-testid="map-latest"]')).toBeNull();
    expect(page.querySelector<HTMLElement>('[data-testid="turn"][data-selected="true"]')?.dataset.turn).toBe("5");
  });

  it("shows no turn words while a no-runs thread is loading, then reads Not run yet once loaded", async () => {
    state.store = {
      project: { threads: {}, runs: {} },
      known: {},
      pending: [],
      ready: false,
      failure: undefined,
      removedRuns: new Set<string>()
    };
    const page = mount(<EntryHarness initialRoute={{ kind: "thread", threadId: "thread_empty", runId: undefined, xray: 0 }} />);
    const where = () => page.querySelector('[data-testid="map-where"]')?.textContent ?? "";

    expect(where()).toBe("");
    expect(page.querySelector('[data-testid="map-latest"]')).toBeNull();

    await act(async () => {
      threadDeferred.resolve({ ...threadOf([]), id: "thread_empty" });
      await flush();
    });

    expect(where()).toBe("Not run yet");
    expect(page.querySelector('[data-testid="map-latest"]')).toBeNull();
  });

  it("reads Not run yet for a loaded thread with no runs in the store", () => {
    state.store = {
      project: { threads: { thread_empty: { ...threadOf([]), id: "thread_empty" } }, runs: {} },
      known: {},
      pending: [],
      ready: true,
      failure: undefined,
      removedRuns: new Set<string>()
    };
    const page = mount(<EntryHarness initialRoute={{ kind: "thread", threadId: "thread_empty", runId: undefined, xray: 0 }} />);
    const where = page.querySelector('[data-testid="map-where"]')?.textContent ?? "";

    expect(where).toBe("Not run yet");
    expect(page.querySelector('[data-testid="map-latest"]')).toBeNull();
  });

  it("keeps a deep-linked run visible in the story when getThread fails, without a Turn 1 label", async () => {
    state.store = {
      project: { threads: {}, runs: {} },
      known: {},
      pending: [],
      ready: true,
      failure: undefined,
      removedRuns: new Set<string>()
    };
    threadRead = () => Promise.reject(new Error("thread read failed"));
    const page = mount(<EntryHarness initialRoute={{ kind: "thread", threadId: "thread_5", runId: "run_5", xray: 0 }} />);
    const where = () => page.querySelector('[data-testid="map-where"]')?.textContent ?? "";

    await act(async () => {
      runDeferreds.get("run_5")!.resolve(viewOf("run_5", 5));
      await flush();
    });

    expect(page.querySelector('[data-testid="turn"][data-run-id="run_5"]')).not.toBeNull();
    expect(where()).toBe("");
    expect(where().includes("Turn 1")).toBe(false);
  });

  it("reads Turn 5 of 5 on a fresh 5-turn chat loaded without a run parameter", () => {
    const page = mount(<EntryHarness initialRoute={{ kind: "thread", threadId: "thread_5", runId: undefined, xray: 0 }} />);
    const where = page.querySelector('[data-testid="map-where"]')?.textContent ?? "";

    expect(where).toBe("Turn 5 of 5 (latest)");
    expect(where.includes("(older)")).toBe(false);
    expect(page.querySelector('[data-testid="map-latest"]')).toBeNull();
    const selected = page.querySelector<HTMLElement>('[data-testid="turn"][data-selected="true"]');
    expect(selected?.dataset.turn).toBe("5");
    expect(selected?.dataset.runId).toBe("run_5");
  });

  it("keeps (older) and Jump to latest for an older turn while other turns are reading, and jumps to Turn 5 of 5", async () => {
    const page = mount(<EntryHarness initialRoute={{ kind: "thread", threadId: "thread_5", runId: "run_2", xray: 0 }} />);
    const where = () => page.querySelector('[data-testid="map-where"]')?.textContent ?? "";

    await act(async () => {
      runDeferreds.get("run_2")!.resolve(viewOf("run_2", 2));
      await flush();
    });

    expect(where()).toBe("Turn 2 of 5 (older)");
    expect(page.querySelector<HTMLElement>('[data-testid="turn"][data-selected="true"]')?.dataset.turn).toBe("2");
    const jump = page.querySelector<HTMLButtonElement>('[data-testid="map-latest"]');
    expect(jump !== null && jump.textContent === "Jump to latest").toBe(true);

    act(() => { jump!.click(); });

    expect(where()).toBe("Turn 5 of 5 (latest)");
    expect(where().includes("(older)")).toBe(false);
    expect(page.querySelector('[data-testid="map-latest"]')).toBeNull();
    expect(page.querySelector<HTMLElement>('[data-testid="turn"][data-selected="true"]')?.dataset.turn).toBe("5");
  });
});
