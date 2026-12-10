// The LangGraph-wire mount: stream framing as langgraph-api 0.18.4 sends it (probed with langgraph-sdk 0.4.14 and raw bytes against
// `langgraph dev`): no trailing `end` frame on any stream, a `metadata` frame of run id (and thread id), and native checkpoint
// and debug payloads that keep LangGraph's step, tasks and checkpoint/parent_checkpoint keys. Deterministic local fixtures only.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { createLangGraphFrameTranslator } from "./mounts/langgraph/translate.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-stream-frames-token-00000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-stream-frames-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(server.url + route, {
      method, headers: { "x-api-key": TOKEN, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
  const startRun = async (entry: string, input: unknown) => {
    const thread = await call("POST", "/threads", {});
    expect(thread.status, thread.text).toBe(200);
    const threadId = thread.json.thread_id as string;
    const run = await call("POST", `/threads/${threadId}/runs`, { assistant_id: entry, input });
    expect(run.status, run.text).toBe(200);
    return { threadId, runId: run.json.run_id as string };
  };
  const settled = async (threadId: string, runId: string) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const status = (await call("GET", `/threads/${threadId}/runs/${runId}`)).json?.status as string | undefined;
      if (status !== undefined && !["pending", "running"].includes(status)) return status;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("the run did not settle");
  };
  return { call, startRun, settled };
}

interface Frame { readonly event: string; readonly data: any }
function frames(text: string): Frame[] {
  return text.split("\n\n").filter(block => block.trim() !== "" && !block.startsWith(":")).map(block => {
    const lines = block.split("\n");
    const field = (name: string) => lines.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2);
    return { event: field("event") ?? "message", data: JSON.parse(field("data") ?? "null") };
  });
}
const names = (text: string) => frames(text).map(frame => frame.event);

const ctx = { runId: "run-1", threadId: "thr-1" };
const studio = (event: string, data: unknown, context: typeof ctx | undefined = ctx) => createLangGraphFrameTranslator(context)(event, JSON.stringify({ mode: event, ns: [], data }), undefined);
const ended = (event: string, data: unknown) => createLangGraphFrameTranslator(ctx)(event, JSON.stringify(data), undefined);
const body = (text: string): any => text === "" ? "" : JSON.parse(/\ndata: (.*)\n\n$/.exec(text)![1]!);

describe("no trailing end frame (langgraph-api 0.18.4 sends none: a stream ends by closing)", () => {
  it("WIRE-STREAM-NO-END-RUN: a finished run's stream, its join and a stateless stream end on their last mode frame", { timeout: 120_000 }, async () => {
    const { call, startRun, settled } = await serve();
    const { threadId, runId } = await startRun("greet", { name: "Ada" });
    await settled(threadId, runId);
    const joined = await call("GET", `/threads/${threadId}/runs/${runId}/stream?stream_mode=values`);
    expect(joined.status, joined.text).toBe(200);
    expect(names(joined.text)).not.toContain("end");
    expect(names(joined.text).at(-1)).toBe("values");
    const threadStream = await call("POST", `/threads/${threadId}/runs/stream`, { assistant_id: "greet", input: { name: "Bo" }, stream_mode: ["values"] });
    expect(names(threadStream.text)[0]).toBe("metadata");
    expect(names(threadStream.text)).not.toContain("end");
    expect(names(threadStream.text).at(-1)).toBe("values");
  });

  it("WIRE-STREAM-NO-END-STATELESS: a stateless stream has no end frame", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    const streamed = await call("POST", "/runs/stream", { assistant_id: "greet", input: { name: "Cy" }, stream_mode: ["values", "updates"] });
    expect(streamed.status, streamed.text).toBe(200);
    expect(names(streamed.text)).not.toContain("end");
    expect(["values", "updates"]).toContain(names(streamed.text).at(-1));
  });

  it("WIRE-STREAM-NO-END-FAILED: a failed run's stream keeps its error frame as the last frame and sends no end", () => {
    expect(ended("studio.end", { status: "failed", error: "boom" })).toBe('event: error\ndata: {"error":"RunError","message":"The run failed."}\n\n');
    expect(ended("studio.error", {})).toBe('event: error\ndata: {"error":"RunError","message":"The run stream failed."}\n\n');
  });

  it("WIRE-STREAM-NO-END-INTERRUPTED: a stopped run's studio.end sends nothing at all", () => {
    expect(ended("studio.end", { status: "interrupted" })).toBe("");
    expect(ended("studio.end", { status: "succeeded" })).toBe("");
    expect(ended("studio.end", { status: "waiting" })).toBe("");
  });

  it("WIRE-STREAM-NO-END-INTERRUPTED: a cancelled run's join stream carries no end frame", { timeout: 120_000 }, async () => {
    const { call, startRun, settled } = await serve();
    const { threadId, runId } = await startRun("wait", {});
    const cancelled = await call("POST", `/threads/${threadId}/runs/${runId}/cancel`, {});
    expect([200, 204], cancelled.text).toContain(cancelled.status);
    await settled(threadId, runId);
    const joined = await call("GET", `/threads/${threadId}/runs/${runId}/stream?stream_mode=values`);
    expect(joined.status, joined.text).toBe(200);
    expect(names(joined.text)).not.toContain("end");
  });

  it("WIRE-STREAM-NO-END-THREAD-JOIN: a live thread join and an idle thread's join send no end frame", { timeout: 120_000 }, async () => {
    const { call, startRun } = await serve();
    const { threadId } = await startRun("wait", {});
    const live = await call("GET", `/threads/${threadId}/stream?stream_mode=values&stream_mode=updates`);
    expect(live.status, live.text).toBe(200);
    expect(names(live.text).filter(name => name === "values").length).toBeGreaterThan(0);
    expect(names(live.text)).not.toContain("end");
    // An idle thread's join waits for the thread's next run (langgraph-wire-thread-join.test.ts); the run's frames end with no end frame.
    const idle = await call("POST", "/threads", {});
    const waiting = call("GET", `/threads/${idle.json.thread_id}/stream?stream_mode=values`);
    await new Promise(resolve => setTimeout(resolve, 500));
    await call("POST", `/threads/${idle.json.thread_id}/runs`, { assistant_id: "wait", input: {} });
    const joined = await waiting;
    expect(joined.status).toBe(200);
    expect(names(joined.text).filter(name => name === "values").length).toBeGreaterThan(0);
    expect(names(joined.text)).not.toContain("end");
  });
});

