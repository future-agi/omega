// The runs of real LangGraph graphs in Python (e2e/python-graphs/graphs.py, LangGraph 1.3.6), as the server gave them: the
// record of each run, its totals, and the events of its steps. The record holds one step for the whole graph.
import { readFileSync } from "node:fs";
import type { StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { mapMoment } from "../graph/map-moment.js";
import { runLine } from "../story/run-line.js";
import { endSteps, stepCount, stepRows } from "../story/step-rows.js";
import { shownInput } from "../story/shown-input.js";
import { parseRunFrame } from "../stream/frames.js";
import {
  GraphValues,
  graphStepValues,
  graphTotals,
  ranElsewhere,
  withGraphSteps,
  withoutMarks,
} from "./graph-steps.js";
import { applyRunEvent, runFromView, startingRun } from "./run-model.js";
import type { TurnTotals } from "./run-totals.js";

interface Recorded {
  readonly view: StudioRunView;
  readonly totals: TurnTotals;
  readonly frames: ReadonlyArray<{ readonly event: string; readonly data: string }>;
}
type Name = "straight" | "loop" | "fails" | "asks" | "answered" | "stopped" | "sameName";
const RUNS = JSON.parse(
  readFileSync(new URL("./__fixtures__/python-graph-runs.json", import.meta.url), "utf8"),
) as Record<Name, Recorded>;

/** The nodes of the loop as its map has them. */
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

/** The run as the page shows it once its events are read. */
function shown(name: Name): StudioRunView {
  const { view, totals, frames } = RUNS[name],
    values = new GraphValues();
  for (const frame of frames) values.see(frame);
  return values.into(withGraphSteps(view, totals));
}
const statuses = (name: Name) => runFromView(shown(name)).nodes;
const nodeSteps = (view: StudioRunView) =>
  view.steps.filter((step) => !step.nodeId.startsWith("__"));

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
    const classify = view.steps[1]!;
    expect([classify.input, classify.output]).toEqual([
      { claim: "C-307", notes: [] },
      { kind: "water damage", notes: ["classified"] },
    ]);
    expect(shownInput(view)).toEqual({ claim: "C-307" });
  });

  it("are counted as the graph's nodes ran: a loop's step once for each pass", () => {
    const view = shown("loop"),
      { totals } = RUNS.loop;
    expect(nodeSteps(view).map((step) => step.nodeId)).toEqual([
      "draft",
      "check",
      "draft",
      "check",
      "draft",
      "check",
      "finish",
    ]);
    expect(
      nodeSteps(view)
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
    const rows = stepRows({
      view,
      graph: undefined,
      totals: graphTotals(RUNS.loop.view, totals),
      decisions: [],
    });
    expect([stepCount(rows), endSteps(view)]).toEqual([7, 0]);
    expect(rows.every((row) => row.status === "done" && row.durationMs !== undefined)).toBe(true);
  });

  it("say where the run failed, with the node's own error, and what never ran is not there", () => {
    expect(statuses("fails")).toEqual({ __start__: "done", classify: "done", boom: "failed" });
    const boom = shown("fails").steps.at(-1)!;
    expect(boom).toMatchObject({
      nodeId: "boom",
      status: "failed",
      input: { kind: "water damage" },
    });
    expect(boom.error).toMatch(/^The policy service answered 503/u);
    expect(boom.output).toBeUndefined();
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
  });

  it("say which one a stop cut off", () => {
    expect(statuses("stopped")).toEqual({
      __start__: "done",
      classify: "done",
      wait_long: "cancelled",
    });
    expect(statusOfInterrupted()).toBe("interrupted");
  });
  /** The same run, when Studio itself stopped under it. */
  function statusOfInterrupted() {
    const { view, totals } = RUNS.stopped;
    return runFromView(withGraphSteps({ ...view, status: "interrupted" }, totals)).nodes.wait_long;
  }

  it("tell a node called agent from the graph as a whole, at the end and while the run goes on", () => {
    const { view, totals, frames } = RUNS.sameName;
    expect(nodeSteps(shown("sameName")).map((step) => step.nodeId)).toEqual(["agent", "polish"]);
    expect(
      graphTotals(view, totals)!.steps.map((step) => [step.nodeId, step.occurrence, step.status]),
    ).toEqual([
      ["agent", 1, "succeeded"],
      ["polish", 1, "succeeded"],
    ]);
    const live = frames.reduce(
      (model, frame) => applyRunEvent(model, parseRunFrame(frame)),
      startingRun("r"),
    );
    expect(live.executions).toEqual([
      { nodeId: "agent", superstep: 0, status: "done" },
      { nodeId: "polish", superstep: 1, status: "done" },
    ]);
  });

  it("follow a loop pass by pass while it runs", () => {
    const live = RUNS.loop.frames.reduce(
      (model, frame) => applyRunEvent(model, parseRunFrame(frame)),
      startingRun("r"),
    );
    expect(live.executions!.map((item) => [item.nodeId, item.status])).toEqual(
      ["draft", "check", "draft", "check", "draft", "check", "finish"].map((node) => [
        node,
        "done",
      ]),
    );
  });
});

