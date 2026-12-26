// Compare any two checkpoints, of one thread or of two runs. Only exports that exist at base are imported, so the
// base fails on named assertions (the drawer is looked up in the registry by its id).
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioCheckpoint, type StudioCheckpointState, type StudioRunView } from "@omega/studio-protocol/client";
import { STUDIO_DRAWERS, STUDIO_MENU_ITEMS } from "../app/registry.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { parseRoute, routeHash } from "../router/routes.js";
import { loadDrawer } from "../app/drawer-load.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

const cp = (id: string, superstep: number, createdAt: string, state: StudioCheckpoint["state"]): StudioCheckpoint => ({
  id, superstep, createdAt, state, phase: "after_superstep", completedNodeIds: ["counter"], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
});
const BIG = "x".repeat(5000);
const checkpoints: Readonly<Record<string, readonly StudioCheckpoint[]>> = {
  "run-a": [
    cp("a1", 0, "2026-11-16T00:00:00Z", { count: 1, same: [1, 2], dropped: "old", big: BIG }),
    cp("a2", 1, "2026-11-16T00:01:00Z", { count: 2, same: [1, 2], fresh: true, big: BIG })
  ],
  "run-b": [cp("b1", 0, "2026-11-16T00:05:00Z", { count: 7, same: [1, 2], big: `${BIG}!` })],
  "run-c": [cp("c1", 0, "2026-11-16T00:06:00Z", { count: 9 })]
};
const runItem = (id: string, threadId: string | null) => ({
  id, workflowId: "entry", traceId: `trace-${id}`, status: "succeeded" as const, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:01Z",
  lastCheckpointId: null, threadId, entryId: "entry"
});
const runs = [runItem("run-a", "thread-1"), runItem("run-b", "thread-1"), runItem("run-c", "thread-2")];
const view = (id: string): StudioRunView => ({
  id, workflowId: "entry", traceId: "trace", entryId: "entry", threadId: null, status: "succeeded",
  createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:01Z", startedAt: "2026-11-16T00:00:00Z", endedAt: null, output: null, supersteps: 2,
  checkpoints: [...(checkpoints[id] ?? [])],
  steps: [{ nodeId: id === "run-b" ? "planner" : "counter", kind: "tool", status: "succeeded", superstep: 0, startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z", input: null, output: null },
    { nodeId: "writer", kind: "tool", status: "succeeded", superstep: 1, startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z", input: null, output: null }]
} as unknown as StudioRunView);

let failures: Record<string, number> = {};
const api = {
  listRuns: vi.fn(async () => ({ runs, total: runs.length, nextOffset: null })),
  checkpoints: vi.fn(async (runId: string) => {
    if (failures[runId] !== undefined) throw new StudioClientError(failures[runId]!, "x", "x");
    return { order: "newest_first" as const, items: (checkpoints[runId] ?? []).map((checkpoint): StudioCheckpointState => ({ runId, threadId: null, checkpoint })), before: null };
  }),
  checkpoint: vi.fn(async (runId: string, id: string): Promise<StudioCheckpointState> => {
    if (failures[`${runId}/${id}`] !== undefined) throw new StudioClientError(failures[`${runId}/${id}`]!, "x", "x");
    const found = (checkpoints[runId] ?? []).find((item) => item.id === id);
    if (found === undefined) throw new StudioClientError(404, "not_found", "gone");
    return { runId, threadId: null, checkpoint: found };
  }),
  getRun: vi.fn(async (runId: string) => view(runId))
};

let hash = "#/e/entry?run=run-a";
const replaced: string[] = [];
let host: ActionHost | undefined;
function mount(at = hash) {
  hash = at;
  vi.stubGlobal("window", {
    location: { get hash() { return hash; }, pathname: "/", search: "" },
    history: { replaceState: (_: unknown, __: string, url: string) => { replaced.push(url); hash = url.slice(url.indexOf("#")); } },
    addEventListener: vi.fn(), removeEventListener: vi.fn()
  });
  const drawer = STUDIO_DRAWERS.find((candidate) => candidate.id === "compare-run-checkpoints");
  expect(drawer, "the cross-run checkpoint comparison drawer must be registered").toBeDefined();
  const Drawer = drawer!.Drawer;
  host = new ActionHost(() => <Drawer close={() => undefined} entryId="entry" runId="run-a" run={undefined} threadId="thread-1" focus={undefined} />);
  return host;
}
const html = () => renderToStaticMarkup(<>{host!.tree}</>);
const value = (id: string) => controls(host!.tree, id)[0]?.props.value;
const optionValues = (id: string) => [...renderToStaticMarkup(<>{controls(host!.tree, id)}</>).matchAll(/<option[^>]*value="([^"]*)"/g)].map((match) => match[1]);
const rows = () => controls(host!.tree, "checkpoint-compare-row").map((row) => renderToStaticMarkup(row));
async function pick(left: [string, string], right: [string, string]) {
  change(host!, "compare-left-run", left[0]); await host!.settle();
  change(host!, "compare-left-checkpoint", left[1]); await host!.settle();
  change(host!, "compare-right-run", right[0]); await host!.settle();
  change(host!, "compare-right-checkpoint", right[1]); await host!.settle();
}

beforeAll(() => loadDrawer("compare-run-checkpoints"));
beforeEach(() => {
  vi.clearAllMocks(); failures = {}; replaced.length = 0;
  connectionState.connection.call.mockImplementation((callback: (client: typeof api) => Promise<unknown>) => callback(api));
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("compare checkpoints across runs: entry point", () => {
  it("is a view-only ⋯ menu item that is offered whenever a run is shown", () => {
    const item = STUDIO_MENU_ITEMS.find((candidate) => candidate.id === "compare-run-checkpoints");
    expect(item, "the menu item must be registered").toBeDefined();
    expect(item!.viewOnly).toBe(true);
    const openDrawer = vi.fn();
    item!.select({ run: undefined, openDrawer, openRunOptions: vi.fn(), runAgain: vi.fn() });
    expect(openDrawer).toHaveBeenCalledWith("compare-run-checkpoints");
  });
});

describe("checkpoint picker", () => {
  it("lists each side's runs, and the chosen run's checkpoints with step, node and time", async () => {
    mount("#/e/entry?run=run-a"); await host!.settle();
    expect(optionValues("compare-left-run")).toEqual(["run-a", "run-b", "run-c"]);
    change(host!, "compare-left-run", "run-a"); await host!.settle();
    expect(optionValues("compare-left-checkpoint")).toEqual(["a1", "a2"]);
    const text = renderToStaticMarkup(<>{controls(host!.tree, "compare-left-checkpoint")}</>);
    expect(text).toContain("Step 1");
    expect(text).toContain("counter");
    expect(text).toContain("Step 2");
    expect(text).toContain("writer");
    expect(text).toContain("2026-11-16T00:00:00Z");
  });

  it("in the same-thread mode lists only the runs of the other side's thread", async () => {
    mount(); await host!.settle();
    change(host!, "compare-left-run", "run-a"); await host!.settle();
    change(host!, "compare-same-thread", "", true); await host!.settle();
    expect(optionValues("compare-right-run")).toEqual(["run-a", "run-b"]);
  });
});

describe("per-channel comparison", () => {
  it("two checkpoints of one run: added, removed, changed and unchanged channels with values", async () => {
    mount(); await host!.settle();
    await pick(["run-a", "a1"], ["run-a", "a2"]);
    const all = rows();
    const row = (key: string) => all.find((item) => item.includes(`<code>${key}</code>`))!;
    expect(row("count")).toContain("Changed");
    expect(row("fresh")).toContain("Added");
    expect(row("dropped")).toContain("Removed");
    expect(row("same")).toContain("Unchanged");
    expect(row("count")).toContain(">1<");
    expect(row("count")).toContain(">2<");
  });

  it("checkpoint X of run A against checkpoint Y of run B, with the step that wrote each", async () => {
    mount(); await host!.settle();
    await pick(["run-a", "a2"], ["run-b", "b1"]);
    expect(rows().find((item) => item.includes("<code>count</code>"))).toContain("Changed");
    expect(renderToStaticMarkup(<>{controls(host!.tree, "compare-left-writer")}</>)).toContain("writer");
    expect(renderToStaticMarkup(<>{controls(host!.tree, "compare-right-writer")}</>)).toContain("planner");
  });

  it("says which side is the newer one", async () => {
    mount(); await host!.settle();
    await pick(["run-a", "a1"], ["run-b", "b1"]);
    expect(renderToStaticMarkup(<>{controls(host!.tree, "compare-newer")}</>)).toContain("Right is newer");
    await pick(["run-b", "b1"], ["run-a", "a1"]);
    expect(renderToStaticMarkup(<>{controls(host!.tree, "compare-newer")}</>)).toContain("Left is newer");
  });

  it("collapses a large value until it is asked for", async () => {
    mount(); await host!.settle();
    await pick(["run-a", "a1"], ["run-b", "b1"]);
    const big = rows().find((item) => item.includes("<code>big</code>"))!;
    expect(big).toContain("Large value");
    expect(big).not.toContain("xxxxxxxxxxxxxxxxxxxx");
    click(host!, "compare-value-toggle");
    expect(html()).toContain("xxxxxxxxxxxxxxxxxxxx");
  });
});

describe("deep link", () => {
  it("the route carries both run ids and checkpoint ids and round-trips", () => {
    const route = parseRoute("#/e/entry?run=run-a&cmp=run-a,a1,run-b,b1");
    expect(route).toMatchObject({ kind: "entry", entryId: "entry", compare: { left: { runId: "run-a", checkpointId: "a1" }, right: { runId: "run-b", checkpointId: "b1" } } });
    expect(parseRoute(routeHash(route))).toEqual(route);
    expect(parseRoute("#/e/entry?cmp=only,two")).not.toHaveProperty("compare");
    const odd = { ...route, compare: { left: { runId: "a,b", checkpointId: "c&d" }, right: { runId: "e%f", checkpointId: "g h" } } };
    expect(parseRoute(routeHash(odd))).toEqual(odd);
  });

  it("a link reopens the same comparison", async () => {
    mount("#/e/entry?run=run-a&cmp=run-a,a1,run-b,b1"); await host!.settle(); await host!.settle();
    expect(value("compare-left-run")).toBe("run-a");
    expect(value("compare-left-checkpoint")).toBe("a1");
    expect(value("compare-right-run")).toBe("run-b");
    expect(value("compare-right-checkpoint")).toBe("b1");
    expect(rows().length).toBeGreaterThan(0);
  });

  it("choosing both checkpoints writes the link", async () => {
    mount(); await host!.settle();
    await pick(["run-a", "a1"], ["run-b", "b1"]);
    expect(parseRoute(hash)).toMatchObject({ runId: "run-a", compare: { left: { runId: "run-a", checkpointId: "a1" }, right: { runId: "run-b", checkpointId: "b1" } } });
  });
});

describe("the link follows the drawer", () => {
  it("takes the comparison out of the address when the drawer goes away", async () => {
    mount("#/e/entry?run=run-a&cmp=run-a,a1,run-b,b1"); await host!.settle();
    host!.unmount();
    expect(parseRoute(hash)).not.toHaveProperty("compare");
    expect(parseRoute(hash)).toMatchObject({ runId: "run-a" });
  });

  it("keeps a linked checkpoint that is not on the listed page as its own option", async () => {
    mount("#/e/entry?cmp=run-a,a1,run-b,older-than-the-page"); await host!.settle(); await host!.settle();
    expect(optionValues("compare-right-checkpoint")).toContain("older-than-the-page");
    expect(value("compare-right-checkpoint")).toBe("older-than-the-page");
  });
});

describe("a side that cannot be shown", () => {
  it("a checkpoint that is gone says so and shows nothing else from that side", async () => {
    mount("#/e/entry?cmp=run-a,a1,run-b,missing"); await host!.settle(); await host!.settle();
    expect(renderToStaticMarkup(<>{controls(host!.tree, "compare-right-missing")}</>)).toContain("This checkpoint is gone.");
    expect(controls(host!.tree, "compare-right-writer")).toHaveLength(0);
    expect(rows()).toHaveLength(0);
  });

  it("an unreadable checkpoint says so without calling it gone", async () => {
    failures["run-b/b1"] = 403;
    mount("#/e/entry?cmp=run-a,a1,run-b,b1"); await host!.settle(); await host!.settle();
    const text = renderToStaticMarkup(<>{controls(host!.tree, "compare-right-missing")}</>);
    expect(text).toContain("This checkpoint could not be read.");
    expect(text).not.toContain("is gone");
    expect(html()).not.toContain("xxxxxxxxxxxxxxxxxxxx");
    expect(rows()).toHaveLength(0);
  });
});

describe("access", () => {
  it("is a labelled dialog with labelled pickers", async () => {
    mount(); await host!.settle();
    expect(html()).toContain('role="dialog"');
    expect(html()).toContain('aria-label="Compare checkpoints across runs"');
    expect(html()).toContain("Left run");
    expect(html()).toContain("Right checkpoint");
  });
});
