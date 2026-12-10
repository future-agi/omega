// The LangGraph wire answers a Python bridge thread's history and state from the bridge's native ThreadState,
// keeping Omega's checkpoint ids so every id the wire returns is accepted back as a cursor.
import { describe, expect, it } from "vitest";
import type { StudioCheckpointState, StudioLangGraphThreadState, StudioRunState } from "@omega/studio-protocol";
import { fromLangGraphHistory, toLangGraphCheckpoint, toLangGraphState } from "./mounts/langgraph/translate.js";

const native = (extra: Record<string, unknown> = {}): StudioLangGraphThreadState => ({
  values: { messages: [{ type: "human", content: "hi" }], token: "[masked]" },
  next: ["agent"],
  checkpoint: { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "sdk-9", checkpoint_map: null },
  metadata: { source: "loop", step: 3, parents: {}, ...extra },
  created_at: "2026-01-01T00:00:00.000Z",
  parent_checkpoint: { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "sdk-8", checkpoint_map: null },
  tasks: [{ id: "task-1", name: "agent", path: ["__pregel_pull", "agent"], error: null, interrupts: [], checkpoint: null, state: null, result: null }],
  interrupts: [{ value: "approve?", id: "int-1" }]
} as StudioLangGraphThreadState);

const item = (id: string, withNative: boolean, extra: Record<string, unknown> = {}): StudioCheckpointState => ({
  runId: "run-1", threadId: "t1",
  checkpoint: { id, state: { omega: id }, nextNodeIds: ["omega-next"], superstep: 7, createdAt: "2026-01-02T00:00:00.000Z" },
  ...(withNative ? { native: native(extra) } : {})
}) as unknown as StudioCheckpointState;

const runState = (withNative: boolean) => ({
  runId: "run-1", threadId: "t1", status: "running", checkpointId: "c2", phase: null, superstep: 7, values: { omega: "c2" }, next: ["omega-next"], completed: [], output: null,
  ...(withNative ? { native: native() } : {})
}) as unknown as StudioRunState;

describe("a bridge thread's history on the LangGraph wire", () => {
  it("takes values, next, tasks, interrupts and metadata from native, with run_id from the item", () => {
    const out = toLangGraphCheckpoint("t1", item("c2", true)) as Record<string, unknown>;
    expect(out.values).toEqual(native().values);
    expect(out.next).toEqual(["agent"]);
    expect(out.tasks).toEqual(native().tasks);
    expect(out.interrupts).toEqual(native().interrupts);
    expect(out.metadata).toEqual({ source: "loop", step: 3, parents: {}, run_id: "run-1" });
  });

  it("keeps Omega's checkpoint id, the path's thread id and the root namespace; never sends a native id", () => {
    const out = toLangGraphCheckpoint("path-thread", item("c2", true), "c1") as Record<string, any>;
    expect(out.checkpoint).toEqual({ thread_id: "path-thread", checkpoint_ns: "", checkpoint_id: "c2" });
    expect(out.parent_checkpoint).toEqual({ thread_id: "path-thread", checkpoint_ns: "", checkpoint_id: "c1" });
    expect(JSON.stringify(out)).not.toContain("sdk-9");
    expect(JSON.stringify(out)).not.toContain("sdk-8");
  });

  it("has a null parent_checkpoint when the page gives none", () => {
    expect((toLangGraphCheckpoint("t1", item("c2", true)) as Record<string, unknown>).parent_checkpoint).toBeNull();
  });

  it("never copies a native metadata key other than source, step and parents", () => {
    const out = toLangGraphCheckpoint("t1", item("c2", true, { langgraph_node: "agent", thread_id: "x", user: "u" })) as Record<string, any>;
    expect(Object.keys(out.metadata).sort()).toEqual(["parents", "run_id", "source", "step"]);
  });

  it("keeps a masked secret masked", () => {
    expect(JSON.stringify(toLangGraphCheckpoint("t1", item("c2", true)))).toContain("[masked]");
  });

  it("leaves a thread with no native field exactly as before", () => {
    expect(toLangGraphCheckpoint("t1", item("c2", false), "c1")).toStrictEqual({
      values: { omega: "c2" }, next: ["omega-next"], tasks: [],
      checkpoint: { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "c2" },
      metadata: { step: 7, run_id: "run-1" }, created_at: "2026-01-02T00:00:00.000Z", parent_checkpoint: null
    });
  });
});

