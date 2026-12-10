// Compare saved points compares two checkpoints, of one run or of two runs, read through the connection.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioCheckpoint, type StudioCheckpointState, type StudioRunView } from "@omega/studio-protocol/client";
import { STUDIO_DRAWERS, STUDIO_MENU_ITEMS } from "../app/registry.js";
import { CompareDrawer } from "./CompareDrawer.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { parseRoute, routeHash } from "../router/routes.js";
import { runFromView, startingRun, type RunModel } from "../run/run-model.js";
import { RunMenu, runMenuItems } from "../run-options/RunMenu.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState, useOptionalConnection: () => undefined }));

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
const listeners: [string, () => void][] = [];
function stubWindow(at: string) {
  hash = at; listeners.length = 0;
  vi.stubGlobal("window", {
    location: { get hash() { return hash; }, pathname: "/", search: "" },
    history: { replaceState: (_: unknown, __: string, url: string) => { replaced.push(url); hash = url.slice(url.indexOf("#")); } },
    addEventListener: (type: string, listener: () => void) => { listeners.push([type, listener]); },
    removeEventListener: (type: string, listener: () => void) => {
      const index = listeners.findIndex(([kind, item]) => kind === type && item === listener);
      if (index >= 0) listeners.splice(index, 1);
    }
  });
}
function mount(at = hash) {
  stubWindow(at);
  expect(STUDIO_DRAWERS.filter((candidate) => candidate.id.startsWith("compare")).map((candidate) => candidate.id)).toEqual(["compare-checkpoints", "compare-run-checkpoints"]);
  const Drawer = CompareDrawer;
  host = new ActionHost(() => <Drawer close={() => undefined} entryId="entry" runId="run-a" run={undefined} threadId="thread-1" focus={undefined} />);
  return host;
}
const html = () => renderToStaticMarkup(<>{host!.tree}</>);
const value = (id: string) => controls(host!.tree, id)[0]?.props.value;
const optionValues = (id: string) => [...renderToStaticMarkup(<>{controls(host!.tree, id)}</>).matchAll(/<option[^>]*value="([^"]*)"/g)].map((match) => match[1]);
// The comparison reads in words; its field diff (these tests' subject) opens under "Show raw changes".
function openRaw() {
  if (renderToStaticMarkup(<>{controls(host!.tree, "checkpoint-compare-raw-toggle")}</>).includes('aria-expanded="false"')) click(host!, "checkpoint-compare-raw-toggle");
}
const rows = () => { openRaw(); return controls(host!.tree, "checkpoint-compare-row").map((row) => renderToStaticMarkup(row)); };
async function pick(left: [string, string], right: [string, string]) {
  change(host!, "compare-from-run", left[0]); await host!.settle();
  change(host!, "compare-from-checkpoint", left[1]); await host!.settle();
  change(host!, "compare-to-run", right[0]); await host!.settle();
  change(host!, "compare-to-checkpoint", right[1]); await host!.settle();
}

