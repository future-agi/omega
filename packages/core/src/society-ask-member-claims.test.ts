/**
 * The ask tools are not tools that act (SOC-INTEGRATE, lead ruling 198 (4)).
 *
 * SOC-T2-TALK gives a model-backed member `ask_member` (and, with `delegate: true`, `delegate_to_member`);
 * SOC-T2-EMERGE degrades an answer that reports running something no successful tool call backs, and tells a
 * member with no tools so. Together, a member that asked a colleague and then wrote "I ran the benchmark" was
 * backed by its own successful `ask_member` call, and was still told "You have no tools" while holding one.
 *
 * What the tests pin, through the package entry with a scripted model (no model call leaves the process):
 * - an `ask_member` or `delegate_to_member` call that succeeded is not evidence for the execution-claim check;
 *   the reason names no ask tool as a tool the member "tried to call";
 * - a member offered the ask tools is told "You can ask other members, but you have no tools that act", and a
 *   member without them keeps "You have no tools";
 * - controls: an asking member that claims nothing stays done, and `checkExecutionClaims: false` still turns the
 *   check off.
 */
import { describe, expect, it } from "vitest";

import {
  NO_TOOLS_MEMBER_INSTRUCTION,
  runSociety,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type SocietyRuntimeOptions,
} from "./index.js";

const GOAL = "Compare SQLite and Postgres for a 50-writer-per-second internal ticketing app, then write a recommendation";
const ROLES = [
  { name: "researcher", description: "Gathers sourced facts", required: true },
  { name: "critic", description: "Checks claims for errors", required: true },
];
const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "researcher: gathers sourced facts" },
  { id: "cy", name: "Cy", capabilities: "critic: checks claims for errors" },
];
const PLAN = {
  mode: "society",
  rationale: "facts and risks are different deliverables",
  subtasks: [
    { id: "subtask-1", objective: "Compare SQLite and Postgres write throughput for this app", role: "explore", owner: "ana", dependsOn: [], successCriterion: "a figure for both databases" },
    { id: "subtask-2", objective: "List the risks of each database for this app", role: "review", owner: "cy", dependsOn: [], successCriterion: "two named risks" },
  ],
};
const ASK_ONLY = "You can ask other members, but you have no tools that act";
const CLAIM = "I ran the benchmark: SQLite sustained 12,400 writes per second and Postgres 9,800.";

interface Call { readonly member: string | undefined; readonly system: string; readonly tools: readonly string[] }

/**
 * Ana first calls `tool` (when offered) to ask Cy, then answers `anaAnswer`. Cy answers ask turns and its own
 * subtask in plain text. The planner returns PLAN.
 */
function scripted(anaAnswer: string, tool: "ask_member" | "delegate_to_member" = "ask_member"): { provider: ModelProvider; calls: Call[] } {
  const calls: Call[] = [];
  const provider: ModelProvider = {
    id: "scripted-ask-claims",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const system = [request.agent.instructions ?? "", ...request.messages.filter((m) => m.role === "system").map((m) => String(m.content))].join("\n");
      if (request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner") {
        return { content: JSON.stringify(PLAN) };
      }
      const member = /^You are agent ([^.,]+)[.,]/.exec(request.agent.instructions ?? "")?.[1];
      calls.push({ member, system, tools: request.tools.map((t) => t.name) });
      if (/asks you a question|hands you a piece of/u.test(system)) return { content: "Postgres takes many writers at once; SQLite takes one." };
      if (member === "cy") return { content: "Risks: SQLite has one writer at a time; Postgres needs a server to run." };
      if (member === "ana") {
        const answered = request.messages.some((m) => m.role === "tool");
        if (!answered && request.tools.some((t) => t.name === tool)) {
          return {
            content: "",
            toolCalls: [{
              id: "ask-1",
              name: tool,
              arguments: tool === "ask_member"
                ? { memberId: "cy", question: "Which database takes many writers at once?", context: "I am comparing write throughput." }
                : { memberId: "cy", task: "Say which database takes many writers at once.", context: "I am comparing write throughput." },
            }],
          };
        }
        return { content: anaAnswer };
      }
      return { content: `answer from ${request.agent.id}` };
    },
  };
  return { provider, calls };
}

