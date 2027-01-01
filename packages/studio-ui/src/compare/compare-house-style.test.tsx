// Grade B S2/S5 and grade C item 5: Compare across runs and Compare checkpoints show no raw run ids or ISO timestamps
// as content (ids behind Copy reference, times in <time dateTime title>), Compare across runs opens on a fork against
// the run it came from, and at phone width both compare dialogs are a full sheet with Studio's own select chevron.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioCheckpoint, type StudioCheckpointState, type StudioRunView } from "@omega/studio-protocol/client";
import { STUDIO_DRAWERS } from "../app/registry.js";
import { CompareDrawer } from "./CompareDrawer.js";
import { ActionHost, change, controls } from "../presets/actions.test-helpers.js";
import { loadDrawer } from "../app/drawer-load.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState, useOptionalConnection: () => undefined }));

const RUN_A = "run_01JDZK7Q8X4Y2W0PARENT", RUN_FORK = "run_01JDZK9M3T6V5FORKED", RUN_B = "run_01JDZKB2C7D8OTHER";
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const cp = (id: string, superstep: number, createdAt: string, state: StudioCheckpoint["state"]): StudioCheckpoint => ({
  id, superstep, createdAt, state, phase: "after_superstep", completedNodeIds: ["counter"], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
});
const checkpoints: Readonly<Record<string, readonly StudioCheckpoint[]>> = {
  [RUN_A]: [cp("cp_a1_0001", 0, "2026-11-16T09:00:00Z", { count: 1 }), cp("cp_a2_0002", 1, "2026-11-16T09:01:00Z", { count: 2 })],
  [RUN_FORK]: [cp("cp_f1_0001", 0, "2026-11-16T10:00:00Z", { count: 1 }), cp("cp_f2_0002", 1, "2026-11-16T10:01:00Z", { count: 5 })],
  [RUN_B]: [cp("cp_b1_0001", 0, "2026-11-16T11:00:00Z", { count: 7 })]
};
const runItem = (id: string, createdAt: string) => ({
  id, workflowId: "entry", traceId: `trace-${id}`, status: "succeeded" as const, createdAt, updatedAt: createdAt,
  lastCheckpointId: null, threadId: "thread-1", entryId: "entry"
});
const runs = [runItem(RUN_A, "2026-11-16T09:00:00Z"), runItem(RUN_FORK, "2026-11-16T10:00:00Z"), runItem(RUN_B, "2026-11-16T11:00:00Z")];
const view = (id: string): StudioRunView => ({
  id, workflowId: "entry", traceId: "trace", entryId: "entry", threadId: "thread-1", status: "succeeded",
  createdAt: "2026-11-16T09:00:00Z", updatedAt: "2026-11-16T09:00:01Z", startedAt: "2026-11-16T09:00:00Z", endedAt: null, output: null, supersteps: 2,
  checkpoints: [...(checkpoints[id] ?? [])],
  steps: [{ nodeId: "counter", kind: "tool", status: "succeeded", superstep: 0, startedAt: "2026-11-16T09:00:00Z", endedAt: "2026-11-16T09:00:01Z", input: null, output: null },
    { nodeId: "writer", kind: "tool", status: "succeeded", superstep: 1, startedAt: "2026-11-16T09:00:00Z", endedAt: "2026-11-16T09:00:01Z", input: null, output: null }],
  ...(id === RUN_FORK ? { lineage: { relation: "fork", parentRunId: RUN_A, parentCheckpointId: "cp_a1_0001", parentStep: 1, rootRunId: RUN_A, editedNodeIds: ["counter"], inheritedNodeIds: [], reason: null } } : {})
} as unknown as StudioRunView);

const api = {
  listRuns: vi.fn(async () => ({ runs, total: runs.length, nextOffset: null })),
  entries: vi.fn(async () => ({ entries: [{ id: "entry", label: "Support" }] })),
  checkpoints: vi.fn(async (runId: string) => ({ order: "newest_first" as const,
    items: (checkpoints[runId] ?? []).map((checkpoint): StudioCheckpointState => ({ runId, threadId: null, checkpoint })), before: null })),
  checkpoint: vi.fn(async (runId: string, id: string): Promise<StudioCheckpointState> => {
    const found = (checkpoints[runId] ?? []).find((item) => item.id === id);
    if (found === undefined) throw new StudioClientError(404, "not_found", "gone");
    return { runId, threadId: null, checkpoint: found };
  }),
  getRun: vi.fn(async (runId: string) => view(runId))
};

