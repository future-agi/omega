// One `delegate_to_society` tool serves a whole chat, and in a served agent every chat. Each new proposal of lanes is a
// new hand-off that runs; the same one is never run, or paid, twice in one run of the lead or after a durable resume.
import { describe, expect, it } from "vitest";

import { createDelegateSocietyTool, type DelegateSocietyOptions } from "./delegate-society-tool.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import { createOmega } from "./framework.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider } from "./spend-budget.js";
import type {
  JsonObject,
  Message,
  ModelProvider,
  RunOutput,
  ToolCall,
  ToolExecutionContext,
} from "./types.js";

const text = (message: Message): string =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);
const lane = (id: string): JsonObject => ({
  id,
  goal: `Read the page about ${id}`,
  role: "explore",
  independent: true,
  scope: [`docs/${id}.md`],
  successCriterion: `exactly "${id}.md" appears in the output`,
});
const PLANS: JsonObject = {
  task: "Prices and seats of our plans",
  children: [lane("prices"), lane("seats")],
};
const PLACES: JsonObject = {
  task: "Regions and support of our plans",
  children: [lane("regions"), lane("support")],
};

/** A lead that follows a script of hand-offs, and members that record each lane they work on. */
function team(
  overrides: Partial<DelegateSocietyOptions> = {},
  down: (lane: string, calls: number) => boolean = () => false,
) {
  const worked: string[] = [];
  const members: ModelProvider = {
    id: "members",
    supports: ["text"],
    billing: "free",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 100 },
    async generate(request) {
      const id = /subtask (\S+):/.exec(request.messages.map(text).join("\n"))?.[1] ?? "?";
      worked.push(id);
      if (down(id, worked.length)) throw new Error("model down");
      return { content: `${id}.md: read`, usage: { inputTokens: 100, outputTokens: 10 } };
    },
  };
  const newTool = () =>
    createDelegateSocietyTool({
      workerProvider: members,
      memberWorkspaceIsolation: "read-only-lanes",
      approval: { mode: "never" },
      askMember: false,
      ...overrides,
    });
  const app = (
    tool: ReturnType<typeof newTool>,
    script: (readonly (readonly [id: string, input: JsonObject])[] | string)[],
    journal?: { store: InMemoryOmegaDurableTaskJournalStore; runId: string },
  ) => {
    const lead: ModelProvider = {
      id: "lead",
      supports: ["text"],
      async generate() {
        const step = script.shift() ?? "done";
        return typeof step === "string"
          ? { content: step }
          : {
              content: "",
              toolCalls: step.map(
                ([id, input]): ToolCall => ({ id, name: tool.name, arguments: input }),
              ),
            };
      },
    };
    return createOmega({
      providers: [lead],
      tools: [tool],
      autoTracing: false,
      ...(journal !== undefined ? { journal } : {}),
      agents: [
        { id: "lead", name: "Lead", instructions: "Delegate.", model: "lead", tools: [tool.name] },
      ],
    });
  };
  return { worked, members, newTool, app };
}
const decisions = (run: RunOutput): string[] =>
  run.toolResults.map((result) => {
    const admission = (result.content as JsonObject)["admission"] as JsonObject | undefined;
    return result.metadata?.["replayed"] === true
      ? "replayed"
      : `${String(admission?.["decision"])}:${String(admission?.["reason"])}`;
  });

