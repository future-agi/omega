// The runs of real LangGraph graphs in Python (e2e/python-graphs/graphs.py, LangGraph 1.3.6), as the server gave them: the
// record of each run, its totals, and the events of its steps. The record holds one step for the whole graph.
import { readFileSync } from "node:fs";
import type {
  StudioGraphDocument,
  StudioInterrupt,
  StudioRunView,
} from "@omega/studio-protocol/client";
import { describe, expect, it, vi } from "vitest";
import type { StudioConnection } from "../connection/connection.js";
import { mapMoment } from "../graph/map-moment.js";
import { occurrenceStep, startedPass } from "../node-panel/node-record.js";
import { runLine } from "../story/run-line.js";
import { endSteps, stepCount, stepRows } from "../story/step-rows.js";
import { shownInput } from "../story/shown-input.js";
import { parseRunFrame } from "../stream/frames.js";
import {
  askingNode,
  GraphTasks,
  graphPass,
  graphStepValues,
  graphTotals,
  ranElsewhere,
  withGraphSteps,
  withLiveGraph,
} from "./graph-steps.js";
import { readGraphRun } from "./read-graph.js";
import { applyRunEvent, runFromView, startingRun } from "./run-model.js";
import type { TurnTotals } from "./run-totals.js";

type Frame = { readonly event: string; readonly data: string };
interface Recorded {
  readonly view: StudioRunView;
  readonly totals: TurnTotals;
  readonly frames: readonly Frame[];
}
type Name =
  | "straight"
  | "loop"
  | "fails"
  | "asks"
  | "answered"
  | "stopped"
  | "sameName"
  | "fanOut"
  | "longValue"
  | "captureOff";
const RUNS = JSON.parse(
  readFileSync(new URL("./__fixtures__/python-graph-runs.json", import.meta.url), "utf8"),
) as Record<Name, Recorded>;

/** The same events as the run's stream of tasks alone gives them: a part that was not stored whole gives none. */
const asTasks = (frames: readonly Frame[]): Frame[] =>
  frames.flatMap((frame) => {
    if (frame.event !== "studio.langgraph") return [];
    const { metadata } = JSON.parse(frame.data) as {
      metadata: { ns: string[]; data: { payload?: unknown } };
    };
    return metadata.data.payload === undefined
      ? []
      : [
          {
            event: "tasks",
            data: JSON.stringify({ mode: "tasks", ns: metadata.ns, data: metadata.data.payload }),
          },
        ];
  });
const tasksOf = (frames: readonly Frame[]) => {
  const tasks = new GraphTasks();
  for (const frame of frames) tasks.see(frame);
  return tasks;
};
const shown = (name: Name) =>
  withGraphSteps(RUNS[name].view, RUNS[name].totals, tasksOf(asTasks(RUNS[name].frames)));
const statuses = (name: Name) => runFromView(shown(name)).nodes;
interface Followed {
  readonly onFrame: (frame: Frame) => void;
  readonly signal?: AbortSignal;
}
/** A server that has these events and totals of a run. */
const connected = (frames: readonly Frame[], totals: TurnTotals) => {
  const streaming = (list: readonly Frame[], handlers: Followed) => {
    for (const frame of list) if (handlers.signal?.aborted !== true) handlers.onFrame(frame);
    return { done: Promise.resolve() };
  };
  const api = {
    send: async () => totals,
    streamRunModes: (
      _run: string,
      _modes: readonly string[],
      handlers: Followed,
      _subgraphs?: boolean,
    ) => streaming(asTasks(frames), handlers),
    streamRun: (_run: string, handlers: Followed) => streaming(frames, handlers),
  };
  return {
    api,
    info: { capabilities: ["run-totals"] },
    call: (what: (given: typeof api) => unknown) => Promise.resolve(what(api)),
  } as unknown as StudioConnection & { readonly api: typeof api };
};
const nodes = (view: StudioRunView) => view.steps.filter((step) => !step.nodeId.startsWith("__"));
const rowsOf = (name: Name) =>
  stepRows({
    view: shown(name),
    graph: undefined,
    totals: graphTotals(shown(name), RUNS[name].totals),
    decisions: [],
  });

