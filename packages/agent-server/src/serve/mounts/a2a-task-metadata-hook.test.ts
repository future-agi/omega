import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow, type Sandbox } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { startStudioServer } from "@omega/studio";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { MemoryPushConfigStore } from "./a2a-push.js";

const TOKEN = Buffer.alloc(32, 41).toString("base64url");
const PRIVATE = Buffer.alloc(32, 42).toString("base64url");
const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

function waiting() {
  return { id: "r1", entryId: "greet", threadId: "t1", status: "waiting", output: null as unknown,
    metadata: undefined as unknown, lastCheckpointId: "cp1", updatedAt: "2026-11-16T00:00:00Z",
    checkpoints: [{ id: "cp1", phase: "waiting", superstep: 1, nextNodeIds: ["reply"] }],
    steps: [{ nodeId: "reply", status: "waiting", superstep: 1, waiting: { kind: "wait", resumeKey: "answer" } }] };
}

// Real mount transport; the fake Studio persists only metadata present in the run POST body.
// This is a stored-record fixture, not evidence of the real index-only queued projection.
async function fixture(studio?: FrontServerOptions["upstream"]) {
  const seen: Array<{ method: string; path: string; body: unknown; prefer?: string }> = [];
  const state = { run: { ...waiting(), status: "succeeded", output: "Hello, Ada" as unknown } };
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const path = req.url ?? "/", method = req.method ?? "GET";
      const body = text ? JSON.parse(text) : null;
      seen.push({ method, path, body, ...(req.headers.prefer ? { prefer: req.headers.prefer } : {}) });
      const reply = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
      };
      if (path === "/studio/v1/entries/greet") return reply(200, { id: "greet", status: "ready", runnable: true });
      if (path === "/studio/v1/threads" && method === "POST") return reply(201, { id: "t1", entryId: "greet" });
      if (path === "/studio/v1/threads/t1") return reply(200, { id: "t1", entryId: "greet" });
      if (path === "/studio/v1/threads/t1/runs" && method === "POST") {
        state.run.metadata = Object.hasOwn(body, "metadata") ? body.metadata : undefined;
        return reply(202, state.run);
      }
      if (path === "/studio/v1/runs/r1" || path === "/studio/v1/runs/r1/join") return reply(200, state.run);
      if (path === "/studio/v1/runs/r1/resume" && method === "POST") {
        state.run.status = "succeeded"; state.run.output = "Received Ada";
        return reply(202, state.run);
      }
      return reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: studio ?? { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, draining: () => false,
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => front.close(100));
  const post = (body: unknown, version: string) => fetch(`http://127.0.0.1:${front.port}/a2a/greet`, {
    method: "POST", headers: { ...headers, "a2a-version": version, accept: "text/event-stream, application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
  const rpc = (method: string, params: unknown) => post({ jsonrpc: "2.0", id: 0, method, params }, method.includes("/") ? "0.3" : "1.0");
  return { rpc, post, seen, state, posts: () => seen.filter((item) => item.method === "POST") };
}

async function runningStudioFixture() {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const model = scriptedModel({ id: "a2a-metadata-local", turns: [async () => {
    entered(); await gate; return "Hello, Ada";
  }] });
  const unavailable = () => { throw new Error("No sandbox I/O in this fixture"); };
  const sandbox: Sandbox = { mode: "local", run: unavailable, readFile: unavailable, writeFile: unavailable, listFiles: unavailable };
  const runtime = new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry().register(model), sandboxFactory: () => sandbox });
  const workflow: AgentWorkflow = { id: "greet", name: "Blocked A2A metadata fixture", entryNodeIds: ["answer"], outputNodeId: "answer",
    nodes: [{ id: "answer", kind: "agent", config: { agentId: "agent" } }], edges: [] };
  const store = new InMemoryWorkflowRunStore();
  const studio = await startStudioServer({ fixture: { workflow, runnerOptions: { runtime,
    agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Reply", tools: [] }] } }, store, token: PRIVATE, port: 0 });
  cleanups.push(async () => { release(); await studio.close(); });
  const api = new StudioClient({ baseUrl: studio.url, token: PRIVATE });
  const front = await fixture({ host: studio.host, port: studio.port, token: PRIVATE });
  return { ...front, api, store, release, entered: started };
}

async function firstFrame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let text = "";
  const decoder = new TextDecoder();
  while (!text.includes("\n\n")) {
    const next = await reader.read();
    if (next.done) throw new Error("A2A stream ended without an initial Task");
    text += decoder.decode(next.value, { stream: true });
  }
  const frame = text.slice(0, text.indexOf("\n\n"));
  expect(frame).toMatch(/^data: /);
  return JSON.parse(frame.slice(6));
}

async function result(response: Response) {
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({ jsonrpc: "2.0", id: 0 });
  expect(body).not.toHaveProperty("error");
  expect(JSON.stringify(body)).not.toContain(PRIVATE);
  return body.result;
}
async function invalid(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).not.toContain("text/event-stream");
  expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 0,
    error: { code: -32602, message: "Invalid or unsupported parameters" } });
}
function sendParams(v1: boolean) {
  return { message: { ...(v1 ? { role: "ROLE_USER" } : { kind: "message", role: "user" }), messageId: "m1",
    parts: [{ ...(v1 ? {} : { kind: "text" }), text: "Ada" }] }, configuration: { blocking: true } };
}
function nested(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = { leaf: true };
  for (let level = 1; level < depth; level++) value = { next: value };
  return value;
}
const callerMetadata = () => ({ label: "request-only", nested: { list: [null, true, false, 2.5, { name: "Ada" }] },
  workflowResumes: { answer: "not a resume" }, workflowApprovals: { approval: false }, threadState: { value: "not a seed" } });