let hash = "";
let host: ActionHost | undefined;
function stubWindow(at: string) {
  hash = at;
  vi.stubGlobal("window", {
    location: { get hash() { return hash; }, pathname: "/", search: "" },
    history: { replaceState: (_: unknown, __: string, url: string) => { hash = url.slice(url.indexOf("#")); } },
    addEventListener: vi.fn(), removeEventListener: vi.fn()
  });
}
function mountAcross(runId: string, at = `#/e/entry?run=${runId}`) {
  stubWindow(at);
  const Drawer = STUDIO_DRAWERS.find((candidate) => candidate.id === "compare-run-checkpoints")!.Drawer;
  host = new ActionHost(() => <Drawer close={() => undefined} entryId="entry" runId={runId} run={undefined} threadId="thread-1" focus={undefined} />);
  return host;
}
function mountOne(runId: string, at = `#/e/entry?run=${runId}`) {
  stubWindow(at);
  host = new ActionHost(() => <CompareDrawer close={() => undefined} entryId="entry" runId={runId} run={undefined} threadId="thread-1" focus={undefined} />);
  return host;
}
async function settle() { for (let i = 0; i < 4; i += 1) await host!.settle(); }
const html = () => renderToStaticMarkup(<>{host!.tree}</>);
/** What a person reads: the markup's text, without tags and attributes (a <time>'s dateTime and title are not content). */
const content = (markup: string) => markup.replace(/<[^>]*>/g, " ");
const markupOf = (id: string) => renderToStaticMarkup(<>{controls(host!.tree, id)}</>);
const value = (id: string) => controls(host!.tree, id)[0]?.props.value;
// Cross-run comparisons include the year for older checkpoints; saved-point labels use month and day only.
const wordsOn = (iso: string) => new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric",
  ...(new Date(iso).getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}),
  hour: "numeric", minute: "2-digit"
}).format(Date.parse(iso));
const savedPointWords = (iso: string) => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(Date.parse(iso));

beforeAll(() => loadDrawer("compare-run-checkpoints"));
beforeEach(() => {
  vi.clearAllMocks();
  connectionState.connection.call.mockImplementation((callback: (client: typeof api) => Promise<unknown>) => callback(api));
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Compare checkpoints across runs: no raw ids or ISO times as content", () => {
  it("names each run in its picker by entry, time and status, with no run id as text", async () => {
    mountAcross(RUN_B); await settle();
    const text = content(markupOf("compare-left-run"));
    for (const id of [RUN_A, RUN_FORK, RUN_B]) expect(text).not.toContain(id);
    expect(text).toContain("Support");
  });

  it("names each checkpoint by step and node, its time in house style, with no ISO time as text", async () => {
    mountAcross(RUN_B); await settle();
    change(host!, "compare-left-run", RUN_A); await settle();
    const text = content(markupOf("compare-left-checkpoint"));
    expect(text).not.toMatch(ISO);
    expect(text).toContain("Step 1");
    expect(text).toContain(wordsOn("2026-11-16T09:00:00Z"));
  });

  it("says when each side was saved in a <time> with the exact time as its title, and keeps the run id behind Copy reference", async () => {
    mountAcross(RUN_B, `#/e/entry?run=${RUN_A}&cmp=${RUN_A},cp_a2_0002,${RUN_B},cp_b1_0001`); await settle();
    const left = markupOf("compare-left-writer");
    expect(content(left)).not.toMatch(ISO);
    expect(left).toMatch(/<time[^>]*dateTime="2026-11-16T09:01:00Z"[^>]*title="[^"]+"|<time[^>]*title="[^"]+"[^>]*dateTime="2026-11-16T09:01:00Z"/i);
    expect(content(left)).toContain(wordsOn("2026-11-16T09:01:00Z"));
    const copy = controls(host!.tree, "compare-left-copy-run")[0];
    expect(copy, "each side's run is copied by its Copy reference").toBeDefined();
    expect(renderToStaticMarkup(<>{copy}</>)).toContain("Copy reference");
    expect(content(html())).not.toContain(RUN_A);
    expect(content(html())).not.toContain(RUN_B);
  });

  it("a linked checkpoint off the listed page reads as words, not as its id", async () => {
    mountAcross(RUN_A, `#/e/entry?run=${RUN_A}&cmp=${RUN_A},cp_a1_0001,${RUN_B},cp_older_than_the_page`); await settle();
    expect(value("compare-right-checkpoint")).toBe("cp_older_than_the_page");
    expect(content(markupOf("compare-right-checkpoint"))).not.toContain("cp_older_than_the_page");
  });
});