describe("the steps of a graph that ran in its own process", () => {
  it("are the graph's own, with their results, where the record has one step for all of them", () => {
    expect(RUNS.straight.view.steps.map((step) => step.nodeId)).toEqual(["agent"]);
    const view = shown("straight");
    expect(view.steps.map((step) => step.nodeId)).toEqual([
      "__start__",
      "classify",
      "estimate",
      "lookup",
      "finish",
      "__end__",
    ]);
    expect(statuses("straight")).toEqual({
      __start__: "done",
      classify: "done",
      estimate: "done",
      lookup: "done",
      finish: "done",
      __end__: "done",
    });
    expect([view.steps[1]!.input, view.steps[1]!.output]).toEqual([
      { claim: "C-307", notes: [] },
      { kind: "water damage", notes: ["classified"] },
    ]);
    expect(shownInput(view)).toEqual({ claim: "C-307" });
  });

  it("are the same from the whole stream and from the stream of tasks alone", () => {
    for (const { view, totals, frames } of Object.values(RUNS))
      expect(withGraphSteps(view, totals, tasksOf(frames))).toEqual(
        withGraphSteps(view, totals, tasksOf(asTasks(frames))),
      );
  });

  it("are counted as the graph's nodes ran: a loop's step once for each pass, each with its own values", () => {
    const view = shown("loop");
    expect(nodes(view).map((step) => step.nodeId)).toEqual([
      "draft",
      "check",
      "draft",
      "check",
      "draft",
      "check",
      "finish",
    ]);
    expect(
      nodes(view)
        .filter((step) => step.nodeId === "draft")
        .map((step) => step.output),
    ).toMatchObject([{ round: 1 }, { round: 2 }, { round: 3 }]);
    expect(
      mapMoment(
        runFromView(view),
        { nodes: [], edges: [] },
        { step: undefined, nodeId: undefined },
      ).records.get("draft")?.occurrence,
    ).toBe(3);
    expect([stepCount(rowsOf("loop")), endSteps(view)]).toEqual([7, 0]);
    expect(
      rowsOf("loop").every((row) => row.status === "done" && row.durationMs !== undefined),
    ).toBe(true);
  });

  it("have an address for each pass but the newest, also from Timing, which knows a pass by its start", () => {
    const view = shown("loop");
    expect([1, 2, 3].map((pass) => graphPass(view, "check", pass))).toEqual([1, 2, undefined]);
    const starts = RUNS.loop.totals.steps
      .filter((row) => row.nodeId === "check")
      .map((row) => row.startedAt);
    expect(starts.map((at) => startedPass(view, "check", at))).toEqual([1, 2, undefined]);
    expect(startedPass(view, "check", "2020-01-01T00:00:00.000Z")).toBeUndefined();
  });

  it("are one for each run of a node that was sent out several times, which the server counts as one", () => {
    expect(RUNS.fanOut.totals.steps.filter((row) => row.nodeId === "inspect")).toHaveLength(1);
    const inspect = nodes(shown("fanOut")).filter((step) => step.nodeId === "inspect");
    // Sent out in this order and done in the other: each has the result of its own task.
    expect(inspect.map((step) => [(step.input as { room: string }).room, step.output])).toEqual(
      ["kitchen", "hall", "cellar", "attic"].map((room) => [
        room,
        { notes: [`${room} inspected`] },
      ]),
    );
    expect(stepCount(rowsOf("fanOut"))).toBe(6);
    // The server's one time is that of no single run: none is shown for them.
    expect(rowsOf("fanOut").map((row) => [row.nodeId, row.durationMs !== undefined])).toEqual([
      ["split", true],
      ["inspect", false],
      ["inspect", false],
      ["inspect", false],
      ["inspect", false],
      ["finish", true],
    ]);
  });

  it("say which of several runs at once failed no more exactly than the events do", () => {
    const { view, totals, frames } = RUNS.fanOut;
    const failed = {
      ...view,
      status: "failed",
      steps: [
        {
          ...view.steps[0]!,
          status: "failed",
          error: "Adapter execution failed: ValueError: no key",
        },
      ],
    } as StudioRunView;
    const rows = {
      ...totals,
      steps: totals.steps
        .filter((row) => row.nodeId !== "finish")
        .map((row) => (row.nodeId === "inspect" ? { ...row, status: "failed" as const } : row)),
    };
    const until = (results: number) => {
      let seen = 0;
      return frames.filter(
        ({ data }) =>
          !data.includes('"name":"finish"') &&
          !(data.includes("task_result") && data.includes('"inspect"') && (seen += 1) > results),
      );
    };
    const errors = (results: number) =>
      nodes(withGraphSteps(failed, rows, tasksOf(asTasks(until(results)))))
        .filter((step) => step.nodeId === "inspect")
        .map((step) => step.error);
    expect(errors(3).filter((error) => error !== undefined)).toEqual(["ValueError: no key"]);
    expect(errors(2).filter((error) => error !== undefined)).toEqual(
      Array(2).fill(
        "2 runs of this step had not ended when one of them failed: ValueError: no key",
      ),
    );
  });

  it("say where the run failed, and what never ran is not there", () => {
    expect(statuses("fails")).toEqual({ __start__: "done", classify: "done", boom: "failed" });
    const boom = shown("fails").steps.at(-1)!;
    expect(boom).toMatchObject({
      nodeId: "boom",
      status: "failed",
      input: { kind: "water damage" },
    });
    expect(boom.error).toMatch(/^ValueError: The policy service answered 503/u);
    expect(boom.output).toBeUndefined();
  });

  describe("where nothing tells which step failed", () => {
    const failed = (name: Name, error: string): StudioRunView => {
      const { view } = RUNS[name];
      const whole = {
        ...view.steps[0]!,
        status: "failed",
        error,
      } as StudioRunView["steps"][number];
      return { ...view, status: "failed", steps: [whole] };
    };
    const said = (view: StudioRunView) =>
      nodes(view).map((step) => [step.nodeId, step.status === "failed" ? step.error : step.status]);

    it("say the run's error at the ones that had not ended, which nobody cancelled", () => {
      const ended = "The agent's process ended the run without a final frame.";
      const view = withGraphSteps(
        failed("stopped", ended),
        RUNS.stopped.totals,
        tasksOf(RUNS.stopped.frames),
      );
      expect(said(view)).toEqual([
        ["classify", "succeeded"],
        ["wait_long", ended],
      ]);
      expect(runFromView(view).nodes.wait_long).toBe("failed");
    });

    it("say it at each run of a node that had not ended, also when others of them had", () => {
      const { totals, frames } = RUNS.fanOut;
      let results = 0;
      // The first two of four came back. The server has one row for all of them, which says that one ended well.
      const until = frames.filter(
        ({ data }) =>
          !data.includes('"name":"finish"') &&
          !(data.includes("task_result") && data.includes('"inspect"') && (results += 1) > 2),
      );
      const rows = { ...totals, steps: totals.steps.filter((row) => row.nodeId !== "finish") };
      const error = "Adapter execution failed: ValueError: no key";
      const view = withGraphSteps(failed("fanOut", error), rows, tasksOf(asTasks(until)));
      const words = "2 steps had not ended when the run failed: ValueError: no key";
      expect(said(view).map(([, what]) => what)).toHaveLength(5);
      expect(said(view).filter(([, what]) => what === words)).toHaveLength(2);
      // Whichever of them comes last: the map does not say Done of a node of which a run failed.
      expect(runFromView(view).nodes.inspect).toBe("failed");
      // Without the events there is only the server's row.
      expect(said(withGraphSteps(failed("fanOut", error), rows, undefined)).at(-1)).toEqual([
        "inspect",
        "ValueError: no key",
      ]);
    });

    it("say it at the last one when all of them had ended", () => {
      const view = withGraphSteps(
        failed("straight", "Adapter execution failed: KeyError: 'no way out'"),
        RUNS.straight.totals,
        tasksOf(RUNS.straight.frames),
      );
      expect(
        said(view)
          .slice(0, -1)
          .every(([, what]) => what === "succeeded"),
      ).toBe(true);
      expect(said(view).at(-1)).toEqual(["finish", "KeyError: 'no way out'"]);
      expect(nodes(view).at(-1)!.output).toBeUndefined();
    });
  });

  it("wait at the node that asked, and are done once the answer came", () => {
    expect(statuses("asks")).toEqual({ __start__: "done", classify: "done", approve: "waiting" });
    expect(RUNS.answered.view.steps.map((step) => step.nodeId)).toEqual(["agent", "agent"]);
    expect(statuses("answered")).toEqual({
      __start__: "done",
      classify: "done",
      approve: "done",
      finish: "done",
      __end__: "done",
    });
    const approve = shown("answered").steps.filter((step) => step.nodeId === "approve");
    expect(approve.map((step) => step.status)).toEqual(["waiting", "succeeded"]);
    expect(approve[1]!.output).toEqual({ notes: ["person said yes"] });
    // The server says that the whole graph asked: the story and the card name the node that did.
    const asked = approve[0]!.endedAt;
    expect(
      ["asks", "answered"].map((name) => askingNode(shown(name as Name), "agent", asked)),
    ).toEqual(["approve", "approve"]);
    expect(askingNode(RUNS.asks.view, "agent", asked)).toBe("agent");
  });

  it("name each of two questions that came at once by the step that asks it", () => {
    const task = (type: string, id: string, name: string, more: object): Frame => ({
      event: "studio.langgraph",
      data: JSON.stringify({
        metadata: { mode: "debug", ns: [], data: { type, payload: { id, name, ...more } } },
      }),
    });
    const asks = (id: string) => ({ result: {}, interrupts: [{ id, value: { question: id } }] });
    const frames = [
      task("task", "1", "price", { input: {} }),
      task("task", "2", "day", { input: {} }),
      task("task_result", "1", "price", asks("q-price")),
      task("task_result", "2", "day", asks("q-day")),
    ];
    const at = RUNS.asks.view.updatedAt;
    for (const told of [frames, asTasks(frames)]) {
      const view = withGraphSteps(RUNS.asks.view, RUNS.asks.totals, tasksOf(told));
      expect(askingNode(view, "agent", at, "langgraph:id:q-price")).toBe("price");
      expect(askingNode(view, "agent", at, "langgraph:id:q-day")).toBe("day");
      // A question that no step is known to ask is not given to one whose own question is known.
      expect(askingNode(view, "agent", at, "langgraph:id:other")).toBe("agent");
    }
  });

  it("are not there again when LangGraph tells a finished one once more, after the answer to another", () => {
    const told = (type: string, id: string, more: object): Frame => ({
      event: "studio.langgraph",
      data: JSON.stringify({
        metadata: { mode: "debug", ns: [], data: { type, payload: { id, name: "work", ...more } } },
      }),
    });
    const begun = (id: string) => [
      {
        event: "workflow.step.started",
        data: JSON.stringify({ nodeId: "work", metadata: { langgraphTask: { id } } }),
      },
      told("task", id, { input: { id } }),
    ];
    const frames = [
      ...begun("a"),
      ...begun("b"),
      told("task_result", "a", { result: { ok: "a" }, interrupts: [] }),
      told("task_result", "b", { result: {}, interrupts: [{ id: "i" }] }),
      ...begun("a"),
      ...begun("b"),
      told("task_result", "b", { result: { ok: "b" }, interrupts: [] }),
    ];
    for (const list of [frames, asTasks(frames)])
      expect(
        tasksOf(list)
          .runs()
          .map(({ id, waits, over }) => [id, waits, over]),
      ).toEqual([
        ["a", false, true],
        ["b", true, true],
        ["b", false, true],
      ]);
  });

  it("have the answer before the run that asked, of several at once", () => {
    const told = (type: string, id: string, more: object): Frame => ({
      event: "studio.langgraph",
      data: JSON.stringify({
        metadata: {
          mode: "debug",
          ns: [],
          data: { type, payload: { id, name: "inspect", ...more } },
        },
      }),
    });
    const asks = { result: {}, interrupts: [{ id: "i" }] };
    const frames = [
      told("task", "a", { input: {} }),
      told("task", "b", { input: {} }),
      told("task_result", "a", { result: { ok: "a" }, interrupts: [] }),
      told("task_result", "b", asks),
      told("task", "b", { input: {} }),
      told("task_result", "b", { result: { ok: "b" }, interrupts: [] }),
    ];
    const view = withGraphSteps(RUNS.fanOut.view, undefined, tasksOf(frames));
    const answered = {
      id: "q",
      kind: "interrupt",
      nodeId: "inspect",
      status: "resolved",
      createdAt: new Date(Date.parse(view.startedAt) + 50).toISOString(),
      resolution: { decision: "answer", resolvedAt: view.updatedAt, answer: "yes" },
    } as unknown as StudioInterrupt;
    const rows = stepRows({
      view,
      status: "succeeded",
      graph: undefined,
      totals: undefined,
      decisions: [answered],
    });
    expect(rows.map((row) => [row.kind, row.occurrence])).toEqual([
      ["step", 1],
      ["wait", 3],
      ["step", 3],
    ]);
  });

  it("say which one a stop cut off, and that it was Studio's own stop", () => {
    expect(statuses("stopped")).toEqual({
      __start__: "done",
      classify: "done",
      wait_long: "cancelled",
    });
    const { view, totals, frames } = RUNS.stopped;
    expect(
      runFromView(withGraphSteps({ ...view, status: "interrupted" }, totals, tasksOf(frames))).nodes
        .wait_long,
    ).toBe("interrupted");
  });

  it("tell a node called agent from the graph as a whole, at the end and while the run goes on", () => {
    const view = shown("sameName");
    expect(nodes(view).map((step) => step.nodeId)).toEqual(["agent", "polish"]);
    expect(
      graphTotals(view, RUNS.sameName.totals)!.steps.map((step) => [
        step.nodeId,
        step.occurrence,
        step.status,
      ]),
    ).toEqual([
      ["agent", 1, "succeeded"],
      ["polish", 1, "succeeded"],
    ]);
    const live = RUNS.sameName.frames.reduce(
      (model, frame) => applyRunEvent(model, parseRunFrame(frame)),
      startingRun("r"),
    );
    expect(live.nodes.__start__).toBe("done");
    expect(live.executions!.slice(1)).toEqual([
      { nodeId: "agent", superstep: 0, status: "done" },
      { nodeId: "polish", superstep: 1, status: "done" },
    ]);
  });

  it("come from the totals alone where the run told no tasks", () => {
    const view = withGraphSteps(RUNS.loop.view, RUNS.loop.totals, undefined);
    expect(nodes(view)).toHaveLength(7);
    expect(nodes(view).map((step) => graphStepValues(step)!.returned)).toEqual(
      Array(7).fill("missing"),
    );
  });
});

