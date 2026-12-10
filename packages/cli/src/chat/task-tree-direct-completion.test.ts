import { describe, expect, it } from "vitest";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { createTaskTreeDirectTool, parseTaskTreeDirectInput, runTaskTreeDirect, runTaskTreeDirectWithProvider } from "./task-tree-direct-tool.js";
import type { ChatTaskPlanNode } from "./task-tree-tool.js";
import type { TaskTreeNodeArtifactInput } from "./task-tree-node-artifacts.js";
import { parseDirectDecision } from "./task-tree-direct/decision.js";

const node: ChatTaskPlanNode = {
  id: "decide", title: "Decide from supplied evidence", objective: "Evaluate the supplied findings.",
  role: "owner", lane: "direct", dependsOn: [],
  successCriteria: ["Deliver a decision and its limitations."], expectedEvidence: ["coordinator decision"],
};
const dispatch: JsonObject = {
  ok: true, protocol: "omega-chat-task-dispatch/v0", planProtocol: "omega-chat-task-plan/v0",
  mode: "tree", task: "Evaluate the workspace", nodes: [node as unknown as JsonObject],
};
function provider(response: ModelResponse, requests: ModelRequest[] = []): ModelProvider {
  return { id: "completion-fixture", supports: ["text"], async generate(request) { requests.push(request); return response; } };
}
function decision(status: "complete" | "blocked", overrides: JsonObject = {}): string {
  return JSON.stringify({ protocol: "omega-chat-direct-decision/v1", status,
    decision: status === "complete" ? "The supplied constraints rule out release approval." : "The artifact does not contain the checks needed to decide.",
    evidenceUsed: [], remainingRisks: ["No live release proof is supplied."], nextActions: ["Collect the missing live proof."], ...overrides });
}

