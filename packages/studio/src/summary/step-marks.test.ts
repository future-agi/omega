// Rows of a run of a LangGraph graph in Python, from the events its process sends: the whole graph as one step called
// `agent`, and a step for each run of a node. Both folds, the totals and the trace tree, must have the same rows.
import type { AgentWorkflowStepResult, JsonObject } from "@omega/core";
import type { StudioTraceStep } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { studioTraceTree } from "../calls/trace-tree.js";
import { studioRunTotals } from "./run-totals.js";
import { StudioStepMarks } from "./step-marks.js";

const at = (ms: number) => new Date(Date.parse("2026-12-25T10:00:00.000Z") + ms).toISOString();
const native = { langgraphNative: true, langgraphDebug: true };
type Told = readonly [ms: number, event: JsonObject];
const started = (ms: number, nodeId: string, task?: string): Told => [
  ms,
  {
    kind: "workflow.step.started",
    nodeId,
    superstep: 0,
    metadata: {
      langgraphDebug: true,
      ...(task === undefined ? {} : { langgraphTask: { id: task, step: 0 } }),
    },
  },
];
const finished = (
  ms: number,
  nodeId: string,
  output: JsonObject = { event: "graph_update" },
): Told => [
  ms,
  {
    kind: "workflow.step.finished",
    nodeId,
    step: { nodeId, status: "succeeded", output },
    metadata: native,
  },
];
/** `whole`: of the graph; a string: of this task; else as an older version told it, without its task. */
const endOf = (whole: boolean | string): JsonObject =>
  typeof whole === "string"
    ? { langgraphDebug: true, langgraphTask: { id: whole, step: 0 } }
    : whole
      ? native
      : { langgraphDebug: true };
const failed = (ms: number, nodeId: string, whole: boolean | string = false): Told => [
  ms,
  {
    kind: "workflow.step.failed",
    nodeId,
    step: { nodeId, status: "failed", error: "no policy" },
    metadata: endOf(whole),
  },
];
const waiting = (ms: number, nodeId: string, whole: boolean | string = false): Told => [
  ms,
  { kind: "workflow.step.waiting", nodeId, metadata: endOf(whole) },
];
const part = (ms: number, type: string, payload: JsonObject, ns: string[] = []): Told => [
  ms,
  {
    kind: "studio.langgraph",
    metadata: { mode: "debug", ns, data: { type, payload }, langgraphDebug: true },
  },
];
const task = (ms: number, id: string, name: string, input: JsonObject = {}, ns?: string[]) =>
  part(ms, "task", { id, name, input }, ns);
const result = (ms: number, id: string, name: string, more: JsonObject = {}, ns?: string[]) =>
  part(ms, "task_result", { id, name, error: null, result: {}, interrupts: [], ...more }, ns);
const tooLong = (ms: number): Told => [
  ms,
  {
    kind: "studio.langgraph",
    metadata: {
      mode: "debug",
      ns: [],
      data: { truncated: true },
      truncated: true,
      langgraphDebug: true,
    },
  },
];

type Status = "succeeded" | "failed" | "waiting" | "cancelled";
/** Both folds of the same events; `steps` are the record's, one for the whole graph. */
function folds(
  told: readonly Told[],
  status: Status = "succeeded",
  steps: readonly AgentWorkflowStepResult[] = [],
) {
  const events = told.map(([ms, event], index) => ({
    seq: index + 1,
    event: {
      timestamp: at(ms),
      workflowId: "w",
      workflowRunId: "r",
      traceId: "t",
      ...event,
    } as JsonObject,
  }));
  const totals = studioRunTotals({
    runId: "r",
    status,
    events,
    waits: [],
    now: Date.parse(at(10_000)),
    pricedNow: () => false,
  });
  return {
    totals,
    tree: studioTraceTree({
      runId: "r",
      contentLane: "local",
      events,
      steps,
      waits: [],
      totals,
      now: Date.parse(at(10_000)),
      pricedNow: () => false,
    }),
  };
}
function rows(told: readonly Told[], status?: Status) {
  const { totals, tree } = folds(told, status);
  const listed = totals.steps.map((step) => [
    step.nodeId,
    step.occurrence,
    step.status,
    step.agentMs,
  ]);
  // The tree knows no length of a step that was cut off; the totals say how long it surely ran.
  expect(
    (tree.nodes as readonly StudioTraceStep[])
      .map((step) => [
        step.nodeId,
        step.occurrence,
        step.status,
        step.status === "interrupted" ? step.agentMs : step.durationMs,
      ])
      .sort(),
  ).toEqual([...listed].sort());
  return listed;
}

