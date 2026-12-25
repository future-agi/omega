import { describe, expect, it } from "vitest";

import { createModelRateLimiter, withModelRateLimit } from "./model-rate-limiter.js";
import { InMemoryNamedTeamStore } from "./named-team-store.js";
import { namedTeamTools } from "./named-team-tools.js";
import {
  resumeNamedTeam,
  runNamedTeam,
  type NamedTeamMemberInput,
  type NamedTeamRunOptions,
  type NamedTeamRunResult,
} from "./named-team.js";
import type { SocietyCandidate } from "./society-emergence.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger } from "./spend-budget.js";
import type {
  JsonObject,
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
  ToolExecutionContext,
} from "./types.js";

interface Part {
  readonly id: string;
  readonly objective: string;
  readonly owner?: string;
  readonly dependsOn: readonly string[];
  readonly successCriterion: string;
  readonly role: string;
}

/** One part for each text, in order; `more` adds or replaces fields of part n (from 0). */
function parts(
  objectives: readonly string[],
  more: (n: number) => Partial<Part> = () => ({}),
): Part[] {
  return objectives.map((objective, n) => ({
    id: `subtask-${n + 1}`,
    objective,
    role: "explore",
    dependsOn: [],
    successCriterion: "the number is given",
    ...more(n),
  }));
}

/** Docks A, B, ... Z, AA, AB, ... */
const docks = (count: number): string[] =>
  Array.from({ length: count }, (_, n) => (n < 26 ? "" : "A") + String.fromCharCode(65 + (n % 26)));
const crew = (names: readonly string[]): SocietyCandidate[] =>
  names.map((name, n) => ({ id: `member-${n + 1}`, name, capabilities: `keeps ${name}` }));
const FIVE = crew(["Ada", "Ben", "Cy", "Dot", "Eve"]);

interface Seen {
  /** What the planner was sent, one entry per model call. */
  readonly planner: string[];
  /** Subtask ids in the order they started and ended: "+subtask-1", "-subtask-1". */
  readonly steps: string[];
  readonly calls: {
    readonly memberId: string;
    readonly subtaskId: string;
    readonly objective: string;
  }[];
  peak: number;
}

type Say = (memberId: string, input: NamedTeamMemberInput) => Promise<string>;

/** A team whose planner answers with `plan` and whose members answer from `say`, after a short wait. */
function teamRun(members: readonly SocietyCandidate[], plan: readonly Part[], say?: Say) {
  const seen: Seen = { planner: [], steps: [], calls: [], peak: 0 };
  let active = 0;
  const provider: ModelProvider = {
    id: "scripted-planner",
    supports: ["text"],
    generate: async (request) => {
      seen.planner.push(request.messages.map((message) => String(message.content)).join("\n"));
      return {
        content: JSON.stringify({ mode: "society", rationale: "scripted", subtasks: plan }),
      };
    },
  };
  const options: NamedTeamRunOptions = {
    loadTeam: async (id) => ({ id, name: "Crew", members }),
    planner: { decompositionProvider: provider },
    executeMember: async (memberId, input) => {
      if (input.kind === "integration")
        return (await say?.(memberId, input)) ?? "the joined answer";
      seen.calls.push({ memberId, subtaskId: input.subtaskId, objective: input.objective });
      seen.steps.push(`+${input.subtaskId}`);
      active += 1;
      seen.peak = Math.max(seen.peak, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return (await say?.(memberId, input)) ?? `answer of ${input.subtaskId}`;
      } finally {
        active -= 1;
        seen.steps.push(`-${input.subtaskId}`);
      }
    },
  };
  return { options, seen };
}

const run = (options: NamedTeamRunOptions): Promise<NamedTeamRunResult> =>
  runNamedTeam("crew", "Count the crates of every dock and give the total", options);
const leftOutEvents = (result: NamedTeamRunResult): unknown[] =>
  result.trace.events
    .filter((event) => event.metadata?.["type"] === "society-part-left-out")
    .map((event) => [event.metadata?.["subtaskId"], event.metadata?.["reason"]]);

