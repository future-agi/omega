import { describe, expect, it } from "vitest";
import { createSocietyRunLimiter, onSocietyRunTurn } from "./society-run-limiter.js";
import { runSocietyTree } from "./society-tree.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const PLAN_TOKENS = 100;
const MEMBER_TOKENS = 400;

/** What the first two calls (who takes the role, and the plan) cost with `dearStart`: a member's is expected to cost as much. */
const DEAR_START_TOKENS = 9_000;
/** A budget that leaves room for one call at a time after a dear start. */
const DEAR_START_BUDGET = 27_500;

/** Plans `parts` a team, answers each part, and keeps when each call started and what was used. */
function model(
  delayMs: (kind: "plan" | "member", index: number) => number = () => 5,
  parts: readonly string[] = ["left", "right"],
  dearStart = false,
) {
  const calls: Array<"plan" | "member"> = [];
  let used = 0;
  let running = 0;
  let most = 0;
  const provider: ModelProvider = {
    id: "stub",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const plan = request.agent.id === "society-goal-planner";
      const kind = plan ? "plan" : "member";
      const index = calls.push(kind) - 1;
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, delayMs(kind, index)));
      running -= 1;
      const dear = dearStart && index < 2;
      const totalTokens = dear ? DEAR_START_TOKENS : plan ? PLAN_TOKENS : MEMBER_TOKENS;
      const outputTokens = dear ? DEAR_START_TOKENS - 200 : 20;
      used += totalTokens;
      return {
        content: plan
          ? JSON.stringify({
              mode: "society",
              rationale: "two sides",
              subtasks: parts.map((id) => ({
                id,
                objective: `${id} side of the ${id} wall`,
                role: "research",
                dependsOn: [],
                successCriterion: "done",
              })),
            })
          : "a finished part",
        usage: { inputTokens: totalTokens - outputTokens, outputTokens, totalTokens },
      } as ModelResponse;
    },
  };
  return { provider, calls, used: () => used, most: () => most };
}

const candidates = [0, 1].map((i) => ({
  id: `m${i}`,
  name: `Member ${i}`,
  capabilities: "worker work",
}));
const charter = (goal: string, tokens?: number, depthRemaining = 1) => ({
  goal,
  successCriteria: ["done"],
  budget: { steps: 40, depthRemaining, ...(tokens !== undefined ? { tokens } : {}) },
  authorityScope: [],
});

function run(stub: ReturnType<typeof model>, teams: number, tokens?: number, width = 4) {
  return runSocietyTree(charter("the whole", tokens, 2), candidates as never, { quorum: 1 }, {
    spanOfControl: 64,
    initialSubSocietyCharters: Array.from({ length: teams }, (_, i) => charter(`team ${i}`)),
    runtimeOptions: {
      workerProvider: stub.provider,
      decompositionProvider: stub.provider,
      roles: [{ name: "Worker", description: "works", required: true }],
      runLimiter: createSocietyRunLimiter(width),
    },
  } as never);
}

describe("a society tree with a token budget", () => {
  it("ends within the budget and about one call per running member, with finished parts", async () => {
    const stub = model();
    // As much as twelve plans cost.
    const budget = 1_200;
    const result = await run(stub, 12, budget);
    expect(stub.used()).toBeGreaterThanOrEqual(budget);
    expect(stub.used()).toBeLessThanOrEqual(budget + 4 * MEMBER_TOKENS);
    const plans = stub.calls.filter((kind) => kind === "plan").length;
    expect(stub.calls.length - plans).toBeGreaterThanOrEqual(2);
    expect(plans).toBeLessThanOrEqual(5);
    expect(result.usage?.subtreeTokens).toBe(stub.used());
  });

  it("finishes the parts of the teams it has begun before it plans new ones", async () => {
    const stub = model();
    await run(stub, 12, 1_000_000);
    // Width 4: the first four plans, then members whenever one waits.
    expect(stub.calls.slice(0, 4)).toEqual(["plan", "plan", "plan", "plan"]);
    expect(stub.calls.slice(0, 12).filter((kind) => kind === "member").length).toBeGreaterThan(3);
    expect(stub.calls.lastIndexOf("plan")).toBeGreaterThan(stub.calls.indexOf("member") + 8);
  });

  it("without a budget asks in the same order and as wide as before", async () => {
    const plain = model();
    await run(plain, 12);
    // First come, first served: all twelve teams plan before the first member's turn.
    expect(plain.calls.slice(0, 12)).toEqual(Array.from({ length: 12 }, () => "plan"));
    expect(plain.most()).toBe(4);
  });

  it("ends, within the same bound, when calls fail and some are slow", async () => {
    const stub = model((_kind, index) => (index % 5 === 0 ? 60 : 3));
    const { generate } = stub.provider;
    let asked = 0;
    stub.provider.generate = async (request) => {
      asked += 1;
      if (asked % 4 === 0) throw new Error("the model failed");
      return generate(request);
    };
    await run(stub, 12, 3_000);
    expect(stub.used()).toBeLessThanOrEqual(3_000 + 4 * MEMBER_TOKENS);
  });
});

