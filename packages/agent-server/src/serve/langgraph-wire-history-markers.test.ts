// Found by the real-client walk (test/real-client-walk/WALK.md): on a Python bridge thread the newest history row was Omega's
// own `waiting` marker, whose `values` are `{bridge, input, steps}` and not the graph's channels. LangChain's agent-chat-ui reads
// the newest history row as the thread's current state, found no `messages` in it, and crashed on the first interrupt
// ("Cannot read properties of undefined (reading 'id')"). LangGraph's own server has no such row.
import { describe, expect, it } from "vitest";
import { fromLangGraphHistory, langgraphHistoryRows, toLangGraphCheckpoint } from "./mounts/langgraph/translate.js";

// Each graph row is its own native checkpoint (the wire lists one row per native checkpoint id).
const row = (id: string, phase: string, native?: Record<string, unknown>) => ({ checkpoint: { id, phase, state: { bridge: {} }, nextNodeIds: ["agent"], createdAt: "t", superstep: 0 },
  runId: "r", ...(native === undefined ? {} : { native: { ...native, checkpoint: { checkpoint_id: `n-${id}` } } }) });
const native = { values: { messages: [] }, next: [], tasks: [], metadata: { step: 1 }, checkpoint: { checkpoint_id: "n" }, interrupts: [] };

describe("history rows on the LangGraph wire", () => {
  it("drop Omega's waiting and finished markers when the page holds graph rows", () => {
    const items = [row("w", "waiting"), row("a", "after_superstep", native), row("f", "finished"), row("b", "after_superstep", native)];
    expect(langgraphHistoryRows(items).map(item => item.checkpoint.id)).toEqual(["a", "b"]);
  });

  it("keep every row of a thread with no graph rows", () => {
    const items = [row("w", "waiting"), row("a", "after_superstep"), row("f", "finished")];
    expect(langgraphHistoryRows(items).map(item => item.checkpoint.id)).toEqual(["w", "a", "f"]);
  });

  it("trim to the client's limit after the marker is dropped", () => {
    const items = [row("w", "waiting"), row("a", "after_superstep", native), row("b", "after_superstep", native)];
    expect(langgraphHistoryRows(items, 1).map(item => item.checkpoint.id)).toEqual(["a"]);
  });

  it("ask Studio for one row more than the client's limit, and keep the client's limit", () => {
    const query = fromLangGraphHistory({ limit: 10 }, "t");
    expect(query.body).toMatchObject({ limit: 11 });
    expect(query.limit).toBe(10);
    expect(fromLangGraphHistory({ checkpoint: { checkpoint_id: "c" } }, "t")).toMatchObject({ body: { limit: 1 }, checkpointId: "c" });
    expect(fromLangGraphHistory({}, "t").limit).toBeUndefined();
  });

  it("answer the graph's own values for the newest remaining row", () => {
    const rows = langgraphHistoryRows([row("w", "waiting"), row("a", "after_superstep", native)]);
    expect((toLangGraphCheckpoint("t", rows[0] as never) as { values: unknown }).values).toEqual({ messages: [] });
  });
});
