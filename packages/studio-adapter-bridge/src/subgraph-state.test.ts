// Deterministic wire checks for the native subgraph state read; SDK parity is proven in the Python runner
// (sdks/python/omega_bridge/test_langgraph_subgraph_state.py).
import { describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { bridgeSubgraphsRoute, parseSubgraphState } from "./protocol.js";

const connection = { port: 12345, token: "fixture-token" };
// The child's own tasks (with their interrupts), interrupts, allow-listed metadata and creation time, shaped as a root ThreadState row.
const task = { id: "t1", name: "sb", path: ["__pregel_pull", "sb"], error: null, interrupts: [{ value: { question: "Inner?" }, id: "i1" }],
  checkpoint: null, state: null, result: null };
const leaf = { node: "mid", namespace: "sub:task-a|mid:task-b", checkpoint_id: "c2", parent_checkpoint_id: null, next: ["sb"],
  values: { total: 3 }, tasks: [task], interrupts: [{ value: { question: "Inner?" }, id: "i1" }], metadata: { source: "loop", step: 1, parents: {} },
  created_at: "2026-01-01T00:00:00+00:00", subgraphs: [], cut: false };
const child = { node: "sub", namespace: "sub:task-a", checkpoint_id: "c1", parent_checkpoint_id: "c0", next: [],
  values: { total: 2 }, tasks: [], interrupts: [], metadata: { source: "loop", step: 0, parents: {} }, created_at: null, subgraphs: [leaf], cut: false };
const body = (subgraphs: unknown = [child]) => ({ entryId: "chosen", threadId: "stable", checkpointId: "root-1", subgraphs });

describe("native subgraph state wire (deterministic, not SDK proof)", () => {
  it("routes under the thread and parses exact nested rows", () => {
    expect(bridgeSubgraphsRoute("a b")).toBe("/omega-bridge/v1/threads/a%20b/subgraphs");
    expect(parseSubgraphState(body(), "chosen", "stable", "root-1", 2)).toEqual({ status: "ok", subgraphs: [child] });
    expect(parseSubgraphState(body([]), "chosen", "stable", "root-1", 1)).toEqual({ status: "ok", subgraphs: [] });
  });

  it("refuses rows the request did not ask for", () => {
    const invalid = { status: "invalid" };
    expect(parseSubgraphState(body(), "chosen", "stable", "root-1", 1)).toEqual(invalid);          // deeper than depth
    expect(parseSubgraphState(body(), "other", "stable", "root-1", 2)).toEqual(invalid);           // another entry
    expect(parseSubgraphState(body(), "chosen", "other", "root-1", 2)).toEqual(invalid);           // another thread
    expect(parseSubgraphState(body(), "chosen", "stable", "root-2", 2)).toEqual(invalid);          // another checkpoint
    expect(parseSubgraphState(body(), "chosen", "stable", "root-1", 0)).toEqual(invalid);
    expect(parseSubgraphState(body(), "chosen", "stable", "root-1", 9)).toEqual(invalid);
    expect(parseSubgraphState(body([{ ...child, node: "other" }]), "chosen", "stable", "root-1", 2)).toEqual(invalid); // ns/node mismatch
    expect(parseSubgraphState(body([{ ...child, namespace: "" }]), "chosen", "stable", "root-1", 2)).toEqual(invalid);
    expect(parseSubgraphState(body([{ ...child, extra: 1 }]), "chosen", "stable", "root-1", 2)).toEqual(invalid);
    expect(parseSubgraphState(body([{ ...child, cut: "no" }]), "chosen", "stable", "root-1", 2)).toEqual(invalid);
    for (const broken of [{ tasks: "x" }, { tasks: [1] }, { interrupts: {} }, { metadata: [] }, { metadata: "x" }, { created_at: 5 }]) {
      expect(parseSubgraphState(body([{ ...child, ...broken }]), "chosen", "stable", "root-1", 2), JSON.stringify(broken)).toEqual(invalid);
    }
    const { tasks: _tasks, ...withoutTasks } = child;
    expect(parseSubgraphState(body([withoutTasks]), "chosen", "stable", "root-1", 2)).toEqual(invalid);
    expect(parseSubgraphState({ ...body(), extra: 1 }, "chosen", "stable", "root-1", 2)).toEqual(invalid);
  });

  const broken: Array<[string, Record<string, unknown>]> = [
    ["metadata with an extra key", { metadata: { source: "loop", step: 0, parents: {}, extra: 1 } }],
    ["metadata with an unknown source", { metadata: { source: "other" } }],
    ["metadata with a fractional step", { metadata: { step: 1.5 } }],
    ["metadata with a non-string parent", { metadata: { parents: { a: 1 } } }],
    ["a task with an extra key", { tasks: [{ ...task, extra: 1 }] }],
    ["a task with a state", { tasks: [{ ...task, state: {} }] }],
    ["a task with an unnamed id", { tasks: [{ ...task, id: 1 }] }],
    ["a task interrupt without an id", { tasks: [{ ...task, interrupts: [{ value: 1 }] }] }],
    ["an interrupt without an id", { interrupts: [{ value: 1 }] }],
    ["an interrupt with an extra key", { interrupts: [{ value: 1, id: "i", extra: 1 }] }]
  ];
  it.each(broken)("refuses a child with %s, as the root thread state row does", (_label, change) => {
    expect(parseSubgraphState(body([{ ...child, ...change }]), "chosen", "stable", "root-1", 2)).toEqual({ status: "invalid" });
  });

  it("sends entry, checkpoint and depth in the body and maps each status", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let reply: () => Response = () => Response.json(body());
    const client = new BridgeClient(connection, async (url, init) => { calls.push({ url, init }); return reply(); });
    expect(await client.subgraphState("chosen", "stable", "root-1", 2)).toEqual({ status: "ok", subgraphs: [child] });
    expect(calls[0]!.url).toContain("/omega-bridge/v1/threads/stable/subgraphs");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ entryId: "chosen", checkpointId: "root-1", depth: 2 });
    const cases: Array<[() => Response, string]> = [
      [() => Response.json({ error: "thread_busy" }, { status: 409 }), "busy"],
      [() => Response.json({ error: "subgraph_state_unsupported" }, { status: 409 }), "unsupported"],
      [() => Response.json({ error: "subgraph_state_invalid_request" }, { status: 400 }), "invalid"],
      [() => Response.json({ error: "subgraph_state_too_large" }, { status: 413 }), "too-large"],
      [() => Response.json({ error: "subgraph_state_failed" }, { status: 500 }), "failed"]
    ];
    for (const [make, status] of cases) { reply = make; expect(await client.subgraphState("chosen", "stable", "root-1", 2)).toEqual({ status }); }
  });

  it("refuses a bad request before any transport", async () => {
    let sent = 0;
    const client = new BridgeClient(connection, async () => { sent += 1; return Response.json(body()); });
    for (const [checkpoint, depth] of [["", 2], ["  ", 2], ["root-1", 0], ["root-1", 9], ["root-1", 1.5]] as const) {
      expect(await client.subgraphState("chosen", "stable", checkpoint, depth)).toEqual({ status: "invalid" });
    }
    expect(sent).toBe(0);
  });
});
