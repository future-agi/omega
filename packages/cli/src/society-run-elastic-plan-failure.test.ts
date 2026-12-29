/**
 * An elastic run whose planner stalled waited for minutes, then ran one member, and its report did not say why. The
 * planning call has a time limit of its own now, and `plan.failure` in `--json`, the Plan line and stderr say what was
 * wrong with it, in the words of the society tree's planner.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";
import {
  runElasticSocietyChatTurn,
  SOCIETY_ELASTIC_WHOLE_TASK_NOTE,
  type ElasticChatTurnInput,
} from "./society/elastic-turn.js";

type Planner = (request: ModelRequest) => Promise<string>;
const WORK = "Both ways are explained, with one example for each of them.";
const never: Planner = () => new Promise(() => undefined);

function model(plan: Planner, member: () => string = () => WORK) {
  const calls = { planner: 0, member: 0 };
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request) {
      const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      if (request.agent.id === "elastic-decomposer") {
        calls.planner += 1;
        return { content: await plan(request), usage };
      }
      calls.member += 1;
      return { content: member(), usage };
    },
  };
  return { calls, provider };
}
const turn = (provider: ModelProvider, more: Partial<ElasticChatTurnInput> = {}) =>
  runElasticSocietyChatTurn({
    text: "Explain both ways",
    provider,
    splitByParts: true,
    deadlineMs: 20_000,
    ...more,
  });

let home: string;
beforeAll(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-elastic-plan-"));
  await import("./society/member-copies-runtime.js");
}, 120_000);
afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("the planner of an elastic society", () => {
  it("is not waited for past its time, also when it does not heed the stop", async () => {
    const { calls, provider } = model(never);
    const startedAt = Date.now();
    const result = await turn(provider, { planningTimeoutMs: 100 });
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(result.planFailure).toMatchObject({
      kind: "timeout",
      reason: "the planning call failed: no plan came back within 0.1 s",
      seconds: expect.any(Number),
    });
    expect(result.elasticPlan?.members).toBe(1);
    expect(result.text).toBe(`${WORK}\n\n${SOCIETY_ELASTIC_WHOLE_TASK_NOTE}`);
    expect(result.deliverable).toBe(true);
    expect(calls).toEqual({ planner: 1, member: 1 });
  });

  it("gets at most half of the time of the run", async () => {
    const result = await turn(model(never).provider, { deadlineMs: 2_000 });
    expect(result.planFailure?.kind).toBe("timeout");
    expect(result.planFailure?.seconds).toBeLessThan(1.5);
    expect(result.text).toContain(WORK);
  });

  it("is not asked again after it was too slow", async () => {
    let tries = 0;
    const { calls, provider } = model(never, () => {
      tries += 1;
      if (tries === 1) throw new Error("connection reset");
      return WORK;
    });
    const result = await turn(provider, { planningTimeoutMs: 100 });
    expect(result.text).toContain(WORK);
    expect(calls).toEqual({ planner: 1, member: 2 });
  });

  it("has its failure in the result of a run that was stopped later", async () => {
    const provider: ModelProvider = {
      id: "scripted-model",
      supports: ["text"],
      generate: ({ agent }) =>
        agent.id === "elastic-decomposer"
          ? Promise.reject(new Error("the planner is not available"))
          : new Promise(() => undefined),
    };
    const result = await turn(provider, { deadlineMs: 500 });
    expect(result.deliverable).toBe(false);
    expect(result.planFailure?.kind).toBe("provider_error");
    expect(result.elasticPlan?.members).toBe(1);
  });

  it("has no failure when it says that there is one part, or many", async () => {
    for (const parts of [["all of it"], ["one", "two"]]) {
      const result = await turn(model(async () => JSON.stringify(parts)).provider);
      expect(result).not.toHaveProperty("planFailure");
      expect(result.elasticPlan?.members).toBe(parts.length);
    }
  });
});

describe("omega society run --route elastic without a split", () => {
  async function run(plan: Planner, ...args: string[]) {
    let [out, err] = ["", ""];
    const io: SocietyCommandIo = {
      stdout: { write: (chunk: string) => ((out += chunk), true) },
      stderr: { write: (chunk: string) => ((err += chunk), true) },
      env: { HOME: home, OMEGA_HOME: path.join(home, ".omega") },
      workspaceRoot: home,
      isTty: false,
      resolveModel: async () => ({ ok: true, provider: model(plan).provider }),
    };
    const goal = ["--goal", "Explain both ways", "--route", "elastic"];
    return { code: await societyCommand(["run", ...goal, ...args], io), out, err };
  }
  const secret = ["sk", "live", "51HxT9aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789"].join("_");

  it.each<[string, Planner, string, string]>([
    [
      "its call failed",
      () => Promise.reject(Object.assign(new Error(`no such route ${secret}`), { status: 400 })),
      "provider_error",
      "the planning call failed: no such route",
    ],
    [
      "its reply named no part",
      async () => "I would rather not split this.",
      "no_usable_parts",
      "the planner's reply named no usable part",
    ],
  ])("says that %s", async (_what, plan, kind, reason) => {
    const { code, out, err } = await run(plan, "--json");
    const report = JSON.parse(out) as {
      deliverable: boolean;
      plan: { members: number; failure: { kind: string; reason: string } };
      usage: { inputTokens: number };
    };
    expect([code, report.deliverable]).toEqual([0, true]);
    expect(report.plan).toMatchObject({ members: 1, failure: { kind } });
    expect(report.plan.failure.reason).toContain(reason);
    expect(err).toContain(`society run: the goal was not split among members: ${reason}`);
    expect(out + err).not.toContain(secret);
    const text = await run(plan);
    expect(text.out).toMatch(/^ {2}Plan {8}: 1 member of 8 allowed, not split: the plan/mu);
  });

  it("says nothing of the kind about a run that was split", async () => {
    const { out, err } = await run(async () => '["one way", "the other way"]', "--json");
    expect(JSON.parse(out)).toMatchObject({ plan: { members: 2 } });
    expect(out + err).not.toContain("failure");
    expect(err).not.toContain("not split");
  });
});
