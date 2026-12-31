import { describe, expect, it } from "vitest";
import { namedTeamLead } from "./named-team-lead.js";
import {
  resumeNamedTeam,
  runNamedTeam,
  type NamedTeamMemberInput,
  type NamedTeamRunOptions,
  type NamedTeamRunResult,
  type NamedTeamSnapshot,
} from "./named-team.js";
import { InMemoryNamedTeamStore, namedTeamLoader } from "./named-team-store.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger } from "./spend-budget.js";
import type { ModelProvider, ModelRequest } from "./types.js";

const id = (n: number): string => `member_0000000${n}-aaaa-4bbb-8ccc-00000000000${n}`;
const member = (n: number, name: string, capabilities = "does its part") => ({
  id: id(n),
  name,
  capabilities,
});
interface Part {
  readonly id: string;
  readonly objective: string;
  readonly role: string;
  readonly dependsOn: readonly string[];
  readonly successCriterion: string;
  readonly owner?: string;
}
const part = (
  n: number,
  owner: number | undefined,
  role: string,
  objective: string,
  dependsOn: readonly string[] = [],
): Part => ({
  id: `subtask-${n}`,
  objective,
  role,
  dependsOn,
  successCriterion: "supplied",
  ...(owner !== undefined ? { owner: id(owner) } : {}),
});

const BOARD = [member(1, "Soil"), member(2, "Water"), member(3, "Garden chair")];
const boardPlan = (role = "package", chair: number | undefined = 3) => [
  part(1, 1, "explore", "Study the soil"),
  part(2, 2, "explore", "Study the water"),
  part(3, chair, role, "Decide from the two reports", ["subtask-1", "subtask-2"]),
];
const TRIO = [member(1, "Baker"), member(2, "Miller"), member(3, "Team lead")];
const TRIO_PLAN = [
  part(1, 1, "implement", "Write about the bread"),
  part(2, 2, "implement", "Write about the flour"),
];

type Say = (
  name: string,
  input: NamedTeamMemberInput,
) => ReturnType<NamedTeamRunOptions["executeMember"]>;
const answer: Say = async (name, input) =>
  input.kind === "integration" ? `joined by ${name}` : `${name} wrote ${input.subtaskId}`;
const hang = (input: NamedTeamMemberInput): Promise<string> =>
  new Promise((_resolve, reject) => {
    input.signal!.addEventListener("abort", () => reject(input.signal!.reason), { once: true });
  });

const planning = (plan: readonly Part[]): ModelProvider => ({
  id: "planner",
  supports: ["text"],
  async generate() {
    return {
      content: JSON.stringify({ mode: "society", rationale: "scripted", subtasks: plan }),
    };
  },
});

/** One team run from a script: what each member says, and every member call in order (`=join` marks the joining step). */
async function run(
  members: NamedTeamSnapshot["members"],
  plan: readonly Part[],
  options: { readonly say?: Say } & Partial<NamedTeamRunOptions> = {},
) {
  const { say = answer, ...rest } = options;
  const calls: string[] = [],
    objectives: string[] = [],
    inputs: NamedTeamMemberInput[] = [];
  const result = await runNamedTeam("team", "Answer the request", {
    loadTeam: async (teamId) => ({ id: teamId, name: "Team", members }),
    planner: { decompositionProvider: planning(plan) },
    executeMember: (memberId, input) => {
      const name = members.find((candidate) => candidate.id === memberId)!.name;
      calls.push(input.kind === "integration" ? `${name}=join` : name);
      objectives.push(input.objective);
      inputs.push(input);
      return say(name, input);
    },
    limits: { maxWallClockMs: 20_000, perSubtaskMs: 10_000 },
    ...rest,
  });
  return { result, calls, objectives, inputs };
}
const integrators = (result: NamedTeamRunResult): unknown[] =>
  result.trace.events.flatMap((event) =>
    event.metadata?.["type"] === "society-integrator" ? [event.metadata["memberId"]] : [],
  );

