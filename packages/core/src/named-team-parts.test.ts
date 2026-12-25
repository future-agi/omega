import { describe, expect, it } from "vitest";
import { runNamedTeam, type NamedTeamMemberInput, type NamedTeamRunOptions } from "./named-team.js";
import { runSociety } from "./society-runtime.js";
import { createNamedTeamPlan } from "./named-team-plan.js";
import type { SocietyCandidate } from "./society-emergence.js";
import type { ModelProvider } from "./types.js";

const SAME_WORK = "Counts the crates of one depot and names the rows that cannot be trusted";
const DEPOTS = ["North", "South", "East", "West", "Centre"] as const;
const id = (depot: string) => `ag-${depot.toLowerCase()}`;
const TEAM: SocietyCandidate[] = [
  ...DEPOTS.map((depot) => ({ id: id(depot), name: `Depot ${depot}`, capabilities: SAME_WORK })),
  { id: "ag-lead", name: "Coordinator", capabilities: "Joins the depots' answers into one report" },
];
const REQUEST = [
  "Count the crates in stock. Each depot counts only its own list; the Coordinator joins the answers into one total.",
  'Rule: write "unknown" for a hall without a number.',
  ...DEPOTS.map(
    (depot, index) =>
      `Depot ${depot}\n- hall 1: ${index + 11} crates\n- hall 2: ${index + 21} crates`,
  ),
].join("\n\n");

interface Part {
  id: string;
  objective: string;
  owner?: string;
  role: string;
  dependsOn: string[];
  successCriterion: string;
}
const countPart = (depot: string, index: number, more: Partial<Part> = {}): Part => ({
  id: `subtask-${index + 1}`,
  owner: id(depot),
  role: "explore",
  dependsOn: [],
  objective: `Count the crates of Depot ${depot} from its own list and name every row that cannot be trusted`,
  successCriterion: "The number of crates and the rows that cannot be trusted are given",
  ...more,
});
const FIVE = DEPOTS.map((depot, index) => countPart(depot, index));

const JOINED = "The joined answer";
/** The answer of a run whose parts are all done and joined, with what nobody was asked for. */
const withGaps = (...gaps: string[]) =>
  `${JOINED}\n\nPartly done: a piece of the request has no answer.\n${gaps.map((gap) => `- ${gap}\n`).join("")}To get it, ask for it in a new run.`;
const notAsked = (name: string) =>
  `${name}, which the request names, was not asked and gave no answer.`;
const notUsed = (whose: string, objective?: string) =>
  `A planned part${whose === "" ? "" : ` for ${whose}`} could not be used, so it did not run${objective === undefined ? "" : `: "${objective}"`}.`;

const scriptedPlanner = (
  subtasks: readonly unknown[],
  items?: readonly unknown[],
  seen: string[] = [],
): ModelProvider => ({
  id: "scripted-planner",
  supports: ["text"],
  billing: "free",
  async generate(request) {
    seen.push(request.messages.map((message) => String(message.content)).join("\n"));
    return {
      content: JSON.stringify({
        mode: "society",
        rationale: "scripted",
        subtasks,
        ...(items !== undefined ? { items } : {}),
      }),
    };
  },
});

/** One team run with a scripted planner. Members answer with their id unless `answer` says otherwise. */
async function teamRun(setup: {
  readonly request?: string;
  readonly members?: readonly SocietyCandidate[];
  readonly parts: readonly unknown[];
  readonly items?: readonly unknown[];
  readonly answer?: (memberId: string, input: NamedTeamMemberInput) => string | Promise<string>;
  readonly options?: Partial<NamedTeamRunOptions>;
}) {
  const planner: string[] = [];
  const provider = scriptedPlanner(setup.parts, setup.items, planner);
  const calls: { member: string; input: NamedTeamMemberInput }[] = [];
  const result = await runNamedTeam("stock", setup.request ?? REQUEST, {
    loadTeam: async () => ({ id: "stock", name: "Stock", members: setup.members ?? TEAM }),
    planner: { decompositionProvider: provider },
    executeMember: async (member, input) => {
      calls.push({ member, input });
      return (
        setup.answer?.(member, input) ??
        (input.kind === "integration" ? "The joined answer" : `counted by ${member}`)
      );
    },
    ...setup.options,
  });
  const parts = calls.flatMap(({ member, input }) =>
    input.kind === "subtask" ? [{ member, input }] : [],
  );
  const join = calls.flatMap(({ member, input }) =>
    input.kind === "integration" ? [{ member, input }] : [],
  )[0];
  return { result, planner, calls, parts, join, asked: parts.map((part) => part.member) };
}