describe("a value of these steps that was not stored", () => {
  const kept = (name: Name) =>
    nodes(shown(name)).map((step) => [
      step.nodeId,
      graphStepValues(step)!.given,
      graphStepValues(step)!.returned,
    ]);
  it("is said to have been too long, never shown as empty", () => {
    // One step returned 300,000 characters: its result was not stored, and neither was what the next one was given.
    expect(kept("longValue")).toEqual([
      ["long_report", "kept", "long"],
      ["estimate", "long", "kept"],
    ]);
    expect(nodes(shown("longValue"))[0]!.output).toBeUndefined();
    expect(statuses("longValue")).toMatchObject({ long_report: "done", estimate: "done" });
  });
  it("does not move the values of the other passes, whichever is not there", async () => {
    const { view, totals, frames } = RUNS.loop;
    const drafts = frames.flatMap(({ event, data }) =>
      event === "workflow.step.started" && data.includes('"draft"')
        ? [
            (JSON.parse(data) as { metadata: { langgraphTask: { id: string } } }).metadata
              .langgraphTask.id,
          ]
        : [],
    );
    expect(drafts).toHaveLength(3);
    for (const [lost, id] of drafts.entries())
      for (const parts of [["task_result"], ["task", "task_result"]]) {
        // The server keeps nothing of an event over its size: neither the id nor the name of its task.
        const cut = frames.map((frame) =>
          frame.event === "studio.langgraph" &&
          frame.data.includes(id) &&
          parts.some((type) => frame.data.includes(`"type":"${type}"`))
            ? {
                ...frame,
                data: JSON.stringify({
                  kind: "studio.langgraph",
                  metadata: {
                    mode: "debug",
                    ns: [],
                    data: { truncated: true },
                    truncated: true,
                    langgraphDebug: true,
                  },
                }),
              }
            : frame,
        );
        const steps = nodes((await readGraphRun(connected(cut, totals), view)).view).filter(
          (step) => step.nodeId === "draft",
        );
        expect(steps.map((step) => graphStepValues(step)!.returned)).toEqual(
          [0, 1, 2].map((pass) => (pass === lost ? "long" : "kept")),
        );
        expect(steps.map((step) => graphStepValues(step)!.given)).toEqual(
          [0, 1, 2].map((pass) => (pass === lost && parts.length === 2 ? "long" : "kept")),
        );
        expect(
          steps.flatMap((step, pass) =>
            pass === lost ? [] : [(step.output as { round: number }).round],
          ),
        ).toEqual([1, 2, 3].filter((round) => round !== lost + 1));
      }
  });
  it("is said to be left out where content capture is off", () => {
    expect(kept("captureOff")).toEqual(
      ["classify", "estimate", "lookup", "finish"].map((node) => [node, "off", "off"]),
    );
    expect(statuses("captureOff")).toMatchObject({ classify: "done", finish: "done" });
  });
});

