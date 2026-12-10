import { expect, it, vi } from "vitest";
import type { JsonObject, StudioRunView } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { readAskCollections } from "./read-ask-collections.js";

const at = (second: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, second)).toISOString();
const tool = (second: number, callId: string, status: "open" | "done"): { event: JsonObject } => ({
  event: { kind: "studio.tool.finished", timestamp: at(second), metadata: { toolCall: {
    callId, askId: "handle", toolName: status === "open" ? "ask_agent" : "ask_agent_result",
    ask: { status, code: null, agentId: "desk", agentName: null, runId: null, sent: 1, limit: 2, open: status === "open" }
  } } }
});

it.each([
  { scenario: "a repeat collector", later: 1, repeat: true },
  { scenario: "twenty unrelated turns", later: 20, repeat: false }
])("keeps the first settlement across $scenario", async ({ later, repeat }) => {
  const rows = Array.from({ length: later + 2 }, (_, i) => ({ id: `run-${i}`, startedAt: at(i), workflowId: "planner", workflow: {} }));
  const events = vi.fn(async (id: string) => id === "run-1" ? [tool(2, "first", "done")]
    : id === "run-2" && repeat ? [tool(3, "repeat", "done")] : []);
  const state = { devStore: { runStore: { index: { get: async (id: string) => rows.find((row) => row.id === id) }, events: { list: events } },
    threads: { runsOf: () => rows.map(({ id }) => id) }, runStoreExternal: false, policies: { get: () => ({ askPrincipal: "studio-operator" }) } } } as unknown as StudioServerState;
  const run = { id: "run-0", threadId: "thread" } as StudioRunView;
  const history = await readAskCollections(state, run, [tool(0, "send", "open")]);
  expect(history?.forAsk("handle")).toEqual({ callId: "first", afterMs: 2_000, status: "done" });
  expect(events.mock.calls).toEqual([["run-1"]]);
});