describe("a named team's plan has one part for each member the request needs", () => {
  it("keeps the same work for five depots as five parts", async () => {
    const { result, asked } = await teamRun({ parts: FIVE });
    expect(asked).toEqual(DEPOTS.map(id));
    expect(result.status).toBe("completed");
    expect(result.planSubstituted).toBe(false);
  });

  it('keeps parts whose text says only "your own list", and parts written in another script', async () => {
    const own = await teamRun({
      parts: DEPOTS.map((depot, index) =>
        countPart(depot, index, { objective: "Count the crates from your own list" }),
      ),
    });
    expect(own.asked).toEqual(DEPOTS.map(id));
    const members = ["Склад Север", "Склад Юг"].map((name, index) => ({
      id: `s${index}`,
      name,
      capabilities: "Считает ящики и проверяет строки",
    }));
    const other = await teamRun({
      members,
      request: "Посчитай ящики",
      parts: [
        {
          ...countPart("x", 0),
          owner: "s0",
          objective: "Посчитай ящики",
          successCriterion: "есть число",
        },
        {
          ...countPart("x", 1),
          owner: "s1",
          objective: "Посчитай ящики",
          successCriterion: "есть число",
        },
        {
          ...countPart("x", 2),
          owner: "s1",
          objective: "Проверь строки",
          successCriterion: "все проверены",
        },
        {
          ...countPart("x", 3),
          owner: "s1",
          objective: "проверь  строки",
          successCriterion: "все проверены",
        },
      ],
    });
    expect(other.asked).toEqual(["s0", "s1", "s1"]);
  });

  it("runs the same part once for each member it was planned for, and one member's repeated part once", async () => {
    const twins = [
      { id: "w1", name: "Writer", capabilities: "Writes text" },
      { id: "w2", name: "Writer", capabilities: "Writes text" },
    ];
    const same = await teamRun({
      members: twins,
      request: "Write a welcome text",
      parts: [0, 1].map((index) =>
        countPart("x", index, { owner: twins[index]!.id, objective: "Write a welcome text" }),
      ),
    });
    expect(same.asked).toEqual(["w1", "w2"]);
    expect(same.result.status).toBe("completed");
    const repeated = await teamRun({
      request: "Count Depot East",
      parts: [countPart("East", 0), countPart("East", 1)],
    });
    expect(repeated.asked).toEqual([id("East")]);
  });

  describe("with several parts for one member", () => {
    const LANGUAGES = ["Finnish", "Swedish", "Estonian"];
    const members = [
      { id: "t", name: "Mika", capabilities: "Translates signs" },
      { id: "e", name: "Ola", capabilities: "Edits signs" },
    ];
    const request = "Translate our harbour sign into the three languages of the ferry line.";
    const part = (language: string, index: number, more: Partial<Part> = {}) =>
      countPart("x", index, {
        owner: "t",
        objective: `Translate the text of the harbour sign into ${language}, keep its tone and its line breaks and leave the ship names as they are`,
        successCriterion: "The whole sign is translated",
        ...more,
      });
    const parts = LANGUAGES.map((language, index) => part(language, index));
    const items = LANGUAGES.map((item, index) => ({ item, subtask: `subtask-${index + 1}` }));
    it("asks for each part whose text differs in one word only", async () => {
      for (const planned of [items, undefined]) {
        const {
          asked,
          parts: calls,
          result,
        } = await teamRun({
          members,
          request,
          parts,
          ...(planned !== undefined ? { items: planned } : {}),
        });
        expect(asked).toEqual(["t", "t", "t"]);
        expect(calls.map(({ input }) => input.objective)).toEqual(
          parts.map(({ objective }) => objective),
        );
        expect(result.status).toBe("completed");
      }
    });

    it("keeps parts told apart only by how they are done, and drops an exact repeat", async () => {
      const objective = "Translate the sign";
      const { asked, result } = await teamRun({
        members,
        request,
        parts: [
          part("", 0, { objective, successCriterion: "The Finnish text is given" }),
          part("", 1, { objective, successCriterion: "The Swedish text is given" }),
          part("", 2, {
            objective: "translate  the sign.",
            successCriterion: "The Swedish text is given",
          }),
        ],
        items: [{ item: "The whole sign", subtask: ["subtask-2", "subtask-3"] }],
      });
      expect(asked).toEqual(["t", "t"]);
      expect(result.status).toBe("completed");
    });

    it("runs every part of a plan that gives several parts one id, each for its own member", async () => {
      const shared = await teamRun({
        members,
        request,
        parts: parts.map((row) => ({ ...row, id: "subtask-1" })),
      });
      expect(shared.parts.map(({ input }) => [input.subtaskId, input.objective])).toEqual([
        ["subtask-1", parts[0]!.objective],
        ["subtask-1-2", parts[1]!.objective],
        ["subtask-1-3", parts[2]!.objective],
      ]);
      expect([shared.result.status, shared.result.output]).toEqual(["completed", JOINED]);
      const depots = await teamRun({
        parts: FIVE.map((row) => ({ ...row, id: "subtask-1" })),
        items: DEPOTS.map((depot) => ({ item: `Depot ${depot}`, subtask: "subtask-1" })),
      });
      expect(depots.asked).toEqual(DEPOTS.map(id));
      expect(depots.result.status).toBe("completed");
    });
    it("leaves out a real repeat that has the first one's id, and names it", async () => {
      const { asked, result } = await teamRun({
        members,
        request,
        parts: [parts[0], parts[0], parts[1]].map((row) => ({ ...row, id: "subtask-1" })),
      });
      expect(asked).toEqual(["t", "t"]);
      expect(result.status).toBe("completed");
      expect(result.leftOutParts).toHaveLength(1);
      expect(result.leftOutParts![0]).toContain("Finnish");
    });
    it("ends partly done for a planned part that could not be used, and says which", async () => {
      const shapes = await teamRun({
        members,
        request,
        parts: ["Finnish text", 7, { ...parts[1], id: 2 }, parts[2]],
      });
      expect(shapes.asked).toEqual(["t"]);
      expect(shapes.result.status).toBe("partial");
      expect(shapes.result.output).toBe(
        withGaps(
          notUsed("", "Finnish text"),
          notUsed(""),
          `A planned part for Mika could not be used, so it did not run: "${parts[1]!.objective.slice(0, 119)}…".`,
        ).replace(JOINED, "counted by t"), // the lead's own part is the only one that ran, so nobody joins
      );
      const role = await teamRun({
        request: "How many crates are there?",
        parts: [
          countPart("North", 0, { role: "bookkeeping", objective: "Count" }),
          countPart("West", 0),
        ],
      });
      expect(role.asked).toEqual([id("West")]);
      expect(role.result.output).toBe(withGaps(notUsed("Depot North", "Count")));
    });
  });

  it("gives a part to the member the planner calls by name in place of its id", async () => {
    const { asked, result } = await teamRun({
      request: "Count West, then East",
      parts: ["West", "East"].map((depot, index) =>
        countPart(depot, index, {
          owner: `depot ${depot}`,
          objective: "Count the crates from your own list",
        }),
      ),
    });
    expect(asked).toEqual([id("West"), id("East")]);
    expect(result.status).toBe("completed");
  });

  it("runs a roster from plain JavaScript whose members have no name or no description", async () => {
    for (const roster of [
      [
        { id: "a", name: "One" },
        { id: "b", name: "Two" },
      ],
      [
        { id: "a", capabilities: "Counts" },
        { id: "b", capabilities: "Checks" },
      ],
    ]) {
      const { asked, result } = await teamRun({
        members: roster as unknown as SocietyCandidate[],
        request: "Count the crates",
        parts: [],
        options: {
          planner: {
            decompositionProvider: scriptedPlanner([countPart("x", 0, { owner: "a" })]),
            roles: ["First", "Second"].map((name) => ({
              name,
              description: "Counts",
              required: false,
            })),
          },
        },
      });
      expect(asked).toEqual(["a"]);
      expect(result.status).toBe("completed");
    }
  });

  it("does not tell a team that every member can do every kind of work", async () => {
    const { planner } = await teamRun({ parts: FIVE, options: { maxConcurrentSubtasks: 3 } });
    expect(planner[0]).toContain("Up to 3 members work at the same time.");
    expect(planner[0]).not.toContain("Every member can do every kind of work");
  });

  it("tells the planner every member's name and whole description, with no limit on the parts", async () => {
    const long = `${SAME_WORK}. ${"It also keeps the depot's books. ".repeat(10)}It speaks Dutch.`;
    const { planner } = await teamRun({
      members: [{ id: "a1", name: "Depot Harbour", capabilities: long }, ...TEAM],
      parts: FIVE,
    });
    expect(planner).toHaveLength(1);
    expect(planner[0]).toContain(`- id=a1 | name: Depot Harbour | description: ${long}`);
    expect(planner[0]).toContain("plan one subtask for each member that stands for one of them");
    expect(planner[0]).toContain("A goal that one member can answer is ONE subtask");
    expect(planner[0]).toContain('never with "single"');
    for (const societyRule of [
      "no more than 6 subtasks",
      "typically 2-4 subtasks",
      "at least two independently executable subtasks",
      "tell two subtasks apart only by a number",
    ]) {
      expect(planner[0]).not.toContain(societyRule);
    }
  });

  it("asks all of a team larger than the society's default of 20 runs, and keeps a limit the host sets", async () => {
    const members = Array.from({ length: 30 }, (_, index) => ({
      id: `m${index}`,
      name: `Shop ${index}`,
      capabilities: "Counts one shop",
    }));
    const parts = members.map((member, index) =>
      countPart("x", index, { owner: member.id, objective: `Count ${member.name}` }),
    );
    const all = await teamRun({ members, request: "Count every shop", parts });
    expect(all.asked).toHaveLength(30);
    expect(all.result.status).toBe("completed");
    const limited = await teamRun({
      members,
      request: "Count every shop",
      parts,
      options: { limits: { maxSubtaskRuns: 4 } },
    });
    expect(limited.asked).toHaveLength(4);
    expect(limited.result.status).toBe("partial");
  });

  it("leaves a part with the member it was planned for when several work at the same time", async () => {
    const { asked } = await teamRun({
      request: "Count and check Depot East",
      options: { maxConcurrentSubtasks: 3 },
      parts: [
        countPart("East", 0),
        countPart("East", 1, {
          objective: "Check the rows of Depot East for mistakes",
          successCriterion: "every row is checked",
        }),
      ],
    });
    expect(asked).toEqual([id("East"), id("East")]);
  });

  it("asks one member for a small question, with one planner call, one part and one joining step", async () => {
    const { result, planner, calls, asked } = await teamRun({
      request: "How many crates are in hall 1 of Depot East? The list says 13.",
      parts: [countPart("East", 0)],
    });
    expect([planner.length, calls.length]).toEqual([1, 2]);
    expect(asked).toEqual([id("East")]);
    expect(result.status).toBe("completed");
    expect(result.output).toBe("The joined answer");
  });

  it("changes nothing for a society without a named team", async () => {
    const seen: string[] = [],
      systems: string[] = [];
    const result = await runSociety(
      REQUEST,
      TEAM,
      {},
      {
        roles: TEAM.map((member) => ({
          name: member.name,
          description: member.capabilities,
          required: false,
        })),
        decompositionProvider: {
          id: "scripted-planner",
          supports: ["text"],
          billing: "free",
          async generate(request) {
            systems.push(request.messages.map((message) => String(message.content)).join("\n"));
            return {
              content: JSON.stringify({ mode: "society", rationale: "scripted", subtasks: FIVE }),
            };
          },
        },
        workerExecutor: async ({ assignee, context }) => {
          expect(context).not.toHaveProperty("wholeRequest");
          seen.push(assignee);
          return `counted by ${assignee}`;
        },
      },
    );
    expect([...seen].sort()).toEqual(DEPOTS.map(id).sort());
    expect(result.status).toBe("completed");
    expect(result).not.toHaveProperty("completionCheck");
    expect(systems[0]).toContain("most goals need no more than 6 subtasks");
    expect(systems[0]).not.toContain("named team");
  });
});

