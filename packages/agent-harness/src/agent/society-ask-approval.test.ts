// Lead ruling 261 (3c): a harness society member's ask runs under the asker's memberApproval. The harness member
// asks through the society's `context.askMember`, which `runSocietyTask` offers as `ask_member` in the member's
// toolkit; the member's own runtime is built with the profile's governance, not with the society's memberApproval.
// So the ask waits for `memberApproval` itself: with settings that require approval for it, the addressee does not
// run until `approveTool` decides, and a refusal is the tool's failed result, recorded on the society's trace.
// Real core `runSociety`; the member runner runs the offered tool the way the composed runner does when its model
// calls `ask_member`; the model is scripted.

import { describe, expect, it } from "vitest";
import type { ModelRequest, SocietyRunResult, ToolApprovalDecision, ToolDefinition, ToolExecutionContext } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import { runSocietyTask } from "./society.js";

const PLAN = JSON.stringify({
  mode: "society",
  rationale: "split the note and the bug list",
  subtasks: [
    { id: "notes", objective: "Write the release note for the version that ships next", role: "explore", dependsOn: [], successCriterion: "names the version" },
    { id: "bugs", objective: "List the bugs fixed this month", role: "review", dependsOn: [], successCriterion: "a list" }
  ]
});
const VERSION_REPLY = "Version 2.4.0 ships next; it adds resumable uploads.";
const CTX = {} as ToolExecutionContext;

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");

function model(addressee: ModelRequest[]) {
  return functionModel({
    id: "harness-ask-approval",
    respond: (req) => {
      if (req.agent.id === "society-goal-planner" || req.messages.map((m) => textOf(m.content)).join("\n").includes("task decomposition planner")) return PLAN;
      if (/asks you a question/u.test(req.agent.instructions)) {
        addressee.push(req);
        return VERSION_REPLY;
      }
      return "ok";
    }
  });
}

/** The "notes" member calls the offered ask_member once, as its composed runner would; it reports the result. */
function memberRunner(results: string[]) {
  return async (task: AgentTaskInput, memberTools: readonly ToolDefinition[]): Promise<AgentTaskResult> => {
    let output = "BUGS FIXED: the upload timeout (#41).";
    const ask = memberTools.find((tool) => tool.name === "ask_member");
    if (task.goal.includes("Write the release note") && ask !== undefined) {
      const ids = (ask.inputSchema["properties"] as Record<string, { enum?: string[] }>)["memberId"]?.enum ?? [];
      try {
        output = `Release note. ${JSON.stringify(await ask.execute({ memberId: ids[0] ?? "nobody", question: "Which version ships next?" }, CTX))}`;
      } catch (error) {
        output = `Release note. The ask failed: ${error instanceof Error ? error.message : String(error)}`;
      }
      results.push(output);
    }
    return { taskId: task.taskId, status: "completed", output, turns: 1, toolCalls: 1, toolsUsed: ["ask_member"], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1 };
  };
}

const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> =>
  ({ taskId: task.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1 });
type Event = { kind: string; metadata?: Record<string, unknown> };
const refusals = (result: AgentTaskResult): Record<string, unknown>[] =>
  (((result.transcriptRef as { society: SocietyRunResult | null }).society?.trace.events ?? []) as unknown as Event[])
    .filter((e) => e.kind === "agent.society.decision" && e.metadata?.["type"] === "society-ask-member-refused")
    .map((e) => e.metadata!);

describe("harness society members ask under the society's memberApproval", () => {
  it("the ask waits for approveTool: the addressee runs only after the approval, then the member uses the reply", async () => {
    const addressee: ModelRequest[] = [];
    const results: string[] = [];
    const pending: number[] = [];
    const asked: string[] = [];
    await runSocietyTask({ taskId: "ask-approval", goal: "Ship the release note and the bug list" }, {
      runner, memberRunner: memberRunner(results), provider: model(addressee), config: { askMember: true },
      memberApproval: {
        approvalRiskThreshold: "low",
        approveTool: async (request): Promise<ToolApprovalDecision> => {
          asked.push(request.toolName);
          pending.push(addressee.length);
          await new Promise((resolve) => setTimeout(resolve, 30));
          pending.push(addressee.length);
          return { approved: true };
        }
      }
    });
    expect(asked).toEqual(["ask_member"]);
    expect(pending).toEqual([0, 0]);
    expect(addressee).toHaveLength(1);
    expect(results.join(" ")).toContain("2.4.0");
  });

  it("a refusal is the tool's failed result; the addressee never runs and the refusal is on the society's trace", async () => {
    const addressee: ModelRequest[] = [];
    const results: string[] = [];
    const result = await runSocietyTask({ taskId: "ask-refused", goal: "Ship the release note and the bug list" }, {
      runner, memberRunner: memberRunner(results), provider: model(addressee), config: { askMember: true },
      memberApproval: { approvalRiskThreshold: "low", approveTool: () => ({ approved: false, reason: "the lead says no" }) }
    });
    expect(addressee).toHaveLength(0);
    expect(results).toEqual(["Release note. The ask failed: the lead says no"]);
    expect(refusals(result)).toEqual([expect.objectContaining({ reason: "approval", tool: "ask_member", subtaskId: "notes", refusal: "the lead says no" })]);
  });

  it("without memberApproval, or at the default threshold, nobody is asked and the ask runs", async () => {
    for (const memberApproval of [undefined, { approveTool: (): ToolApprovalDecision => { throw new Error("must not be asked"); } }]) {
      const addressee: ModelRequest[] = [];
      const results: string[] = [];
      await runSocietyTask({ taskId: "ask-never", goal: "Ship the release note and the bug list" }, {
        runner, memberRunner: memberRunner(results), provider: model(addressee), config: { askMember: true },
        ...(memberApproval !== undefined ? { memberApproval } : {})
      });
      expect(addressee).toHaveLength(1);
      expect(results.join(" ")).toContain("2.4.0");
    }
  });
});
