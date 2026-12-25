// Omega chat's teams and its delegate_to_society tool take core's defaults for a planner's chain (core's
// requireChainReason, on above a width of 1; chat runs 4 members at a time unless told otherwise):
//   - a chain the planner gives WITH its one-sentence chainReason (the planner is asked for one) runs as planned;
//   - a chain WITHOUT it is not used: that team runs the runtime's fallback lanes, the turn is not failed for it, and the
//     answer says why (the fixed-society turn's SOCIETY_CHAIN_WITHOUT_REASON_NOTE; the delegate tool's
//     `chain-without-reason` diagnostic beside `planSubstituted: true`);
//   - `requireChainReason: false` (runSociety's option, and the cooperative delegate tool's) runs such a chain as planned.
// Only the model is scripted: core's real society engine runs.
import { describe, expect, it } from "vitest";
import { EchoModelProvider, createRecordedWorkerProvider, type JsonValue, type ModelProvider, type ToolExecutionContext } from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import { runSociety } from "./run-society.js";
import { PLAIN_CHAIN_WITHOUT_REASON_NOTE, PLAIN_PLAN_SUBSTITUTED_NOTE } from "./plain-team-notes.js";
import { runSocietyChatTurn, SOCIETY_CHAIN_WITHOUT_REASON_NOTE, SOCIETY_PLAN_SUBSTITUTED_NOTE } from "./society-turn.js";
import { createCooperativeDelegateSocietyTool } from "../chat/delegate-society-wiring.js";
import type { SocietyEvent } from "./contract.js";

/** Two steps, the second needing the first: a chain. */
const CHAIN = [
  { id: "work", objective: "Do the requested work", role: "implement", dependsOn: [], successCriterion: "work done" },
  { id: "check", objective: "Check the work against the request", role: "review", dependsOn: ["work"], successCriterion: "work checked" },
];
const REASON = "The check reads the finished work, so it cannot start before the work is done.";

/** The planner's reply: the chain, with its chainReason when `reason` is given. */
function chainPlan(reason?: string): string {
  return JSON.stringify({ mode: "society", rationale: "do the work, then check it", ...(reason !== undefined ? { chainReason: reason } : {}), subtasks: CHAIN });
}