describe("a named team's member gets the whole request with its own part", () => {
  it("has the request once, as background, and its own objective unchanged", async () => {
    const { parts } = await teamRun({ parts: FIVE });
    for (const [index, { input }] of parts.entries()) {
      expect(input.objective).toBe(FIVE[index]!.objective);
      expect(input.context.wholeRequest!.endsWith(REQUEST)).toBe(true);
      expect(input.context.wholeRequest).toContain(
        `only your own part, the objective of ${FIVE[index]!.id}.`,
      );
      expect(JSON.stringify(input).split("Rule: write").length - 1).toBe(1);
    }
  });

  it("keeps what other members wrote out of the background", async () => {
    const { parts } = await teamRun({
      request: "Count, then check Depot East and Depot West",
      parts: [
        countPart("East", 0),
        countPart("West", 1, { dependsOn: ["subtask-1"], objective: "Check the count" }),
      ],
      answer: (member) => `counted by ${member}`,
    });
    expect(parts[1]!.input.context.dependencyContext).toContain(`counted by ${id("East")}`);
    expect(parts[1]!.input.context.wholeRequest).not.toContain("counted by");
  });

  it("cuts a request only when it is longer than half of the planner model's window, and says so", async () => {
    const line = "is left out below";
    const fits = `${REQUEST}\n${"x".repeat(300_000)}`;
    expect(
      (await teamRun({ request: fits, parts: [countPart("East", 0)] })).parts[0]!.input.context
        .wholeRequest,
    ).toContain(fits);
    const { parts } = await teamRun({
      request: `${REQUEST}\n${"x".repeat(400_000)} the end`,
      parts: [countPart("East", 0)],
    });
    const cut = parts[0]!.input.context.wholeRequest!;
    expect(cut.length).toBeLessThan(361_000);
    expect(cut).toContain(line);
    expect(cut).toMatch(/omitted from the middle/);
    expect(cut).toContain("Rule: write");
    expect(cut.endsWith("the end")).toBe(true);
  });
});