describe("a member that waits for its budget longer than its time limit", () => {
  it("is not timed out: the wait is not its work", async () => {
    const parts = ["roof", "cellar", "garden", "kitchen", "stairs", "garage"];
    // A member is expected to cost what the first calls did, so they start with one at a time and the last ones wait
    // longer than a member may work.
    const stub = model((kind) => (kind === "member" ? 150 : 1), parts, true);
    const result = await runSocietyTree(
      charter("the whole", DEAR_START_BUDGET),
      candidates as never,
      { quorum: 1 },
      {
        runtimeOptions: {
          workerProvider: stub.provider,
          decompositionProvider: stub.provider,
          roles: [{ name: "Worker", description: "works", required: true }],
          maxConcurrentSubtasks: parts.length,
          maxPeerRounds: 0,
          roleSource: "fixed",
          termination: { perSubtaskMs: 400 },
        },
      } as never,
    );
    // The first call scores who takes the role.
    expect(stub.calls.slice(1)).toEqual(["plan", ...parts.map(() => "member")]);
    expect(stub.most()).toBeLessThan(parts.length / 2 + 1);
    expect(result.rootResult.succeeded).toBe(true);
  });
});

describe("a member killed at its time limit whose call never ends", () => {
  it("gives its room back: the others work, and the society ends", async () => {
    const parts = ["roof", "cellar", "garden", "kitchen"];
    const stub = model(() => 1, parts, true);
    const { generate } = stub.provider;
    const result = await runSocietyTree(
      charter("the whole", DEAR_START_BUDGET),
      candidates as never,
      { quorum: 1 },
      {
        runtimeOptions: {
          workerProvider: {
            ...stub.provider,
            generate: (request: ModelRequest) =>
              JSON.stringify(request.messages).includes("subtask roof")
                ? new Promise<ModelResponse>(() => undefined)
                : generate(request),
          },
          decompositionProvider: stub.provider,
          roles: [{ name: "Worker", description: "works", required: true }],
          maxConcurrentSubtasks: parts.length,
          maxPeerRounds: 0,
          roleSource: "fixed",
          termination: { perSubtaskMs: 200 },
        },
      } as never,
    );
    // The call that scores who takes the role, and the three other parts.
    expect(stub.calls.filter((kind) => kind === "member")).toHaveLength(4);
    const { unfinishedSubtasks } = result.rootResult.runResult;
    expect(unfinishedSubtasks?.map((part) => part.subtaskId)).toEqual(["roof"]);
  }, 20_000);
});

describe("turns with startedTeamsFirst", () => {
  const order = async (startedTeamsFirst: boolean): Promise<string[]> => {
    const limiter = createSocietyRunLimiter(1, { startedTeamsFirst });
    const seen: string[] = [];
    const step = (name: string, startsTeam: boolean) =>
      onSocietyRunTurn({ limiter, startsTeam }, async () => {
        seen.push(name);
        await Promise.resolve();
      });
    await Promise.all([
      step("plan 1", true),
      step("plan 2", true),
      step("member 1", false),
      step("plan 3", true),
      step("member 2", false),
    ]);
    return seen;
  };
  it("gives a waiting turn to a team that has begun, in order", async () => {
    expect(await order(true)).toEqual(["plan 1", "member 1", "member 2", "plan 2", "plan 3"]);
  });
  it("gives turns in the order they were asked for when it is off", async () => {
    expect(await order(false)).toEqual(["plan 1", "plan 2", "member 1", "plan 3", "member 2"]);
  });
});
