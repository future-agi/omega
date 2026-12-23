import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { modelProviderHttpError } from "./model-provider-http-error.js";
import { createCapabilityScorerProvider } from "./society-default-bidder.js";
import type {
  SocietyIntegrationInput,
  SocietyRuntimeOptions,
  SocietyWorkerExecutorContext,
} from "./society-runtime.js";
import { runSocietyTree, type Charter, type SocietyTreeResult } from "./society-tree.js";
import type { ModelProvider } from "./types.js";

/** A run that ends with parts open is gone on with: the finished parts are kept, and only the others are given out. */

const candidates = [
  { id: "a", name: "A", capabilities: "research explore" },
  { id: "b", name: "B", capabilities: "implement" },
  { id: "c", name: "C", capabilities: "package review" },
];
const part = (id: string, dependsOn: readonly string[] = []) => ({
  id,
  objective: dependsOn.length > 0 ? `join the answers (${id})` : `explain topic ${id}`,
  role: dependsOn.length > 0 ? "package" : "explore",
  dependsOn,
  successCriterion: `covers ${id}`,
});
const ids = Array.from({ length: 10 }, (_, index) => `t${index + 1}`);
const flat = ids.map((id) => part(id));
const joined = [...flat, part("end", ids)];
const answer = (id: string): string => `The answer to ${id}.`;

interface Ran {
  readonly result: SocietyTreeResult;
  /** Every part a member worked on, in order. */
  readonly runs: readonly string[];
  /** Every planning request. */
  readonly plans: readonly string[];
  /** The answers the joining part was given each time it ran. */
  readonly joins: readonly (readonly string[])[];
}

interface RunSettings {
  readonly again?: readonly ReturnType<typeof part>[];
  readonly depth?: number;
  readonly options?: Partial<SocietyRuntimeOptions>;
}

/** One tree run. `member` gives a part's answer; it gets how often the part ran before. */
async function run(
  plan: readonly ReturnType<typeof part>[],
  member: (id: string, before: number, directory?: string) => string,
  { again = [], depth = 2, options = {} }: RunSettings = {},
): Promise<Ran> {
  const runs: string[] = [];
  const plans: string[] = [];
  const joins: (readonly string[])[] = [];
  const decompositionProvider: ModelProvider = {
    id: "planner",
    supports: ["text"],
    generate: async (request) => {
      const text = request.messages.map((message) => String(message.content)).join("\n");
      if (!text.includes("planner for a society")) return { content: "analyst, writer, checker" };
      plans.push(text);
      const subtasks = plans.length === 1 ? plan : again;
      return { content: JSON.stringify({ mode: "society", rationale: "parts", subtasks }) };
    },
  };
  const workerExecutor = async (input: {
    subtaskId: string;
    context: SocietyWorkerExecutorContext;
  }): Promise<string> => {
    const before = runs.filter((id) => id === input.subtaskId).length;
    runs.push(input.subtaskId);
    if (input.context.dependencyHandoffs.length > 0)
      joins.push(input.context.dependencyHandoffs.map((handoff) => handoff.artifact ?? ""));
    return member(input.subtaskId, before, input.context.workDirectory);
  };
  const charter: Charter = {
    goal: "Compare the topics",
    successCriteria: ["done"],
    budget: { steps: 100, depthRemaining: depth },
    authorityScope: ["inspect"],
  };
  const result = await runSocietyTree(
    charter,
    candidates,
    {},
    {
      runtimeOptions: {
        decompositionProvider,
        workerExecutor,
        emergenceProvider: createCapabilityScorerProvider(),
        ...options,
      },
    },
  );
  return { result, runs, plans, joins };
}

const failing =
  (bad: readonly string[], times: number) =>
  (id: string, before: number): string => {
    if (bad.includes(id) && before < times) throw new Error("fetch failed");
    return answer(id);
  };
const timesIn = (text: string, piece: string): number => text.split(piece).length - 1;