describe("the steps of a graph that LangGraph runs", () => {
  it("are not mixed up with the graph as a whole when a node is called agent too", () => {
    expect(
      rows([
        started(0, "agent"),
        started(10, "agent", "a"),
        task(11, "a", "agent"),
        finished(40, "agent"),
        result(41, "a", "agent"),
        started(50, "polish", "p"),
        task(51, "p", "polish"),
        finished(80, "polish"),
        result(81, "p", "polish"),
        finished(100, "agent", { messages: [] }),
      ]),
    ).toEqual([
      ["agent", 1, "succeeded", 100],
      ["agent", 2, "succeeded", 30],
      ["polish", 1, "succeeded", 30],
    ]);
  });

  it("have a row for each run of a node that went on at once, each with its own time", () => {
    const rooms = ["kitchen", "hall", "cellar"];
    expect(
      rows([
        started(0, "agent"),
        started(10, "inspect", "kitchen"),
        ...rooms.map((room) => task(10, room, "inspect")),
        // Sent out in one order, done in the other. Only the first has an event for its start.
        finished(20, "inspect"),
        result(20, "cellar", "inspect"),
        finished(30, "inspect"),
        result(30, "hall", "inspect"),
        finished(50, "inspect"),
        result(50, "kitchen", "inspect"),
        finished(60, "agent", {}),
      ]),
    ).toEqual([
      ["agent", 1, "succeeded", 60],
      ["inspect", 1, "succeeded", 40],
      ["inspect", 2, "succeeded", 20],
      ["inspect", 3, "succeeded", 10],
    ]);
  });

  it("end where a result was too long to be stored", () => {
    expect(
      rows([
        started(0, "agent"),
        started(10, "write", "w"),
        task(10, "w", "write"),
        finished(30, "write"),
        tooLong(30),
        finished(40, "agent", {}),
      ]),
    ).toEqual([
      ["agent", 1, "succeeded", 40],
      ["write", 1, "succeeded", 20],
    ]);
    // Of several runs at once the oldest open one is taken to have ended: nothing says which it was, and none stays open.
    expect(
      rows([
        started(0, "agent"),
        started(10, "write", "a"),
        task(10, "a", "write"),
        task(10, "b", "write"),
        finished(20, "write"),
        tooLong(20),
        finished(30, "write"),
        result(30, "b", "write"),
        finished(40, "agent", {}),
      ]),
    ).toEqual([
      ["agent", 1, "succeeded", 40],
      ["write", 1, "succeeded", 10],
      ["write", 2, "succeeded", 20],
    ]);
  });

  it("wait at the node that asks, and go on in a new run of it under the same task", () => {
    const asks = { interrupts: [{ id: "i", value: "Pay?" }] };
    expect(
      rows([
        started(0, "agent"),
        started(10, "approve", "a"),
        task(10, "a", "approve"),
        waiting(20, "approve"),
        result(20, "a", "approve", asks),
        waiting(25, "agent", true),
        started(100, "agent"),
        started(110, "approve", "a"),
        task(110, "a", "approve"),
        finished(130, "approve"),
        result(130, "a", "approve"),
        finished(140, "agent", {}),
      ]),
    ).toEqual([
      ["agent", 1, "waiting", 25],
      ["approve", 1, "waiting", 10],
      ["agent", 2, "succeeded", 40],
      ["approve", 2, "succeeded", 20],
    ]);
  });

  it("fail at the node that failed, and stop where the run stopped", () => {
    expect(
      rows(
        [
          started(0, "agent"),
          started(10, "boom", "b"),
          task(10, "b", "boom"),
          failed(30, "boom"),
          failed(35, "agent", true),
        ],
        "failed",
      ),
    ).toEqual([
      ["agent", 1, "failed", 35],
      ["boom", 1, "failed", 20],
    ]);
    expect(
      rows(
        [
          started(0, "agent"),
          started(10, "slow", "s"),
          task(12, "s", "slow"),
          failed(35, "agent", true),
        ],
        "cancelled",
      ).map((row) => row.slice(0, 3)),
    ).toEqual([
      ["agent", 1, "failed"],
      ["slow", 1, "interrupted"],
    ]);
  });

  /** Three runs of `work` at once, in this order; the second ends first. */
  const three: readonly Told[] = [
    started(0, "agent"),
    started(10, "work", "a"),
    task(10, "a", "work"),
    task(10, "b", "work"),
    task(10, "c", "work"),
    finished(20, "work"),
    result(20, "b", "work"),
  ];

  it("give a failure to the run that failed, of several at once; from an older version to none of them", () => {
    const states = (named: boolean) =>
      rows([...three, failed(30, "work", named && "c"), failed(35, "agent", true)], "failed").map(
        (row) => row.slice(0, 3),
      );
    expect(states(true)).toEqual([
      ["agent", 1, "failed"],
      ["work", 1, "interrupted"],
      ["work", 2, "succeeded"],
      ["work", 3, "failed"],
    ]);
    expect(states(false).slice(1)).toEqual([
      ["work", 1, "interrupted"],
      ["work", 2, "succeeded"],
      ["work", 3, "interrupted"],
    ]);
  });

  it.each([true, false])(
    "give a question to the run that asks, and after its answer run only that one again (named: %s)",
    (named) => {
      const asked = [
        ...three,
        waiting(30, "work", named && "c"),
        result(30, "c", "work", { interrupts: [{ id: "i" }] }),
        finished(40, "work"),
        result(40, "a", "work"),
        waiting(45, "agent", true),
      ];
      const paused = [
        ["agent", 1, "waiting", 45],
        ["work", 1, "succeeded", 30],
        ["work", 2, "succeeded", 10],
        ["work", 3, "waiting", 20],
      ];
      expect(rows(asked, "waiting")).toEqual(paused);
      const again = [
        started(200, "agent"),
        started(210, "work", "a"),
        task(210, "a", "work"),
        task(210, "b", "work"),
        task(210, "c", "work"),
        finished(230, "work"),
        result(230, "c", "work"),
        finished(240, "agent", {}),
      ];
      expect(rows([...asked, ...again])).toEqual([
        ...paused,
        ["agent", 2, "succeeded", 40],
        ["work", 4, "succeeded", 20],
      ]);
    },
  );

  it("end by their task where a node returned nothing, and not the graph as a whole", () => {
    const quiet: Told = [
      20,
      {
        kind: "workflow.step.finished",
        nodeId: "agent",
        step: { nodeId: "agent", status: "succeeded", output: null },
        metadata: { ...native, langgraphTask: { id: "a", step: 0 } },
      },
    ];
    expect(
      rows([
        started(0, "agent"),
        started(10, "agent", "a"),
        task(10, "a", "agent"),
        quiet,
        finished(50, "agent", {}),
      ]),
    ).toEqual([
      ["agent", 1, "succeeded", 50],
      ["agent", 2, "succeeded", 10],
    ]);
  });

  it("leave out the tasks of a graph inside a node", () => {
    expect(
      rows([
        started(0, "agent"),
        started(10, "costs", "c"),
        task(10, "c", "costs"),
        task(12, "x", "lookup", {}, ["costs:c"]),
        result(14, "x", "lookup", {}, ["costs:c"]),
        finished(30, "costs"),
        result(30, "c", "costs"),
        finished(40, "agent", {}),
      ]),
    ).toEqual([
      ["agent", 1, "succeeded", 40],
      ["costs", 1, "succeeded", 20],
    ]);
  });
});

