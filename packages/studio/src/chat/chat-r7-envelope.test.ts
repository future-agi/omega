import type { JsonObject } from "@omega/core";
import type { StudioRunView } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { replyOf } from "./attempts.js";

const id = "ask-1";
const tools = ["ask_agent", "ask_agent_result"] as const;
const agent = { id: "travel-desk", name: "Travel Desk" };
const running = { status: "running", steps: [] } as unknown as StudioRunView;
const succeeded = (stored: JsonObject): StudioRunView => ({ status: "succeeded", steps: [{
  kind: "agent", status: "succeeded", output: { content: "Trip notes.", toolResults: [stored] }
}] }) as unknown as StudioRunView;

const cases = [
  { status: "refused", code: "ask_refused_by_target", ok: false, open: false, runId: null },
  { status: "not_sent", code: "ask_run_limit", ok: false, open: false, runId: null },
  { status: "failed", code: "ask_target_failed", ok: false, open: false, runId: "run_desk" },
  { status: "done", code: null, ok: true, open: false, runId: "run_desk" },
  { status: "timed_out", code: "ask_timeout", ok: true, open: true, runId: "run_desk" },
  { status: "running", code: null, ok: true, open: true, runId: "run_desk" }
] as const;

describe.each(tools.flatMap((name) => cases.map((outcome) => ({ name, ...outcome }))))("the $name $status result", ({ name, status, code, ok, open, runId }) => {
  const result = { askId: "ask_lisbon", status, agent, open, ...(runId === null ? {} : { runId }), ...(code === null ? {} : { code }) };
  const ask = { status: status === "running" ? "open" : status, code, open, agentId: agent.id, agentName: agent.name, runId, sent: 1, limit: 2 };
  const events: JsonObject[] = [
    { kind: "studio.tool.started", nodeId: "trip-planner", metadata: { toolCall: { callId: id, toolName: name,
      arguments: { agent: agent.id, request: "Where did Rowan stay?" } } } },
    { kind: "studio.tool.finished", nodeId: "trip-planner", metadata: { toolCall: { callId: id, toolName: name,
      ok: true, error: null, ask, result } } }
  ];
  const stored = { id, name, ok: true, content: result };

  it.each([
    { mode: "live finish event", view: running, events },
    { mode: "finished reply with events and stored results", view: succeeded(stored), events },
    { mode: "finished reply with stored results only", view: succeeded(stored), events: [] }
  ])("projects ok by outcome for the $mode without promoting result.code to error", ({ view, events }) => {
    expect(replyOf(view, events).toolCalls).toMatchObject([{ id, name, ok, error: null, result }]);
  });
});

it("does not interpret similarly shaped results from other tools as ask outcomes", () => {
  const result = { status: "failed", code: "external_status" };
  const other = { id: "check-1", name: "check_booking", ok: true, content: result };
  expect(replyOf(succeeded(other), []).toolCalls).toMatchObject([{ id: other.id, name: other.name, ok: true, error: null, result }]);
});