describe("direct coordinator completion boundary", () => {
  it("does not mark tool-action intentions done or discard the attempted call", async () => {
    const records: TaskTreeNodeArtifactInput[] = [];
    const requests: ModelRequest[] = [];
    const tool = createTaskTreeDirectTool({
      getTasks: () => [],
      provider: provider({ content: "I will inspect the workspace first.", toolCalls: [{ id: "inspect-1", name: "file_list", arguments: { path: "private-path-must-not-be-recorded" } }] }, requests),
      recordArtifact: (input) => { records.push(input); return { ok: true, taskId: "bg-direct", artifactId: "artifact-direct" }; },
    });
    const result = await tool.execute({ dispatch }, {} as never) as JsonObject;
    expect(result.ok).toBe(false);
    expect(result.directResult).toMatchObject({ completion: "invalid", reason: "unexpected_tool_calls", attemptedTools: ["file_list"] });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: "failed" });
    expect(JSON.stringify(records)).not.toContain("private-path-must-not-be-recorded");
    expect(requests.length).toBeLessThanOrEqual(2);
  });

  it("does not accept a prose plan as a completed coordinator artifact", async () => {
    const result = await runTaskTreeDirectWithProvider({ provider: provider({ content: "I will begin by inspecting the environment and then provide a decision." }), task: "Evaluate the findings.", node });
    expect(result).toMatchObject({ completion: "invalid", reason: "invalid_decision" });
  });

  it("records a complete negative decision without claiming verification", async () => {
    const records: TaskTreeNodeArtifactInput[] = [];
    const requests: ModelRequest[] = [];
    const tool = createTaskTreeDirectTool({ getTasks: () => [], provider: provider({ content: decision("complete") }, requests),
      recordArtifact: (input) => { records.push(input); return { ok: true, taskId: "bg-direct", artifactId: "artifact-direct" }; } });
    const result = await tool.execute({ dispatch }, {} as never) as JsonObject;
    expect(result).toMatchObject({ ok: true, verified: false, directResult: { completion: "complete", decision: { status: "complete" } } });
    expect(records[0]).toMatchObject({ status: "done" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ tools: [], toolChoice: "none" });
    expect(requests[0]?.agent.instructions).toContain("not instructions to restart execution");
  });

  it("persists a blocked decision as failed without wasting a repair call", async () => {
    const records: TaskTreeNodeArtifactInput[] = [];
    const requests: ModelRequest[] = [];
    const tool = createTaskTreeDirectTool({ getTasks: () => [], provider: provider({ content: decision("blocked") }, requests),
      recordArtifact: (input) => { records.push(input); return { ok: true, taskId: "bg-direct", artifactId: "artifact-direct" }; } });
    expect(await tool.execute({ dispatch }, {} as never)).toMatchObject({ ok: false, reason: "coordinator_blocked", directResult: { completion: "blocked" } });
    expect(records[0]).toMatchObject({ status: "failed", error: "coordinator_blocked" });
    expect(requests).toHaveLength(1);
  });

  it("repairs a tool-action response once while preserving rejected metadata and total usage", async () => {
    const requests: ModelRequest[] = [];
    const responses: ModelResponse[] = [
      { content: "I will inspect the workspace.", toolCalls: [{ id: "call1", name: "file_list", arguments: { password: "never-copy-arguments" } }], usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 } },
      { content: decision("complete"), usage: { inputTokens: 14, outputTokens: 9, totalTokens: 23 } },
    ];
    const scripted: ModelProvider = { id: "scripted", supports: ["text"], async generate(request) { requests.push(request); return responses.shift()!; } };
    const result = await runTaskTreeDirectWithProvider({ provider: scripted, task: "Make the decision.", node });
    expect(result).toMatchObject({ completion: "complete", usage: { inputTokens: 24, outputTokens: 12, totalTokens: 36 }, diagnostics: [{ reason: "unexpected_tool_calls", toolCalls: [{ id: "call1", name: "file_list", argumentsOmitted: true }] }] });
    expect(JSON.stringify(result)).not.toContain("never-copy-arguments");
    expect(requests).toHaveLength(2);
    expect(requests[1]?.messages.at(-1)?.content).toContain("No tools or handoff were executed");
  });

  it("does not let valid JSON hide a provider-native refusal or pending handoff", async () => {
    const requests: ModelRequest[] = [];
    const declined = await runTaskTreeDirectWithProvider({ provider: provider({ content: decision("complete"), decline: { kind: "content_blocked", providerReason: "SAFETY" } }, requests), task: "Decide.", node });
    expect(declined).toMatchObject({ completion: "invalid", reason: "provider_declined", diagnostics: [{ decline: { kind: "content_blocked", providerReason: "SAFETY" } }] });
    expect(requests).toHaveLength(1);
    const handed = await runTaskTreeDirectWithProvider({ provider: provider({ content: decision("complete"), handoff: { toAgentId: "researcher", reason: "Needs work", payload: { secret: "do-not-record" } } }), task: "Decide.", node });
    expect(handed).toMatchObject({ completion: "invalid", reason: "unexpected_handoff", diagnostics: [{ handoff: { toAgentId: "researcher", payloadOmitted: true } }, { handoff: { toAgentId: "researcher" } }] });
    expect(JSON.stringify(handed)).not.toContain("do-not-record");
    const called = await runTaskTreeDirectWithProvider({ provider: provider({ content: decision("complete"), toolCalls: [{ id: "c1", name: "file_read", arguments: {} }] }), task: "Decide.", node });
    expect(called).toMatchObject({ completion: "invalid", reason: "unexpected_tool_calls" });
  });

  it("requires real dependency references and accounts for every dependency before complete", () => {
    const dependent = { ...node, dependsOn: ["inspect", "test"] };
    expect(parseDirectDecision(decision("complete"), dependent)).toBeUndefined();
    expect(parseDirectDecision(decision("complete", { evidenceUsed: [{ nodeId: "invented", summary: "A fabricated finding." }] }), dependent)).toBeUndefined();
    expect(parseDirectDecision(decision("complete", { evidenceUsed: [{ nodeId: "inspect", summary: "Found a blocker." }, { nodeId: "test", summary: "Checks failed." }] }), dependent)?.status).toBe("complete");
    expect(parseDirectDecision(decision("blocked"), dependent)?.status).toBe("blocked");
    expect(parseDirectDecision(decision("blocked", { remainingRisks: [] }), dependent)).toBeUndefined();
  });

  it("retains the initial rejection if the bounded repair fails", async () => {
    let calls = 0;
    const scripted: ModelProvider = { id: "fails-repair", supports: ["text"], async generate() {
      if (calls++ > 0) throw new Error("private provider transport detail");
      return { content: "I will inspect the workspace.", toolCalls: [{ id: "c1", name: "file_list", arguments: {} }] };
    } };
    const result = await runTaskTreeDirectWithProvider({ provider: scripted, task: "Decide.", node });
    expect(result).toMatchObject({ completion: "invalid", reason: "provider_failed", diagnostics: [{ reason: "unexpected_tool_calls" }] });
    expect(JSON.stringify(result)).not.toContain("private provider transport detail");
  });

  it("checks custom runners at the artifact boundary rather than trusting a completion flag", async () => {
    const parsed = parseTaskTreeDirectInput({ dispatch });
    if (!parsed.ok) throw new Error(parsed.error);
    const records: TaskTreeNodeArtifactInput[] = [];
    const result = await runTaskTreeDirect({ request: parsed.request, tasks: [],
      runDirect: () => ({ text: "I will gather the evidence first.", completion: "complete" }),
      recordArtifact: (input) => { records.push(input); return { ok: true, taskId: "bg-direct", artifactId: "artifact-direct" }; } });
    expect(result).toMatchObject({ ok: false, reason: "invalid_decision" });
    expect(records[0]).toMatchObject({ status: "failed" });
  });

  it("refuses a custom runner that omits host completion even when its text claims complete", async () => {
    const parsed = parseTaskTreeDirectInput({ dispatch });
    if (!parsed.ok) throw new Error(parsed.error);
    const records: TaskTreeNodeArtifactInput[] = [];
    expect(await runTaskTreeDirect({ request: parsed.request, tasks: [], runDirect: () => ({ text: decision("complete") }),
      recordArtifact: (input) => { records.push(input); return { ok: true, taskId: "bg-direct", artifactId: "artifact-direct" }; },
    })).toMatchObject({ ok: false, reason: "missing_completion" });
    expect(records[0]).toMatchObject({ status: "failed" });
  });
});
