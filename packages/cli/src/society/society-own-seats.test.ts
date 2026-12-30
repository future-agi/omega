/**
 * Each role of a named team goes to the helper that was made for it, and the model is never asked to grade the helpers.
 * Before, a role whose words another helper shared (`code-reviewer` beside `code-writer`) was put to the model before any
 * work began, one request for each such role.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  formSociety,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  SOCIETY_GOAL_PLANNER_AGENT_ID,
} from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { type SocietyCommandIo, societyCommand } from "../society-command.js";
import { createOwnSeatsProvider } from "./own-seats.js";
import { runSociety } from "./run-society.js";
import { runSocietyChatTurn } from "./society-turn.js";

/** The agent that a request for a grade names. */
const GRADES = "society-emergence-orchestrator";
const ROSTER_PLANNER = "society-roster-planner";
/** Eight roles that share their words, so that no helper is clearly ahead by its name. */
const EIGHT = [
  "code-reviewer",
  "code-writer",
  "code-tester",
  "code-planner",
  "test-reviewer",
  "test-writer",
  "plan-reviewer",
  "plan-writer",
];
/** Names with no word that the scorer reads: every helper gets the same grade. */
const SAME_GRADE = ["qa", "ux", "ml", "db", "go", "js", "ai", "pm"];

let home: string;
beforeAll(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-own-seats-"));
});
afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