beforeEach(() => {
  vi.clearAllMocks(); failures = {}; replaced.length = 0;
  connectionState.connection.call.mockImplementation((callback: (client: typeof api) => Promise<unknown>) => callback(api));
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("compare checkpoints: entry point", () => {
  it("is one view-only ⋯ menu item that is offered whenever a run is shown", () => {
    expect(STUDIO_MENU_ITEMS.filter((candidate) => candidate.id.startsWith("compare")).map((candidate) => candidate.id)).toEqual(["compare-checkpoints", "compare-run-checkpoints"]);
    const item = STUDIO_MENU_ITEMS.find((candidate) => candidate.id === "compare-checkpoints");
    expect(item!.label).toBe("Compare saved points");
    expect(item!.available(undefined)).toBe(false);
    expect(item!.viewOnly).toBe(true);
    const openDrawer = vi.fn();
    item!.select({ run: undefined, openDrawer, openRunOptions: vi.fn(), runAgain: vi.fn() });
    expect(openDrawer).toHaveBeenCalledWith("compare-checkpoints");
  });
});

describe("checkpoint picker", () => {
  it("lists each side's runs, and the chosen run's checkpoints with step, node and time", async () => {
    mount("#/e/entry?run=run-a"); await host!.settle();
    expect(optionValues("compare-from-run")).toEqual(["run-a", "run-b", "run-c"]);
    change(host!, "compare-from-run", "run-a"); await host!.settle();
    expect(optionValues("compare-from-checkpoint")).toEqual(["a1", "a2"]);
    const text = renderToStaticMarkup(<>{controls(host!.tree, "compare-from-checkpoint")}</>);
    expect(text).toContain("Step 1");
    expect(text).toContain("after Counter");
    expect(text).toContain("Step 2");
    expect(text).toContain("after Writer");
    expect(text).not.toMatch(/superstep/i);
    // The time reads as a clock time, the exact time on hover; no raw ISO stamp in the words.
    expect(text.replace(/title="[^"]*"/g, "")).not.toContain("2026-11-16T00:00:00Z");
    expect(text).toContain(new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(Date.parse("2026-11-16T00:00:00Z")));
    // Runs read by entry, time and status, not by id; the id stays in the option's title.
    const runs = renderToStaticMarkup(<>{controls(host!.tree, "compare-from-run")}</>);
    expect(runs).not.toMatch(/>run-a</);
    expect(runs).toContain("succeeded");
    // These runs started in the same second, so the end of each id tells them apart.
    expect(runs).toMatch(/succeeded · …run-a</);
  });

  it("in the same-thread mode lists only the runs of the other side's thread", async () => {
    mount(); await host!.settle();
    change(host!, "compare-from-run", "run-a"); await host!.settle();
    change(host!, "compare-same-thread", "", true); await host!.settle();
    expect(optionValues("compare-to-run")).toEqual(["run-a", "run-b"]);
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
    expect(row("count")).toContain(">1<");
    expect(row("count")).toContain(">2<");
    // The fields that did not change wait behind one toggle that counts them.
    expect(all).toHaveLength(3);
    expect(html()).toContain("Show 3 unchanged fields");
    expect(html()).not.toContain("same[0]");
    click(host!, "checkpoint-compare-unchanged-toggle");
    expect(html()).toContain("same[0]");
  });

  it("checkpoint X of run A against checkpoint Y of run B, each end named by the step that wrote it", async () => {
    mount(); await host!.settle();
    await pick(["run-a", "a2"], ["run-b", "b1"]);
    expect(rows().find((item) => item.includes("<code>count</code>"))).toContain("Changed");
    // Two runs: each end names its run before the step (tt9-compare-run-names).
    expect(renderToStaticMarkup(<>{controls(host!.tree, "checkpoint-compare-from")}</>)).toMatch(/From: [^<]+ · Step 2 · after Writer/);
    expect(renderToStaticMarkup(<>{controls(host!.tree, "checkpoint-compare-to")}</>)).toMatch(/To: [^<]+ · Step 1 · after Planner/);
  });

  it("says which side is the newer one", async () => {
    mount(); await host!.settle();
    await pick(["run-a", "a1"], ["run-b", "b1"]);
    expect(renderToStaticMarkup(<>{controls(host!.tree, "compare-newer")}</>)).toContain("To is the newer one");
    await pick(["run-b", "b1"], ["run-a", "a1"]);
    expect(renderToStaticMarkup(<>{controls(host!.tree, "compare-newer")}</>)).toContain("From is the newer one");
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
    expect(value("compare-from-run")).toBe("run-a");
    expect(value("compare-from-checkpoint")).toBe("a1");
    expect(value("compare-to-run")).toBe("run-b");
    expect(value("compare-to-checkpoint")).toBe("b1");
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
    expect(optionValues("compare-to-checkpoint")).toContain("older-than-the-page");
    expect(value("compare-to-checkpoint")).toBe("older-than-the-page");
  });
});

describe("a side that cannot be shown", () => {
  it("a checkpoint that is gone says so and shows nothing else from that side", async () => {
    mount("#/e/entry?cmp=run-a,a1,run-b,missing"); await host!.settle(); await host!.settle();
    expect(renderToStaticMarkup(<>{controls(host!.tree, "compare-to-missing")}</>)).toContain("This saved point is gone.");
    expect(controls(host!.tree, "checkpoint-compare-to")).toHaveLength(0);
    expect(rows()).toHaveLength(0);
  });

  it("an unreadable checkpoint says so without calling it gone", async () => {
    failures["run-b/b1"] = 403;
    mount("#/e/entry?cmp=run-a,a1,run-b,b1"); await host!.settle(); await host!.settle();
    const text = renderToStaticMarkup(<>{controls(host!.tree, "compare-to-missing")}</>);
    expect(text).toContain("This saved point could not be read.");
    expect(text).not.toContain("is gone");
    expect(html()).not.toContain("xxxxxxxxxxxxxxxxxxxx");
    expect(rows()).toHaveLength(0);
  });
});

describe("access", () => {
  it("is a labelled dialog with labelled pickers", async () => {
    mount(); await host!.settle();
    expect(html()).toContain('role="dialog"');
    expect(html()).toContain('aria-label="Compare saved points"');
    expect(html()).toContain("<legend>From</legend>");
    expect(html()).toContain("From run");
    expect(html()).toContain("To saved point");
  });
});

// The shown run: its checkpoints come from the page's run model and follow it while it runs.
const liveCheckpoint = (id: string, superstep: number, state: StudioCheckpoint["state"], phase: StudioCheckpoint["phase"] = "after_superstep"): StudioCheckpoint => ({
  id, superstep, state, phase, createdAt: "2026-11-16T00:00:00Z", completedNodeIds: ["counter"],
  scheduledNodeIds: ["next"], nextNodeIds: ["next"], matchedEdgeIds: []
});
const first = liveCheckpoint("cp-first", 0, { removed: null, changed: 1, same: { items: [1, 2] } });
const middle = liveCheckpoint("cp-middle", 1, { changed: 2, same: { items: [1, 2] } });
const latest = liveCheckpoint("cp-latest", 2, { added: false, changed: 3, same: { items: [1, 2] } }, "finished");
const checkpoint = liveCheckpoint;
function run(list: readonly StudioCheckpoint[] = [first, middle, latest], id = "run-1"): RunModel {
  const shown: StudioRunView = {
    id, workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread-1", status: "succeeded",
    createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:01Z", startedAt: "2026-11-16T00:00:00Z", endedAt: null,
    output: null, supersteps: 3, checkpoints: list,
    steps: [0, 1, 2].map((superstep): StudioRunView["steps"][number] => ({ nodeId: "counter", kind: "tool", status: "succeeded", superstep,
      startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z", input: null, output: { count: superstep + 1 } }))
  };
  return runFromView(shown);
}
let selected: RunModel = run();
const close = vi.fn();
const item = () => STUDIO_MENU_ITEMS.find((candidate) => candidate.id === "compare-checkpoints")!;
function mountLive(at = "#/e/entry?run=run-1") {
  stubWindow(at);
  host = new ActionHost(() => <CompareDrawer close={close} entryId="entry" runId={selected.runId} run={selected} threadId="thread-1" focus={undefined} />);
  return host;
}
const from = () => value("compare-from-checkpoint");
const to = () => value("compare-to-checkpoint");
const checkpointOptions = () => [...optionValues("compare-from-checkpoint"), ...optionValues("compare-to-checkpoint")];

describe("the shown run: no reads for its own saved points", () => {
  beforeEach(() => { selected = run(); });
  it("reads only the run list, never the shown run's saved points", async () => {
    mountLive(); await host!.settle();
    expect(api.checkpoints).not.toHaveBeenCalled();
    expect(api.checkpoint).not.toHaveBeenCalled();
    expect(api.listRuns).toHaveBeenCalledTimes(1);
    expect(parseRoute(hash)).toMatchObject({ compare: { left: { runId: "run-1", checkpointId: first.id }, right: { runId: "run-1", checkpointId: latest.id } } });
  });

  it("takes up a pair written to the address while open (a step's Compare, thread history)", async () => {
    mountLive(); await host!.settle();
    hash = "#/e/entry?run=run-1&cmp=run-1,cp-middle,run-1,cp-first";
    for (const [type, listener] of listeners) if (type === "popstate") listener();
    host!.render();
    expect(from()).toBe(middle.id);
    expect(to()).toBe(first.id);
  });
});

describe("the shown run: compare checkpoints menu", () => {
  beforeEach(() => { selected = run(); });
  it("registers a view-only action for both live and finished runs", () => {
    expect(item().label).toBe("Compare saved points");
    expect(item().viewOnly).toBe(true);
    expect(item().available(selected)).toBe(true);
    expect(item().available({ ...startingRun("live"), checkpoints: [first, middle] })).toBe(true);
  });

  it("is offered for a run with fewer than two checkpoints too (another run can be picked), not without a run", () => {
    expect(item().available(undefined)).toBe(false);
    expect(item().available(run([]))).toBe(true);
    expect(item().available(run([first]))).toBe(true);
  });

  it("stays hidden at rest and opens only the drawer from a read-only run menu", () => {
    vi.stubGlobal("document", new EventTarget());
    const openDrawer = vi.fn(), runAgain = vi.fn(), openRunOptions = vi.fn();
    const context = { run: selected, openDrawer, runAgain, openRunOptions };
    host = new ActionHost(() => <RunMenu items={runMenuItems([item()], true)} context={context} />);
    expect(html()).not.toContain("Compare saved points");
    click(host, "run-menu");
    click(host, "run-menu-compare-checkpoints");
    expect(openDrawer).toHaveBeenCalledTimes(1);
    expect(openDrawer).toHaveBeenCalledWith("compare-checkpoints");
    expect(runAgain).not.toHaveBeenCalled();
    expect(openRunOptions).not.toHaveBeenCalled();
  });
});

describe("the shown run: checkpoints follow the page", () => {
  beforeEach(() => { selected = run(); });
  it("defaults From to the first and To to the latest, including finished checkpoints and node labels", () => {
    mountLive();
    expect(from()).toBe(first.id);
    expect(to()).toBe(latest.id);
    expect(html()).toContain('role="dialog"');
    expect(html()).toContain('aria-label="Compare saved points"');
    expect(html()).toContain("Step 1 · after Counter");
    expect(html()).toContain("Step 3 · finished");
    expect(html()).not.toMatch(/superstep/i);
    expect(checkpointOptions()).toEqual([first.id, middle.id, latest.id, first.id, middle.id, latest.id]);
    expect(value("compare-from-run")).toBe("run-1");
  });

  it("renders added, removed and changed keys with read-only before and after JSON", () => {
    mountLive();
    expect(rows()).toHaveLength(3);
    expect(rows()[0]).toContain("Removed");
    expect(rows()[0]).toContain("null");
    expect(rows()[0]).toContain("Not present");
    expect(rows()[1]).toContain("Changed");
    expect(rows()[1]).toContain('data-testid="checkpoint-compare-before">1</pre>');
    expect(rows()[1]).toContain('data-testid="checkpoint-compare-after">3</pre>');
    expect(rows()[2]).toContain("Added");
    expect(rows()[2]).toContain("false");
    expect(html()).toContain("Before");
    expect(html()).toContain("After");
    expect(html()).not.toContain("<textarea");
    expect(html()).not.toContain("contenteditable");
    expect(rows().join("")).not.toContain("same");
  });

  it("lets either picker independently select any checkpoint", () => {
    mountLive();
    change(host!, "compare-from-checkpoint", middle.id);
    expect(from()).toBe(middle.id);
    expect(to()).toBe(latest.id);
    expect(rows()).toHaveLength(2);
    change(host!, "compare-to-checkpoint", first.id);
    expect(from()).toBe(middle.id);
    expect(to()).toBe(first.id);
    expect(rows().join("")).toContain('data-testid="checkpoint-compare-before">2</pre>');
    expect(rows().join("")).toContain('data-testid="checkpoint-compare-after">1</pre>');
  });

  it("swaps From and To and reverses the diff direction", () => {
    mountLive();
    click(host!, "checkpoint-compare-swap");
    expect(from()).toBe(latest.id);
    expect(to()).toBe(first.id);
    expect(rows().find((row) => row.includes("<code>added</code>"))).toContain("Removed");
    expect(rows().find((row) => row.includes("<code>removed</code>"))).toContain("Added");
    const changed = rows().find((row) => row.includes("<code>changed</code>"));
    expect(changed).toContain('data-testid="checkpoint-compare-before">3</pre>');
    expect(changed).toContain('data-testid="checkpoint-compare-after">1</pre>');
    click(host!, "checkpoint-compare-swap");
    expect(from()).toBe(first.id);
    expect(to()).toBe(latest.id);
  });

  it("shows No fields changed when both pickers select the same checkpoint", () => {
    mountLive();
    change(host!, "compare-to-checkpoint", first.id);
    expect(html()).toContain("No fields changed");
    expect(rows()).toHaveLength(0);
    expect(from()).toBe(to());
  });

  it("compares nested JSON structurally even across distinct checkpoint ids", () => {
    selected = run([first, checkpoint("equal", 1, { same: { items: [1, 2] }, changed: 1, removed: null })]);
    mountLive();
    expect(html()).toContain("No fields changed");
    expect(rows()).toHaveLength(0);
  });

  it("follows the latest checkpoint by default but preserves an explicit selection", () => {
    selected = run([first, middle]);
    mountLive();
    selected = run(); host!.render();
    expect(to()).toBe(latest.id);
    change(host!, "compare-to-checkpoint", middle.id);
    selected = run([first, middle, latest, checkpoint("newest", 3, { changed: 4 })]); host!.render();
    expect(from()).toBe(first.id);
    expect(to()).toBe(middle.id);
  });

  it("resets picker state for another run even if checkpoint ids overlap", () => {
    mountLive();
    click(host!, "checkpoint-compare-swap");
    selected = run(undefined, "run-2"); host!.render();
    expect(from()).toBe(first.id);
    expect(to()).toBe(latest.id);
  });

  it("says the run saved one checkpoint if the others disappear while open, and offers another run", () => {
    mountLive();
    selected = run([first]); host!.render();
    expect(html()).toContain("This run saved one point. Pick another run to compare with.");
    expect(controls(host!.tree, "compare-to-run")).toHaveLength(1);
  });

  it("renders nested values and empty strings as JSON and escapes keys and values", () => {
    selected = run([checkpoint("a", 0, { empty: null, nested: { count: 1 } }),
      checkpoint("b", 1, { empty: "", nested: { count: 2 }, "<script>": "<img src=x>" })]);
    mountLive(); openRaw();
    expect(html()).toContain('data-testid="checkpoint-compare-after">&quot;&quot;</pre>');
    expect(html()).toContain("<code>nested.count</code>");
    expect(html()).toContain("&lt;script&gt;");
    expect(html()).toContain("&lt;img src=x&gt;");
    expect(html()).not.toContain("<script>");
    expect(html()).not.toContain("<img");
  });

  it("renders the nested checkpoint count on each side", () => {
    selected = run([checkpoint("a", 0, { nested: { count: 1 } }),
      checkpoint("b", 1, { nested: { count: 2 } })]);
    mountLive(); openRaw();
    const fields = controls(host!.tree, "checkpoint-compare-row");
    expect(fields).toHaveLength(1);
    const nested = fields[0]!;
    expect(renderToStaticMarkup(nested)).toContain("<code>nested.count</code>");
    expect(controls(nested, "checkpoint-compare-before").map(({ props }) => props.children)).toEqual(["1"]);
    expect(controls(nested, "checkpoint-compare-after").map(({ props }) => props.children)).toEqual(["2"]);
  });

  it("keeps the existing JSON viewer's large-value folding", () => {
    selected = run([checkpoint("a", 0, {}), checkpoint("b", 1, { large: "x".repeat(256 * 1024 + 1) })]);
    mountLive(); openRaw();
    expect(html()).toContain("Large value");
    expect(html()).toContain("Show");
    expect(html()).not.toContain("x".repeat(100));
  });

  it("closes without mutating the run's saved points", () => {
    const before = JSON.stringify(selected);
    mountLive();
    click(host!, "checkpoint-compare-swap");
    click(host!, "checkpoint-compare-close");
    expect(close).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(selected)).toBe(before);
  });
});
