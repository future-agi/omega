// "Use five agents": five parts of one kind, each with a helper of its own, at the same time.
import { describe, expect, it } from "vitest";
import {
  createDelegateSocietyTool,
  type DelegateSocietyFanOutChildInput,
  type DelegateSocietyOptions,
} from "./delegate-society-tool.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const LAPTOPS = [
  "MacBook Air M4",
  "Dell XPS 13",
  "ThinkPad X1 Carbon",
  "HP Spectre x360",
  "ASUS Zenbook 14",
];
const part = (
  name: string,
  more: Partial<DelegateSocietyFanOutChildInput> = {},
): DelegateSocietyFanOutChildInput => ({
  id: name.toLowerCase().replaceAll(" ", "-"),
  goal: `Research the ${name}: price, weight and battery.`,
  role: "explore",
  independent: true,
  scope: [name],
  successCriterion: `exactly "${name}"`,
  ...more,
});

/** Runs the parts; each takes three turns of the clock. Says who did which part, in which order they began, and how many worked at once. */
async function run(
  children: DelegateSocietyFanOutChildInput[],
  more: Partial<DelegateSocietyOptions> = {},
) {
  const owners = new Map<string, string>();
  const began: string[] = [];
  let now = 0;
  let most = 0;
  const tool = createDelegateSocietyTool({
    workerProvider: {
      id: "w",
      supports: ["text"],
      billing: "free",
      generate: async () => ({ content: "x" }),
    },
    maxConcurrentSubtasks: 32,
    workerExecutor: async (input) => {
      owners.set(input.subtaskId, input.assignee);
      began.push(input.subtaskId);
      now += 1;
      most = Math.max(most, now);
      for (let turn = 0; turn < 3; turn += 1) await new Promise((done) => setTimeout(done, 5));
      now -= 1;
      return `Found: ${input.context.subtask.successCriterion}`;
    },
    ...more,
  });
  const output = (await tool.execute!(
    { task: "Compare the laptops", children } as unknown as JsonObject,
    {} as ToolExecutionContext,
  )) as JsonObject;
  return { owners, began, most, output, admission: output["admission"] as JsonObject };
}

describe("parts that the model names", () => {
  it("gives each of five parts of one kind a helper of its own, all at the same time", async () => {
    const { owners, most, output, admission } = await run(LAPTOPS.map((name) => part(name)));
    expect(new Set(owners.values()).size).toBe(5);
    expect(owners.get("macbook-air-m4")).toBe("candidate-0-explore");
    expect(owners.get("asus-zenbook-14")).toBe("candidate-4-explore-5");
    expect(most).toBe(5);
    expect(admission).toMatchObject({ parallel: true, concurrency: 5, executedChildCount: 5 });
    expect(output["executionSucceeded"]).toBe(true);
  });

  it("works at as many as the width allows, still with a helper for each", async () => {
    const { owners, most } = await run(
      LAPTOPS.map((name) => part(name)),
      { maxConcurrentSubtasks: 2 },
    );
    expect(new Set(owners.values()).size).toBe(5);
    expect(most).toBe(2);
  });

  it("runs more parts than the usual limit of 20 runs when the host allows as many", async () => {
    const names = Array.from({ length: 30 }, (_, at) => `Model number ${at}`);
    const { owners, most, admission } = await run(
      names.map((name) => part(name)),
      { admissionMaxChildren: 100 },
    );
    expect(new Set(owners.values()).size).toBe(30);
    expect(most).toBe(30);
    expect(admission).toMatchObject({ admittedChildCount: 30, executedChildCount: 30 });
  });

  it("comes to the end of a chain longer than the usual limit of 20 rounds", async () => {
    const names = Array.from({ length: 30 }, (_, at) => `Model number ${at}`);
    const id = (name: string): string => part(name).id;
    const { admission, most } = await run(
      names.map((name, at) =>
        part(name, at === 0 ? {} : { independent: false, dependsOn: [id(names[at - 1]!)] }),
      ),
      {
        admissionMaxChildren: 100,
        [Symbol.for("omega.delegate-society.members-only-read")]: true,
      } as object,
    );
    expect(admission).toMatchObject({ executedChildCount: 30 });
    expect(most).toBe(1);
  });

  it("does more parts than the usual limit of 1,000 messages", async () => {
    const names = Array.from({ length: 1_020 }, (_, at) => `Model number ${at}`);
    const { admission } = await run(
      names.map((name) => part(name)),
      { admissionMaxChildren: 10_000 },
    );
    expect(admission).toMatchObject({ executedChildCount: 1_020 });
  }, 60_000);

  it("keeps the order of parts that need each other", async () => {
    const [one, two, last] = [
      part("Dell XPS 13"),
      part("HP Spectre x360"),
      part("MacBook Air M4", {
        goal: "Compare what the others found and name the best one.",
        role: "review",
        independent: false,
        dependsOn: ["dell-xps-13", "hp-spectre-x360"],
      }),
    ];
    const { began, owners, most } = await run([last, one, two], {
      [Symbol.for("omega.delegate-society.members-only-read")]: true,
    } as object);
    expect(began.at(-1)).toBe("macbook-air-m4");
    expect(new Set(owners.values()).size).toBe(3);
    // The two that need nobody do not wait for each other.
    expect(most).toBe(2);
  });

  it("runs every kind of part at the same time when no helper holds a tool that changes something, and tells it the same words", async () => {
    const parts = [
      part("left", { role: "implement", goal: "Write a text about left" }),
      part("right", { goal: "Write a text about right" }),
    ];
    const told = async (more: Partial<DelegateSocietyOptions>) => {
      const objectives: string[] = [];
      const ran = await run(parts, {
        ...more,
        beforeMemberTask: ({ objective }) => void objectives.push(objective),
      });
      return { ...ran, objectives: objectives.sort() };
    };
    const turns = await told({});
    const together = await told({
      [Symbol.for("omega.delegate-society.members-only-read")]: true,
    } as object);
    expect(turns.most).toBe(1);
    expect(together.most).toBe(2);
    expect(together.objectives).toHaveLength(2);
    expect(together.objectives).toEqual(turns.objectives);
    expect(together.admission).toMatchObject({
      parallel: true,
      memberWorkspaceIsolation: "shared-workspace",
    });
  });

  it("lets parts that change something take turns, as before, each with a helper of its own", async () => {
    const { most, owners, admission } = await run(
      ["left", "right"].map((name) =>
        part(name, { role: "implement", goal: `Write the file ${name}.ts`, scope: [name] }),
      ),
    );
    expect(most).toBe(1);
    expect([...owners.values()]).toEqual(["candidate-0-implement", "candidate-1-implement-2"]);
    expect(admission).toMatchObject({ parallel: false, serializedForSharedWorkspace: true });
  });
});