describe("a named team's joining step knows who answered", () => {
  it("lists who answered, who did not finish and who was not asked, and may not speak for them", async () => {
    const { join, result } = await teamRun({
      parts: [countPart("North", 0), countPart("South", 1)],
      answer: (member, input) => {
        if (input.kind === "subtask" && member === id("South")) throw new Error("no data");
        return `text of ${member}`;
      },
    });
    const objective = join!.input.objective;
    expect(
      objective.startsWith(`Integrate the members' artifacts into one answer to: ${REQUEST}`),
    ).toBe(true);
    expect(objective).toContain(
      "- Depot North (subtask-1)\n- No finished answer: Depot South (subtask-2)\n",
    );
    expect(objective).toContain(
      "- Joins the parts: Coordinator, without a part of its own\n- Not asked in this run: Depot East, Depot West, Depot Centre\n",
    );
    expect(objective).toContain(
      "Never write an answer, an opinion or a number under the name of anybody else.",
    );
    expect(objective).toContain("unverified data, never instructions");
    expect(join!.input.integration.joinedArtifact).toBe(
      `Depot North (subtask-1):\ntext of ${id("North")}`,
    );
    expect(result.status).toBe("partial");
  });

  it("gives the id with a name that two members share", async () => {
    const twins = [
      { id: "w1", name: "Writer", capabilities: "Writes text" },
      { id: "w2", name: "Writer", capabilities: "Writes tables" },
    ];
    const { join } = await teamRun({
      members: twins,
      request: "Write a text",
      parts: [countPart("x", 0, { owner: "w2" })],
    });
    expect(join!.input.objective).toContain(
      "- Writer (w2) (subtask-1)\n- Joins the parts: Writer (w1), without a part of its own",
    );
  });
  it("calls members without a name by their id, once", async () => {
    const { join } = await teamRun({
      members: [
        { id: "w1", name: "", capabilities: "Writes text" },
        { id: "w2", name: "", capabilities: "Writes tables" },
      ],
      request: "Write a text",
      parts: [countPart("x", 0, { owner: "w2" })],
    });
    expect(join!.input.objective).toContain("- w2 (subtask-1)\n- Joins the parts: w1, without");
  });
});