describe("the run while it goes on", () => {
  const LOOP = {
    nodes: ["draft", "check", "finish"].map((id) => ({
      id,
      localId: id,
      parentId: null,
      kind: "node",
      label: id,
      config: null,
      subgraph: null,
    })),
    edges: [],
  } as unknown as StudioGraphDocument;
  const { view, frames } = RUNS.loop;
  const live = frames.reduce(
    (model, frame) => applyRunEvent(model, parseRunFrame(frame)),
    startingRun("r"),
  );
  // As the server gives a run that goes on: a record for each finished step, all in superstep 0.
  const running = {
    ...view,
    status: "running",
    steps: ["draft", "check", "draft", "check"].map((nodeId) => ({
      ...view.steps[0]!,
      nodeId,
      input: null,
      output: { event: "graph_update" },
    })),
  } as unknown as StudioRunView;
  it("is followed pass by pass", () => {
    expect(live.executions!.slice(1).map((item) => [item.nodeId, item.status])).toEqual(
      ["draft", "check", "draft", "check", "draft", "check", "finish"].map((node) => [
        node,
        "done",
      ]),
    );
  });
  it("shows each finished step once, with its values in place of LangGraph's mark", () => {
    const { steps } = withLiveGraph(running, live.executions!, tasksOf(frames));
    expect(steps.map((step) => [step.nodeId, step.superstep])).toEqual([
      ["draft", 0],
      ["check", 1],
      ["draft", 2],
      ["check", 3],
    ]);
    expect(steps[2]!.output).toMatchObject({ round: 2 });
    expect(
      stepCount(
        stepRows({
          view: { ...running, steps },
          status: "running",
          graph: LOOP,
          totals: undefined,
          decisions: [],
          executions: live.executions,
        }),
      ),
    ).toBe(7);
    // Opened in the middle of a run: nothing is there twice before the stream has told of it.
    expect(withLiveGraph(running, [], tasksOf(frames)).steps).toEqual([]);
  });
  it("has the same address for a pass as after its end: its number, never one of the saved points", () => {
    const going = withLiveGraph(running, live.executions!, tasksOf(frames)),
      saved = [0, 1, 2, 3].map((superstep) => ({ ...view.checkpoints[0]!, superstep }));
    for (const now of [going, shown("loop")]) {
      expect(occurrenceStep(now, saved, "draft", 1)).toBeUndefined();
      expect(graphPass(now, "draft", 1)).toBe(1);
    }
  });
});

