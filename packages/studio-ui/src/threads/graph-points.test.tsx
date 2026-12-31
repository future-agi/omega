// History of a LangGraph chat names the step before each saved point and shows the graph's own values, read from the state the graph saved.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpointState, StudioHistoryPage } from "@omega/studio-protocol/client";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { graphPoints } from "./graph-points.js";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";

vi.mock("react", async (original) =>
  (await import("../presets/actions.test-helpers.js")).hookReact(
    await original<typeof import("react")>(),
  ),
);
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

type Source = "input" | "loop" | "update";
const ref = (id: string) => ({ thread_id: "t", checkpoint_ns: "", checkpoint_id: id });
const record = (id: string, phase: string, next: string[], minute: number) => ({
  id,
  phase,
  superstep: 0,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
  completedNodeIds: phase === "finished" ? ["agent"] : [],
  scheduledNodeIds: next,
  nextNodeIds: next,
  matchedEdgeIds: [],
  state: { input: { claim: "C-307" }, steps: [], bridge: { entryId: "claims" } },
});
const point = (
  n: number,
  source: Source,
  next: string[],
  values: Record<string, unknown>,
  runId = "run-1",
) =>
  ({
    runId,
    threadId: "t",
    checkpoint: record(`cp-${n}`, "after_superstep", next, n),
    native: {
      values,
      next,
      checkpoint: ref(`sdk-${n}`),
      metadata: { source, step: n - 2 },
      created_at: null,
      parent_checkpoint: n === 1 ? null : ref(`sdk-${n - 1}`),
      tasks: [],
      interrupts: [],
    },
  }) as unknown as StudioCheckpointState;
const end = (n: number, phase: string, runId = "run-1") =>
  ({
    runId,
    threadId: "t",
    checkpoint: record(`cp-${n}`, phase, [], n),
  }) as unknown as StudioCheckpointState;
// Oldest first: the input, estimate, then two steps at once, then the letter.
const turn = [
  point(1, "input", ["__start__"], {}),
  point(2, "loop", ["estimate"], { claim: "C-307" }),
  point(3, "loop", ["check", "price"], { claim: "C-307", payout: 4700 }),
  point(4, "loop", ["write"], { claim: "C-307", payout: 4700, kind: "water" }),
  point(5, "loop", [], { claim: "C-307", payout: 4700, kind: "water", letter: "Dear customer" }),
  end(6, "finished"),
];
const items = [...turn].reverse();

describe("graphPoints", () => {
  it("names what the parent scheduled next, all of a step that ran several at once, and the input as the start", () => {
    expect(graphPoints(items).map((item) => [item?.ran, item?.start])).toEqual([
      [[], false],
      [["write"], false],
      [["check", "price"], false],
      [["estimate"], false],
      [[], true],
      [[], true],
    ]);
  });
  it("gives a run's last point the values of the point before it, and an edited state no step", () => {
    expect(graphPoints(items)[0]?.values).toEqual({
      claim: "C-307",
      payout: 4700,
      kind: "water",
      letter: "Dear customer",
    });
    expect(
      graphPoints([
        point(3, "update", ["write"], { payout: 1 }),
        point(2, "loop", ["estimate"], {}),
      ])[0],
    ).toMatchObject({ ran: [], start: false });
  });
  it("names no step whose parent is not on the page, and leaves a run of another kind alone", () => {
    expect(graphPoints([point(4, "loop", [], {})])[0]).toMatchObject({ ran: [], start: false });
    expect(graphPoints([end(2, "finished"), end(1, "after_superstep")])).toEqual([
      undefined,
      undefined,
    ]);
    expect(
      graphPoints([end(9, "finished", "run-2"), point(5, "loop", [], { a: 1 })])[0],
    ).toBeUndefined();
  });
});

describe("History of a LangGraph chat", () => {
  let host: ActionHost | undefined;
  afterEach(() => {
    host?.unmount();
    host = undefined;
  });
  const page: StudioHistoryPage = { order: "newest_first", before: null, items };
  const words = (id: string, at: number) =>
    renderToStaticMarkup(<>{controls(host!.tree, id)[at]}</>)
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ");
  it("says after which step each point is, and shows the values the graph held there", async () => {
    connectionState.connection.call.mockImplementation((work: (api: unknown) => unknown) =>
      work({
        threadHistory: async () => page,
        entryGraph: async () => ({
          nodes: [{ id: "estimate", label: "Estimate the damage", kind: "tool" }],
        }),
      }),
    );
    host = new ActionHost(() => (
      <ThreadHistoryDrawer
        close={() => undefined}
        entryId="claims"
        runId="run-1"
        run={undefined}
        threadId="t"
        focus={undefined}
      />
    ));
    await host.settle();
    const points = controls(host.tree, "thread-history-checkpoint").map((_, at) =>
      words("thread-history-checkpoint", at),
    );
    expect(points[1]).toContain("Step 5 of 5 · After Write · letter:");
    expect(points[2]).toContain("Step 4 of 5 · After Check, Price · kind:");
    expect(points[3]).toContain("Step 3 of 5 · After Estimate the damage · payout: 4700");
    expect(points[4]).toContain("Step 2 of 5 · At the start");
    for (const text of points) expect(text).not.toContain("Saved ·");
    expect(points[2]).toContain("payout 4700");
    expect(points[2]).toContain("kind water");
    expect(points[2]).toContain("Step 4 · after superstep");
    expect(points[2]).toContain("Run records under Raw: input, steps, bridge");
    expect(points[0]).toContain("letter Dear customer");
  });
});
