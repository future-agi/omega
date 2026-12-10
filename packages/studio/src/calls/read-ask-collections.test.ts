import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@omega/core";
import type { StudioRunView } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { foldNodeCalls, type LoggedEvent } from "./node-calls.js";
import { readAskCollections } from "./read-ask-collections.js";

const at = (seconds: number) => new Date(Date.UTC(2026, 9, 22, 10, 0, seconds)).toISOString();
const row = (id: string, seconds: number, userId = "reader") => ({
  id, startedAt: at(seconds), workflowId: "w", workflow: { metadata: { studioAdapter: "omega-agent" } }, input: { sessionId: "shared", userId }
});
const run = { id: "asking", threadId: "thread", startedAt: at(10) } as StudioRunView;
const own = row(run.id, 10);

function tool(seconds: number, callId: string, askId: string, open: boolean): JsonObject {
  return {
    kind: "studio.tool.finished", timestamp: at(seconds), nodeId: "agent",
    metadata: { toolCall: {
      callId, askId, toolName: open ? "ask_agent" : "ask_agent_result", source: "model", tag: null, ok: true,
      ask: { status: open ? "open" : "done", open, code: null, agentId: "reader", agentName: null, runId: null, sent: 1, limit: 2 }
    } }
  };
}
const log = (...events: JsonObject[]): LoggedEvent[] => events.map((event, i) => ({ seq: i + 1, event }));
const ask = tool(11, "ask", "handle", true);

function fixture(rows: readonly ReturnType<typeof row>[], linked: readonly string[], logs: Record<string, LoggedEvent[]> = {}) {
  const get = vi.fn(async (id: string) => rows.find((item) => item.id === id));
  const list = vi.fn(async () => rows);
  const runsOf = vi.fn(() => [...linked]);
  const events = vi.fn(async (id: string) => logs[id] ?? []);
  const state = {
    devStore: { runStore: { index: { get, list }, events: { list: events } }, threads: { runsOf }, runStoreExternal: false }
  } as unknown as StudioServerState;
  return { state, get, list, runsOf, events };
}

describe("reading durable ask collections for a run", () => {
  it("settles a local collection without looking up the run index or thread", async () => {
    const f = fixture([own, row("later", 13)], [run.id, "later"]);
    const events = log(ask, tool(12, "local-collect", "handle", false));
    const history = await readAskCollections(f.state, run, events);
    expect(f.get).not.toHaveBeenCalled();
    expect(f.list).not.toHaveBeenCalled();
    expect(f.runsOf).not.toHaveBeenCalled();
    expect(f.events).not.toHaveBeenCalled();
    expect(foldNodeCalls(events, "agent", [], history).calls[0]).toMatchObject({ call: {
      ask: { open: false, collectedBy: { callId: "local-collect", afterMs: 1_000 } }
    } });
  });

  it("looks only at later runs in the same thread and scope, stopping when the last unresolved handle is collected", async () => {
    const rows = [row("older", 3), own, row("wrong-order", 4), row("other-user", 12, "someone-else"), row("earlier-peer", 13), row("collector", 14), row("later-peer", 16), row("other-thread", 17)];
    const f = fixture(rows, rows.filter(({ id }) => id !== "other-thread").map(({ id }) => id), {
      "wrong-order": log(tool(5, "wrong-order-collect", "handle", false)),
      "other-thread": log(tool(17, "other-collect", "handle", false)),
      collector: log(tool(15, "later-collect", "handle", false))
    });
    const events = log(ask, tool(11, "ask-2", "locally-settled", true), tool(12, "local-collect", "locally-settled", false));
    const history = await readAskCollections(f.state, run, events);
    expect(f.list).not.toHaveBeenCalled();
    expect(f.events.mock.calls).toEqual([["earlier-peer"], ["collector"]]);
    expect(foldNodeCalls(events, "agent", [], history).calls[0]).toMatchObject({ call: {
      ask: { open: false, collectedBy: { callId: "later-collect", afterMs: 4_000 } }
    } });
  });

  it("caps peer log reads even if a handle cannot be found", async () => {
    const peers = Array.from({ length: 25 }, (_, i) => row(`peer-${i}`, i + 12));
    const rows = [own, ...peers];
    const f = fixture(rows, rows.map(({ id }) => id));
    await readAskCollections(f.state, run, log(ask));
    expect(f.events.mock.calls).toEqual(peers.slice(0, 20).map(({ id }) => [id]));
  });
});
