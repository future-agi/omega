// Custom, tasks, checkpoints, debug and events stream payloads in LangGraph's shapes on the LangGraph mount only.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { createLangGraphFrameTranslator } from "./mounts/langgraph/translate.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-stream-shapes-token-0000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const ctx = { runId: "run-1", threadId: "thr-1" };
type Frame = (event: string, data: unknown, id?: string, context?: typeof ctx) => string;
const frame: Frame = (event, data, id, context) => createLangGraphFrameTranslator(context)(event, JSON.stringify({ mode: event, ns: [], data }), id);
/** The `data:` JSON of one frame, or "" when it was dropped. */
const body = (text: string): unknown => text === "" ? "" : JSON.parse(/\ndata: (.*)\n\n$/.exec(text)![1]!);

describe("custom", () => {
  it("sends a bridge graph's stream writer value raw, and an Omega custom event as {name, data}", () => {
    expect(body(frame("custom", { name: "langgraph", data: { progress: 1 } }, undefined, ctx))).toEqual({ progress: 1 });
    expect(body(frame("custom", { name: "omega.tree", data: { n: 2 } }, undefined, ctx))).toEqual({ name: "omega.tree", data: { n: 2 } });
  });
  it("sends a bridge graph's null stream writer value as null, not as the Studio {name, data} frame", () => {
    expect(body(frame("custom", { name: "langgraph", data: null }, undefined, ctx))).toBeNull();
    expect(body(frame("custom", { name: "langgraph" }, undefined, ctx))).toBeNull();
  });
  it("leaves the Studio frame byte for byte when there is no context", () => {
    const studio = { name: "langgraph", data: null };
    expect(body(frame("custom", studio))).toEqual(studio);
  });
});

describe("tasks", () => {
  const started = { nodeId: "n", phase: "started", superstep: 2, attempt: 1 };
  it("gives a start and its result one stable id, with the result as [[node, output]]", () => {
    const start = body(frame("tasks", started, undefined, ctx)) as Record<string, unknown>;
    const done = body(frame("tasks", { nodeId: "n", phase: "finished", superstep: 2, attempt: 1, status: "succeeded", output: { x: 1 } }, undefined, ctx)) as Record<string, unknown>;
    expect(start).toEqual({ id: "run-1:2:n:1", name: "n", input: null, triggers: [] });
    expect(done).toEqual({ id: "run-1:2:n:1", name: "n", error: null, interrupts: [], result: [["n", { x: 1 }]] });
  });
  it("carries a failed step's fixed error with an empty result, and drops a retry", () => {
    expect(body(frame("tasks", { nodeId: "n", phase: "failed", superstep: 2, attempt: 1, status: "failed", error: "boom" }, undefined, ctx)))
      .toEqual({ id: "run-1:2:n:1", name: "n", error: "RunError", message: "The run failed.", interrupts: [], result: [] });
    expect(frame("tasks", { nodeId: "n", phase: "retrying", superstep: 2, attempt: 1, nextAttempt: 2 }, undefined, ctx)).toBe("");
  });
});

describe("a waiting step", () => {
  const waiting = { nodeId: "n", phase: "waiting", superstep: 2, attempt: 1, status: "waiting" };
  const finished = { nodeId: "n", phase: "finished", superstep: 2, attempt: 1, status: "succeeded", output: { x: 1 } };
  it("sends no TaskResult on tasks, and the resumed finished step sends exactly one for its id", () => {
    expect(frame("tasks", waiting, undefined, ctx)).toBe("");
    const frames = [waiting, finished].map((work) => frame("tasks", work, undefined, ctx)).filter((text) => text !== "");
    expect(frames.map((text) => (body(text) as { id: string }).id)).toEqual(["run-1:2:n:1"]);
    expect(body(frames[0]!)).toMatchObject({ result: [["n", { x: 1 }]] });
  });
  it("sends no task_result on debug either", () => {
    expect(frame("debug", { type: "task_result", ...waiting }, undefined, ctx)).toBe("");
  });
});