describe("the metadata frame", () => {
  it("WIRE-STREAM-METADATA-KEYS: a thread stream names the run and the thread, a stateless stream only the run (langgraph-api's `attempt` stays off: a Studio run can resume on the same run id)", { timeout: 120_000 }, async () => {
    const { call, startRun } = await serve();
    const { threadId } = await startRun("greet", { name: "Di" });
    const thread = frames((await call("POST", `/threads/${threadId}/runs/stream`, { assistant_id: "greet", input: { name: "Di" }, stream_mode: ["values"] })).text);
    expect(thread[0]!.event).toBe("metadata");
    expect(Object.keys(thread[0]!.data).sort()).toEqual(["run_id", "thread_id"]);
    expect(thread[0]!.data.thread_id).toBe(threadId);
    const stateless = frames((await call("POST", "/runs/stream", { assistant_id: "greet", input: { name: "Di" }, stream_mode: ["values"] })).text);
    expect(stateless[0]!.event).toBe("metadata");
    expect(Object.keys(stateless[0]!.data)).toEqual(["run_id"]);
  });
});
// A Python bridge run's checkpoint part as Studio hands it through (the bridge masks `config`, `parent_config` and each task's
// `state` to the SDK-set identity keys, so every one of them still carries a native checkpoint id).
const NATIVE_CHECKPOINT = {
  config: { configurable: { thread_id: "native-thread", checkpoint_ns: "", checkpoint_id: "NATIVE-ID-2" } },
  parent_config: { configurable: { thread_id: "native-thread", checkpoint_ns: "", checkpoint_id: "NATIVE-ID-1" } },
  metadata: { source: "loop", step: 2, parents: {} },
  values: { steps: ["before"] }, next: ["sub"],
  tasks: [{ id: "task-1", name: "sub", interrupts: [], state: { configurable: { thread_id: "native-thread", checkpoint_ns: "sub:task-1", checkpoint_id: "NATIVE-SUB", checkpoint_map: { "": "NATIVE-ID-2" } } } }]
};