function options(provider: ModelProvider, extra: Partial<SocietyRuntimeOptions> = {}): SocietyRuntimeOptions {
  return {
    workerProvider: provider,
    decompositionProvider: provider,
    roles: ROLES,
    maxPeerRounds: 0,
    askMember: true,
    termination: { maxWallClockMs: 60_000, perSubtaskMs: 30_000 },
    ...extra,
  };
}

const lane = (result: Awaited<ReturnType<typeof runSociety>>, id: string) => result.subtaskExecution?.find((entry) => entry.subtaskId === id);
const asked = (result: Awaited<ReturnType<typeof runSociety>>): number =>
  (result.trace.events as readonly { kind: string; message?: { metadata?: Record<string, unknown> } }[])
    .filter((event) => event.kind === "agent.message.sent" && typeof event.message?.metadata?.["askId"] === "string").length;

describe("the ask tools are not tools that act", () => {
  it("an ask_member call that succeeded does not back a claim of having run something", async () => {
    const { provider } = scripted(CLAIM);
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "ask-claim" }, options(provider));
    // The ask happened and was answered (request and response on the trace).
    expect(asked(result)).toBe(2);
    expect(lane(result, "subtask-1")?.state).toBe("degraded");
    const reason = lane(result, "subtask-1")?.failReason ?? "";
    expect(reason).toContain('reports results it says came from running something ("I ran the benchmark")');
    // The ask tool is not listed as a tool the member tried to call and that failed.
    expect(reason).not.toContain("tried to call");
    expect(reason).not.toContain("ask_member");
    expect(lane(result, "subtask-2")?.state).toBe("done");
    expect(result.status).not.toBe("completed");
  });

  it("a delegate_to_member call that succeeded does not back such a claim either", async () => {
    const { provider } = scripted(CLAIM, "delegate_to_member");
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "ask-claim-delegate" }, options(provider, { askMember: { delegate: true } }));
    expect(asked(result)).toBe(2);
    expect(lane(result, "subtask-1")?.state).toBe("degraded");
    expect(lane(result, "subtask-1")?.failReason ?? "").not.toContain("delegate_to_member");
  });

  it("a member offered the ask tools is told it can ask other members but has no tools that act", async () => {
    const { provider, calls } = scripted("SQLite takes one writer at a time and Postgres many, by the published docs.");
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "ask-note" }, options(provider));
    const ana = calls.find((call) => call.member === "ana" && call.tools.includes("ask_member"));
    expect(ana).toBeDefined();
    expect(ana?.system).toContain(`${ASK_ONLY}: you cannot run code, commands, queries or benchmarks`);
    expect(ana?.system).not.toContain(NO_TOOLS_MEMBER_INSTRUCTION);
    expect(ana?.system).toContain("Your role in this society: researcher (Gathers sourced facts).");
    // Control: asking and claiming nothing leaves the lane done.
    expect(lane(result, "subtask-1")?.state).toBe("done");
    expect(asked(result)).toBe(2);
  });

  it("with askMember false a member keeps the no-tools sentence and the claim check is unchanged", async () => {
    const { provider, calls } = scripted(CLAIM);
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "no-ask" }, options(provider, { askMember: false }));
    const ana = calls.find((call) => call.member === "ana");
    expect(ana?.tools).toEqual([]);
    expect(ana?.system).toContain(NO_TOOLS_MEMBER_INSTRUCTION);
    expect(ana?.system).not.toContain(ASK_ONLY);
    expect(asked(result)).toBe(0);
    expect(lane(result, "subtask-1")?.state).toBe("degraded");
  });

  it("checkExecutionClaims: false still leaves an asking member's claim done", async () => {
    const { provider } = scripted(CLAIM);
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "ask-claim-off" }, options(provider, { checkExecutionClaims: false }));
    expect(asked(result)).toBe(2);
    expect(lane(result, "subtask-1")?.state).toBe("done");
  });
});