describe("the values of these steps", () => {
  it("are said to be missing where the events do not have them", () => {
    const { view, totals } = RUNS.straight,
      unread = withGraphSteps(view, totals);
    expect(nodeSteps(unread).map(graphStepValues)).toEqual([
      "reading",
      "reading",
      "reading",
      "reading",
    ]);
    expect(nodeSteps(new GraphValues().into(unread)).map(graphStepValues)).toEqual([
      "missing",
      "missing",
      "missing",
      "missing",
    ]);
  });

  it("leave out a part that was too long to be stored whole", () => {
    const values = new GraphValues();
    for (const { event, data } of RUNS.straight.frames)
      values.see({
        event,
        data: data.includes('"name":"classify"')
          ? data.replace('"mode":"debug"', '"mode":"debug","truncated":true')
          : data,
      });
    const steps = nodeSteps(values.into(withGraphSteps(RUNS.straight.view, RUNS.straight.totals)));
    expect(steps.map((step) => [step.nodeId, graphStepValues(step)])).toEqual([
      ["classify", "missing"],
      ["estimate", "kept"],
      ["lookup", "kept"],
      ["finish", "kept"],
    ]);
  });

  it("take the place of LangGraph's mark while the run goes on, each step once", () => {
    const { view, frames } = RUNS.loop;
    const values = new GraphValues();
    for (const frame of frames) values.see(frame);
    const live = frames.reduce(
      (model, frame) => applyRunEvent(model, parseRunFrame(frame)),
      startingRun("r"),
    );
    // As the server gives a run that goes on: a record for each finished step, all in superstep 0.
    const finished = ["draft", "check", "draft", "check"].map((nodeId) => ({
      ...view.steps[0]!,
      nodeId,
      input: null,
      output: { event: "graph_update" },
    }));
    const running = { ...view, status: "running", steps: finished } as unknown as StudioRunView;
    const steps = values.into(withoutMarks(running, live.executions!)).steps;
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
    expect(withoutMarks(running, []).steps).toEqual([]);
  });
});

describe("a run that Studio ran itself", () => {
  const { view, totals } = RUNS.straight;
  const own = {
    ...view,
    checkpoints: view.checkpoints.map((checkpoint) => ({ ...checkpoint, state: {} })),
  } as StudioRunView;
  it("is left as it is", () => {
    expect(ranElsewhere(own)).toBe(false);
    expect(withGraphSteps(own, totals)).toBe(own);
    expect(withoutMarks(own, [])).toBe(own);
    expect(graphTotals(own, totals)).toBe(totals);
    expect(new GraphValues().into(own)).toBe(own);
  });
  it("still says that it called no model, which nobody can say of the other", () => {
    expect(runLine({ status: "succeeded", totals }).parts).toContain("did not call a model");
    expect(runLine({ status: "succeeded", totals, elsewhere: ranElsewhere(view) }).parts).toContain(
      "model calls not counted",
    );
  });
});
