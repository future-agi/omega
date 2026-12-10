import { expect, it, vi } from "vitest";
import type { JsonObject } from "@omega/core";
import type { StudioRunView } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { readAskCollections } from "./read-ask-collections.js";

const at = (second: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, second)).toISOString();
const row = (id: string, second: number) => ({ id, startedAt: at(second), workflowId: "planner", workflow: {} });
const finish = (second: number, callId: string, open = false): JsonObject => ({
  kind: "studio.tool.finished", timestamp: at(second), nodeId: "agent", metadata: { toolCall: {
    callId, askId: "handle", toolName: open ? "ask_agent" : "ask_agent_result", source: "model", tag: null, ok: true,
    ask: { status: open ? "open" : "done", code: null, agentId: "desk", agentName: null, runId: null, sent: 1, limit: 2, open }
  } }
});
const sender = row("sender", 0);
const run = { id: sender.id, threadId: "thread", startedAt: sender.startedAt } as StudioRunView;
const send = [{ event: finish(1, "send", true) }];

function fixture(peers: ReturnType<typeof row>[], logs: Record<string, JsonObject>) {
  const rows = [sender, ...peers];
  return { devStore: { runStore: { index: { get: vi.fn(async (id: string) => rows.find((entry) => entry.id === id)) },
    events: { list: vi.fn(async (id: string) => Object.hasOwn(logs, id) ? [{ event: logs[id] }] : []) } },
  threads: { runsOf: () => rows.map(({ id }) => id) }, runStoreExternal: false, policies: { get: () => ({ askPrincipal: "studio-operator" }) } } } as unknown as StudioServerState;
}

it("uses finish time rather than run start order for overlapping collectors", async () => {
  const state = fixture([row("slow", 2), row("fast", 3), row("repeat", 10)], {
    slow: finish(6, "slow-collect"), fast: finish(4, "fast-collect"), repeat: finish(11, "repeat-collect")
  });
  expect((await readAskCollections(state, run, send))?.forAsk("handle")).toEqual({ callId: "fast-collect", afterMs: 3_000, status: "done" });
});