describe("a second hand-off of one delegate_to_society tool", () => {
  it("runs in a later turn of the same chat, also in the same words and with a call id the provider used before", async () => {
    const { worked, newTool, app } = team();
    const chat = app(newTool(), [
      [["call_1", PLANS]],
      "one",
      [["call_1", PLACES]],
      "two",
      [["call_1", PLANS]],
      "three",
    ]);
    for (const input of ["plans", "places", "plans again"]) {
      expect(decisions(await chat.run("lead", input, { sessionId: "chat" }))).toEqual([
        "fan_out:accepted",
      ]);
    }
    expect(worked).toEqual(["prices", "seats", "regions", "support", "prices", "seats"]);
  });

  it("runs in the same turn when it is a different one, one after the other or both at once", async () => {
    for (const script of [
      [[["c1", PLANS]], [["c2", PLACES]]],
      [
        [
          ["c1", PLANS],
          ["c2", PLACES],
        ],
      ],
    ] as Parameters<ReturnType<typeof team>["app"]>[1][]) {
      const { worked, newTool, app } = team();
      expect(decisions(await app(newTool(), script).run("lead", "both"))).toEqual([
        "fan_out:accepted",
        "fan_out:accepted",
      ]);
      expect([...worked].sort()).toEqual(["prices", "regions", "seats", "support"]);
    }
  });

  it("runs for a second person of a served agent", async () => {
    const { worked, newTool, app } = team();
    const served = app(newTool(), [[["c1", PLANS]], "one", [["c2", PLANS]], "two"]);
    expect(decisions(await served.run("lead", "plans", { sessionId: "anna" }))).toEqual([
      "fan_out:accepted",
    ]);
    expect(decisions(await served.run("lead", "plans", { sessionId: "ben" }))).toEqual([
      "fan_out:accepted",
    ]);
    expect(worked).toHaveLength(4);
  });

  it("the same hand-off twice in one turn runs once, and the refusal says where its result is", async () => {
    for (const script of [
      [[["c1", PLANS]], [["c2", PLANS]]],
      [
        [
          ["c1", PLANS],
          ["c2", PLANS],
        ],
      ],
    ] as Parameters<ReturnType<typeof team>["app"]>[1][]) {
      const { worked, newTool, app } = team();
      const run = await app(newTool(), script).run("lead", "plans");
      expect(decisions(run)).toEqual(["fan_out:accepted", "rejected:delegation-limit"]);
      expect(String((run.toolResults[1]!.content as JsonObject)["message"])).toContain(
        "use the result of the first call",
      );
      expect(worked).toEqual(["prices", "seats"]);
    }
  });

  it("the same hand-off runs again when the first one did not succeed, and then not a third time", async () => {
    const { worked, newTool, app } = team({}, (id, calls) => id === "seats" && calls <= 2);
    const script: Parameters<typeof app>[1] = [
      [["c1", PLANS]],
      [["c2", PLANS]],
      [["c3", PLANS]],
      "All read.",
    ];
    const run = await app(newTool(), script).run("lead", "plans");
    expect(decisions(run)).toEqual([
      "fan_out:accepted",
      "fan_out:accepted",
      "rejected:delegation-limit",
    ]);
    expect(worked).toEqual(["prices", "seats", "prices", "seats"]);
    const twice = team({}, (id, calls) => id === "seats" && calls <= 2);
    const out = await twice
      .app(twice.newTool(), [
        ...[["c1"], ["c2"]].map(([id]) => [[id!, PLANS]] as const),
        "All read.",
      ])
      .run("lead", "plans");
    expect(out.content).toBe("All read.");
  });
  it("a durable run that resumes replays the finished hand-off, under another call id too, and a new one still runs", async () => {
    for (const sameTool of [true, false]) {
      const { worked, newTool, app } = team();
      const journal = { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "job" };
      const tool = newTool();
      await app(tool, [[["c1", PLANS]]], journal).run("lead", "plans", { sessionId: "job" });
      expect(worked).toEqual(["prices", "seats"]);
      const resumed = await app(
        sameTool ? tool : newTool(),
        [[["c7", PLANS]], [["c8", PLACES]], "done"],
        journal,
      ).run("lead", "plans", { sessionId: "job" });
      expect(decisions(resumed)).toEqual(["replayed", "fan_out:accepted"]);
      expect(worked).toEqual(["prices", "seats", "regions", "support"]);
    }
  });

  it("a hand-off that stopped in the middle of a durable run is not started again by the resume", async () => {
    const { worked, newTool, app } = team();
    const journal = { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "job" };
    const tool = newTool();
    const execute = tool.execute!;
    tool.execute = async (input, context) => {
      await execute(input, context);
      throw new Error("the process died");
    };
    await app(tool, [[["c1", PLANS]]], journal)
      .run("lead", "plans", { sessionId: "job" })
      .catch(() => undefined);
    await app(newTool(), [[["c1", PLANS]], "done"], journal)
      .run("lead", "plans", { sessionId: "job" })
      .catch(() => undefined);
    expect(worked).toEqual(["prices", "seats"]);
  });

  it("runs after one that failed: the tool's own instruction does not read as somebody else's injection", async () => {
    const { worked, newTool, app } = team({}, (_lane, calls) => calls === 1);
    const run = await app(newTool(), [[["c1", PLANS]], [["c2", PLACES]], "done"]).run(
      "lead",
      "both",
    );
    expect((run.toolResults[0]!.content as JsonObject)["executionSucceeded"]).toBe(false);
    expect((run.toolResults[1]!.content as JsonObject)["executionSucceeded"]).toBe(true);
    expect(worked).toHaveLength(4);
  });

  it("runs with the same lanes when the task is another one", async () => {
    const { worked, newTool, app } = team();
    const run = await app(newTool(), [
      [["c1", PLANS]],
      [["c2", { ...PLANS, task: "Prices and seats of last year" }]],
      "done",
    ]).run("lead", "both");
    expect(decisions(run)).toEqual(["fan_out:accepted", "fan_out:accepted"]);
    expect(worked).toHaveLength(4);
  });

  it("that did no work is told above the answer, next to the named part of the first", async () => {
    const unclear = {
      ...PLACES,
      children: [lane("regions"), lane("support")].map((entry) => ({
        ...entry,
        successCriterion: "it is good",
      })),
    };
    const answer = "Both teams finished and confirmed everything.";
    const run = async (second: JsonObject, options: Partial<DelegateSocietyOptions> = {}) => {
      const { worked, newTool, app } = team(options, (id) => id === "seats");
      const out = await app(newTool(), [[["c1", PLANS]], [["c2", second]], answer]).run(
        "lead",
        "both",
      );
      expect(worked).toEqual(["prices", "seats"]);
      return out.content;
    };
    const note = (rest: string) =>
      `_Note: Explore did not finish the part "Read the page about seats", and ${rest}, ` +
      `so check this answer before you rely on it._\n\n${answer}`;
    expect(await run(unclear)).toBe(note("another hand-off to a team was refused and did no work"));
    expect(
      await run(PLACES, {
        beforeNode: async (node) => {
          if (JSON.stringify(node).includes("Regions")) throw new Error("store down");
        },
      }),
    ).toBe(note("other work that was handed off could not be confirmed"));
  });

  it("that finishes the part the first one did not leaves nothing to tell above the answer", async () => {
    const answer = "Prices, seats and support are read.";
    const again = (more: JsonObject): JsonObject => ({
      task: "Seats and support of our plans",
      children: [{ ...lane("seats"), ...more }, lane("support")],
    });
    const run = async (second: JsonObject, failures: number) => {
      let failed = 0;
      const { newTool, app } = team({}, (id) => id === "seats" && (failed += 1) <= failures);
      const script = [[["c1", PLANS]], [["c2", second]], answer] as Parameters<typeof app>[1];
      return app(newTool(), script).run("lead", "both");
    };
    const done = await run(again({}), 1);
    expect(done.content).toBe(answer);
    const [first, second] = done.toolResults.map((result) => result.content as JsonObject);
    const [open] = first!["unconfirmedParts"] as JsonObject[];
    expect(open!["work"]).toMatch(/^[0-9a-f]{16}$/);
    expect(first!["finishedWork"]).toHaveLength(1);
    expect(first!["finishedWork"]).not.toContain(open!["work"]);
    expect(second!["finishedWork"]).toHaveLength(2);
    expect(second!["finishedWork"]).toContain(open!["work"]);
    const note = `_Note: Explore did not finish the part "Read the page about seats", so it may be missing from this answer._\n\n${answer}`;
    // It failed again, or the second one did other work under the same words.
    expect((await run(again({}), 2)).content).toBe(note);
    expect((await run(again({ scope: ["docs/other.md"] }), 1)).content).toBe(note);
  });

  describe("that finishes something else under the same words leaves the open part named", () => {
    const say = (id: string, goal: string, words: string, more: JsonObject = {}): JsonObject => ({
      ...lane(id),
      goal,
      scope: ["the project"],
      successCriterion: `exactly "${words}" appears in the output`,
      ...more,
    });
    const other = say("other", "Do the other work", "other.md");
    const suite = (id: string): JsonObject => say(id, "Run the test suite", `${id}.md`);
    const run = async (
      first: readonly JsonObject[],
      second: readonly JsonObject[],
      down: (lane: string, calls: number) => boolean,
    ): Promise<string> => {
      const { newTool, app } = team({}, down);
      const script = [
        [["c1", { task: "One", children: [...first] }]],
        [["c2", { task: "Two", children: [...second] }]],
        "All done.",
      ];
      return String(
        (await app(newTool(), script as unknown as Parameters<typeof app>[1]).run("lead", "go"))
          .content,
      );
    };
    const inFirst = (_lane: string, calls: number): boolean => calls <= 2;
    it("when two open parts read alike and only one of them was done", async () => {
      const said = await run([suite("before"), suite("after")], [suite("after"), other], inFirst);
      expect(said).toBe(
        '_Note: Explore did not finish the part "Run the test suite", so it may be missing from this answer._\n\nAll done.',
      );
    });
    it("when the part done again is the one that had not failed", async () => {
      const said = await run(
        [suite("before"), suite("after")],
        [suite("after"), other],
        (id) => id === "before",
      );
      expect(said).toBe(
        '_Note: Explore did not finish the part "Run the test suite", so it may be missing from this answer._\n\nAll done.',
      );
    });
    it("when the second one asks for less, or in another role or order", async () => {
      const prices = (words: string, more: JsonObject = {}): JsonObject =>
        say("prices", "Check the prices", words, more);
      const strict = prices("prices.md: read");
      for (const second of [
        prices("prices.md"),
        prices("prices.md: read", { role: "review" }),
        prices("prices.md: read", { dependsOn: ["other"], independent: false }),
      ]) {
        expect(
          await run([strict, suite("after")], [other, second, suite("after")], inFirst),
        ).toContain('did not finish the part "Check the prices"');
      }
    });
    it("when what the part waits for is other work, at any distance, and not when it is the same", async () => {
      const chain = (goal: string): JsonObject[] => [
        say("implement", goal, "implement.md"),
        say("test", "Run the tests", "test.md", { dependsOn: ["implement"], independent: false }),
        say("review", "Review the change", "review.md", {
          dependsOn: ["test"],
          independent: false,
        }),
      ];
      const brokenOnce = () => {
        let broke = false;
        return (id: string): boolean => id === "review" && !broke && (broke = true);
      };
      const login = chain("Add the login limit");
      expect(await run(login, chain("Add the export button"), brokenOnce())).toBe(
        '_Note: Explore did not finish the part "Review the change", so it may be missing from this answer._\n\nAll done.',
      );
      expect(await run(login, login, brokenOnce())).toBe("All done.");
    });
    it("when a resumed run fails and finishes a part that asks for less", async () => {
      const store = new InMemoryOmegaDurableTaskJournalStore();
      const journal = { store, runId: "job" };
      const { newTool, app } = team({}, (id, calls) => id === "prices" && calls <= 4);
      const prices = (words: string): JsonObject => say("prices", "Check the prices", words);
      const first = { task: "One", children: [prices("prices.md: read"), other] };
      type Script = Parameters<typeof app>[1];
      await app(newTool(), [[["c1", first]], "stopped"] as unknown as Script, journal).run(
        "lead",
        "go",
      );
      const script = [
        [["c2", first]],
        [["c3", { task: "Two", children: [prices("prices.md"), suite("after")] }]],
        [["c4", { task: "Three", children: [prices("prices.md"), suite("later")] }]],
        "All done.",
      ];
      const out = await app(newTool(), script as unknown as Script, journal).run("lead", "go");
      expect(out.toolResults.map((result) => result.metadata?.["replayed"] === true)).toEqual([
        true,
        false,
        false,
      ]);
      expect(out.content).toBe(
        '_Note: Explore did not finish the part "Check the prices", so it may be missing from this answer._\n\nAll done.',
      );
    });
    it("and nothing when both were done, also after they failed twice", async () => {
      const both = [suite("before"), suite("after")];
      expect(await run(both, [...both, other], inFirst)).toBe("All done.");
      const { newTool, app } = team({}, (_id, calls) => calls <= 4);
      const script = [
        [["c1", { task: "One", children: both }]],
        [["c2", { task: "Two", children: both }]],
        [["c3", { task: "Three", children: both }]],
        "All done.",
      ];
      const out = await app(newTool(), script as unknown as Parameters<typeof app>[1]).run(
        "lead",
        "go",
      );
      expect(out.content).toBe("All done.");
    });
  });
  it("closes an open part of a run that was resumed in a new process", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const journal = { store, runId: "job" };
    const { newTool, app } = team({}, (id, calls) => id === "seats" && calls <= 2);
    const stopped = await app(newTool(), [[["c1", PLANS]], "stopped"], journal).run("lead", "go");
    expect(stopped.content).toContain("did not finish");
    const again = { ...PLANS, task: "The seats again" };
    const out = await app(newTool(), [[["c2", PLANS]], [["c3", again]], "All read."], journal).run(
      "lead",
      "go",
    );
    expect(out.toolResults[0]!.metadata?.["replayed"]).toBe(true);
    expect(out.content).toBe("All read.");
  });
  it("remembers the last thousand hand-offs, so a tool that serves for months does not grow", async () => {
    const { newTool } = team({
      workerProvider: {
        id: "members",
        supports: ["text"],
        billing: "free",
        generate: async () => ({ content: "seats.md prices.md" }),
      },
    });
    const tool = newTool();
    const ask = async (runId: string) => {
      const out = (await tool.execute(PLANS, {
        runId,
        toolCallId: `${runId}-call`,
      } as unknown as ToolExecutionContext)) as JsonObject;
      return (out["admission"] as JsonObject)["reason"];
    };
    const first = await ask("run-0");
    expect(await ask("run-0")).toBe("delegation-limit");
    for (let n = 1; n < 1_000; n += 1) await ask(`run-${n}`);
    expect(await ask("run-0")).toBe("delegation-limit");
    await ask("run-1000");
    expect(await ask("run-0")).toBe(first);
    expect(await ask("run-1000")).toBe("delegation-limit");
  }, 120_000);

  it("one budget counts all of them: when it is used up, the next hand-off makes no model call", async () => {
    const { worked, members, app } = team();
    const ledger = createSpendBudgetLedger({
      policy: { maxRunTokens: 2_000, reserveOutputTokens: 50 },
    });
    const tool = createDelegateSocietyTool({
      workerProvider: createSpendBudgetedModelProvider(members, ledger),
      memberWorkspaceIsolation: "read-only-lanes",
      approval: { mode: "never" },
      askMember: false,
    });
    const script = Array.from(
      { length: 12 },
      (_, turn) => [[`c${turn}`, { ...PLANS, task: `Question ${turn}` }]] as const,
    );
    const chat = app(
      tool,
      script.flatMap((step) => [step, "ok"]),
    );
    const succeeded: boolean[] = [];
    for (let turn = 0; turn < 12; turn += 1) {
      const run = await chat.run("lead", `question ${turn}`, { sessionId: "chat" });
      succeeded.push((run.toolResults[0]!.content as JsonObject)["executionSucceeded"] === true);
    }
    expect(succeeded.slice(0, 2)).toEqual([true, true]);
    expect(succeeded.at(-1)).toBe(false);
    expect(worked.length).toBeLessThan(24);
    expect(ledger.snapshot().totalTokens).toBeLessThanOrEqual(2_000);
  });

  it("tells the model the truth: no fixed number, and none is claimed where the host's gate decides", () => {
    const metadata = (options: Partial<DelegateSocietyOptions>) =>
      team(options).newTool().annotations!.metadata as JsonObject;
    expect(metadata({})["maxDelegations"]).toBe("unlimited");
    expect(metadata({ fanOutAdmission: true })["maxDelegations"]).toBe("unlimited");
    expect(metadata({ fanOutAdmissionGate: async () => true })).not.toHaveProperty(
      "maxDelegations",
    );
    const description = team().newTool().description;
    expect(description).toContain("A different proposal is a new delegation");
    expect(description).not.toContain("one proposal per tool");
  });
});