describe("checkpoints and debug payloads of a Python bridge run", () => {
  it("WIRE-CHECKPOINTS-NATIVE-STEP-TASKS: a native checkpoint keeps its step, parents, next and tasks, and no native id reaches the wire", () => {
    const out = body(studio("checkpoints", NATIVE_CHECKPOINT));
    expect(out.metadata).toEqual({ source: "loop", step: 2, parents: {}, run_id: "run-1" });
    expect(out.next).toEqual(["sub"]);
    expect(out.values).toEqual({ steps: ["before"] });
    expect(out.tasks).toHaveLength(1);
    expect(out.tasks[0]).toMatchObject({ id: "task-1", name: "sub", interrupts: [] });
    expect(out.tasks[0].state).toEqual({ configurable: { thread_id: "native-thread", checkpoint_ns: "sub:task-1" } });
    expect(out.config).toEqual({ configurable: { thread_id: "thr-1", checkpoint_ns: "" } });
    expect(out.parent_config).toEqual({ configurable: { thread_id: "thr-1", checkpoint_ns: "" } });
    expect(JSON.stringify(out)).not.toContain("NATIVE-");
  });

  it("WIRE-CHECKPOINTS-NATIVE-STEP-TASKS: a native first checkpoint has no parent_config, and a payload with no tasks sends an empty list", () => {
    const first = body(studio("checkpoints", { ...NATIVE_CHECKPOINT, parent_config: null, tasks: undefined, metadata: { source: "input", step: -1, parents: {} } }));
    expect(first.parent_config).toBeNull();
    expect(first.tasks).toEqual([]);
    expect(first.metadata).toMatchObject({ source: "input", step: -1 });
  });

  it("WIRE-CHECKPOINTS-OMEGA-UNCHANGED: an Omega graph's checkpoint keeps today's shape", () => {
    expect(body(studio("checkpoints", { checkpointId: "cp-1", phase: "after", superstep: 3, next: ["b"], completed: ["a"], values: { v: 1 } }))).toEqual({
      config: { configurable: { thread_id: "thr-1", checkpoint_ns: "", checkpoint_id: "cp-1" } },
      metadata: { source: "loop", step: 3, run_id: "run-1" }, values: { v: 1 }, next: ["b"], parent_config: null, tasks: []
    });
  });

  it("WIRE-DEBUG-CHECKPOINT-KEYS: a debug checkpoint carries checkpoint and parent_checkpoint beside config and parent_config", () => {
    const omega = body(studio("debug", { type: "checkpoint", checkpoint: { id: "cp-1", phase: "after", superstep: 3, nextNodeIds: ["b"], completedNodeIds: ["a"], state: { v: 1 } } }));
    expect(omega.payload.checkpoint).toEqual({ thread_id: "thr-1", checkpoint_ns: "", checkpoint_id: "cp-1" });
    expect(omega.payload.parent_checkpoint).toBeNull();
    expect(omega.payload.config).toEqual({ configurable: { thread_id: "thr-1", checkpoint_ns: "", checkpoint_id: "cp-1" } });
    const native = body(studio("debug", { type: "checkpoint", step: 2, timestamp: "2026-01-01T00:00:00+00:00", payload: NATIVE_CHECKPOINT }));
    expect(native).toMatchObject({ type: "checkpoint", step: 2 });
    expect(native.payload.checkpoint).toEqual({ thread_id: "native-thread", checkpoint_ns: "" });
    expect(native.payload.parent_checkpoint).toEqual({ thread_id: "native-thread", checkpoint_ns: "" });
    expect(native.payload.tasks).toHaveLength(1);
    const first = body(studio("debug", { type: "checkpoint", step: 0, timestamp: "2026-01-01T00:00:00+00:00", payload: { ...NATIVE_CHECKPOINT, parent_config: null } }));
    expect(first.payload.parent_checkpoint).toBeNull();
  });

  it("WIRE-DEBUG-NO-NATIVE-CHECKPOINT-ID: a passed-through native debug checkpoint keeps thread and namespace only, in config, parent_config and task state", () => {
    const native = body(studio("debug", { type: "checkpoint", step: 2, timestamp: "2026-01-01T00:00:00+00:00", payload: NATIVE_CHECKPOINT }));
    expect(JSON.stringify(native)).not.toContain("NATIVE-");
    expect(native.payload.config).toEqual({ configurable: { thread_id: "native-thread", checkpoint_ns: "" } });
    expect(native.payload.parent_config).toEqual({ configurable: { thread_id: "native-thread", checkpoint_ns: "" } });
    expect(native.payload.tasks[0].state).toEqual({ configurable: { thread_id: "native-thread", checkpoint_ns: "sub:task-1" } });
    expect(native.payload).toMatchObject({ metadata: { source: "loop", step: 2 }, values: { steps: ["before"] }, next: ["sub"] });
    const first = body(studio("debug", { type: "checkpoint", step: 0, timestamp: "2026-01-01T00:00:00+00:00", payload: { ...NATIVE_CHECKPOINT, parent_config: null } }));
    expect(first.payload.parent_config).toBeNull();
    expect(JSON.stringify(first)).not.toContain("NATIVE-");
  });

  it("WIRE-DEBUG-CHECKPOINT-KEYS: a debug task part passes through as before", () => {
    const task = { type: "task", step: 1, timestamp: "2026-01-01T00:00:00+00:00", payload: { id: "t", name: "before", input: {}, triggers: [], metadata: {} } };
    expect(body(studio("debug", task))).toEqual(task);
  });
});