describe("a bridge model chunk", () => {
  it("copies an allowlist of the stored message, so an extra stored field does not reach the wire", () => {
    const event = { kind: "workflow.model.stream", nodeId: "w", model: "m", runtimeRunId: "call-1", modelStream: { kind: "model.stream.delta", text: "Hi" },
      metadata: { langgraph: { message: { type: "AIMessageChunk", id: "msg-1", content: "stored", tool_call_chunks: [], internalNote: "N", additional_kwargs: { k: "K" } } } } };
    const chunk = (body(frame("events", event, undefined, ctx)) as any).data.chunk;
    expect(chunk).toMatchObject({ type: "AIMessageChunk", id: "msg-1", content: "Hi", tool_call_chunks: [] });
    expect(JSON.stringify(chunk)).not.toContain("internalNote");
    expect(JSON.stringify(chunk)).not.toContain("additional_kwargs");
  });
});

describe("checkpoints", () => {
  it("is LangGraph's CheckpointPayload under the context's thread", () => {
    expect(body(frame("checkpoints", { checkpointId: "cp-1", phase: "after", superstep: 3, next: ["b"], completed: ["a"], values: { v: 1 } }, undefined, ctx))).toEqual({
      config: { configurable: { thread_id: "thr-1", checkpoint_ns: "", checkpoint_id: "cp-1" } },
      metadata: { source: "loop", step: 3, run_id: "run-1" }, values: { v: 1 }, next: ["b"], parent_config: null, tasks: []
    });
  });
  it("omits a null superstep and a null checkpoint id", () => {
    const out = body(frame("checkpoints", { checkpointId: null, phase: "after", superstep: null, next: [], completed: [], values: {} }, undefined, ctx)) as any;
    expect(out.config.configurable).toEqual({ thread_id: "thr-1", checkpoint_ns: "" });
    expect(out.metadata).toEqual({ source: "loop", run_id: "run-1" });
  });
});

describe("debug", () => {
  it("wraps a checkpoint and task frames as {type, step, payload}, and drops an event frame", () => {
    const checkpoint = body(frame("debug", { type: "checkpoint", checkpoint: { id: "cp-1", phase: "after", superstep: 3, nextNodeIds: ["b"], completedNodeIds: ["a"], state: { v: 1 } } }, undefined, ctx)) as any;
    expect(checkpoint).toMatchObject({ type: "checkpoint", step: 3, payload: { config: { configurable: { thread_id: "thr-1", checkpoint_id: "cp-1" } }, values: { v: 1 }, next: ["b"] } });
    expect(checkpoint).not.toHaveProperty("timestamp");
    const task = body(frame("debug", { type: "task", nodeId: "n", phase: "started", superstep: 2, attempt: 1, event: { kind: "workflow.step.started", timestamp: "2026-01-01T00:00:00.000Z" } }, undefined, ctx));
    expect(task).toEqual({ type: "task", step: 2, timestamp: "2026-01-01T00:00:00.000Z", payload: { id: "run-1:2:n:1", name: "n", input: null, triggers: [] } });
    const result = body(frame("debug", { type: "task_result", nodeId: "n", phase: "finished", superstep: 2, attempt: 1, status: "succeeded", output: 5, event: { kind: "workflow.step.finished" } }, undefined, ctx)) as any;
    expect(result).toMatchObject({ type: "task_result", step: 2, payload: { result: [["n", 5]] } });
    expect(result).not.toHaveProperty("timestamp");
    expect(frame("debug", { type: "event", event: { kind: "workflow.finished" } }, undefined, ctx)).toBe("");
  });
});

