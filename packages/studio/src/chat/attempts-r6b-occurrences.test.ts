import type { JsonObject } from "@omega/core";
import type { StudioRunView } from "@omega/studio-protocol";
import { expect, it } from "vitest";
import { replyOf } from "./attempts.js";

const id = "provider-reuses-id";
const outcome = (status: string, extra: JsonObject = {}): JsonObject => ({
  status, open: false, agentId: "desk", agentName: "Travel Desk", runId: null, code: null, sent: 1, limit: 1, ...extra
});
const event = (kind: string, toolName: string, fields: JsonObject): JsonObject => ({
  kind, nodeId: "planner", metadata: { toolCall: { callId: id, toolName, ...fields } }
});
const started = (name: string, args: JsonObject) => event("studio.tool.started", name, { arguments: args });
const finished = (name: string, ask: JsonObject, result: JsonObject) => event("studio.tool.finished", name, { ok: true, ask, result });
const planned = (turn: number, name: string, args: JsonObject): JsonObject => ({
  kind: "workflow.model.stream", nodeId: "planner", turn, metadata: { chat: { toolCall: { id, name, arguments: args } } }
});
const view = (results: JsonObject[]) => ({ status: "succeeded", output: null, steps: [{
  kind: "agent", status: "succeeded", output: { content: "Finished.", toolResults: results }
}] }) as unknown as StudioRunView;
const stored = (name: string, content: JsonObject): JsonObject => ({ id, name, ok: true, content });

it("keeps the unsent question on the limit occurrence when two sends share a provider call id", () => {
  const first = { request: "What is the confirmed Porto seat?" };
  const second = { request: "Which Lisbon hotel is in budget?" };
  const answer = { answer: "Seat 8A." };
  const limited = { status: "not_sent", code: "ask_run_limit" };
  const { toolCalls } = replyOf(view([stored("ask_agent", answer), stored("ask_agent", limited)]), [
    planned(0, "ask_agent", first), started("ask_agent", first), finished("ask_agent", outcome("done"), answer),
    planned(1, "ask_agent", second), started("ask_agent", second), finished("ask_agent", outcome("not_sent", limited), limited)
  ]);
  expect(toolCalls.find((call) => call.ask?.status === "not_sent")?.arguments).toEqual(second);
  expect(toolCalls.map((call) => [call.id, call.arguments, call.result])).toEqual([[id, first, answer], [id, second, limited]]);
});

it("keeps a handle send and its collector as separate persisted calls with the same provider id", () => {
  const send = { request: "Which train?", wait: "handle" };
  const handle = { askId: "rail-handle" };
  const open = { ...handle, status: "timed_out", open: true };
  const answer = { ...handle, status: "done", answer: "Take the 10:00 train." };
  const { toolCalls } = replyOf(view([stored("ask_agent", open), stored("ask_agent_result", answer)]), [
    started("ask_agent", send), finished("ask_agent", outcome("timed_out", { open: true }), open),
    started("ask_agent_result", handle), event("studio.tool.finished", "ask_agent_result", {
      ok: true, ask: outcome("done"), result: answer, collects: { callId: id, afterMs: 1000 }
    })
  ]);
  expect(toolCalls.map(({ id, name, arguments: args, result }) => [id, name, args, result])).toEqual([
    [id, "ask_agent", send, { ...open, open: false, collectedBy: { callId: id, afterMs: 1000, status: "done" } }],
    [id, "ask_agent_result", handle, answer]
  ]);
});

it("retains separate outcomes for repeated ids recorded in a single result batch without tool events", () => {
  const first = { answer: "Seat 8A." };
  const second = { status: "not_sent", code: "ask_run_limit" };
  const { toolCalls } = replyOf(view([stored("ask_agent", first), stored("ask_agent", second)]), []);
  expect(toolCalls.map(({ result }) => result)).toEqual([first, second]);
});
