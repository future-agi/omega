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
const view = (steps: unknown[], next: string[], status = "interrupted") =>
  ({
    id: "run_1",
    status,
    steps,
    checkpoints: [{ id: "c1", nextNodeIds: next }],
  }) as unknown as StudioRunView;

describe("the steps a cut-off run was at", () => {
  it("names the step after a kill, which leaves no record of it", () => {
    expect(cutOffSteps(view([step("ana", "succeeded")], ["ben"]), graph)).toEqual([
      { id: "ben", name: "Pay Ben", acts: true, agent: false },
    ]);
  });

  it("names the step after an ordinary stop, which closes it with the run", () => {
    expect(
      cutOffSteps(view([step("ana", "succeeded"), step("ben", "failed", STOPPED)], []), graph).map(
        (item) => item.name,
      ),
    ).toEqual(["Pay Ben"]);
  });

  it("names steps that ran side by side, without the one that had finished", () => {
    const both = view(
      [step("ana", "succeeded"), step("ben", "failed", STOPPED)],
      ["ana", "ben", "cleo"],
    );
    expect(
      cutOffSteps(both, graph)
        .map((item) => item.id)
        .sort(),
    ).toEqual(["ben", "cleo"]);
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

  it("knows of a journal by the entry, and by omega serve where the entry says nothing", () => {
    expect(
      ["explicit", "default", "run-store", "none"].map((toolJournal) =>
        keepsCalls({ toolJournal }, "omega dev"),
      ),
    ).toEqual([true, true, true, false]);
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