/** The echo model, except that it answers the society planner with `plan`. */
function planningProvider(plan: string): ModelProvider {
  const echo = new EchoModelProvider();
  return {
    id: echo.id,
    supports: ["text"],
    async generate(request) {
      if (request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner") return { content: plan };
      return echo.generate(request);
    },
  };
}

/** The objectives the members were handed (`agent.start` events). */
const startedObjectives = (events: readonly SocietyEvent[]): string[] =>
  events.flatMap((event) => (event.kind === "agent.start" && event.task !== undefined ? [event.task] : []));

describe("omega chat's teams (runSociety): a planner's chain at the default width", () => {
  it("without its reason, is not used by default: the fallback lanes run, the run is not stopped early, and the result says the chain had no reason", async () => {
    const events: SocietyEvent[] = [];
    const result = await runSociety({ text: "summarize the release notes" }, {
      provider: planningProvider(chainPlan()), emergenceProvider: createMockEmergenceProvider(), depth: 0,
    }, (event) => events.push(event));
    expect(result.planSubstituted).toBe(true);
    expect(result.chainWithoutReason).toBe(true);
    expect(result.stoppedEarly).toBeUndefined();
    expect(startedObjectives(events)).not.toContain("Do the requested work");
  });

  it("with its reason, runs as planned", async () => {
    const events: SocietyEvent[] = [];
    const result = await runSociety({ text: "summarize the release notes" }, {
      provider: planningProvider(chainPlan(REASON)), emergenceProvider: createMockEmergenceProvider(), depth: 0,
    }, (event) => events.push(event));
    expect(result.planSubstituted).toBeUndefined();
    expect(result.chainWithoutReason).toBeUndefined();
    expect(startedObjectives(events)).toContain("Do the requested work");
  });

  it("without its reason and requireChainReason false, runs as planned", async () => {
    const events: SocietyEvent[] = [];
    const result = await runSociety({ text: "summarize the release notes" }, {
      provider: planningProvider(chainPlan()), emergenceProvider: createMockEmergenceProvider(), depth: 0, requireChainReason: false,
    }, (event) => events.push(event));
    expect(result.planSubstituted).toBeUndefined();
    expect(result.chainWithoutReason).toBeUndefined();
    expect(startedObjectives(events)).toContain("Do the requested work");
  });
});

describe("a fixed-society chat turn whose planner gave a chain without its reason", () => {
  it("returns the fallback lanes' answer as a deliverable, with the substituted-plan note and the note that says the chain had no reason", async () => {
    const result = await runSocietyChatTurn({ text: "summarize the release notes", provider: planningProvider(chainPlan()), depth: 0 });
    expect(result.planSubstituted).toBe(true);
    expect(result.deliverable).not.toBe(false);
    expect(result.execution?.outcome).toBe("returned");
    expect(SOCIETY_CHAIN_WITHOUT_REASON_NOTE).toBe("_Note: the plan that came back was a chain (each step waiting on the one before it) without the planner's reason why its steps could not run side by side, so it was not used._");
    expect(result.text.endsWith(`${SOCIETY_PLAN_SUBSTITUTED_NOTE}\n\n${SOCIETY_CHAIN_WITHOUT_REASON_NOTE}`)).toBe(true);
  });

  it("for a person at a terminal, carries both notes in plain words", async () => {
    const result = await runSocietyChatTurn({ text: "summarize the release notes", provider: planningProvider(chainPlan()), depth: 0, plainNotes: true });
    expect(result.text.endsWith(`${PLAIN_PLAN_SUBSTITUTED_NOTE}\n\n${PLAIN_CHAIN_WITHOUT_REASON_NOTE}`)).toBe(true);
    expect(PLAIN_CHAIN_WITHOUT_REASON_NOTE).toContain("gave no reason, so it was not used");
  });

  it("with its reason, carries neither note", async () => {
    const result = await runSocietyChatTurn({ text: "summarize the release notes", provider: planningProvider(chainPlan(REASON)), depth: 0 });
    expect(result.planSubstituted).toBeUndefined();
    expect(result.text).not.toContain(SOCIETY_PLAN_SUBSTITUTED_NOTE);
  });
});

describe("chat's delegate_to_society: a planner's chain at chat's width", () => {
  const CTX = {} as unknown as ToolExecutionContext;
  const run = async (plan: string, requireChainReason?: boolean): Promise<Record<string, JsonValue>> => {
    const tool = createCooperativeDelegateSocietyTool({
      provider: createRecordedWorkerProvider([]),
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: planningProvider(plan),
      ...(requireChainReason !== undefined ? { requireChainReason } : {}),
    });
    return (await tool.execute({ task: "summarize the release notes" }, CTX)) as Record<string, JsonValue>;
  };
  const codes = (result: Record<string, JsonValue>): string[] =>
    ((result["decompositionDiagnostics"] ?? []) as { code: string }[]).map((diagnostic) => diagnostic.code);

  it("without its reason, is not used by default: the answer says planSubstituted and carries the chain-without-reason diagnostic", async () => {
    const result = await run(chainPlan());
    expect(result["planSubstituted"]).toBe(true);
    expect(codes(result)).toContain("chain-without-reason");
  });

  it("with its reason, runs as planned", async () => {
    const result = await run(chainPlan(REASON));
    expect(result["planSubstituted"]).toBeUndefined();
    expect(codes(result)).not.toContain("chain-without-reason");
  });

  it("without its reason and requireChainReason false, runs as planned", async () => {
    const result = await run(chainPlan(), false);
    expect(result["planSubstituted"]).toBeUndefined();
    expect(codes(result)).not.toContain("chain-without-reason");
  });
});