describe("a society run that ends with parts open", () => {
  it("runs only the failed parts again, without a second plan, and keeps each answer once", async () => {
    const { result, runs, plans } = await run(flat, failing(["t2", "t7"], 1));
    expect(plans).toHaveLength(1);
    expect(runs).toHaveLength(12);
    expect(runs.slice(10).sort()).toEqual(["t2", "t7"]);
    expect(result.rootResult.succeeded).toBe(true);
    for (const id of ids) expect(timesIn(result.rootResult.mergedArtifact, answer(id))).toBe(1);
    const [helper] = [...result.rootResult.subResults.values()];
    expect(helper!.runResult.continues).toEqual({
      societyId: result.rootResult.runResult.societyId,
      subtaskIds: ids.filter((id) => id !== "t2" && id !== "t7"),
    });
    expect(
      result.events.find((event) => event.metadata?.trigger === "grow-on-struggle")?.metadata,
    ).toMatchObject({
      partsOpen: 2,
      partsKept: 8,
    });
  });

  it("gives the part that joins them the answers of both runs", async () => {
    const { result, runs, plans, joins } = await run(joined, failing(["t2", "t7"], 1));
    expect(plans).toHaveLength(1);
    expect(runs).toHaveLength(13);
    expect(joins).toEqual([ids.map(answer)]);
    expect(result.rootResult.succeeded).toBe(true);
    expect(timesIn(result.rootResult.mergedArtifact, answer("t1"))).toBe(1);
  });

  it("names what is still open when a part fails again, and carries the answers of every run on", async () => {
    const { result, runs, plans } = await run(joined, failing(["t2"], 9), { again: [part("t2")] });
    expect(plans).toHaveLength(1);
    expect(runs).toHaveLength(11); // the plan's ten, then t2 again; the joining part waits for it
    expect(result.rootResult.succeeded).toBe(false);
    const [helper] = [...result.rootResult.subResults.values()];
    expect(helper!.runResult.unfinishedSubtasks?.map(({ subtaskId }) => subtaskId).sort()).toEqual([
      "end",
      "t2",
    ]);
    expect(timesIn(result.rootResult.mergedArtifact, answer("t1"))).toBe(1);
  });

  it("plans a part again that failed as written twice, that part alone, and joins it with the rest", async () => {
    const { result, runs, plans, joins } = await run(
      joined,
      (id, before) => {
        if ((id === "t2" && before < 9) || (id === "t7" && before === 0))
          throw new Error("fetch failed");
        return answer(id);
      },
      { again: [part("first half"), part("second half")], depth: 4 },
    );
    expect(plans).toHaveLength(2);
    expect(plans[1]).toContain("explain topic t2");
    for (const id of ids.filter((id) => id !== "t2"))
      expect(plans[1]).not.toMatch(new RegExp(`topic ${id}\\b`));
    expect(runs.slice(10)).toEqual(
      expect.arrayContaining(["t2", "t7", "again-first half", "again-second half", "end"]),
    );
    expect(runs).toHaveLength(15);
    expect(joins).toHaveLength(1);
    expect([...joins[0]!].sort()).toEqual(
      [...ids.filter((id) => id !== "t2"), "again-first half", "again-second half"]
        .map(answer)
        .sort(),
    );
    expect(result.rootResult.succeeded).toBe(true);
  });

  const refusal = (status: number) =>
    modelProviderHttpError("gateway", new Response('{"error":"not this one"}', { status }));
  it.each([
    ["gave no answer", undefined],
    ["the model refused with a 400", refusal(400)],
    ["the model refused with a 413", refusal(413)],
    ["the model refused with a 422", refusal(422)],
    ["is too long for the model", new Error("prompt is too long: 215402 tokens > 200000 maximum")],
  ])("plans a part again at once that %s", async (_name, failure) => {
    const error = await failure;
    const member = (id: string): string => {
      if (id !== "t3") return answer(id);
      if (error !== undefined) throw error;
      return "";
    };
    const { result, runs, plans } = await run(flat, member, {
      again: [part("smaller"), part("other")],
    });
    expect(plans).toHaveLength(2);
    if (error !== undefined)
      expect(plans[1]).toContain(`(what went wrong: worker executor failed: ${error.message})`);
    expect(runs.slice(10).sort()).toEqual(["again-other", "again-smaller"]);
    expect(result.rootResult.succeeded).toBe(true);
    expect(result.rootResult.mergedArtifact).toContain(answer("again-smaller"));
  });

  it.each([403, 500])("runs a part again as written after a %i from the model", async (status) => {
    const error = await refusal(status);
    const { result, runs, plans } = await run(flat, (id, before) => {
      if (id === "t3" && before === 0) throw error;
      return answer(id);
    });
    expect(plans).toHaveLength(1);
    expect(runs.slice(10)).toEqual(["t3"]);
    expect(result.rootResult.succeeded).toBe(true);
  });

  it.each([
    [
      "the integrating step failed",
      () => {
        let calls = 0;
        return {
          integrate: () => {
            if ((calls += 1) === 1) throw new Error("no answer");
            return "FINAL";
          },
        };
      },
    ],
    [
      "the completion check said no and named no part",
      () => {
        let calls = 0;
        return { completionCheck: () => ({ passed: (calls += 1) > 1, reason: "too short" }) };
      },
    ],
  ])("plans anew when all parts are done and %s", async (_name, options) => {
    const { result, plans } = await run(flat, answer, { again: flat, options: options() });
    expect(plans).toHaveLength(2);
    expect(result.rootResult.succeeded).toBe(true);
  });

  it("plans only the part again that the completion check named", async () => {
    const { result, runs, plans } = await run(flat, answer, {
      again: [part("better")],
      options: {
        completionCheck: ({ answer: whole }) =>
          whole.includes(answer("again-better"))
            ? { passed: true }
            : { passed: false, reason: "t3 has no source", failedSubtaskIds: ["t3"] },
      },
    });
    expect(plans[1]).toContain("explain topic t3 (what went wrong: t3 has no source)");
    expect(runs.slice(10)).toEqual(["t3", "again-better"]); // the check's own fix round, then the new part
    expect(result.rootResult.succeeded).toBe(true);
    expect(result.rootResult.mergedArtifact).toContain(answer("t1"));
  });

  it("does not keep a part as finished whose change was not merged", async () => {
    const workDirectory = await mkdtemp(path.join(tmpdir(), "omega-continuation-"));
    try {
      const { result, runs, plans } = await run(
        flat,
        (id, before, directory) => {
          if (id === "t2" && before === 0) throw new Error("fetch failed");
          if (id === "t3" || id === "t4") writeFileSync(path.join(directory!, "same.txt"), id);
          return answer(id);
        },
        {
          again: [part("both")],
          options: { workDirectory, memberWorkDirectories: true, maxConcurrentSubtasks: 10 },
        },
      );
      expect(plans[1]).toContain("its change to same.txt was not merged");
      expect(runs.slice(10).sort()).toEqual(["again-both", "t2"]);
      expect(result.rootResult.succeeded).toBe(true);
    } finally {
      await rm(workDirectory, { recursive: true, force: true });
    }
  });

  it("gives the integrating step every part with its answer, and the goal that was asked", async () => {
    const read: SocietyIntegrationInput[] = [];
    const { result, runs } = await run(flat, failing(["t2"], 1), {
      options: {
        integrate: (input) => {
          read.push(input);
          return `FINAL of ${input.parts.map(({ artifact }) => artifact).join(" ")}`;
        },
      },
    });
    expect(runs).toHaveLength(11);
    expect(read).toHaveLength(2);
    expect(read[1]!.goal).toBe("Compare the topics");
    expect(read[1]!.parts.map(({ subtaskId }) => subtaskId).sort()).toEqual([...ids].sort());
    const [helper] = [...result.rootResult.subResults.values()];
    for (const id of ids) expect(helper!.runResult.finalAnswer).toContain(answer(id));
  });

  it("runs a part of a fixed plan again only as it is written", async () => {
    const { runs, plans } = await run(flat, (id) => (id === "t3" ? "" : answer(id)), {
      options: { decompositionAuthority: "fixed" },
    });
    expect(plans).toHaveLength(1);
    expect(runs.slice(10)).toEqual(["t3"]);
  });

  it("does not run finished parts again when the planner answers with the whole plan", async () => {
    const whole = [...flat.filter(({ id }) => id !== "t3"), part("new", ["t1"]), part("end", ids)];
    const { result, runs, joins } = await run(joined, (id) => (id === "t3" ? "" : answer(id)), {
      again: whole.map((one) => ({
        ...one,
        dependsOn: one.dependsOn.map((id) => (id === "t3" ? "new" : id)),
      })),
    });
    expect(runs.slice(11)).toEqual(["again-new", "end"]);
    expect([...joins.at(-1)!].sort()).toEqual(
      [...ids.filter((id) => id !== "t3"), "again-new"].map(answer).sort(),
    );
    expect(result.rootResult.succeeded).toBe(true);
  });

  it.each([2, 4])(
    "keeps an answer that is open again when no later one is finished, depth %i",
    async (depth) => {
      const plan = [part("t1"), part("t2"), part("end", ["t1"])];
      const { result, runs } = await run(
        plan,
        (id) => {
          if (id === "t1") return "";
          if (id.startsWith("again-")) throw new Error("fetch failed");
          return answer(id);
        },
        { again: [part("other")], depth },
      );
      expect(runs.filter((id) => id === "end")).toHaveLength(1);
      expect(result.rootResult.succeeded).toBe(false);
      const text = result.rootResult.mergedArtifact;
      expect([timesIn(text, answer("t2")), timesIn(text, answer("end"))]).toEqual([1, 1]);
      expect(text).toContain("(An earlier answer to end, kept because no later one was finished: ");
    },
  );

  it("keeps the answer the completion check named when the new part fails, and drops it when that is done", async () => {
    for (const works of [false, true]) {
      const { result } = await run(
        flat,
        (id) => {
          if (id === "again-better" && !works) throw new Error("fetch failed");
          return answer(id);
        },
        {
          again: [part("better")],
          options: {
            completionCheck: ({ answer: whole }) =>
              whole.includes(answer("again-better"))
                ? { passed: true }
                : { passed: false, reason: "no source", failedSubtaskIds: ["t3"] },
          },
        },
      );
      expect(timesIn(result.rootResult.mergedArtifact, answer("t3"))).toBe(works ? 0 : 1);
      expect(timesIn(result.rootResult.mergedArtifact, answer("t1"))).toBe(1);
    }
  });

  it("plans a part again with the two it stands between", async () => {
    const chain = [part("t1"), part("low"), part("middle", ["low"]), part("high", ["middle"])];
    const { result, runs, plans } = await run(chain, answer, {
      again: [part("better")],
      options: {
        completionCheck: ({ answer: whole }) =>
          whole.includes(answer("again-better"))
            ? { passed: true }
            : { passed: false, reason: "no source", failedSubtaskIds: ["low", "high"] },
      },
    });
    expect(plans[1]).toContain("(what went wrong: it builds on a part that is planned again)");
    expect(runs.at(-1)).toBe("again-better");
    expect(result.rootResult.succeeded).toBe(true);
    expect(timesIn(result.rootResult.mergedArtifact, answer("t1"))).toBe(1);
    expect(result.rootResult.mergedArtifact).not.toContain(answer("middle"));
  });

  it("runs a joining part again that was given an answer which was not accepted", async () => {
    const { result, runs, joins } = await run(
      joined,
      (id, before) => (id === "t3" && before === 0 ? "" : answer(id)),
      {
        again: [part("x"), part("y")],
      },
    );
    expect(runs.filter((id) => id === "end")).toHaveLength(2);
    expect(joins.at(-1)).toContain(answer("again-x"));
    expect(timesIn(result.rootResult.mergedArtifact, answer("end"))).toBe(1);
  });
});