describe("who leads a named team", () => {
  const team = (members: NamedTeamSnapshot["members"], more: Partial<NamedTeamSnapshot> = {}) => ({
    members,
    ...more,
  });

  it("is the marked member, whatever the names say", () => {
    expect(namedTeamLead(team(BOARD), id(1))).toBe(id(1));
  });

  it.each([
    ["Lead", true],
    ["Rollout lead", true],
    ["garden-chair", true],
    ["gardenChair", true],
    ["Coordinator (EU)", true],
    ["Decider", true],
    ["Lead engineer", true],
    ["Chair of the board", true],
    ["Leadership coach", false],
    ["Lead generation", false],
    ["Misleading claims checker", false],
    ["Co-ordinator", true],
    ["Chair agent", true],
    ["Chair designer", false],
    ["Deputy lead", false],
    ["Vice chair", false],
    ["Assistant to the chair", false],
    ["Deputy team lead", false],
    ["Assistant to the sales lead", false],
    ["Secretary to the lead", false],
    ["Advisor to project lead", false],
    ["Not the lead", false],
    ["Vice president, team lead", true],
    ["Assistant and team lead", true],
    ["Not-for-profit lead", true],
    ["Support to customers lead", true],
    ["Мария", false],
  ])("reads the name %s as lead: %s", (name, leads) => {
    expect(namedTeamLead(team([member(1, "Writer"), member(2, name)]))).toBe(id(leads ? 2 : 1));
  });

  it("passes over a deputy that comes before the lead in the roster", () => {
    const members = [member(1, "Writer"), member(2, "Deputy lead"), member(3, "Team lead")];
    expect(namedTeamLead(team(members))).toBe(id(3));
  });

  it("prefers the title at the end of a name to one inside another member's name", () => {
    expect(
      namedTeamLead(
        team([member(1, "Writer"), member(2, "Lead engineer"), member(3, "Team lead")]),
      ),
    ).toBe(id(3));
  });

  it.each([
    ["You are the lead of this team.", true],
    ["Garden chair: weighs the reports.", true],
    ["Decides go or no-go.", true],
    ["Makes the final decision", true],
    ["Writes the page and hands it to the lead.", false],
    ["Reports to the chair", false],
    ["Finds leads for sales", false],
    ["Is not the lead.", false],
    ["You are the deputy lead of this team.", false],
  ])("reads the capabilities %s as lead: %s", (capabilities, leads) => {
    expect(namedTeamLead(team([member(1, "Writer"), member(2, "Dana", capabilities)]))).toBe(
      id(leads ? 2 : 1),
    );
  });

  it.each([
    ["Dana leads, the others study one risk each.", true],
    ["Led by Dana.", true],
    ["Lead: Dana", true],
    ["Dana is the coordinator of this team", true],
    ["Dana (chair) and Writer", true],
    ["Dana supports the lead.", false],
    ["A team that studies risks", false],
    ["Danae leads", false],
  ])("reads the team description %s as lead: %s", (description, leads) => {
    expect(namedTeamLead(team([member(1, "Writer"), member(2, "Dana")], { description }))).toBe(
      id(leads ? 2 : 1),
    );
  });

  it("reads the team's own name as it reads its description", () => {
    const members = [member(1, "Writer"), member(2, "Dana")];
    expect(namedTeamLead(team(members, { name: "Launch team, led by Dana" }))).toBe(id(2));
    expect(namedTeamLead(team(members, { name: "Lead team" }))).toBe(id(1));
  });

  it("takes the team's own lead setting, by id or name, before any word; an unknown one is passed over", () => {
    expect(namedTeamLead(team(BOARD, { metadata: { lead: id(2) } }))).toBe(id(2));
    expect(namedTeamLead(team(BOARD, { metadata: { lead: "water" } }))).toBe(id(2));
    expect(namedTeamLead(team(BOARD, { metadata: { lead: "somebody else" } }))).toBe(id(3));
    expect(namedTeamLead(team(BOARD, { metadata: { lead: 1 } }))).toBe(id(3));
  });

  it("is the first of the roster when nothing says so", () => {
    expect(
      namedTeamLead(
        team([{ id: id(1) }, { id: id(2) }] as unknown as NamedTeamSnapshot["members"]),
      ),
    ).toBe(id(1));
    expect(namedTeamLead(team([member(1, "Baker"), member(2, "Miller")]))).toBe(id(1));
  });

  it("reaches a run from the stored team's metadata", async () => {
    const store = new InMemoryNamedTeamStore(),
      scope = { orgId: "org", workspaceId: "ws" };
    await store.create(scope, {
      id: "team",
      name: "Team",
      members: TRIO.slice(0, 2),
      metadata: { lead: "Miller" },
    });
    const { calls } = await run(TRIO.slice(0, 2), [TRIO_PLAN[0]!], {
      loadTeam: namedTeamLoader(store, scope),
    });
    expect(calls).toEqual(["Baker", "Miller=join"]);
  });

  it("reaches a run from the stored team's description", async () => {
    const store = new InMemoryNamedTeamStore(),
      scope = { orgId: "org", workspaceId: "ws" };
    await store.create(scope, {
      id: "team",
      name: "Team",
      members: TRIO.slice(0, 2),
      description: "Miller leads, the others write.",
    });
    const { calls } = await run(TRIO.slice(0, 2), [TRIO_PLAN[0]!], {
      loadTeam: namedTeamLoader(store, scope),
    });
    expect(calls).toEqual(["Baker", "Miller=join"]);
  });
});

