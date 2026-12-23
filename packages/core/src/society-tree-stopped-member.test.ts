import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  createSocietyTreeControl,
  runSocietyTree,
  type Charter,
  type SocietyTreeControl,
} from "./society-tree.js";
import type { SocietyRuntimeOptions } from "./society-runtime.js";

const candidates = [
  { id: "researcher", name: "Researcher", capabilities: "research inspect" },
  { id: "implementer", name: "Implementer", capabilities: "implement" },
  { id: "critic", name: "Critic", capabilities: "review" },
];

/** Room for a helper: with `depthRemaining: 0` no team could grow and nothing here would be tested. */
const charter: Charter = {
  goal: "Write the three files",
  successCriteria: ["Every file is written"],
  budget: { steps: 8, depthRemaining: 3 },
  authorityScope: ["inspect", "implement", "review"],
};

const part = (id: string, role: string, dependsOn: string[] = []) => ({
  id,
  objective: `Write ${id}.txt`,
  role,
  dependsOn,
  successCriterion: `${id}.txt is written`,
});

type Execute = NonNullable<SocietyRuntimeOptions["workerExecutor"]>;

/** One run whose first plan is `plan`; a call for the part named in `stop` waits until the person's stop aborts it. */
async function runStopped(input: {
  readonly plan: ReturnType<typeof part>[];
  readonly stop?: string;
  readonly fails?: string;
  readonly teams?: readonly Charter[];
  readonly width?: number;
}) {
  const control: SocietyTreeControl = createSocietyTreeControl();
  const calls: { readonly part: string; readonly society: string }[] = [];
  let stopped = false;
  let failed = false;
  const workerExecutor: Execute = async ({ subtaskId, societyId, signal }) => {
    calls.push({ part: subtaskId, society: societyId });
    if (subtaskId === input.stop && !stopped && (input.fails !== input.stop || failed)) {
      stopped = true;
      const task = tasks.get(subtaskId);
      setTimeout(() => control.stop(task!, "stopped from the board"), 0);
      await new Promise<void>((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
      });
    }
    if (subtaskId === input.fails && !failed) {
      failed = true;
      throw new Error("the disk is full");
    }
    // Long enough for the stop to come while other parts have not started.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return `${subtaskId} complete`;
  };
  const tasks = new Map<string, string>();
  const result = await runSocietyTree(
    charter,
    candidates,
    { societyId: "stop-run" },
    {
      runId: "stop-run",
      control,
      maxWallClockMs: 30_000,
      ...(input.teams !== undefined ? { initialSubSocietyCharters: input.teams } : {}),
      beforeMemberTask: (task) => {
        if (!tasks.has(task.subtaskId) || failed) tasks.set(task.subtaskId, task.taskId);
      },
      runtimeOptions: {
        roleSource: "fixed",
        decompositionProvider: createMockDecompositionProvider(input.plan),
        workerExecutor,
        ...(input.width !== undefined ? { maxConcurrentSubtasks: input.width } : {}),
      },
    },
  );
  const helpers = result.events.filter(
    (event) =>
      event.kind === "agent.society.expanded" && event.metadata?.["trigger"] === "grow-on-struggle",
  );
  return { result, calls, helpers };
}