describe("a bridge thread's state on the LangGraph wire", () => {
  it("takes values, next, tasks, interrupts and metadata from native and keeps Omega's checkpoint id", () => {
    const out = toLangGraphState("t1", runState(true), native()) as Record<string, any>;
    expect(out.values).toEqual(native().values);
    expect(out.next).toEqual(["agent"]);
    expect(out.tasks).toEqual(native().tasks);
    expect(out.interrupts).toEqual(native().interrupts);
    expect(out.metadata).toEqual({ source: "loop", step: 3, parents: {}, run_id: "run-1" });
    expect(out.checkpoint).toEqual({ thread_id: "t1", checkpoint_ns: "", checkpoint_id: "c2" });
    expect(JSON.stringify(out)).not.toContain("sdk-");
  });

  it("leaves a thread with no native state exactly as before", () => {
    expect(toLangGraphState("t1", runState(false))).toStrictEqual({
      values: { omega: "c2" }, next: ["omega-next"], tasks: [],
      checkpoint: { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "c2" }, metadata: { step: 7, run_id: "run-1" }, parent_checkpoint: null
    });
  });
});

describe("checkpoint ids round-trip as a history cursor", () => {
  const items = ["c5", "c4", "c3", "c2", "c1"].map(id => item(id, true));
  const pageOf = (before: string | undefined, limit: number) => {
    const start = before === undefined ? 0 : items.findIndex(entry => entry.checkpoint.id === before) + 1;
    return items.slice(start, start + limit);
  };
  const ids = (page: readonly StudioCheckpointState[]) => page.map((entry, i) => (toLangGraphCheckpoint("t1", entry, page[i + 1]?.checkpoint.id ?? null) as any).checkpoint.checkpoint_id);

  for (const form of ["string", "configurable"] as const) {
    it(`the last returned id, sent as ${form}, starts page 2 with no overlap and no gap`, () => {
      const first = ids(pageOf(undefined, 2));
      const last = first.at(-1)!;
      const body = { limit: 2, before: form === "string" ? last : { configurable: { checkpoint_id: last } } };
      const query = new Map(Object.entries(fromLangGraphHistory(body, "t1").body));
      expect(query.get("before")).toBe(last);
      const second = ids(pageOf(query.get("before")!, 2));
      expect([...first, ...second]).toEqual(["c5", "c4", "c3", "c2"]);
    });
  }

  it("a native checkpoint id is not an Omega id: the cursor lookup finds nothing", () => {
    const query = new Map(Object.entries(fromLangGraphHistory({ before: "sdk-9" }, "t1").body));
    expect(items.some(entry => entry.checkpoint.id === query.get("before"))).toBe(false);
  });
});

describe("a subgraph task's checkpoint ref on the LangGraph wire", () => {
  const subgraph = () => ({
    ...native(),
    tasks: [{
      id: "task-2", name: "sub", path: ["__pregel_pull", "sub"], error: "boom", interrupts: [{ value: "go?", id: "int-2" }], result: { ok: true },
      checkpoint: { thread_id: "t1", checkpoint_ns: "sub:abc", checkpoint_id: "sdk-sub-77", checkpoint_map: { "": "sdk-9", "sub:abc": "sdk-sub-77" } }, state: null
    }]
  } as unknown as StudioLangGraphThreadState);

  it("sends no native checkpoint id or checkpoint_map in history", () => {
    const out = toLangGraphCheckpoint("t1", { ...item("c2", true), native: subgraph() } as StudioCheckpointState, "c1") as Record<string, any>;
    const text = JSON.stringify(out);
    for (const leak of ["sdk-sub-77", "sdk-9", "sdk-8", "sub:abc", "checkpoint_map"]) expect(text).not.toContain(leak);
    expect(out.tasks).toEqual([{ id: "task-2", name: "sub", path: ["__pregel_pull", "sub"], error: "boom", interrupts: [{ value: "go?", id: "int-2" }], checkpoint: null, state: null, result: { ok: true } }]);
  });

  it("sends no native checkpoint id or checkpoint_map in state", () => {
    const out = toLangGraphState("t1", runState(true), subgraph()) as Record<string, any>;
    const text = JSON.stringify(out);
    for (const leak of ["sdk-sub-77", "sdk-9", "sub:abc", "checkpoint_map"]) expect(text).not.toContain(leak);
    expect(out.tasks[0].checkpoint).toBeNull();
    expect(out.tasks[0].result).toEqual({ ok: true });
  });
});