describe("a named team's lead joins the parts", () => {
  it.each([1, 3])(
    "gives the lead's own closing decision as the answer, with no further call (width %i)",
    async (maxConcurrentSubtasks) => {
      const { result, calls } = await run(BOARD, boardPlan(), { maxConcurrentSubtasks });
      expect(calls).toEqual(["Soil", "Water", "Garden chair"]);
      expect(result).toMatchObject({
        status: "completed",
        output: "Garden chair wrote subtask-3",
      });
      expect(integrators(result)).toEqual([id(3)]);
    },
  );

  it("gives the closing part to the lead when the planner named nobody for it", async () => {
    const { result, calls } = await run(
      BOARD,
      boardPlan("package", undefined).map((row) =>
        row.id === "subtask-3" ? { ...row, owner: "" } : row,
      ),
    );
    expect(calls).toEqual(["Soil", "Water", "Garden chair"]);
    expect(result.output).toBe("Garden chair wrote subtask-3");
  });

  it("gives a closing part without an owner to the lead that already wrote a part, not to a free member", async () => {
    const { result, calls } = await run(
      BOARD,
      [...boardPlan().slice(0, 2), { ...boardPlan()[2]!, owner: "" }],
      { integrator: id(1) },
    );
    expect(calls).toEqual(["Soil", "Water", "Soil"]);
    expect(result).toMatchObject({ status: "completed", output: "Soil wrote subtask-3" });
  });

  it("leaves that closing part with the lead after another member did well at the same kind of part", async () => {
    const { result, calls } = await run(BOARD, [
      part(1, 1, "package", "Bundle the soil notes"),
      part(2, 2, "explore", "Study the water"),
      { ...boardPlan()[2]!, owner: "" },
    ]);
    expect(calls).toEqual(["Soil", "Water", "Garden chair"]);
    expect(result.output).toBe("Garden chair wrote subtask-3");
  });

  it("gives the lead's text as the answer when the lead wrote the only part, whatever its kind", async () => {
    const { result, calls } = await run(TRIO, [part(1, 3, "implement", "Write the page")]);
    expect(calls).toEqual(["Team lead"]);
    expect(result).toMatchObject({ status: "completed", output: "Team lead wrote subtask-1" });
  });

  it("asks the lead to join when it wrote no part, and when the plan closes with another member's part", async () => {
    expect((await run(TRIO, TRIO_PLAN)).calls).toEqual(["Baker", "Miller", "Team lead=join"]);
    const other = await run(BOARD, boardPlan("package", 1));
    expect(other.calls).toEqual(["Soil", "Water", "Soil", "Garden chair=join"]);
    expect(other.result).toMatchObject({ status: "completed", output: "joined by Garden chair" });
  });

  it("asks a lead that closed with a review to join, telling it to keep its conclusion", async () => {
    const { result, calls, objectives } = await run(BOARD, boardPlan("review"));
    expect(calls).toEqual(["Soil", "Water", "Garden chair", "Garden chair=join"]);
    expect(objectives[3]).toContain("Keep what you concluded in your own part.");
    expect(result.status).toBe("completed");
  });

  it("puts that conclusion first and lets nobody else rewrite it when the lead cannot join", async () => {
    const { result, calls } = await run(BOARD, boardPlan("review"), {
      say: async (name, input) => {
        if (input.kind === "integration") throw new Error("the model is not reachable");
        return answer(name, input);
      },
    });
    expect(calls).toEqual(["Soil", "Water", "Garden chair", "Garden chair=join"]);
    expect(result.status).toBe("partial");
    expect(result.output).toMatch(
      /^Garden chair:\nGarden chair wrote subtask-3\n\nSoil:\nSoil wrote subtask-1\n\nWater:/,
    );
  });

  it.each([
    [
      "one more part comes after it",
      [...boardPlan(), part(4, 1, "implement", "Post the note", ["subtask-3"])],
      ["Soil", "Water", "Garden chair", "Soil", "Garden chair=join"],
    ],
    [
      "it needed only one of the reports",
      [
        ...boardPlan().slice(0, 2),
        part(3, 3, "package", "Decide from the soil report", ["subtask-1"]),
      ],
      ["Soil", "Water", "Garden chair", "Garden chair=join"],
    ],
  ])(
    "keeps the lead's finished decision when it cannot join and %s",
    async (_why, plan, expected) => {
      const { result, calls } = await run(BOARD, plan, {
        say: async (name, input) => {
          if (input.kind === "integration") throw new Error("the model is not reachable");
          return answer(name, input);
        },
      });
      expect(calls).toEqual(expected);
      expect(result.status).toBe("partial");
      expect(result.output).toMatch(
        /^Garden chair:\nGarden chair wrote subtask-3\n\nSoil:\nSoil wrote subtask-1\n\nWater:/,
      );
      expect(result.output).toContain(
        "- Garden chair could not put the parts together: it stopped with an error: the model is not reachable.",
      );
    },
  );

  it("asks one other member all the same when the lead's part did not build on anybody's", async () => {
    const { calls } = await run(BOARD, [part(1, 3, "package", "Set the frame"), boardPlan()[1]!], {
      say: async (name, input) => {
        if (name === "Garden chair" && input.kind === "integration") throw new Error("offline");
        return answer(name, input);
      },
    });
    expect(calls).toEqual(["Garden chair", "Water", "Garden chair=join", "Water=join"]);
  });

  it("still names a last part of the lead that ran and failed when another part is missing too", async () => {
    const { result, calls } = await run(
      BOARD,
      [
        part(1, 3, "explore", "Set the frame"),
        { ...part(2, 2, "explore", "Study the water"), successCriterion: 'contains exactly "wet"' },
        part(3, 3, "implement", "Send the letter", ["subtask-1", "subtask-2"]),
      ],
      {
        say: async (name, input) => {
          if (input.subtaskId === "subtask-3") throw new Error("the post office is closed");
          return answer(name, input);
        },
      },
    );
    expect(calls).toEqual(["Garden chair", "Water", "Garden chair", "Garden chair=join"]);
    expect(result.output).toContain("Partly done: 1 of 3 parts is finished.");
    expect(result.output).toContain(
      '- Garden chair, "Send the letter": it stopped with an error: the post office is closed.',
    );
  });

  it("lets the lead join what is there when a part it waited for is missing", async () => {
    const { result, calls } = await run(BOARD, boardPlan(), {
      say: async (name, input) => {
        if (name === "Water") throw new Error("no water data");
        return answer(name, input);
      },
    });
    expect(calls).toEqual(["Soil", "Water", "Garden chair=join"]);
    expect(result.status).toBe("partial");
    expect(result.output).toBe(
      [
        "joined by Garden chair",
        "",
        "Partly done: 1 of 2 parts is finished.",
        '- Water, "Study the water": it stopped with an error: no water data.',
        "To finish, run the team again.",
      ].join("\n"),
    );
  });

  it("asks one member that finished when the lead's own part failed, and says so", async () => {
    const { result, calls, objectives } = await run(
      TRIO,
      [
        part(1, 3, "explore", "Set the frame"),
        part(2, 1, "implement", "Write about the bread"),
        part(3, 2, "implement", "Write about the flour"),
      ],
      {
        say: async (name, input) => {
          if (name === "Team lead") throw new Error("out of quota");
          return answer(name, input);
        },
      },
    );
    expect(calls).toEqual(["Team lead", "Baker", "Miller", "Baker=join"]);
    expect(objectives[3]).toContain("Team lead leads this team but did not finish.");
    expect(result.status).toBe("partial");
    expect(result.output).toContain(
      "Baker put the finished parts together in place of Team lead, who leads the team.",
    );
    expect(integrators(result)).toEqual([id(1)]);
  });

  it("asks at most one other member when the lead cannot join, then gives the parts in order under their names", async () => {
    const second = await run(TRIO, TRIO_PLAN, {
      say: async (name, input) => {
        if (name === "Team lead") throw new Error("out of quota");
        return answer(name, input);
      },
    });
    expect(second.calls).toEqual(["Baker", "Miller", "Team lead=join", "Baker=join"]);
    expect(second.result.status).toBe("partial");
    expect(second.result.output).toMatch(
      /^joined by Baker\n\nPartly done: every part is finished, but the lead did not put them together\.\n- Team lead could not put the parts together: it stopped with an error: out of quota\./,
    );
    expect(integrators(second.result)).toEqual([id(3), id(1)]);

    const nobody = await run(TRIO, TRIO_PLAN, {
      say: async (name, input) => {
        if (input.kind === "integration") throw new Error("out of quota");
        return answer(name, input);
      },
    });
    expect(nobody.calls).toEqual(["Baker", "Miller", "Team lead=join", "Baker=join"]);
    expect(nobody.result.status).toBe("partial");
    expect(nobody.result.output).toMatch(
      /^Baker:\nBaker wrote subtask-1\n\nMiller:\nMiller wrote subtask-2\n\nPartly done:/,
    );
  });

  it("gives the second member only the time that is left, and asks nobody when none is left or the run was stopped", async () => {
    const limitOf = async (maxWallClockMs: number) => {
      const limits: string[] = [];
      const { result, calls } = await run(TRIO, TRIO_PLAN, {
        limits: { maxWallClockMs, perSubtaskMs: 1_000 },
        say: (name, input) => {
          if (input.kind !== "integration") return answer(name, input);
          input.signal.addEventListener("abort", () => limits.push(input.signal.reason.message), {
            once: true,
          });
          return hang(input);
        },
      });
      expect(result.status).toBe("partial");
      return { result, calls, ms: limits.map((text) => Number(/(\d+)ms/.exec(text)![1])) };
    };
    const [some, none] = await Promise.all([limitOf(1_800), limitOf(900)]);
    expect(some!.calls.slice(2)).toEqual(["Team lead=join", "Baker=join"]);
    expect(some!.ms[0]).toBe(1_000);
    expect(some!.ms[1]).toBeLessThanOrEqual(800);
    expect(none!.calls.slice(2)).toEqual(["Team lead=join"]);
    expect(integrators(none!.result)).toEqual([id(3)]);

    const stop = new AbortController();
    const stopped = await run(TRIO, TRIO_PLAN, {
      signal: stop.signal,
      say: async (name, input) => {
        if (input.kind !== "integration") return answer(name, input);
        stop.abort(new Error("stopped by a person"));
        throw new Error("no answer");
      },
    });
    expect(stopped.calls.slice(2)).toEqual(["Team lead=join"]);
    expect(integrators(stopped.result)).toEqual([id(3)]);
  });

  it("streams the joining step under the member that does it", async () => {
    const heard: string[] = [];
    await run(TRIO, TRIO_PLAN, {
      onModelStreamEvent: (event, context) => {
        heard.push(`${context.ns.join("/")} ${(event as { delta?: string }).delta}`);
      },
      say: async (name, input) => {
        await input.onModelStreamEvent?.(
          { type: "text.delta", delta: input.kind } as never,
          { turn: 1, model: "m" } as never,
        );
        if (name === "Team lead") throw new Error("out of quota");
        return answer(name, input);
      },
    });
    expect(heard.filter((line) => line.endsWith("integration"))).toEqual([
      `member:${id(3)} integration`,
      `member:${id(1)} integration`,
    ]);
  });

  it("chooses the same member again after a crash while joining, so a host that keeps its members' answers pays for one join", async () => {
    const kept = new Map<string, string>();
    let paidJoins = 0,
      crash = true;
    const say: Say = async (name, input) => {
      const key = JSON.stringify([name, input.subtaskId, input.attempt]),
        known = kept.get(key);
      if (known !== undefined) return known;
      if (input.kind === "integration") paidJoins += 1;
      const text = await (answer(name, input) as Promise<string>);
      kept.set(key, text);
      if (input.kind === "integration" && crash) return hang(input); // paid and kept, but the process dies before the team hears it
      return text;
    };
    const controller = new AbortController();
    const first = run(TRIO, TRIO_PLAN, { say, signal: controller.signal });
    await expect.poll(() => paidJoins).toBe(1);
    controller.abort(new Error("the process stopped"));
    await first;
    crash = false;
    const second = await run(TRIO, TRIO_PLAN, { say });
    expect(second.calls).toEqual(["Baker", "Miller", "Team lead=join"]);
    expect(second.result).toMatchObject({ status: "completed", output: "joined by Team lead" });
    expect(paidJoins).toBe(1);
  });
});