describe("Compare checkpoints across runs opens on two different things", () => {
  it("on a fork, opens on the fork against the run it came from", async () => {
    mountAcross(RUN_FORK); await settle();
    expect(value("compare-left-run")).toBe(RUN_FORK);
    expect(value("compare-right-run")).toBe(RUN_A);
  });

  it("on a run with no parent and no earlier run on its chat, opens on its latest checkpoint with the right side empty, not one checkpoint on both sides", async () => {
    mountAcross(RUN_A); await settle();
    expect(value("compare-left-run")).toBe(RUN_A);
    expect(value("compare-left-checkpoint")).toBe("cp_a2_0002");
    expect(value("compare-right-run")).toBe("");
    expect(value("compare-right-checkpoint")).toBe("");
    expect(content(markupOf("compare-right-none"))).toContain("No earlier run on this chat to compare with");
  });
});

describe("Compare checkpoints: house-style times and no raw ids", () => {
  it("each end's time is a <time> with the exact time as its title, and on another day reads with its date", async () => {
    mountOne(RUN_A, `#/e/entry?run=${RUN_A}&cmp=${RUN_A},cp_a1_0001,${RUN_B},cp_b1_0001`); await settle();
    const from = markupOf("checkpoint-compare-from");
    expect(from).toMatch(/<time[^>]*dateTime="2026-11-16T09:00:00Z"/i);
    expect(content(from)).toContain(savedPointWords("2026-11-16T09:00:00Z"));
    expect(content(markupOf("compare-from-checkpoint"))).toContain(savedPointWords("2026-11-16T09:00:00Z"));
  });

  it("a linked checkpoint off the listed page reads as words, not as its id", async () => {
    mountOne(RUN_A, `#/e/entry?run=${RUN_A}&cmp=${RUN_A},cp_a1_0001,${RUN_B},cp_older_than_the_page`); await settle();
    expect(value("compare-to-checkpoint")).toBe("cp_older_than_the_page");
    expect(content(markupOf("compare-to-checkpoint"))).not.toContain("cp_older_than_the_page");
  });
});

describe("the compare dialogs at phone width, and their pickers", () => {
  const css = ["compare.css", "checkpoint-compare.css"].map((file) => readFileSync(new URL(`./${file}`, import.meta.url), "utf8")).join("\n");
  const phone = [...css.matchAll(/@media \(max-width: 599px\) \{([\s\S]*?)\n\}/g)].map((match) => match[1]).join("\n");

  it("is a full sheet from the top of the screen, above the header, so its title and Close are in sight", () => {
    for (const name of ["checkpoint-diff", "checkpoint-compare"]) {
      const rule = phone.match(new RegExp(`\\.drawer\\.${name}[^{]*\\{([^}]*)\\}`))?.[1] ?? "";
      expect(rule, `.drawer.${name} at 599 px and narrower`).toMatch(/top:\s*0/);
      expect(rule).toMatch(/z-index:\s*\d+/);
      expect(Number(rule.match(/z-index:\s*(\d+)/)?.[1] ?? 0)).toBeGreaterThan(30);
    }
  });

  it("draws Studio's own chevron on its selects, not the browser's", () => {
    for (const name of ["checkpoint-diff", "checkpoint-compare"]) {
      const rule = css.match(new RegExp(`\\.${name} \\.select[^{]*\\{([^}]*appearance[^}]*)\\}`))?.[1] ?? "";
      expect(rule, `.${name} .select`).toMatch(/(^|[^-])appearance:\s*none/);
      expect(rule).toMatch(/background-image:/);
      expect(rule).toMatch(/padding-right:\s*\d+px|padding:\s*0 \d+px 0 \d+px/);
    }
  });
});
