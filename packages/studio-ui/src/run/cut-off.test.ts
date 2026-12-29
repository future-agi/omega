// Which steps a cut-off run was at: after a kill the ones its last checkpoint was about to run, after an ordinary stop the
// ones the server closed with it. What has finished is never among them.
import type { StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { cutOffSteps, keepsCalls, stepNames } from "./cut-off.js";

const graph = {
  nodes: [
    ["ana", "tool", "Pay Ana"],
    ["ben", "tool", "Pay Ben"],
    ["cleo", "agent", "Pay Cleo"],
    ["route", "decision", "Route"],
    ["gate", "wait", "Gate"],
  ].map(([id, kind, label]) => ({ id, kind, label })),
} as unknown as StudioGraphDocument;
const STOPPED =
  "Workflow run was aborted: The worker running this run (pid 4242) stopped with omega dev.";
const step = (nodeId: string, status: string, error?: string) => ({
  nodeId,
  status,
  ...(error === undefined ? {} : { error }),
});
const KEPT = { toolJournalRunId: "workflow_lineage_1" };
const view = (steps: unknown[], next: string[], status = "interrupted", state: object = KEPT) =>
  ({
    id: "run_1",
    status,
    steps,
    checkpoints: [{ id: "c1", nextNodeIds: next, state }],
  }) as unknown as StudioRunView;

describe("the steps a cut-off run was at", () => {
  it("names the step after a kill, which leaves no record of it", () => {
    expect(cutOffSteps(view([step("ana", "succeeded")], ["ben"]), graph)).toEqual([
      { id: "ben", name: "Pay Ben", acts: true, journaled: true },
    ]);
  });

  it("knows a run that began without a journal by its own checkpoint, whatever the entry keeps by now", () => {
    const journaled = (state: object) =>
      cutOffSteps(view([], ["ben"], "interrupted", state), graph)[0]!.journaled;
    expect([journaled(KEPT), journaled({}), journaled({ toolJournalRunId: 1 })]).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("names the step after an ordinary stop, which closes it with the run", () => {
    expect(
      cutOffSteps(view([step("ana", "succeeded"), step("ben", "failed", STOPPED)], []), graph).map(
        (item) => item.name,
      ),
    ).toEqual(["Pay Ben"]);
  });

  it("names what the newest checkpoint was about to run, a step that a loop had done before too", () => {
    const loop = view([step("ben", "succeeded"), step("cleo", "succeeded")], ["ben"]);
    expect(cutOffSteps(loop, graph).map((item) => item.name)).toEqual(["Pay Ben"]);
  });

  it("goes past the checkpoint an ordinary stop closed the run with, which names no next step", () => {
    const closed = {
      ...view([step("ben", "failed", STOPPED)], []),
      checkpoints: [
        { id: "c1", phase: "after_superstep", nextNodeIds: ["ana"], state: KEPT },
        { id: "c2", phase: "after_superstep", nextNodeIds: ["ben"], state: KEPT },
        { id: "c3", phase: "failed", nextNodeIds: [], state: KEPT },
      ],
    } as unknown as StudioRunView;
    expect(cutOffSteps(closed, graph).map((item) => item.id)).toEqual(["ben"]);
    // Continue then runs the step under a new number: a journal does not know the call that was cut off.
    expect(cutOffSteps(closed, graph)[0]!.journaled).toBe(false);
    const done = {
      ...closed,
      checkpoints: [closed.checkpoints[1]!, { id: "c3", phase: "finished", nextNodeIds: [] }],
    } as unknown as StudioRunView;
    expect(cutOffSteps(done, graph)).toEqual([]);
  });

  it("leaves out Studio's own record of a whole graph, and asks without a name when there is nothing else", () => {
    expect(
      cutOffSteps(view([step("agent", "waiting")], ["agent", "ben"]), graph).map(
        (item) => item.name,
      ),
    ).toEqual(["Pay Ben"]);
    const alone = cutOffSteps(view([], ["agent"]), graph);
    expect(alone).toEqual([{ id: "", name: "", acts: true, journaled: false }]);
    expect(stepNames(alone)).toBe("");
  });

  it("tells a step that stays inside the run from one that can act outside, and takes an unknown one for the latter", () => {
    const acts = (id: string) => cutOffSteps(view([], [id]), graph)[0]?.acts;
    expect([acts("route"), acts("gate"), acts("cleo"), acts("ben")]).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(cutOffSteps(view([], ["route"]), undefined)[0]?.acts).toBe(true);
  });

  it("names none for a run that was not cut off", () => {
    expect(cutOffSteps(view([], ["ben"], "paused"), graph)).toEqual([]);
    expect(
      cutOffSteps(view([step("ben", "failed", "The bank said no.")], [], "failed"), graph),
    ).toEqual([]);
    expect(cutOffSteps(undefined, graph)).toEqual([]);
  });

  it("knows of a journal only under omega serve: that of omega dev can be another one at the next start", () => {
    expect(
      ["explicit", "default", "run-store", "none"].map((toolJournal) =>
        keepsCalls({ toolJournal }, "omega dev"),
      ),
    ).toEqual([false, false, false, false]);
    expect(keepsCalls({ toolJournal: "default" }, "omega serve")).toBe(true);
    expect([
      keepsCalls({}, "omega dev"),
      keepsCalls(undefined, undefined),
      keepsCalls({}, "omega serve"),
      keepsCalls({ toolJournal: "none" }, "omega serve"),
    ]).toEqual([false, false, true, false]);
  });

  it("joins names as they are read", () => {
    const names = (...list: string[]) => stepNames(list.map((name) => ({ name })));
    expect([
      names(),
      names("A"),
      names("A", "B"),
      names("A", "B", "C"),
      names("A", "B", "C", "D"),
    ]).toEqual(["", "A", "A and B", "A, B and C", "A, B and 2 more"]);
  });
});