describe("a member the person stopped", () => {
  it("leaves its part undone: no helper team and no other member does it, and the rest of the team goes on", async () => {
    const { result, calls, helpers } = await runStopped({
      plan: [part("one", "researcher"), part("two", "implementer"), part("three", "critic")],
      stop: "two",
    });

    expect(helpers).toEqual([]);
    expect(calls.map((call) => call.part).sort()).toEqual(["one", "three", "two"]);
    const lanes = result.rootResult.runResult.subtaskExecution ?? [];
    expect(Object.fromEntries(lanes.map((lane) => [lane.subtaskId, lane.state]))).toMatchObject({
      one: "done",
      three: "done",
    });
    expect(lanes.find((lane) => lane.subtaskId === "two")?.state).not.toBe("done");
    expect(result.rootResult.succeeded).toBe(false);
    expect(result.rootResult.terminationReason).toMatch(/^stopped by user: .*"Write two\.txt"/u);
  });

  // More parts than members: "two" has the same member as a part it has not started. The board named "two" only.
  it.each([1, 4])(
    "leaves the parts it had not started to the rest of the team, at width %i",
    async (width) => {
      const names = ["one", "two", "three", "four", "five", "six"];
      const { result, calls, helpers } = await runStopped({
        plan: names.map((name) => part(name, "implementer")),
        stop: "two",
        width,
      });

      expect(helpers).toEqual([]);
      expect(calls.map((call) => call.part).sort()).toEqual([...names].sort());
      const undone = (result.rootResult.runResult.subtaskExecution ?? []).filter(
        (lane) => lane.state !== "done",
      );
      expect(undone.map((lane) => lane.subtaskId)).toEqual(["two"]);
      expect(result.rootResult.terminationReason).toMatch(/^stopped by user: 1 part not done/u);
    },
  );

  it("does not take the blame for a part it failed before the stop: that one still gets its helper", async () => {
    const { helpers } = await runStopped({
      plan: [part("one", "implementer"), part("two", "implementer")],
      fails: "one",
      stop: "two",
    });

    expect(helpers).toHaveLength(1);
    const [work, forbidden] = String(helpers[0]?.metadata?.["goal"]).split("The user stopped");
    expect(work).toContain("Write one.txt");
    expect(forbidden).not.toContain("Write one.txt");
  });

  it("still gets a helper for a part that failed by itself", async () => {
    const { helpers, result } = await runStopped({
      plan: [part("one", "researcher"), part("two", "implementer")],
      fails: "two",
    });

    expect(helpers).toHaveLength(1);
    expect(result.rootResult.terminationReason).not.toContain("stopped by");
  });

  it("is kept out of the helper that a failed sibling gets", async () => {
    const { helpers, calls } = await runStopped({
      plan: [part("one", "researcher"), part("two", "implementer"), part("three", "critic")],
      stop: "two",
      fails: "three",
    });

    expect(helpers).toHaveLength(1);
    expect(helpers[0]?.metadata).toMatchObject({ partsOpen: 1, partsKept: 1 });
    // The helper goes on with the kept plan: the failed part runs again, the stopped one does not.
    expect(calls.map((call) => call.part).sort()).toEqual(["one", "three", "three", "two"]);
  });

  it("holds back the part that needs it too, for a helper would have to do both", async () => {
    const { calls, helpers, result } = await runStopped({
      plan: [part("one", "researcher"), part("two", "implementer", ["one"])],
      stop: "one",
    });

    expect(helpers).toEqual([]);
    expect(calls).toEqual([{ part: "one", society: "stop-run" }]);
    expect(result.rootResult.terminationReason).toContain('"Write two.txt" (needs a stopped part)');
  });

  it("in the helper team of a failed part gets no further helper, and nothing else counts as missing", async () => {
    const { helpers, result } = await runStopped({
      plan: [part("one", "researcher"), part("two", "implementer")],
      fails: "two",
      stop: "two",
    });

    expect(helpers).toHaveLength(1);
    expect(result.rootResult.succeeded).toBe(false);
    expect(result.rootResult.terminationReason).toMatch(/^stopped by user: /u);
  });

  it("in a child team starts no helper under the parent", async () => {
    const { result, calls, helpers } = await runStopped({
      plan: [part("one", "researcher"), part("two", "implementer")],
      stop: "two",
      teams: [
        {
          ...charter,
          goal: "Write the files of the first team",
          budget: { steps: 8, depthRemaining: 2 },
        },
      ],
    });

    expect(helpers).toEqual([]);
    expect(new Set(calls.map((call) => call.society)).size).toBe(2);
    expect(result.rootResult.terminationReason).toMatch(/^stopped by user: /u);
  });
});