describe("a named team runs every part the lead planned", () => {
  it.each([5, 12, 40])(
    "count A, count B, ...: all %i parts run, each by its own member",
    async (count) => {
      const names = docks(count);
      const plan = parts(
        names.map(
          (dock) =>
            `Count all the open crates that dock ${dock} lists in the attached table and give only that number`,
        ),
        (n) => ({ owner: `member-${n + 1}` }),
      );
      const { options, seen } = teamRun(crew(names.map((dock) => `Dock ${dock}`)), plan);
      const result = await run(options);
      expect(result.status).toBe("completed");
      expect(result).not.toHaveProperty("leftOutParts");
      expect(seen.calls.map(({ memberId, objective }) => [memberId, objective])).toEqual(
        plan.map((part) => [part.owner, part.objective]),
      );
      // One planning call and the joining, whatever the size.
      expect(seen.planner).toHaveLength(1);
      expect(Object.values(result.memberResults)).toHaveLength(count + 1);
    },
  );

  it("runs 40 parts with a team of five, and stops at a limit the host sets", async () => {
    const plan = parts(docks(40).map((dock) => `Count the crates of dock ${dock}`));
    const all = teamRun(FIVE, plan);
    expect((await run(all.options)).status).toBe("completed");
    expect(all.seen.calls).toHaveLength(40);

    const limited = teamRun(FIVE, plan);
    const result = await run({ ...limited.options, limits: { maxSubtaskRuns: 20 } });
    expect(limited.seen.calls).toHaveLength(20);
    expect(result.status).toBe("partial");
    expect(result.output).toContain(
      '- Eve, "Count the crates of dock AN": it did not start, because the run reached its limit of 20 parts (maxSubtaskRuns).',
    );
  });

  it("keeps every other limit the host sets", async () => {
    const { options, seen } = teamRun(
      FIVE,
      parts(["Count dock A", "Count dock B"], (n) => (n === 1 ? { dependsOn: ["subtask-1"] } : {})),
    );
    const result = await run({ ...options, limits: { maxRounds: 1 } });
    expect(seen.calls).toHaveLength(1);
    expect(result.status).toBe("partial");
    expect(result.output).toContain("the run reached its limit of 1 round (maxRounds)");
  });

  it.each([
    ["Japanese names", ["東京", "大阪", "京都"].map((place) => `${place}の箱を数える`)],
    ["Russian names", ["Север", "Юг", "Запад"].map((place) => `Посчитай ящики на складе ${place}`)],
    ["Arabic names", ["الشمال", "الجنوب"].map((place) => `احسب الصناديق في ${place}`)],
    ["Hindi names that differ by a vowel sign", ["कमल", "कमला"].map((name) => `${name} के बक्से गिनें`)],
    ["accents", ["Pena", "Peña"].map((name) => `Write the letter to ${name}`)],
    ["numbers", ["1.5", "15", "-15", "15%"].map((number) => `Work out the price for ${number}`)],
    ["files", ["a.b.ts", "a-b.ts", "a_b.ts", "a/b.ts"].map((file) => `Count the lines of ${file}`)],
    ["signs", ["C", "C++", "C#"].map((language) => `Write the example in ${language}`)],
    [
      "a sign at the end",
      ["A", "A-", "B", "B-"].map((grade) => `List the students with grade ${grade}`),
    ],
    ["one sign more", ["BBB+", "BBB", "BBB-"].map((rating) => `List the bonds rated ${rating}`)],
    ["a sign alone", ["?", "!", ":", "-", "--"].map((sign) => `Explain the operator ${sign}`)],
    [
      "the order of the words",
      ["Translate the page from German to French", "Translate the page from French to German"],
    ],
  ])("keeps parts apart by %s", async (_label, objectives) => {
    const { options, seen } = teamRun(FIVE, parts(objectives));
    expect((await run(options)).status).toBe("completed");
    expect(seen.calls.map((call) => call.objective)).toEqual(objectives);
  });

  it("keeps the same words apart by owner, by criterion and by what they wait for", async () => {
    const same = ["Count your crates", "Count your crates", "Count your crates"];
    const byOwner = teamRun(
      FIVE,
      parts(same, (n) => ({ owner: FIVE[n]!.id })),
    );
    expect((await run(byOwner.options)).status).toBe("completed");
    expect(byOwner.seen.calls.map((call) => call.memberId)).toEqual([
      "member-1",
      "member-2",
      "member-3",
    ]);

    const byCriterion = teamRun(
      FIVE,
      parts(same, (n) => ({ successCriterion: `the number of dock ${docks(3)[n]} is given` })),
    );
    expect((await run(byCriterion.options)).status).toBe("completed");
    expect(byCriterion.seen.calls).toHaveLength(3);

    // The part's id can be the name that tells it from the others.
    const shops = ["lyon", "porto", "turin"];
    const byId = teamRun(
      FIVE,
      parts(same, (n) => ({
        id: shops[n]!,
        successCriterion: `the number of crates for ${shops[n]} is given`,
      })),
    );
    expect((await run(byId.options)).status).toBe("completed");
    expect(byId.seen.calls.map((call) => call.subtaskId)).toEqual(shops);

    const checkTwice = teamRun(
      FIVE,
      parts(["Check the draft", "Repair the draft", "Check the draft"], (n) => ({
        dependsOn: n === 0 ? [] : [`subtask-${n}`],
      })),
    );
    expect((await run(checkTwice.options)).status).toBe("completed");
    expect(checkTwice.seen.calls.map((call) => call.subtaskId)).toEqual([
      "subtask-1",
      "subtask-2",
      "subtask-3",
    ]);
  });

  it("leaves out a part that is really a repeat, and says so in the result and in the events", async () => {
    const plan = parts(
      [
        "Count the crates of dock A",
        "Count the crates of dock B",
        "count the  crates of **Dock A**.",
        "Add up the numbers",
      ],
      (n) =>
        n === 3 ? { dependsOn: ["subtask-3"] } : { successCriterion: `subtask-${n + 1} is done` },
    );
    const { options, seen } = teamRun(FIVE, plan);
    const result = await run({ ...options, maxConcurrentSubtasks: 4 });
    expect(result.status).toBe("completed");
    const reason =
      '"count the crates of **Dock A**." (subtask-3) was left out: it asks for the same work as subtask-1, which runs for both';
    expect(result.leftOutParts).toEqual([reason]);
    expect(leftOutEvents(result)).toEqual([["subtask-3", reason]]);
    // The part that waited for the repeat waits for the part that runs instead of it.
    expect(seen.steps.indexOf("+subtask-4")).toBeGreaterThan(seen.steps.indexOf("-subtask-1"));
  });

  it("names a left-out part without control characters and direction marks", async () => {
    const plan = parts(["Count", "count"].map((word) => `${word} \u001b[31mdock\u202e A`));
    const { options } = teamRun(
      FIVE,
      plan.map((part, n) => ({ ...part, id: `part\u009b${n}` })),
    );
    expect((await run(options)).leftOutParts).toEqual([
      '"count [31mdock A" (part 1) was left out: it asks for the same work as part 0, which runs for both',
    ]);
  });

  it("does not say that a planned part runs for a repeat when the plan was replaced", async () => {
    const plan = parts(["Count dock A", "count dock A", "Add up the numbers"], (n) =>
      n === 2 ? { dependsOn: ["nobody"] } : {},
    );
    const result = await run(teamRun(FIVE, plan).options);
    expect(result).toMatchObject({ status: "partial", planSubstituted: true });
    expect(result).not.toHaveProperty("leftOutParts");
    expect(leftOutEvents(result)).toEqual([]);
  });

  it("is not done when the part that ran for a repeat has no answer", async () => {
    const plan = parts(["Count dock A", "Count dock B", "Count dock A"]);
    const { options } = teamRun(FIVE, plan, async (_memberId, input) => {
      if (input.subtaskId === "subtask-1") throw new Error("offline");
      return "7";
    });
    const result = await run(options);
    expect(result.status).toBe("partial");
    expect(result.leftOutParts).toHaveLength(1);
  });

  it("offers the planner every member of a team of 12, and wakes one for a small question", async () => {
    const members = crew(docks(12).map((dock) => `Dock ${dock}`));
    const { options, seen } = teamRun(
      members,
      parts(["Say when dock C opens"], () => ({ owner: "member-3" })),
    );
    const result = await run(options);
    expect(result.status).toBe("completed");
    for (const member of members)
      expect(seen.planner[0]).toContain(`id=${member.id} | name: ${member.name} | `);
    expect(seen.calls.map((call) => call.memberId)).toEqual(["member-3"]);
  });
});