// Values stay JSON on the wire; function/undefined/NaN cases belong to the pure module tests.
const refusedMetadata: Array<[string, unknown]> = [
  ["null", null], ["array", []], ["string", "do not echo metadata"], ["number", 7], ["boolean", true],
  ["nine levels", nested(9)], ["16385 ASCII bytes", { x: "x".repeat(16377) }],
  ["16385 UTF-8 bytes", { x: "é".repeat(8188) + "a" }]
];

describe.each([true, false])("A2A task metadata mount v1=%s", (v1) => {
  const send = v1 ? "SendMessage" : "message/send", get = v1 ? "GetTask" : "tasks/get";
  const sendStream = v1 ? "SendStreamingMessage" : "message/stream";
  const sentTask = async (response: Response) => {
    const value = await result(response);
    if (v1) { expect(Object.keys(value)).toEqual(["task"]); return value.task; }
    expect(value.kind).toBe("task"); return value;
  };

  it("persists request metadata under exactly a2aTask and returns it on send and get", async () => {
    const f = await fixture(), metadata = callerMetadata();
    const task = await sentTask(await f.rpc(send, { ...sendParams(v1), metadata }));
    expect(task).toMatchObject({ id: "r1", contextId: "t1", metadata });
    expect(task.metadata).not.toHaveProperty("a2aTask");
    expect(f.posts()).toEqual([
      expect.objectContaining({ path: "/studio/v1/threads", body: { entryId: "greet" } }),
      expect.objectContaining({ path: "/studio/v1/threads/t1/runs", prefer: "respond-async",
        body: { entry: "greet", input: "Ada", metadata: { a2aTask: metadata } } })
    ]);
    expect(f.seen.at(-1)?.path).toBe("/studio/v1/runs/r1/join");
    expect(f.state.run.metadata).toEqual({ a2aTask: metadata });
    // A separate request must read the serialized stored snapshot, not an object retained from SendMessage.
    expect((await result(await f.rpc(get, { id: task.id }))).metadata).toEqual(metadata);
  });

  it("keeps explicit empty metadata but adds nothing when it is omitted", async () => {
    const f = await fixture();
    for (const extra of [{ metadata: {} }, {}]) {
      const task = await sentTask(await f.rpc(send, { ...sendParams(v1), ...extra }));
      const got = await result(await f.rpc(get, { id: task.id }));
      const body = f.posts().at(-1)?.body;
      if (Object.hasOwn(extra, "metadata")) {
        expect(body).toEqual({ entry: "greet", input: "Ada", metadata: { a2aTask: {} } });
        expect(task.metadata).toEqual({}); expect(got.metadata).toEqual({});
      } else {
        expect(body).toEqual({ entry: "greet", input: "Ada" });
        expect(task).not.toHaveProperty("metadata"); expect(got).not.toHaveProperty("metadata");
      }
    }
  });

  it("does not promote message metadata or merge it into request metadata", async () => {
    const f = await fixture(), params = sendParams(v1), metadata = { source: "request" };
    const message = { ...params.message, metadata: { source: "message", messageOnly: true } };
    const onlyMessage = await sentTask(await f.rpc(send, { ...params, message }));
    expect(onlyMessage).not.toHaveProperty("metadata");
    expect(f.posts().at(-1)?.body).toEqual({ entry: "greet", input: "Ada" });
    const both = await sentTask(await f.rpc(send, { ...params, message, metadata }));
    expect(both.metadata).toEqual(metadata);
    expect(f.posts().at(-1)?.body).toEqual({ entry: "greet", input: "Ada", metadata: { a2aTask: metadata } });
    expect((await result(await f.rpc(get, { id: both.id }))).metadata).toEqual(metadata);
  });

  it.each(refusedMetadata)("refuses %s before thread, run, resume or push effects", async (_name, metadata) => {
    // If validation regresses, fail at the first push-store write rather than contacting any callback.
    const push = vi.spyOn(MemoryPushConfigStore.prototype, "set").mockImplementation(() => { throw new Error("Unexpected push registration"); });
    const f = await fixture(), params = sendParams(v1);
    f.state.run = waiting();
    for (const message of [params.message, { ...params.message, contextId: "t1" }, { ...params.message, taskId: "r1" }]) {
      for (const method of [send, sendStream]) {
        await invalid(await f.rpc(method, { ...params, message, metadata }));
        await invalid(await f.rpc(method, { ...params, message, metadata,
          configuration: { ...params.configuration, pushNotificationConfig: { id: "p1", url: "https://hooks.example.test/callback" } } }));
      }
    }
    expect(f.seen).toEqual([]);
    expect(push).not.toHaveBeenCalled();
  });

  it.each(["__proto__", "constructor", "prototype"])("refuses raw JSON %s keys at root, nested and array levels before effects", async (key) => {
    const push = vi.spyOn(MemoryPushConfigStore.prototype, "set").mockImplementation(() => { throw new Error("Unexpected push registration"); });
    const f = await fixture(), params = sendParams(v1);
    f.state.run = waiting();
    const bad = `{"${key}":{"doNotEcho":"metadata-value"}}`;
    for (const raw of [bad, `{"nested":${bad}}`, `{"nested":[${bad}]}`]) {
      for (const message of [params.message, { ...params.message, taskId: "r1" }]) {
        for (const method of [send, sendStream]) {
          const body = JSON.stringify({ jsonrpc: "2.0", id: 0, method, params: { ...params, message,
            configuration: { ...params.configuration, pushNotificationConfig: { id: "p1", url: "https://hooks.example.test/callback" } } } });
          // Insert the literal rather than using object syntax, where __proto__ would not be an own JSON field.
          await invalid(await f.post(body.slice(0, -2) + `,"metadata":${raw}}}`, v1 ? "1.0" : "0.3"));
        }
      }
    }
    expect(f.seen).toEqual([]);
    expect(push).not.toHaveBeenCalled();
  });

  it.each([
    ["eight levels", nested(8)], ["16384 ASCII bytes", { x: "x".repeat(16376) }],
    ["16384 UTF-8 bytes", { x: "é".repeat(8188) }]
  ] as const)("accepts and persists %s", async (name, metadata) => {
    if (name.includes("bytes")) expect(new TextEncoder().encode(JSON.stringify(metadata)).length).toBe(16384);
    const f = await fixture();
    const task = await sentTask(await f.rpc(send, { ...sendParams(v1), metadata }));
    expect(task.metadata).toEqual(metadata);
    expect(f.posts().at(-1)?.body).toEqual({ entry: "greet", input: "Ada", metadata: { a2aTask: metadata } });
    expect((await result(await f.rpc(get, { id: task.id }))).metadata).toEqual(metadata);
  });

  it("projects only valid stored a2aTask and omits foreign or malformed metadata without failure", async () => {
    const f = await fixture();
    f.state.run.metadata = { a2aTask: { visible: true }, foreign: { private: true }, workflowResumes: { answer: "internal" } };
    expect((await result(await f.rpc(get, { id: "r1" }))).metadata).toEqual({ visible: true });
    for (const metadata of [undefined, { foreign: { private: true } }, { a2aTask: null }, { a2aTask: [] },
      { a2aTask: "invalid" }, { a2aTask: nested(9) }, { a2aTask: { x: "x".repeat(16377) } },
      JSON.parse('{"a2aTask":{"nested":{"constructor":1}}}')]) {
      f.state.run.metadata = metadata;
      const task = await result(await f.rpc(get, { id: "r1" }));
      expect(task).toMatchObject({ id: "r1", status: { state: v1 ? "TASK_STATE_COMPLETED" : "completed" } });
      expect(task).not.toHaveProperty("metadata");
      expect(JSON.stringify(task)).not.toContain("foreign");
    }
    expect(f.posts()).toEqual([]);
  });

  it("includes stored metadata in the initial send-stream Task snapshot", async () => {
    const f = await fixture(), metadata = callerMetadata();
    // Already terminal: the initial Task is the whole stream, with no timer or synthetic update needed.
    const response = await f.rpc(sendStream, { ...sendParams(v1), metadata });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const frames = (await response.text()).trim().split("\n\n");
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatch(/^data: /);
    const frame = JSON.parse(frames[0]!.slice(6));
    expect(frame).toMatchObject({ jsonrpc: "2.0", id: 0 });
    expect(frame).not.toHaveProperty("error");
    const task = v1 ? frame.result.task : frame.result;
    expect(task).toMatchObject({ id: "r1", metadata });
    if (v1) expect(Object.keys(frame.result)).toEqual(["task"]);
    else expect(task.kind).toBe("task");
    expect(f.posts().at(-1)?.body).toEqual({ entry: "greet", input: "Ada", metadata: { a2aTask: metadata } });
    expect(f.seen.some((item) => item.path.endsWith("/join"))).toBe(false);
  });

  it.each(["initial streaming snapshot", "concurrent GetTask", "completed GetTask"] as const)("exposes Task.metadata on real Studio %s", async (phase) => {
    const f = await runningStudioFixture(), metadata = callerMetadata();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await f.rpc(sendStream, { ...sendParams(v1), metadata });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      reader = response.body!.getReader();
      const frame = await firstFrame(reader);
      expect(frame).toMatchObject({ jsonrpc: "2.0", id: 0 });
      expect(frame).not.toHaveProperty("error");
      const initial = v1 ? frame.result.task : frame.result;
      if (v1) expect(Object.keys(frame.result)).toEqual(["task"]);
      else expect(initial.kind).toBe("task");
      await f.entered;
      expect(initial.status.state).toBe(v1 ? "TASK_STATE_WORKING" : "working");
      expect((await f.api.getRun(initial.id)).status).toBe("running");
      expect(await f.store.get(initial.id)).toBeUndefined();
      if (phase === "completed GetTask") {
        f.release();
        expect((await f.api.join(initial.id)).status).toBe("succeeded");
      }
      const task = phase === "initial streaming snapshot" ? initial : await result(await f.rpc(get, { id: initial.id }));
      expect(task.status.state).toBe(phase === "completed GetTask"
        ? (v1 ? "TASK_STATE_COMPLETED" : "completed") : (v1 ? "TASK_STATE_WORKING" : "working"));
      expect(task.metadata).toEqual(metadata);
      expect(task.metadata).not.toHaveProperty("a2aTask");
      expect(f.seen).toEqual([]); // The fake upstream never provided a Task or persisted its metadata.
    } finally {
      f.release();
      await reader?.cancel();
    }
  }, 30_000);

  it("validates a waiting-task continuation without replacing stored metadata or starting a run", async () => {
    const f = await fixture(), params = sendParams(v1), original = { source: "original" };
    f.state.run = { ...waiting(), metadata: { a2aTask: original, foreign: { private: true } } };
    const message = { ...params.message, taskId: "r1", contextId: "t1" };
    await invalid(await f.rpc(send, { ...params, message, metadata: nested(9) }));
    expect(f.seen).toEqual([]);
    const task = await sentTask(await f.rpc(send, { ...params, message, metadata: { source: "replacement" } }));
    expect(task).toMatchObject({ id: "r1", contextId: "t1", metadata: original });
    expect(f.posts()).toEqual([expect.objectContaining({ path: "/studio/v1/runs/r1/resume", prefer: "respond-async",
      body: { checkpointId: "cp1", metadata: { workflowResumes: { answer: "Ada" }, studioAnswerMessages: expect.any(Object) } } })]);
    expect(f.state.run.metadata).toEqual({ a2aTask: original, foreign: { private: true } });
    expect((await result(await f.rpc(get, { id: task.id }))).metadata).toEqual(original);
  });

  it("preserves the entry default preset beside a2aTask through real Studio run start and storage", async () => {
    const unavailable = () => { throw new Error("No sandbox I/O in this fixture"); };
    const sandbox: Sandbox = { mode: "local", run: unavailable, readFile: unavailable, writeFile: unavailable, listFiles: unavailable };
    const runtime = new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry(), sandboxFactory: () => sandbox });
    const workflow: AgentWorkflow = { id: "greet", name: "A2A metadata fixture", entryNodeIds: ["final"], outputNodeId: "final",
      nodes: [{ id: "final", kind: "output" }], edges: [] };
    const store = new InMemoryWorkflowRunStore();
    const studio = await startStudioServer({ fixture: { workflow, runnerOptions: { runtime } }, store, token: PRIVATE, port: 0 });
    cleanups.push(() => studio.close());
    const api = new StudioClient({ baseUrl: studio.url, token: PRIVATE });
    const preset = await api.createPreset("greet", { name: "Task metadata default", config: {} });
    await api.setDefaultPreset("greet", preset.id);
    const f = await fixture({ host: studio.host, port: studio.port, token: PRIVATE });
    const metadata = callerMetadata();
    const task = await sentTask(await f.rpc(send, { ...sendParams(v1), metadata }));
    expect(task.metadata).toEqual(metadata);
    const record = await store.get(task.id);
    expect(record?.input.metadata).toEqual({ a2aTask: metadata,
      studioPreset: { id: preset.id, name: preset.name, version: 1, incarnation: preset.incarnation, agents: {} } });
    // Preset context stays in input; only the allowlisted task namespace is public run metadata.
    expect(record?.metadata).toEqual({ a2aTask: metadata });
    const stored = await api.getRun(task.id);
    expect(stored.metadata).toEqual({ a2aTask: metadata });
    expect(stored.preset).toEqual({ id: preset.id, name: preset.name, version: 1 });
    expect((await result(await f.rpc(get, { id: task.id }))).metadata).toEqual(metadata);
    expect(f.seen).toEqual([]); // No fake upstream supplied the preset result.
  }, 30_000);
});
