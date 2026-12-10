// A LangGraph run object carries `metadata` (the graph and assistant ids over the caller's own keys) and `kwargs` (the request).
// Omega answers what Studio keeps of a run's request: its caller metadata (without the keys the server owns), its input, its
// recursion limit and its durability. A setting that may hold a credential (`configurable`, `context`) is never sent back.
// See mounts/langgraph/README.md, which also reserves the generated ids and excludes `created_by`.
import { describe, expect, it } from "vitest";
import { toLangGraphCreatedRun, toLangGraphRun } from "./mounts/langgraph/translate.js";

const run = (extra: Record<string, unknown> = {}) => ({
  id: "r1", threadId: "t1", entryId: "ask", status: "succeeded" as const, createdAt: "c", updatedAt: "u",
  policy: { multitaskStrategy: "enqueue", onDisconnect: "continue", afterSeconds: null, durability: "sync", startAfter: null, rerunOf: null }, ...extra
}) as never;

describe("a run on the LangGraph wire", () => {
  it("carries the caller's metadata over the graph and assistant ids", () => {
    const body = toLangGraphRun(run({ request: { metadata: { k: "v", n: 1 }, input: { a: 1 } } })) as any;
    expect(body.metadata).toEqual({ graph_id: "ask", assistant_id: "ask", k: "v", n: 1 });
  });

  it("names a preset run's assistant by its preset id", () => {
    const body = toLangGraphRun(run({ preset: { id: "p1", name: "n", version: 1 }, request: { metadata: { k: "v" } } })) as any;
    expect(body.assistant_id).toBe("p1");
    expect(body.metadata).toEqual({ graph_id: "ask", assistant_id: "p1", k: "v" });
  });

  it.each([
    { kind: "plain", preset: undefined, assistantId: "ask" },
    { kind: "preset", preset: { id: "p1", name: "n", version: 1 }, assistantId: "p1" }
  ])("WB02-translates $kind run metadata without caller collisions", ({ preset, assistantId }) => {
    const metadata = { graph_id: "spoof-graph", assistant_id: "spoof-assistant", created_by: "mallory", k: "v" };
    const body = toLangGraphRun(run({ ...(preset === undefined ? {} : { preset }), request: { metadata } })) as any;
    expect(body.metadata).toEqual({ graph_id: "ask", assistant_id: assistantId, k: "v" });
  });

  it("carries the run's input, recursion limit and durability in kwargs", () => {
    const body = toLangGraphRun(run({ request: { metadata: { recursionLimit: 30, k: "v" }, input: { steps: ["input"] } } })) as any;
    expect(body.kwargs).toEqual({ input: { steps: ["input"] }, config: { recursion_limit: 30 }, durability: "sync" });
    expect(body.metadata).toEqual({ graph_id: "ask", assistant_id: "ask", k: "v" });
  });

  it("never sends a run's configurable or context back, in metadata or in kwargs", () => {
    const body = toLangGraphRun(run({ request: { metadata: { configurable: { api_key: "sk-secret" }, context: { token: "t" }, durability: "exit", k: "v" }, input: {} } })) as any;
    expect(JSON.stringify(body)).not.toMatch(/sk-secret|"token"|configurable|"context"/);
    expect(body.metadata).toEqual({ graph_id: "ask", assistant_id: "ask", k: "v" });
  });

  it("answers Omega's own record metadata (resume lineage, trace ids) nowhere when the run has a request", () => {
    const body = toLangGraphRun(run({ metadata: { source: "omega-studio", workflowRunLineage: { originalRunId: "r0" } }, request: { metadata: { k: "v" } } })) as any;
    expect(Object.keys(body.metadata).sort()).toEqual(["assistant_id", "graph_id", "k"]);
  });

  it("keeps the created answer's pending status beside the same fields", () => {
    const body = toLangGraphCreatedRun(run({ status: "running", request: { metadata: { k: "v" }, input: { a: 1 } } })) as any;
    expect(body).toMatchObject({ status: "pending", metadata: { k: "v" }, kwargs: { input: { a: 1 } } });
  });

  it("sends neither field for a run Studio keeps no request for", () => {
    const body = toLangGraphRun(run()) as any;
    expect(Object.hasOwn(body, "kwargs")).toBe(false);
    expect(Object.hasOwn(body, "metadata")).toBe(false);
  });
});