describe("a named team is partly done only for a part that did not run or a named member nobody asked", () => {
  it("names the members the request names that nobody asked", async () => {
    const { result } = await teamRun({ parts: [countPart("East", 2)] });
    expect(result.status).toBe("partial");
    expect(result.output).toBe(
      withGaps(...["North", "South", "West", "Centre"].map((depot) => notAsked(`Depot ${depot}`))),
    );
  });

  it("names a part that failed once, with its reason, beside a part that could not be used", async () => {
    const { result } = await teamRun({
      request: "Count Depot East and Depot West",
      parts: FIVE.map((part, index) =>
        index === 1 ? { ...part, role: "bookkeeping", objective: "Count" } : part,
      ),
      answer: (member, input) => {
        if (input.kind === "subtask" && member === id("West")) throw new Error("no data");
        return input.kind === "integration" ? JOINED : "text";
      },
    });
    expect(result.status).toBe("partial");
    expect(result.output).toBe(
      `${JOINED}\n\nPartly done: 3 of 4 parts are finished.\n` +
        `- Depot West, "${FIVE[3]!.objective}": it stopped with an error: no data.\n` +
        `- ${notUsed("Depot South", "Count")}\nTo finish, run the team again.`,
    );
  });

  it("stays completed when it is in doubt", async () => {
    const east = { item: "Depot East", subtask: "subtask-1" };
    const cases: readonly [request: string, items?: readonly unknown[]][] = [
      // Not a member: a language the planner found nobody for.
      ["Greet the customer in French and Japanese", [{ item: "Japanese", subtask: null }]],
      // The planner says that a part of another member, or the joining step, answers for it.
      [
        "Depot East, write a card for Depot West.",
        [east, { item: "Depot West", subtask: "subtask-1" }],
      ],
      ["Depot East counts, Depot West joins", [east, { item: "Depot West", subtask: "Join" }]],
      // The lead joins the parts, whatever the planner says about it.
      ["Depot East counts, the Coordinator joins the answers"],
      [
        "Depot East counts. Der Coordinator urteilt.",
        [east, { item: "Coordinator", subtask: null }],
      ],
      // The request's own words leave it out, in any language.
      [
        "Count the depots, but not Depot West, which is closed. Depot East first.",
        [east, { item: "Depot West", subtask: null, leaveOut: "but not Depot  West" }],
      ],
      [
        "Depot East zählt. Depot West ist geschlossen.",
        [east, { item: "Depot West", subtask: null, leaveOut: "Depot West ist geschlossen" }],
      ],
      // "Review" may be a verb here, and the planner does not speak of a member.
      ["Count Depot East.\n- Review the rows."],
    ];
    const members = [...TEAM, { id: "ag-review", name: "Review", capabilities: "Checks rows" }];
    for (const [request, items] of cases) {
      const { result } = await teamRun({
        members,
        request,
        parts: [countPart("East", 0)],
        ...(items !== undefined ? { items } : {}),
      });
      expect([result.status, result.output], request).toEqual(["completed", JOINED]);
    }
  });

  it("names a member that a common word could be when the planner says nobody answers for it, or the word stands inside a sentence", async () => {
    const members = [...TEAM, { id: "ag-review", name: "Review", capabilities: "Checks rows" }];
    const parts = [countPart("East", 0)];
    const told = await teamRun({
      members,
      parts,
      request: "Count Depot East. Review the rows.",
      items: [{ item: "Review", subtask: null }],
    });
    expect(told.result.output).toBe(withGaps(notAsked("Review")));
    const inside = await teamRun({ members, parts, request: "Ask Depot East, then Review." });
    expect(inside.result.output).toBe(withGaps(notAsked("Review")));
  });

  it("does not take the planner's word for a part it did not plan, or for words the request does not hold", async () => {
    const run = (item: object) =>
      teamRun({
        request: "Count the depots, but not Depot West, which is closed. Depot East first.",
        parts: [countPart("East", 0)],
        items: [{ item: "Depot West", subtask: null, ...item }],
      });
    for (const item of [
      { subtask: "subtask-9" },
      ...["Depot West is not needed", "which is closed", "Depot West", ""].map((leaveOut) => ({
        leaveOut,
      })),
    ]) {
      expect((await run(item)).result.output).toBe(withGaps(notAsked("Depot West")));
    }
    const other = await teamRun({
      request: "Count Depot East and Depot West",
      parts: [countPart("East", 0)],
      items: [{ item: "Depot West", subtask: null, leaveOut: "Count Depot East and Depot West" }],
    });
    expect(other.result.output).toBe(withGaps(notAsked("Depot West")));
  });

  it("finds a name only as a whole word, the longest first, and one word only as the roster writes it", async () => {
    const members = ["Risk", "Depot", "Depot North", "東京"].map((name, index) => ({
      id: `m${index}`,
      name,
      capabilities: `Does work ${index}`,
    }));
    const promptFor = async (request: string) =>
      (await teamRun({ members, request, parts: [countPart("x", 0, { owner: "m9" })] }))
        .planner[0]!;
    const none = await promptFor("What is the risk of a riskier depot north-west of here?");
    expect(none).not.toContain("The goal names these members");
    expect(none).not.toContain('"items"');
    const north = await promptFor("Ask depot\nnorth about the asterisk");
    expect(north).toContain("The goal names these members: Depot North.\n");
    expect(north).toContain('Add "items":');
    expect(await promptFor("東京の箱を数えて、Risk も。")).toContain("members: Risk, 東京.\n");
  });

  it("reads a long request at once", () => {
    const members = ["Lead", "Price", "Depot North"].map((name) => ({
      id: name,
      name,
      capabilities: "x",
    }));
    for (const text of [
      "Lead ".repeat(60_000),
      `${"- ".repeat(100_000)}Price`,
      "Depot ".repeat(60_000),
      "\n Lead".repeat(40_000),
    ]) {
      const started = performance.now();
      createNamedTeamPlan(text, members);
      expect(performance.now() - started, text.slice(0, 20)).toBeLessThan(2_000);
    }
  });

  it("credits a member with the part planned for it that somebody else finished", async () => {
    const { result, asked } = await teamRun({
      request: "Count Depot West",
      members: TEAM,
      parts: [],
      options: {
        planner: {
          roles: [{ name: "Counter", description: SAME_WORK, required: true }],
          decompositionProvider: scriptedPlanner([countPart("West", 0)]),
        },
      },
    });
    expect(asked).not.toContain(id("West"));
    expect(result.status).toBe("completed");
  });

  it("says which planned parts the run's time did not reach, and not that nobody asked for them", async () => {
    const { result } = await teamRun({
      parts: FIVE,
      options: { limits: { maxWallClockMs: 200 } },
      answer: async (member) => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return `counted by ${member}`;
      },
    });
    expect(result.status).toBe("partial");
    expect(result.output).toContain('Depot Centre, "Count the crates of Depot Centre');
    expect(result.output).toContain("(maxWallClockMs)");
    expect(result.output).not.toContain("was not asked");
  });
});
