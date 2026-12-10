import { expect, it, vi } from "vitest";
import type { JsonObject, StudioRunView } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { readAskCollections } from "./read-ask-collections.js";

it("does not read collection evidence from another principal's native run on the same thread", async () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 9, 22, 10, 0, seconds)).toISOString();
  const sender = { id: "sender", startedAt: at(0), workflowId: "native", workflow: {}, input: { userId: "body" } };
  const foreign = { ...sender, id: "foreign", startedAt: at(2) };
  const own = { ...sender, id: "own", startedAt: at(4) };
  const event = (callId: string, open: boolean, seconds: number): { event: JsonObject } => ({
    event: { kind: "studio.tool.finished", timestamp: at(seconds), metadata: { toolCall: {
      callId, askId: "handle", toolName: open ? "ask_agent" : "ask_agent_result",
      ask: { status: open ? "open" : "done", open, code: null, agentId: "desk", agentName: null, runId: null, sent: 1, limit: 2 }
    } } }
  });
  const rows = [sender, foreign, own];
  const events = vi.fn(async (id: string) => [event(`${id}-collect`, false, id === foreign.id ? 3 : 5)]);
  const state = { devStore: { runStore: { index: { get: async (id: string) => rows.find((row) => row.id === id) }, events: { list: events } },
    threads: { runsOf: () => rows.map(({ id }) => id) }, runStoreExternal: false,
    policies: { get: (id: string) => ({ askPrincipal: (id === foreign.id ? "b" : "a").repeat(64) }) }
  } } as unknown as StudioServerState;
  const history = await readAskCollections(state, { id: sender.id, threadId: "thread" } as StudioRunView, [event("send", true, 1)]);
  expect(history?.forAsk("handle")).toMatchObject({ callId: "own-collect" });
  expect(events.mock.calls).toEqual([[own.id]]);
});