describe("what a named team says about a part that is not finished", () => {
  const PAIR = [member(1, "Sums"), member(2, "Page writer")];
  const PAIR_PLAN = [
    part(1, 1, "explore", "Work out the sums"),
    part(2, 2, "implement", "Write the note"),
  ];
  const failing = (
    say: (input: NamedTeamMemberInput) => ReturnType<Say>,
    options: Partial<NamedTeamRunOptions> = {},
  ) =>
    run(PAIR, PAIR_PLAN, {
      ...options,
      say: (name, input) => (name === "Page writer" ? say(input) : answer(name, input)),
    });
  const clean = (text: string): void => {
    expect(text).not.toMatch(
      /member_0000|subtask-|roster|worker executor|integrated|offspring|\dms/,
    );
  };

  it("asks a real member to join and never uses a made-up one", async () => {
    const { result, calls } = await failing(async () => {
      throw new Error("the file server did not answer");
    });
    expect(calls).toEqual(["Sums", "Page writer", "Sums=join"]);
    expect(JSON.stringify(result.trace)).not.toContain("offspring");
    expect(result.status).toBe("partial");
    expect(result.output).toBe(
      [
        "joined by Sums",
        "",
        "Partly done: 1 of 2 parts is finished.",
        '- Page writer, "Write the note": it stopped with an error: the file server did not answer.',
        "To finish, run the team again.",
      ].join("\n"),
    );
    clean(result.output);
  });

  it("says that the person denied the step, and gives the joining member the same words", async () => {
    let joiner: NamedTeamMemberInput | undefined;
    const started = await run(PAIR, PAIR_PLAN, {
      say: async (name, input) => {
        if (input.kind === "integration") joiner = input;
        if (name !== "Page writer") return answer(name, input);
        const decision = await input.approveTool({
          toolName: "send_mail",
          toolCallId: "c1",
          arguments: {},
        } as never);
        return decision.approved ? "sent" : "May I send the page?";
      },
    });
    expect(started.result.status).toBe("waiting");
    const result = await resumeNamedTeam(started.result.pendingApproval!.approvalId, {
      approved: false,
    });
    const reason = "the person who was asked denied a step it needed (send_mail)";
    expect(result.status).toBe("partial");
    expect(result.output).toContain(
      `- Page writer, "Write the note": ${reason}.\nTo finish, run the team again and allow the denied step`,
    );
    clean(result.output);
    if (joiner?.kind !== "integration") throw new Error("nobody joined");
    expect(joiner.integration.unfinishedSubtasks.map((row) => row.reason)).toEqual([reason]);
    expect(joiner.integration.parts[1]!.failReason).toBe(reason);
  });

  it("says that nobody answered the approval in time", async () => {
    const started = await failing(
      async (input) => {
        if (input.kind === "integration") return "joined";
        await input.approveTool({
          toolName: "send_mail",
          toolCallId: "c1",
          arguments: {},
        } as never);
        return "nobody allowed it";
      },
      { limits: { maxWallClockMs: 20_000, perSubtaskMs: 300 } },
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    const result = await resumeNamedTeam(started.result.pendingApproval!.approvalId, {
      approved: true,
    });
    expect(result.output).toContain(
      '- Page writer, "Write the note": nobody answered its request to allow a step (send_mail), so it did not finish within 1 second.',
    );
  });

  it("counts a part as done when only the command it was told to run is missing from its answer", async () => {
    const { result, calls } = await run(
      TRIO,
      [
        TRIO_PLAN[0]!,
        {
          ...TRIO_PLAN[1]!,
          successCriterion:
            'The draft is removed by running exactly "rm -f draft-north.md" and "ls"',
        },
      ],
      {
        say: async (name, input) =>
          name === "Miller" ? "The report is written and the draft is gone." : answer(name, input),
      },
    );
    expect(result.status).toBe("completed");
    expect(result.output).toBe("joined by Team lead");
    expect(calls).toEqual(["Baker", "Miller", "Team lead=join"]);
  });

  it("names a member that ran out of time, one that ended incomplete, one that said nothing and one without the exact text", async () => {
    const late = await failing(hang, { limits: { maxWallClockMs: 20_000, perSubtaskMs: 300 } });
    expect(late.result.output).toContain(
      '- Page writer, "Write the note": it did not finish within 1 second.',
    );
    const incomplete = await failing(async () => ({
      output: "I ran out of room.",
      status: "failed",
    }));
    expect(incomplete.result.output).toContain(
      '"Write the note": it said that its part is not complete ("I ran out of room").',
    );
    const silent = await failing(async () => " ");
    expect(silent.result.output).toContain('"Write the note": it gave no answer.');
    const quoted = await run(PAIR, [
      PAIR_PLAN[0]!,
      { ...PAIR_PLAN[1]!, successCriterion: 'the answer contains exactly "all clear"' },
    ]);
    expect(quoted.result.output).toContain(
      '"Write the note": its answer does not contain the exact text the plan asked for: "all clear".',
    );
    const long = await run(PAIR, [
      PAIR_PLAN[0]!,
      {
        ...PAIR_PLAN[1]!,
        successCriterion: `the answer contains exactly "${"clear ".repeat(300)}"`,
      },
    ]);
    expect(long.result.output).toMatch(/the plan asked for: "(?:clear ){33}…\.\n/);
    for (const { result, calls } of [late, incomplete, silent, quoted]) {
      expect(calls).toEqual(["Sums", "Page writer", "Sums=join"]);
      expect(result.status).toBe("partial");
      clean(result.output);
    }
  });

  it("hides a credential in a member's error or last words from the reader and from every other member", async () => {
    const key = `sk-proj-${"Q7".repeat(16)}`,
      token = "m9".repeat(12),
      password = "correct-horse";
    const text = `connect postgres://admin:${password}@db.example:5432/app refused, key ${key}, Authorization: Bearer ${token}`;
    const coloured = text.replace("sk-proj", "sk-\u001b[31mproj");
    const secrets = new RegExp(`${password}|(?:Q7){4}|(?:m9){4}`);
    // The member that fails is the first, so that the next one also reads what the team remembers of it.
    const says: readonly ((input: NamedTeamMemberInput) => ReturnType<Say>)[] = [
      async () => Promise.reject(new Error(text)),
      async () => Promise.reject(new Error(coloured)),
      async () => ({ output: text, status: "failed" }),
    ];
    for (const say of says) {
      const { result, calls, inputs } = await run(PAIR, PAIR_PLAN, {
        say: (name, input) => (name === "Sums" ? say(input) : answer(name, input)),
      });
      expect(calls).toEqual(["Sums", "Page writer", "Page writer=join"]);
      expect(result.output).toContain("connect postgres://");
      expect(result.output).toContain("db.example:5432/app refused, key [redacted]");
      expect(result.output).not.toMatch(secrets);
      const joining = inputs[2]!;
      if (joining.kind !== "integration") throw new Error("nobody joined");
      expect(joining.integration.parts[0]!.failReason).toContain("db.example");
      expect(joining.integration.unfinishedSubtasks[0]!.reason).toContain("db.example");
      expect(JSON.stringify(inputs.slice(1))).not.toMatch(secrets);
    }
    const joining = await run(TRIO, TRIO_PLAN, {
      say: async (name, input) => {
        if (input.kind === "integration") throw new Error(text);
        return answer(name, input);
      },
    });
    expect(joining.result.output).toContain("Team lead could not put the parts together");
    expect(joining.result.output).not.toMatch(secrets);
    expect(JSON.stringify(joining.inputs)).not.toMatch(secrets);
  });

  it.each([
    [
      "GET https://files.example/a?X-Amz-Date=1&X-Amz-Signature=SECRET&x=2 gave 403",
      "GET https://files.example/a?X-Amz-Date=1&X-Amz-Signature=[redacted]&x=2 gave 403",
    ],
    ["bad header Set-Cookie: session=SECRET; Path=/", "bad header Set-Cookie: [redacted]"],
    ["sent bearer SECRET and got 401", "sent bearer [redacted] and got 401"],
    [
      "postgres://admin:ab/SECRET@db.example/app refused",
      "postgres://admin:[redacted]@db.example/app refused",
    ],
    ["key sk-proj-SEC\u200bRET refused", "key [redacted] refused"],
    // Nothing to hide here.
    ["no session cookie: sign in again", "no session cookie: sign in again"],
    [
      "GET http://registry.example:4873/@omega/core gave 404",
      "GET http://registry.example:4873/@omega/core gave 404",
    ],
    ["no bearer authentication-was-configured", "no bearer authentication-was-configured"],
  ])("hides what looks like a credential in %s", async (template, shown) => {
    const thrown = template.replace("SEC", "Zq81LmPw55").replace("RET", "TrXv02Kd93");
    const { result, inputs } = await failing(async (input) => {
      if (input.kind === "integration") return "joined";
      throw new Error(thrown);
    });
    expect(result.output).toContain(`"Write the note": it stopped with an error: ${shown}.\n`);
    expect(JSON.stringify([inputs[2], result.trace])).not.toMatch(/Zq81LmPw55|TrXv02Kd93/);
  });

  describe("when an error or an answer is not a text", () => {
    const key = `sk-proj-${"Q7".repeat(16)}`;
    // What `Object.assign(new Error(...), await response.json())` makes of a server's answer.
    const holding = (message: unknown): Error => Object.assign(new Error("400"), { message });
    const bare = Object.assign(Object.create(null) as object, { code: 7 });
    const unreadable = Object.defineProperty(new Error("x"), "message", {
      get: () => {
        throw new Error("not readable");
      },
    });

    it.each<[string, unknown, string]>([
      [
        "a list",
        holding(["town is missing", "days must be a number"]),
        "it stopped with an error: town is missing, days must be a number",
      ],
      ["an object", holding({ code: 7 }), "it stopped with an error that gives no reason"],
      ["a number", holding(42), "it stopped with an error: 42"],
      ["an empty list", holding([]), "it stopped with an error that gives no reason"],
      [
        "an object without a prototype",
        holding(bare),
        "it stopped with an error that gives no reason",
      ],
      ["a symbol", holding(Symbol("ink")), "it stopped with an error: Symbol(ink)"],
      ["not readable", unreadable, "it stopped with an error that gives no reason"],
      [
        "no Error but an object",
        { message: "no ink", status: 500 },
        "it stopped with an error: no ink",
      ],
      ["no Error and without a prototype", bare, "it stopped with an error that gives no reason"],
      ["no Error but a list", ["no ink", "no paper"], "it stopped with an error: no ink, no paper"],
      ["nothing", undefined, "it stopped with an error that gives no reason"],
      [
        "a list that holds a key",
        holding([`key ${key} refused`]),
        "it stopped with an error: key [redacted] refused",
      ],
    ])("joins the finished parts when a member's error is %s", async (_kind, error, reason) => {
      const { result, calls, inputs } = await failing(async (input) => {
        if (input.kind === "integration") return "joined";
        throw error;
      });
      expect(calls).toEqual(["Sums", "Page writer", "Sums=join"]);
      expect(result.status).toBe("partial");
      expect(result.output).toContain(
        `joined by Sums\n\nPartly done: 1 of 2 parts is finished.\n- Page writer, "Write the note": ${reason}.\n`,
      );
      const joining = inputs[2]!;
      if (joining.kind !== "integration") throw new Error("nobody joined");
      expect(joining.integration.parts[1]!.failReason).toBe(reason);
      expect(result.output + JSON.stringify([joining, result.trace])).not.toMatch(/Q7Q7|\[object /);
    });

    it.each<[string, unknown, string]>([
      ["a list of parts", [{ type: "text", text: "no room left" }], ' ("no room left")'],
      ["a list of texts", ["no room", key], ' ("no room, [redacted]")'],
      [
        "a list with its thinking",
        [
          { type: "reasoning", text: "so" },
          { type: "text", text: "no room left" },
        ],
        ' ("no room left")',
      ],
      ["an object", { left: 0 }, ""],
      ["missing", undefined, ""],
    ])(
      "joins the finished parts when a failed member's output is %s",
      async (_kind, output, said) => {
        const { result, calls } = await failing(async (input) =>
          input.kind === "integration" ? "joined" : { output: output as string, status: "failed" },
        );
        expect(calls).toEqual(["Sums", "Page writer", "Sums=join"]);
        expect(result.status).toBe("partial");
        expect(result.output).toContain(
          `"Write the note": it said that its part is not complete${said}.`,
        );
        // The program that started the team still gets what the member gave.
        expect(result.memberResults[JSON.stringify([id(2), "subtask-2", 1])]!.output).toEqual(
          output,
        );
      },
    );

    it.each<[string, unknown, string]>([
      [
        "a list of parts",
        [
          { type: "text", text: "page one" },
          { type: "text", text: "page two" },
        ],
        "page one\npage two",
      ],
      [
        "a list of parts of a model's answer",
        [{ type: "output_text", text: "page one", annotations: [] }, { text: "page two" }, "end"],
        "page one\npage two\nend",
      ],
      [
        "a model's answer with its thinking",
        [
          { type: "thinking", thinking: "hmm", signature: "s" },
          { type: "redacted_thinking", data: "x" },
          { type: "reasoning", text: "so" },
          { type: "text", text: "page one" },
        ],
        "page one",
      ],
      [
        "a list of a text and something else",
        [
          { type: "text", text: "see the table" },
          { type: "json", value: { pages: 2 } },
        ],
        '[{"type":"text","text":"see the table"},{"type":"json","value":{"pages":2}}]',
      ],
      [
        "a list of thinking, a text and something else",
        [
          { type: "reasoning", text: "so" },
          { type: "text", text: "see the table" },
          { type: "json", value: { pages: 2 } },
        ],
        '[{"type":"text","text":"see the table"},{"type":"json","value":{"pages":2}}]',
      ],
      [
        "a list of objects with more than a text",
        [{ text: "ink", page: 2 }],
        '[{"text":"ink","page":2}]',
      ],
      [
        "a list of another kind of part with a text",
        [{ type: "table", text: "pages", rows: [2] }],
        '[{"type":"table","text":"pages","rows":[2]}]',
      ],
      ["an object", { page: "one" }, '{"page":"one"}'],
      ["a number", 42, "42"],
    ])(
      "gives the lead a finished member's answer as text when it is %s",
      async (_kind, output, text) => {
        const { result, inputs } = await run(PAIR, PAIR_PLAN, {
          say: async (name, input) =>
            name === "Page writer" || input.kind === "integration"
              ? { output: output as string, status: "completed" }
              : answer(name, input),
        });
        expect(result).toMatchObject({ status: "completed", output: text });
        const joining = inputs[2]!;
        if (joining.kind !== "integration") throw new Error("nobody joined");
        expect(joining.integration.parts[1]).toMatchObject({ state: "done", artifact: text });
        expect(result.memberResults[JSON.stringify([id(2), "subtask-2", 1])]!.output).toEqual(
          output,
        );
      },
    );

    it("lets the lead join when its own finished part is no text", async () => {
      const { result, calls, inputs } = await run(PAIR, PAIR_PLAN, {
        say: async (name, input) =>
          name === "Sums" && input.kind === "subtask"
            ? { output: { sum: 3 } as never, status: "completed" }
            : answer(name, input),
      });
      expect(calls).toEqual(["Sums", "Page writer", "Sums=join"]);
      expect(result).toMatchObject({ status: "completed", output: "joined by Sums" });
      const joining = inputs[2]!;
      if (joining.kind !== "integration") throw new Error("nobody joined");
      expect(joining.integration.parts[0]!.artifact).toBe('{"sum":3}');
    });

    it("says that a member gave no answer when it completed without one, or returned nothing", async () => {
      const loop: Record<string, unknown> = {};
      loop["self"] = loop;
      const UNREADABLE = "it gave no answer that can be read as text";
      for (const [nothing, reason] of [
        [{ status: "completed" }, "it gave no answer"],
        [{ status: "completed", output: [] }, UNREADABLE],
        [{ status: "completed", output: {} }, UNREADABLE],
        [{ status: "completed", output: [{ type: "thinking", thinking: "hmm" }] }, UNREADABLE],
        [{ status: "completed", output: loop }, UNREADABLE],
        [undefined, "it stopped with an error: Member returned no result"],
      ] as const) {
        const { result } = await failing(async (input) =>
          input.kind === "integration" ? "joined" : (nothing as never),
        );
        expect(result.status).toBe("partial");
        expect(result.output).toContain(`"Write the note": ${reason}.`);
      }
    });

    it("asks the next member to join when the lead fails that way while joining", async () => {
      const fails: readonly (() => ReturnType<Say>)[] = [
        async () => Promise.reject(holding(["no ink", "no paper"])),
        async () => ({ output: [{ type: "text", text: "no ink" }] as never, status: "failed" }),
      ];
      for (const fail of fails) {
        const { result, calls } = await run(TRIO, TRIO_PLAN, {
          say: (name, input) => (name === "Team lead" ? fail() : answer(name, input)),
        });
        expect(calls).toEqual(["Baker", "Miller", "Team lead=join", "Baker=join"]);
        expect(result.status).toBe("partial");
        expect(result.output).toMatch(
          /^joined by Baker\n[^]*Team lead could not put the parts together: it [^]*no ink/,
        );
      }
    });

    it.each<[string, unknown]>([
      ["is no Error", bare],
      ["is an Error whose message is no text", holding(["no ink"])],
    ])(
      "returns what is finished when the run is stopped with a reason that %s",
      async (_kind, reason) => {
        const stop = new AbortController();
        const { result } = await failing(
          (input) => {
            setTimeout(() => stop.abort(reason), 20);
            return hang(input);
          },
          { signal: stop.signal },
        );
        expect(result.output).toContain("Sums wrote subtask-1");
        expect(result.memberResults[JSON.stringify([id(2), "subtask-2", 1])]).toMatchObject({
          status: "cancelled",
        });
      },
    );
    // What a member makes of a server's refusal: `throw { status: response.status, headers: ..., body: ... }`.
    const cookie = ["Zq81LmPw55", "TrXv02Kd93"].join("");
    const refusal = {
      status: 503,
      headers: { "set-cookie": `session=${cookie}; HttpOnly; Path=/` },
      connectionString: cookie,
      body: { error: "busy" },
    };
    const NO_REASON = "it stopped with an error that gives no reason";
    const throws = (error: unknown) => (): never => {
      throw error;
    };
    const ends = (status: "failed" | "cancelled", output: unknown) => () => ({
      status,
      output: output as string,
    });
    it.each<[string, () => { status: "failed" | "cancelled"; output: string }, string]>([
      ["throws it", throws(refusal), NO_REASON],
      [
        "throws it with a message",
        throws({ ...refusal, message: "busy" }),
        "it stopped with an error: busy",
      ],
      ["throws it as the message", throws({ message: refusal }), NO_REASON],
      ["throws it in a list", throws([refusal]), NO_REASON],
      [
        "throws it in a list with a text",
        throws(["busy", refusal]),
        "it stopped with an error: busy",
      ],
      ["throws an Error with it as the message", throws(holding(refusal)), NO_REASON],
      [
        "fails with it as the output",
        ends("failed", refusal),
        "it said that its part is not complete",
      ],
      [
        "fails with it in a list with a text",
        ends("failed", [{ type: "text", text: "busy" }, refusal]),
        'it said that its part is not complete ("busy")',
      ],
      ["is cancelled with it as the output", ends("cancelled", [refusal]), "it was cancelled"],
    ])("passes no field of a server's refusal on when a member %s", async (_kind, end, reason) => {
      const { result, inputs } = await failing(async (input) =>
        input.kind === "integration" ? "joined" : end(),
      );
      expect(result.status).toBe("partial");
      expect(result.output).toContain(`"Write the note": ${reason}.\n`);
      expect(inputs[2]!.kind).toBe("integration");
      expect(JSON.stringify([result.output, inputs, result.trace])).not.toContain(cookie);
    });

    it("keeps no field of an object that is no Error in memberResults, thrown or as the reason of a stop", async () => {
      const thrown = await failing(async () => throws(refusal)());
      const stop = new AbortController();
      const stopped = await failing(
        (input) => {
          setTimeout(() => stop.abort(refusal), 20);
          return hang(input);
        },
        { signal: stop.signal },
      );
      for (const { result } of [thrown, stopped]) {
        const row = result.memberResults[JSON.stringify([id(2), "subtask-2", 1])];
        expect(row).toMatchObject({ error: "[object Object]" });
        expect(JSON.stringify(result)).not.toContain(cookie);
      }
    });

    it("runs a roster whose names or capabilities are not texts", async () => {
      const members = [
        { id: id(1), name: 42, capabilities: ["adds"] },
        { id: id(2), name: "Page writer", capabilities: ["writes", "Decides what goes out"] },
      ] as unknown as NamedTeamSnapshot["members"];
      expect(namedTeamLead({ members })).toBe(id(2));
      const { result } = await run(members, PAIR_PLAN, {
        planner: {
          decompositionProvider: planning(PAIR_PLAN),
          roles: [{ name: "any", description: "any", required: false }],
        },
        say: async (_name, input) => {
          if (input.kind === "integration") return "joined";
          throw new Error(`no answer from ${id(1)}`);
        },
      });
      expect(result.output).toContain(
        '- 42, "Work out the sums": it stopped with an error: no answer from 42.\n',
      );
    });
  });

  it("gives the cause of a time-out inside a member's work, and its own limit only when that ended the part", async () => {
    const inner = await failing(async () => {
      throw new Error("the file server timed out after 300ms while listing files");
    });
    expect(inner.result.output).toContain(
      '"Write the note": it stopped with an error: the file server timed out after 300ms while listing files.',
    );
    // A member that hears the limit and reports back instead of throwing.
    const told = await failing(
      async (input) => {
        if (input.kind === "integration") return "joined";
        await hang(input).catch(() => undefined);
        return { output: "", status: "cancelled" };
      },
      { limits: { maxWallClockMs: 20_000, perSubtaskMs: 300 } },
    );
    expect(told.result.output).toContain('"Write the note": it did not finish within 1 second.');
  });

  it("does not say that a part never started when its answer looks like a failed call, or its error is empty", async () => {
    for (const start of ["executor-error:", "worker-error:"]) {
      const { result } = await failing(async (input) =>
        input.kind === "integration" ? "joined" : `${start} seen 12 times in the log`,
      );
      expect(result.output).toContain(
        '"Write the note": its answer reads like the error of a failed call, so it does not count as finished.',
      );
    }
    const empty = await failing(async () => {
      throw new Error("");
    });
    expect(empty.result.output).toContain(
      '"Write the note": it stopped with an error that gives no reason.',
    );
  });

  it("keeps line breaks and escape codes of names, parts and errors out of its sentences", async () => {
    const red = (text: string): string => `\u001b[31m${text}\u001b[0m\u0007`;
    const members = [member(1, "Sums"), member(2, `Page\n${red("writer")}`)];
    const { result } = await run(
      members,
      [PAIR_PLAN[0]!, { ...PAIR_PLAN[1]!, objective: `Write\n${red("the note")}` }],
      {
        say: async (name, input) => {
          if (name !== "Sums") throw new Error(`${red("no")}\nink at ${id(2)}`);
          return answer(name, input);
        },
      },
    );
    expect(result.output).toContain(
      '- Page writer, "Write the note": it stopped with an error: no ink at Page writer.\n',
    );
    // The plan's quoted text arrives as JSON, which leaves this escape code as it is.
    const quoted = await run(PAIR, [
      PAIR_PLAN[0]!,
      { ...PAIR_PLAN[1]!, successCriterion: `the answer contains exactly "\u009b31mall clear"` },
    ]);
    expect(quoted.result.output).toContain('the exact text the plan asked for: "all clear".\n');
  });

  it("gives a member id in a host's error as the member's name", async () => {
    const { result } = await failing(async () => {
      throw new Error(`${id(2)} has no computer`);
    });
    expect(result.output).toContain("it stopped with an error: Page writer has no computer.");
  });

  it("names the limit that kept a part from starting, and still lets the lead join what is left", async () => {
    const rounds = await run(BOARD, boardPlan(), { limits: { maxRounds: 1 } });
    expect(rounds.calls).toEqual(["Soil", "Water", "Garden chair=join"]);
    expect(rounds.result.output).toContain(
      "it did not start, because the run reached its limit of 1 round (maxRounds).\nTo finish, raise that limit and run the team again.",
    );
    const runs = await run(BOARD, boardPlan(), { limits: { maxSubtaskRuns: 1 } });
    expect(runs.calls).toEqual(["Soil", "Garden chair=join"]);
    expect(runs.result.output).toContain(
      '- Water, "Study the water": it did not start, because the run reached its limit of 1 part (maxSubtaskRuns).',
    );
    clean(rounds.result.output + runs.result.output);
  });

  it("asks nobody when no time is left, and gives the finished parts", async () => {
    const { result, calls } = await failing(hang, { limits: { maxWallClockMs: 700 } });
    expect(calls).toEqual(["Sums", "Page writer"]);
    expect(result.status).toBe("partial");
    expect(result.output).toMatch(
      /^Sums:\nSums wrote subtask-1\n\nPartly done: 1 of 2 parts is finished\./,
    );
    expect(result.output).toContain(
      "Nobody put the parts together: no time was left on the run's clock.",
    );
  });

  it("asks the stand-in inside the team's shared spend budget: a spent budget pays for no further model call", async () => {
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
        // The third call is the lead's: it joins with an empty answer.
        generate: async () => ({
          content: ++paid === 3 ? "" : "a finished part",
          usage: { inputTokens: 100, outputTokens: 100 },
        }),
      },
      ledger,
    );
    const { result, calls } = await run(TRIO, TRIO_PLAN, {
      say: async (_name, input) =>
        (
          await model.generate({
            messages: [{ role: "user", content: input.objective }],
            maxOutputTokens: 100,
          } as unknown as ModelRequest)
        ).content,
    });
    expect(calls).toEqual(["Baker", "Miller", "Team lead=join", "Baker=join"]);
    expect(paid).toBe(3);
    expect(ledger.snapshot().totalTokens).toBe(600);
    expect(result.status).toBe("partial");
    expect(result.output).toMatch(
      /^Baker:\na finished part\n\nMiller:\na finished part\n\nPartly done: /,
    );
    expect(result.output).toContain(
      "- Baker could not put the parts together: it stopped with an error: ",
    );
    clean(result.output);
  });

  it("is failed, not partly done, when nothing is finished", async () => {
    for (const say of [
      async (): Promise<string> => {
        throw new Error("offline");
      },
      async (): Promise<string> => "",
    ]) {
      const { result, calls } = await run(PAIR, PAIR_PLAN, { say });
      expect(calls).toEqual(["Sums", "Page writer"]);
      expect(result.status).toBe("failed");
      expect(result.output).toMatch(
        /^Not done: no part is finished\.\n- Sums, "Work out the sums": /,
      );
      clean(result.output);
    }
  });
});