describe("a run that Studio ran itself", () => {
  const { view, totals, frames } = RUNS.straight;
  const own = {
    ...view,
    checkpoints: view.checkpoints.map((checkpoint) => ({ ...checkpoint, state: {} })),
  } as StudioRunView;
  it("is left as it is", async () => {
    expect(ranElsewhere(own)).toBe(false);
    expect(withGraphSteps(own, totals, tasksOf(frames))).toBe(own);
    expect(withLiveGraph(own, [], tasksOf(frames))).toBe(own);
    expect(graphTotals(own, totals)).toBe(totals);
    expect([
      graphPass(own, "agent", 1),
      startedPass(own, "agent", own.steps[0]!.startedAt),
    ]).toEqual([undefined, undefined]);
    const call = vi.fn();
    expect(
      await readGraphRun(
        { call, api: { streamRunModes: call } } as unknown as StudioConnection,
        own,
        totals,
      ),
    ).toEqual({ view: own, totals });
    expect(call).not.toHaveBeenCalled();
  });
  it("still says that it called no model, which nobody can say of the other", () => {
    expect(runLine({ status: "succeeded", totals }).parts).toContain("did not call a model");
    expect(runLine({ status: "succeeded", totals, elsewhere: ranElsewhere(view) }).parts).toContain(
      "model calls not counted",
    );
  });
});