describe("events", () => {
  it("maps a model delta, step start and finish, and a custom event, copying only the listed fields", () => {
    const delta = body(frame("events", { kind: "workflow.model.stream", nodeId: "w", model: "m", turn: 1, runtimeRunId: "call-1", modelStream: { kind: "model.stream.delta", text: "Hi" }, metadata: { secretish: "S" } }, undefined, ctx)) as any;
    expect(delta).toEqual({ event: "on_chat_model_stream", name: "m", run_id: "call-1", tags: [], metadata: { langgraph_node: "w", langgraph_step: 1 },
      data: { chunk: { type: "AIMessageChunk", content: "Hi", id: "call-1" } }, parent_ids: [] });
    const start = body(frame("events", { kind: "workflow.step.started", nodeId: "n", superstep: 2, metadata: { secretish: "S" } }, undefined, ctx)) as any;
    expect(start).toMatchObject({ event: "on_chain_start", name: "n", run_id: "run-1", tags: [], parent_ids: [], data: { input: null } });
    const end = body(frame("events", { kind: "workflow.step.finished", nodeId: "n", step: { status: "succeeded", output: { x: 1 } } }, undefined, ctx)) as any;
    expect(end).toMatchObject({ event: "on_chain_end", name: "n", data: { output: { x: 1 } } });
    const custom = body(frame("events", { kind: "studio.custom", metadata: { name: "omega.tree", data: { n: 1 } } }, undefined, ctx)) as any;
    expect(custom).toMatchObject({ event: "on_custom_event", name: "omega.tree", data: { n: 1 } });
    for (const out of [delta, start, end, custom]) expect(JSON.stringify(out)).not.toContain("secretish");
  });
  it("gives a null model text as empty content, and drops every other kind", () => {
    const empty = body(frame("events", { kind: "workflow.model.stream", nodeId: "w", modelStream: { kind: "model.stream.delta" } }, undefined, ctx)) as any;
    expect(empty.data.chunk.content).toBe("");
    for (const kind of ["workflow.checkpointed", "workflow.finished", "workflow.step.failed", "workflow.started", "something.else"]) {
      expect(frame("events", { kind, nodeId: "n" }, undefined, ctx), kind).toBe("");
    }
  });
});

describe("without a context", () => {
  it("keeps today's output byte for byte", () => {
    const values = createLangGraphFrameTranslator()("values", JSON.stringify({ mode: "values", ns: [], data: { values: { a: 1 } } }), "1");
    expect(values).toBe(`id: 1\nevent: values\ndata: {"a":1}\n\n`);
    const tasks = createLangGraphFrameTranslator()("tasks", JSON.stringify({ mode: "tasks", ns: [], data: { nodeId: "n", phase: "started" } }), undefined);
    expect(tasks).toBe(`event: tasks\ndata: {"nodeId":"n","phase":"started"}\n\n`);
  });
  it("keeps the |ns suffix on a subgraph frame", () => {
    const out = createLangGraphFrameTranslator(ctx)("tasks", JSON.stringify({ mode: "tasks", ns: ["sub"], data: { nodeId: "n", phase: "started", superstep: 0, attempt: 1 } }), undefined);
    expect(out.startsWith("event: tasks|sub\n")).toBe(true);
  });
});

describe("on a real server", () => {
  it("streams LangGraph shapes on the wire while the native Studio stream keeps its own", { timeout: 120_000 }, async () => {
    await mkdir(SCRATCH, { recursive: true });
    const dir = await mkdtemp(path.join(SCRATCH, "langgraph-shapes-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await cp(FIXTURE, dir, { recursive: true });
    const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
    cleanups.push(() => server.close());
    const call = (method: string, route: string, body?: unknown) => fetch(server.url + route, {
      method, headers: { "x-api-key": TOKEN, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000)
    });
    await call("POST", "/threads", { thread_id: "t-1" });
    const text = await (await call("POST", "/threads/t-1/runs/stream", { assistant_id: "greet", input: { name: "Cy" }, stream_mode: ["tasks", "checkpoints", "debug"] })).text();
    const parsed = text.split("\n\n").filter(block => block.includes("event: ")).map(block => ({
      event: /event: (.*)/.exec(block)![1]!, data: JSON.parse(/data: (.*)/.exec(block)?.[1] ?? "null")
    }));
    const tasks = parsed.filter(frame => frame.event === "tasks");
    expect(tasks.length).toBeGreaterThan(0);
    for (const task of tasks) expect(task.data).toHaveProperty("name");
    const checkpoints = parsed.filter(frame => frame.event === "checkpoints");
    expect(checkpoints.length).toBeGreaterThan(0);
    for (const checkpoint of checkpoints) expect(checkpoint.data.config.configurable.thread_id).toBe("t-1");
    const debug = parsed.filter(frame => frame.event === "debug");
    expect(debug.length).toBeGreaterThan(0);
    for (const entry of debug) expect(["checkpoint", "task", "task_result"]).toContain(entry.data.type);
    const runId = (await (await call("GET", "/threads/t-1/runs")).json() as Array<{ run_id: string }>)[0]!.run_id;
    const native = await (await fetch(`${server.url}/studio/v1/runs/${runId}/stream?streamMode=tasks`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(30_000) })).text();
    expect(native).toContain('"nodeId"');
  });
});