describe("Timing's row of a graph's step", () => {
  const whole = (input: JsonObject, output: JsonObject, ms = 0): AgentWorkflowStepResult => ({
    nodeId: "agent",
    kind: "agent",
    status: "succeeded",
    superstep: 0,
    startedAt: at(ms),
    endedAt: at(ms + 90),
    input,
    output,
  });
  const values = (
    told: readonly Told[],
    status?: Status,
    steps?: readonly AgentWorkflowStepResult[],
  ) =>
    (folds(told, status, steps).tree.nodes as readonly StudioTraceStep[]).map(
      ({ nodeId, occurrence, input, output, error }) => [nodeId, occurrence, input, output, error],
    );

  it("has what that run was given and returned, and the whole graph what its record says", () => {
    expect(
      values(
        [
          started(0, "agent"),
          started(10, "agent", "a"),
          task(10, "a", "agent", { round: 1 }),
          finished(20, "agent"),
          result(20, "a", "agent", { result: { round: 2 } }),
          started(30, "agent", "b"),
          task(30, "b", "agent", { round: 2 }),
          finished(40, "agent"),
          result(40, "b", "agent", { result: { round: 3 } }),
          finished(90, "agent", { round: 3 }),
        ],
        "succeeded",
        [whole({ start: true }, { round: 3 })],
      ),
    ).toEqual([
      ["agent", 1, { start: true }, { round: 3 }, null],
      ["agent", 2, { round: 1 }, { round: 2 }, null],
      ["agent", 3, { round: 2 }, { round: 3 }, null],
    ]);
  });

  it("never has the record of the graph's next attempt, though a node has the graph's name", () => {
    expect(
      values(
        [
          started(0, "agent"),
          started(10, "agent", "a"),
          task(10, "a", "agent"),
          waiting(20, "agent"),
          result(20, "a", "agent", { interrupts: [{ id: "i" }] }),
          waiting(25, "agent", true),
          started(200, "agent"),
          started(210, "agent", "a"),
          task(210, "a", "agent", { again: true }),
          finished(220, "agent"),
          result(220, "a", "agent", { result: { ok: true } }),
          finished(230, "agent", {}),
        ],
        "succeeded",
        [whole({ first: true }, {}), whole({ second: true }, { ok: true }, 200)],
      ).map((row) => row.slice(0, 4)),
    ).toEqual([
      ["agent", 1, { first: true }, {}],
      ["agent", 2, {}, {}],
      ["agent", 3, { second: true }, { ok: true }],
      ["agent", 4, { again: true }, { ok: true }],
    ]);
  });

  it("has the error of the step that failed, and nothing where a value was not stored", () => {
    expect(
      values(
        [
          started(0, "agent"),
          started(10, "boom", "b"),
          task(10, "b", "boom", { claim: 7 }),
          failed(30, "boom"),
          failed(35, "agent", true),
        ],
        "failed",
      ).at(-1),
    ).toEqual(["boom", 1, { claim: 7 }, null, "no policy"]);
    // Content capture off keeps a task's id and name; one that was too long loses those as well.
    const off = part(10, "task", { id: "w", name: "write" }),
      done = part(20, "task_result", { id: "w", name: "write", status: "ok" });
    expect(
      values([
        started(0, "agent"),
        started(10, "write", "w"),
        off,
        finished(20, "write"),
        done,
        finished(40, "agent", {}),
      ]).at(-1),
    ).toEqual(["write", 1, null, null, null]);
    expect(
      values([
        started(0, "agent"),
        started(10, "write", "w"),
        tooLong(10),
        finished(20, "write"),
        tooLong(20),
        finished(40, "agent", {}),
      ]).at(-1),
    ).toEqual(["write", 1, null, null, null]);
  });
});

it("marks a step of a workflow by its node, as ever", () => {
  const marks = new StudioStepMarks();
  const told = [
    { kind: "workflow.step.started", nodeId: "draft" },
    {
      kind: "workflow.step.finished",
      nodeId: "draft",
      step: { status: "succeeded", output: { event: "graph_update" } },
    },
    { kind: "studio.model.called", nodeId: "draft" },
  ];
  expect(told.flatMap((event) => marks.of(event as JsonObject))).toEqual([
    { mark: "started", nodeId: "draft", key: "draft" },
    { mark: "ended", nodeId: "draft", key: "draft" },
  ]);
});