describe("a named team with several parts at the same time", () => {
  const TWELVE = parts(
    docks(12).map((dock) => `Count the crates of dock ${dock}`),
    (n) => ({ owner: `member-${n + 1}` }),
  );
  const members = crew(docks(12).map((dock) => `Dock ${dock}`));

  it("runs one part after another unless the host asks for more, and never more than asked", async () => {
    for (const [width, peak] of [
      [undefined, 1],
      [4, 4],
      [40, 12],
    ] as const) {
      const { options, seen } = teamRun(members, TWELVE);
      const result = await run({
        ...options,
        ...(width === undefined ? {} : { maxConcurrentSubtasks: width }),
      });
      expect(result.status).toBe("completed");
      expect(seen.peak).toBe(peak);
      expect(seen.calls).toHaveLength(12);
    }
    await expect(
      run({ ...teamRun(members, TWELVE).options, maxConcurrentSubtasks: 0 }),
    ).rejects.toThrow(RangeError);
  });

  it("starts a part only after the parts it depends on, and runs a chain as the lead planned it", async () => {
    const joined = teamRun(
      FIVE,
      parts(["Count dock A", "Count dock B", "Add them up"], (n) =>
        n === 2 ? { dependsOn: ["subtask-1", "subtask-2"] } : {},
      ),
    );
    expect((await run({ ...joined.options, maxConcurrentSubtasks: 5 })).status).toBe("completed");
    expect(joined.seen.steps.slice(0, 2).sort()).toEqual(["+subtask-1", "+subtask-2"]);
    expect(joined.seen.steps.slice(-2)).toEqual(["+subtask-3", "-subtask-3"]);

    const chain = teamRun(
      FIVE,
      parts(["Find the facts", "Write the note", "Shorten the note"], (n) => ({
        dependsOn: n === 0 ? [] : [`subtask-${n}`],
      })),
    );
    const result = await run({ ...chain.options, maxConcurrentSubtasks: 5 });
    expect(result).toMatchObject({ status: "completed", planSubstituted: false });
    expect(chain.seen.steps).toEqual([
      "+subtask-1",
      "-subtask-1",
      "+subtask-2",
      "-subtask-2",
      "+subtask-3",
      "-subtask-3",
    ]);
  });

  it("never passes a run limit or a spend budget because several parts started together", async () => {
    const limited = teamRun(members, TWELVE);
    const stopped = await run({
      ...limited.options,
      maxConcurrentSubtasks: 8,
      limits: { maxSubtaskRuns: 3 },
    });
    expect(limited.seen.calls).toHaveLength(3);
    expect(stopped.status).toBe("partial");

    // Room for three calls of 200 tokens; eight members ask at once.
    const ledger = createSpendBudgetLedger({
      policy: {
        maxRunTokens: 700,
        reserveOutputTokens: 100,
        priceTable: { member: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } },
      },
    });
    let paid = 0;
    const model = createSpendBudgetedModelProvider(
      {
        id: "member",
        supports: ["text"],
        billing: "paid",
        honorsMaxOutputTokens: true,
        hardBudget: { estimateInputTokens: () => 100 },
        generate: async () => {
          paid += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return { content: "7", usage: { inputTokens: 100, outputTokens: 100 } };
        },
      },
      ledger,
    );
    const spent = teamRun(members, TWELVE, async (_memberId, input) =>
      String(
        (
          await model.generate({
            messages: [{ role: "user", content: input.objective }],
            maxOutputTokens: 100,
          } as unknown as ModelRequest)
        ).content,
      ),
    );
    const result = await run({ ...spent.options, maxConcurrentSubtasks: 8 });
    expect(paid).toBe(3);
    expect(ledger.snapshot().totalTokens).toBe(600);
    expect(result.status).toBe("partial");
  });

  it("keeps a provider's rate limit with many members at once", async () => {
    let clock = 0;
    const sentAt: number[] = [];
    const limiter = createModelRateLimiter({
      requestsPerSecond: 10,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const model = withModelRateLimit(
      {
        id: "member",
        supports: ["text"],
        generate: async () => {
          sentAt.push(clock);
          return { content: "7" };
        },
      },
      limiter,
    );
    const { options } = teamRun(members, TWELVE, async (_memberId, input) =>
      String(
        (
          await model.generate({
            messages: [{ role: "user", content: input.objective }],
          } as unknown as ModelRequest)
        ).content,
      ),
    );
    expect((await run({ ...options, maxConcurrentSubtasks: 12 })).status).toBe("completed");
    // The joining member asks too.
    expect(sentAt).toEqual(Array.from({ length: 13 }, (_, n) => n * 100));
  });

  it("a cancel stops every running member, starts nobody else and joins nothing", async () => {
    const controller = new AbortController();
    let joined = false;
    const { options, seen } = teamRun(members, TWELVE, async (memberId, input) => {
      if (input.kind === "integration") {
        joined = true;
        return "joined";
      }
      if (memberId === "member-1") return "7";
      input.signal!.throwIfAborted();
      return new Promise<string>((_resolve, reject) => {
        input.signal!.addEventListener("abort", () => reject(input.signal!.reason as Error), {
          once: true,
        });
        if (memberId === "member-5") controller.abort(new Error("stopped by the person"));
      });
    });
    const result = await run({ ...options, maxConcurrentSubtasks: 4, signal: controller.signal });
    expect(result.status).toBe("partial");
    expect(result.output).toContain("7");
    expect(seen.calls).toHaveLength(5);
    expect(joined).toBe(false);
    expect(
      Object.values(result.memberResults)
        .map((row) => row.status)
        .sort(),
    ).toEqual(["cancelled", "cancelled", "cancelled", "cancelled", "completed"]);
  });

  it("asks about each member's step in turn when several wait for a person", async () => {
    const { options } = teamRun(
      FIVE,
      parts(["Tidy dock A", "Tidy dock B", "Tidy dock C"], (n) => ({ owner: FIVE[n]!.id })),
      async (memberId, input) => {
        if (input.kind === "integration") return "all tidy";
        const { approved } = (await input.approveTool({
          toolName: `tidy_${memberId}`,
        } as Parameters<typeof input.approveTool>[0])) as { approved: boolean };
        return approved ? "tidy" : "not tidy";
      },
    );
    let result = await run({ ...options, maxConcurrentSubtasks: 3 });
    const asked: (string | undefined)[] = [];
    while (result.status === "waiting") {
      asked.push(result.pendingApproval?.memberId);
      result = await resumeNamedTeam(result.pendingApproval!.approvalId, { approved: true });
    }
    expect(asked.sort()).toEqual(["member-1", "member-2", "member-3"]);
    expect(result).toMatchObject({ status: "completed", output: "all tidy" });
  });

  it("streams each member under its own name, and `team_run` takes the same option", async () => {
    const heard = new Set<string>();
    const say: Say = async (_memberId, input) => {
      await input.onModelStreamEvent?.(
        { type: "text_delta", text: "7" } as unknown as ModelStreamEvent,
        { turn: 1, model: "m" } as never,
      );
      return "7";
    };
    const streamed = teamRun(members, TWELVE, say);
    await run({
      ...streamed.options,
      maxConcurrentSubtasks: 6,
      onModelStreamEvent: (_event, context) => {
        heard.add(context.ns.join("/"));
      },
    });
    expect(streamed.seen.peak).toBe(6);
    expect([...heard].filter((ns) => ns.startsWith("member:"))).toHaveLength(12);

    const store = new InMemoryNamedTeamStore();
    const scope = { orgId: "org", workspaceId: "workspace" };
    await store.create(scope, { id: "crew", name: "Crew", members: FIVE });
    const plan = parts(["Count dock A", "Count dock B", "Count dock C", "count dock A"]);
    const { options, seen } = teamRun(FIVE, plan);
    const teamRunTool = namedTeamTools({
      store,
      scope,
      members: FIVE,
      run: {
        executeMember: options.executeMember,
        planner: options.planner,
        maxConcurrentSubtasks: 3,
      },
    }).find((candidate) => candidate.name === "team_run")!;
    const answer = (await teamRunTool.execute!(
      { id: "crew", task: "Count the crates" },
      {} as ToolExecutionContext,
    )) as JsonObject;
    expect(seen.peak).toBe(3);
    expect(answer["status"]).toBe("completed");
    expect(answer["leftOutParts"]).toEqual([expect.stringContaining("(subtask-4) was left out")]);
  });
});