describe("a second hand-off under a host gate", () => {
  const context = (runId: string) => ({ runId }) as ToolExecutionContext;
  const call = (
    tool: ReturnType<ReturnType<typeof team>["newTool"]>,
    input: JsonObject,
    callId: string,
  ) =>
    Promise.resolve(tool.execute!({ ...input, callId } as JsonObject, context("run"))).then(
      (value) => (value as JsonObject)["admission"] as JsonObject,
    );

  it("runs when the gate says yes, and is refused when it says no", async () => {
    const asked: string[] = [];
    const open = team({
      fanOutAdmissionGate: async (id) => {
        asked.push(id);
        return true;
      },
    });
    const tool = open.newTool();
    expect((await call(tool, PLANS, "c1"))["decision"]).toBe("fan_out");
    expect((await call(tool, PLACES, "c2"))["decision"]).toBe("fan_out");
    expect(new Set(asked).size).toBe(2);

    const started: string[] = [];
    const one = team({
      fanOutAdmissionGate: async (id) => started.length === 0 || started.includes(id),
      beforeNode: async ({ runId }) => {
        started.push(runId);
      },
    });
    const single = one.newTool();
    expect((await call(single, PLANS, "c1"))["decision"]).toBe("fan_out");
    expect(await call(single, PLACES, "c2")).toMatchObject({
      decision: "rejected",
      reason: "delegation-limit",
    });
    expect(one.worked).toEqual(["prices", "seats"]);
  });

  it("two at once cannot both pass a gate that has not recorded the first yet", async () => {
    const started: string[] = [];
    const { worked, newTool } = team({
      fanOutAdmissionGate: async () => started.length === 0,
      beforeNode: async ({ runId }) => {
        started.push(runId);
      },
    });
    const tool = newTool();
    const [first, second] = await Promise.all([call(tool, PLANS, "c1"), call(tool, PLACES, "c2")]);
    expect(first!["decision"]).toBe("fan_out");
    expect(second).toMatchObject({ decision: "rejected", reason: "delegation-limit" });
    expect(worked).toEqual(["prices", "seats"]);
  });

  it("asks again after a gate that said no", async () => {
    let open = false;
    const { worked, newTool } = team({ fanOutAdmissionGate: async () => open });
    const tool = newTool();
    expect((await call(tool, PLANS, "c1"))["reason"]).toBe("delegation-limit");
    open = true;
    expect((await call(tool, PLANS, "c1"))["decision"]).toBe("fan_out");
    expect(worked).toEqual(["prices", "seats"]);
  });

  it("asks again after a gate that could not answer: nothing ran", async () => {
    let down = true;
    const { worked, newTool } = team({
      fanOutAdmissionGate: async () => {
        if (down) throw new Error("store down");
        return true;
      },
    });
    const tool = newTool();
    expect((await call(tool, PLANS, "c1"))["reason"]).toBe("admission-gate-failed");
    down = false;
    expect((await call(tool, PLANS, "c1"))["decision"]).toBe("fan_out");
    expect(worked).toEqual(["prices", "seats"]);
  });
});
