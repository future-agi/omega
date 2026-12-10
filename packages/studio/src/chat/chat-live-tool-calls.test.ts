// A chat reply's tool calls while its run works: `GET .../chat` lists each call from the run's own Studio tool call
// events (`studio.tool.started`, then `studio.tool.finished`) as it starts and finishes, with its name, its arguments
// as the event kept them and, for an ask, the ask's own outcome (`ask`, core's askOutcome). The agent step's stored
// results still decide ok, result and error once the step has them. Hand-built events; the agents are invented.
import type { JsonObject } from "@omega/core";
import type { StudioRunView } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { StudioSecretValues } from "../http/redaction.js";
import { replyOf } from "./attempts.js";

const OPEN_ASK = { status: "timed_out", code: "ask_timeout", agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2, runId: null, open: true };
const OPEN_RESULT: JsonObject = {
  askId: "ask_0001", status: "timed_out", agent: { id: "travel-desk", name: "Travel Desk" }, code: "ask_timeout", open: true,
  message: "Travel Desk was working when Trip Planner stopped waiting.", asks: { sent: 1, limit: 2 }
};
const toolEvent = (kind: "studio.tool.started" | "studio.tool.finished", toolCall: JsonObject): JsonObject => ({
  kind, timestamp: "2026-11-25T10:00:00.000Z", workflowId: "w", workflowRunId: "wr_1", traceId: "tr_1", nodeId: "agent", nodeKind: "agent",
  metadata: { toolCall: { source: "model", tag: "writes", ...toolCall } }
});
const started = (callId: string, toolName: string, args: JsonObject, extra: JsonObject = {}) =>
  toolEvent("studio.tool.started", { callId, toolName, arguments: args, ...extra });
const finished = (callId: string, toolName: string, extra: JsonObject) => toolEvent("studio.tool.finished", { callId, toolName, durationMs: 100, ...extra });
const running = { id: "run-1", status: "running", steps: [{ nodeId: "agent", kind: "agent", status: "running", superstep: 0, startedAt: "t", input: "x" }], output: null } as unknown as StudioRunView;
const ASK_ARGS = { agent: "travel-desk", request: "Find Rowan Vale's past Lisbon trips." };

describe("a running chat reply lists its tool calls from the run's tool call events", () => {
  it("a call that started is listed with its arguments and no outcome", () => {
    const reply = replyOf(running, [started("ask-1", "ask_agent", ASK_ARGS)]);
    expect(reply.status).toBe("running");
    expect(reply.toolCalls).toEqual([{ id: "ask-1", name: "ask_agent", arguments: ASK_ARGS, ok: null, result: null, error: null }]);
  });

  it("an ask that finished carries its outcome: a wait that ended is timed_out and open", () => {
    const reply = replyOf(running, [started("ask-1", "ask_agent", ASK_ARGS), finished("ask-1", "ask_agent", { ok: true, error: null, result: OPEN_RESULT, ask: OPEN_ASK })]);
    expect(reply.toolCalls).toEqual([{ id: "ask-1", name: "ask_agent", arguments: ASK_ARGS, ok: true, result: OPEN_RESULT, error: null, ask: OPEN_ASK }]);
  });

  it("the recorded ask status determines ok when the result body has no status", () => {
    const refused = { ...OPEN_ASK, status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll", open: false };
    const done = { ...OPEN_ASK, status: "done", code: null, runId: "run_travel_1", open: false };
    const limit = { ...OPEN_ASK, status: "not_sent", code: "ask_run_limit", sent: 2, open: false };
    const reply = replyOf(running, [
      started("a1", "ask_agent", { agent: "payroll", request: "Allowance?" }), finished("a1", "ask_agent", { ok: true, error: null, result: {}, ask: refused }),
      started("a2", "ask_agent", ASK_ARGS), finished("a2", "ask_agent", { ok: true, error: null, result: {}, ask: done }),
      started("a3", "lookup_order", { order_id: "A-1001" }), finished("a3", "lookup_order", { ok: true, error: null, result: { found: true } }),
      started("a4", "ask_agent", ASK_ARGS), finished("a4", "ask_agent", { ok: true, error: null, result: {}, ask: limit })
    ]);
    expect(reply.toolCalls.map((call) => [call.id, call.name, call.ok, call.ask?.status])).toEqual([
      ["a1", "ask_agent", false, "refused"], ["a2", "ask_agent", true, "done"], ["a3", "lookup_order", true, undefined], ["a4", "ask_agent", false, "not_sent"]
    ]);
    expect(Object.hasOwn(reply.toolCalls[2]!, "ask")).toBe(false);
  });

  it("a call both streamed and evented is listed once, with the streamed arguments", () => {
    const streamed: JsonObject = { kind: "workflow.model.stream", nodeId: "agent", turn: 0, modelStream: { kind: "model.stream.tool_call" },
      metadata: { chat: { toolCall: { id: "ask-1", name: "ask_agent", arguments: ASK_ARGS } } } };
    const reply = replyOf(running, [streamed, started("ask-1", "ask_agent", ASK_ARGS), finished("ask-1", "ask_agent", { ok: true, error: null, result: OPEN_RESULT, ask: OPEN_ASK })]);
    expect(reply.toolCalls).toHaveLength(1);
    expect(reply.toolCalls[0]).toMatchObject({ id: "ask-1", arguments: ASK_ARGS, ok: true, ask: { status: "timed_out", open: true } });
  });

  it("the step's stored results decide ok, result and error, and the ask outcome stays", () => {
    const done = { ...running, status: "succeeded", steps: [{ nodeId: "agent", kind: "agent", status: "succeeded", superstep: 0, startedAt: "t", endedAt: "t", input: "x",
      output: { content: "Booked nothing.", toolResults: [{ id: "ask-1", name: "ask_agent", ok: true, content: OPEN_RESULT }] } }] } as unknown as StudioRunView;
    const reply = replyOf(done, [started("ask-1", "ask_agent", ASK_ARGS), finished("ask-1", "ask_agent", { ok: true, error: null, result: { studioTruncated: true }, ask: OPEN_ASK })]);
    expect(reply.toolCalls).toEqual([{ id: "ask-1", name: "ask_agent", arguments: ASK_ARGS, ok: true, result: OPEN_RESULT, error: null, ask: OPEN_ASK }]);
  });

  it("arguments the content lane dropped are null; masked values stay masked while the reply streams", () => {
    const secrets = new StudioSecretValues(["s3cr3t-allowance-code"]);
    const reply = replyOf(running, [
      toolEvent("studio.tool.started", { callId: "a1", toolName: "ask_agent" }),
      started("a2", "ask_agent", { agent: "payroll", request: "Use s3cr3t-allowance-code." })
    ], secrets);
    expect(reply.toolCalls.map((call) => call.arguments)).toEqual([null, expect.any(Object)]);
    expect(JSON.stringify(reply.toolCalls)).not.toContain("s3cr3t-allowance-code");
  });
});