/** Plans one part for each role and keeps who was asked for what. */
function teamModel(roles: readonly string[]) {
  const asked: string[] = [];
  const answer = ({ agent }: ModelRequest): string => {
    if (agent.id === ROSTER_PLANNER) return roles.join(", ");
    if (agent.id === GRADES) return JSON.stringify({ fitScore: 50, rationale: "same" });
    if (agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID)
      return JSON.stringify({
        mode: "society",
        rationale: "one part for each role",
        subtasks: roles.map((role, i) => ({
          id: `s${i + 1}`,
          objective: `do the part of ${role}`,
          role: "research",
          dependsOn: [],
          successCriterion: `the part of ${role} is done`,
        })),
      });
    return "The part is done and checked.";
  };
  const provider: ModelProvider = {
    id: "scripted-team",
    supports: ["text"],
    async generate(request) {
      asked.push(request.agent.id);
      return {
        content: answer(request),
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };
  return { provider, grades: () => asked.filter((id) => id === GRADES).length, asked };
}

/** Runs a team of `roles` and says who worked. */
async function seatsOf(roles: readonly string[], options: { readonly given?: ModelProvider } = {}) {
  const model = teamModel(roles);
  const workers = new Set<string>();
  const provider: ModelProvider = {
    ...model.provider,
    async generate(request) {
      const worker = /^worker-(.+)$/u.exec(request.agent.name)?.[1];
      if (worker !== undefined) workers.add(worker);
      return model.provider.generate(request);
    },
  };
  await runSociety(
    { text: "review the parser, its tests and the plan" },
    {
      provider,
      roles,
      depth: 0,
      budget: { maxAgents: roles.length, maxDepth: 0 },
      askMember: false,
      ...(options.given !== undefined ? { emergenceProvider: options.given } : {}),
    },
    () => undefined,
  );
  return { model, workers };
}

describe("the helpers of a named team", () => {
  it.each([
    ["share their words", EIGHT],
    ["all get the same grade", SAME_GRADE],
  ])("are not graded by the model and nobody is left out when they %s", async (_how, roles) => {
    const { model, workers } = await seatsOf(roles);
    expect(model.grades()).toBe(0);
    expect([...workers].sort()).toEqual(roles.map((role, i) => `agent-${i}-${role}`).sort());
  });

  it("each sit on the role they were made for, and a role without one takes the best that is left", async () => {
    const helpers = ["code-writer", "code-reviewer", "scout"].map((role, i) => ({
      id: `agent-${i}-${role}`,
      name: role,
      capabilities: role,
    }));
    const provider = createOwnSeatsProvider(
      // By their names the first two would sit the other way round.
      new Map([
        ["code-reviewer", "agent-0-code-writer"],
        ["code-writer", "agent-1-code-reviewer"],
      ]),
    );
    const plan = await formSociety({
      goal: "ROLE: scout\nCANDIDATE ID: agent-2-scout",
      roles: ["code-reviewer", "code-writer", "scout"].map((name) => ({ name, description: name })),
      candidates: helpers,
      provider,
      distinctMembers: true,
    });
    expect(plan.assignments.map((seat) => [seat.roleName, seat.candidateId])).toEqual([
      ["code-reviewer", "agent-0-code-writer"],
      ["code-writer", "agent-1-code-reviewer"],
      ["scout", "agent-2-scout"],
    ]);
  });

  it("still go by a bidder that the caller brings", async () => {
    let bids = 0;
    const mock = createMockEmergenceProvider();
    const given: ModelProvider = {
      ...mock,
      async generate(request) {
        bids += 1;
        return mock.generate(request);
      },
    };
    await seatsOf(EIGHT, { given });
    expect(bids).toBeGreaterThan(0);
  });

  it("are not graded in a chat turn either", async () => {
    const model = teamModel(EIGHT);
    const result = await runSocietyChatTurn({
      text: "review the parser, its tests and the plan",
      provider: model.provider,
      roles: EIGHT,
      depth: 0,
      budget: { maxAgents: 8, maxDepth: 0 },
    });
    expect(model.grades()).toBe(0);
    const members = [...result.tree.nodes.values()].flatMap((node) => node.agents);
    expect(new Set(members.map((member) => member.id)).size).toBe(8);
  });

  it.each([
    ["fixed", true],
    ["fixed", false],
    ["tree", true],
    ["tree", false],
  ])("are not graded in omega society run --route %s (--json: %s)", async (route, json) => {
    const model = teamModel(["code-reviewer", "code-writer", "code-tester"]);
    let out = "";
    let err = "";
    const io: SocietyCommandIo = {
      stdout: { write: (chunk: string) => ((out += chunk), true) },
      stderr: { write: (chunk: string) => ((err += chunk), true) },
      env: { HOME: home, OMEGA_HOME: path.join(home, ".omega") },
      workspaceRoot: home,
      isTty: false,
      resolveModel: async () => ({ ok: true, provider: model.provider }),
    };
    const args = ["run", "--goal", "review the parser", "--route", route, "--max-agents", "8"];
    const code = await societyCommand([...args, ...(json ? ["--json"] : [])], io);
    expect(code, `${out}${err}`).toBe(0);
    expect(model.asked.length).toBeGreaterThan(0);
    expect(model.grades()).toBe(0);
  });

  describe("when a script asks for the team", () => {
    afterEach(() => vi.unstubAllEnvs());

    it.each([
      ["-p", []],
      ["-p --json", ["--json"]],
    ])(
      "are not graded in omega chat %s, and all eight work",
      async (_how, flags) => {
        const team = teamModel(EIGHT);
        const workers = new Set<string>();
        let isAsked = false;
        const provider: ModelProvider = {
          ...team.provider,
          async generate(request) {
            const asked = request.messages.map(({ content }) => String(content)).join("\n");
            const worker = /^Member id: (.+)$/mu.exec(asked)?.[1];
            if (worker !== undefined) workers.add(worker);
            const hasTeam = request.tools.some((tool) => tool.name === "delegate_to_society");
            if (!hasTeam || isAsked) return team.provider.generate(request);
            isAsked = true;
            const task = "review the parser, its tests and the plan";
            return {
              content: "",
              toolCalls: [
                { id: "team-1", name: "delegate_to_society", arguments: { task, roles: EIGHT } },
              ],
            };
          },
        };
        // A one-shot shows few tools at first; here the team tool is among them.
        const env = {
          HOME: home,
          OMEGA_HOME: path.join(home, ".omega"),
          OMEGA_BRAIN_DIR: home,
          OMEGA_CHAT_TOOL_SURFACE: "full",
        };
        for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
        let out = "";
        await chatCommand(
          [
            ...[
              "--trust-directory",
              "trusted",
              "-p",
              "Use eight agents to review the parser, its tests and the plan",
            ],
            ...["--model", "scripted-team", "--dangerously-allow-all-tools", ...flags],
          ],
          {
            stdout: { write: (chunk: string) => ((out += chunk), true) },
            isTty: false,
            provider,
            workspace: home,
            env: { ...process.env, ...env, OMEGA_NO_UPDATE_CHECK: "1" },
            memory: new InMemoryMemoryStore(),
            sessionStore: new InMemoryDurableRunStore(),
          },
        );
        expect(isAsked, out).toBe(true);
        expect(team.grades()).toBe(0);
        expect(workers.size, out).toBe(8);
      },
      60_000,
    );
  });
});