describe("reading such a run", () => {
  const { view, totals, frames } = RUNS.loop;
  const counted = (given: readonly Frame[]) => {
    const one = connected(given, totals);
    return { one, all: vi.spyOn(one.api, "streamRun"), alone: vi.spyOn(one.api, "streamRunModes") };
  };
  const returned = (run: { readonly view: StudioRunView }) =>
    nodes(run.view).map((step) => graphStepValues(step)!.returned);
  it("asks once for the page's run and the story's turn, and only for the graph's tasks", async () => {
    const { one, all, alone } = counted(frames);
    const early = vi.fn();
    const [first, second] = await Promise.all([
      readGraphRun(one, view, undefined, early),
      readGraphRun(one, view, totals),
    ]);
    expect(second).toBe(first);
    expect(returned(first)).toEqual(Array(7).fill("kept"));
    expect(alone.mock.calls.map(([run, modes, , subgraphs]) => [run, modes, subgraphs])).toEqual([
      [view.id, ["tasks"], false],
    ]);
    expect([all.mock.calls.length, early.mock.calls.length]).toEqual([0, 0]);
  });
  it("shows the steps before their values where the run has very many events", async () => {
    const { one, alone } = counted(frames);
    let finish = () => {};
    alone.mockImplementation((_run, _modes, handlers) => {
      for (const frame of asTasks(frames)) handlers.onFrame(frame);
      return {
        done: new Promise<void>((resolve) => {
          finish = resolve;
        }),
      };
    });
    const early = vi.fn();
    const whole = readGraphRun(one, view, undefined, early);
    await vi.waitFor(() => expect(early).toHaveBeenCalledTimes(1), 2_000);
    expect(returned(early.mock.calls[0]![0])).toEqual(Array(7).fill("reading"));
    finish();
    expect(returned(await whole)).toEqual(Array(7).fill("kept"));
  });
  it("shows what the totals tell when the events cannot be read, or are too many to look for a lost one", async () => {
    const away = counted(frames);
    for (const stream of [away.all, away.alone])
      stream.mockImplementation(() => {
        throw new Error("away");
      });
    expect(returned(await readGraphRun(away.one, view))).toEqual(Array(7).fill("missing"));
    // A pass is lost, and 16 MB of text do not tell which.
    const lost = frames.filter(
      ({ data }) =>
        !data.includes('"id"') || !data.includes(JSON.parse(asTasks(frames)[0]!.data).data.id),
    );
    const long = counted([
      ...Array.from({ length: 17 }, () => ({
        event: "workflow.model.stream",
        data: "x".repeat(1_000_000),
      })),
      ...lost,
    ]);
    expect(returned(await readGraphRun(long.one, view))).toEqual(Array(7).fill("missing"));
    expect(long.all).toHaveBeenCalledTimes(1);
  });
});
