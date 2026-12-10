import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { a2aMount } from "./a2a.js";
import type { ServeMountContext } from "./types.js";

// A2A v1.0.1 §4.1.3 (TASK_STATE_AUTH_REQUIRED, TASK_STATE_REJECTED), §4.2.2 (artifact chunks), §3.3.2 (401 challenge).
vi.mock("node:timers/promises", async (original) => ({
  ...await original<typeof import("node:timers/promises")>(),
  setTimeout: <T>(ms: number, value?: T, options?: { signal?: AbortSignal }) => new Promise<T | undefined>((resolve, reject) => {
    const signal = options?.signal;
    if (signal?.aborted) { reject(signal.reason); return; }
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(value); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  })
}));
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers();
});
const flush = async () => { for (let turn = 0; turn < 5; turn++) await new Promise<void>((resolve) => setImmediate(resolve)); };
const tick = async (ms = 1000) => { await vi.advanceTimersByTimeAsync(ms); await flush(); };
const T = "2026-11-16T10:00:00Z";
type Row = Record<string, unknown>;
const waitingStep = (waiting: Row) => ({ nodeId: "login", kind: "wait", status: "waiting", superstep: 1, waiting });
const authWait = (): Row => ({ id: "r1", entryId: "greet", threadId: "t1", status: "waiting", updatedAt: T, output: null,
  steps: [waitingStep({ kind: "wait", reason: "Sign in to the calendar", resumeKey: "login", authRequired: true })],
  checkpoints: [{ id: "c1", phase: "waiting", superstep: 1, nextNodeIds: ["login"] }], lastCheckpointId: "c1" });
const plainWait = (): Row => ({ ...authWait(), id: "r2",
  steps: [waitingStep({ kind: "wait", reason: "Which city?", resumeKey: "login" })] });
const rejected = (): Row => ({ id: "r3", entryId: "greet", threadId: "t3", status: "failed", updatedAt: T, output: null,
  steps: [{ nodeId: "approve", kind: "approval", status: "failed", superstep: 1, metadata: { failure: "approval_rejected" } }],
  checkpoints: [] });
const refused = (): Row => ({ id: "r5", entryId: "greet", threadId: "t5", status: "failed", updatedAt: T,
  output: { refused: true, reason: "policy" }, steps: [], checkpoints: [] });
const crashed = (): Row => ({ id: "r4", entryId: "greet", threadId: "t4", status: "failed", updatedAt: T,
  output: { error: "boom" }, steps: [{ nodeId: "a", kind: "agent", status: "failed", superstep: 0 }], checkpoints: [] });

function fixture(initial: Row[]) {
  const rows = new Map(initial.map((row) => [String(row.id), row]));
  const server = new EventEmitter();
  const upstream = { host: "127.0.0.1", port: 1, token: Buffer.alloc(32, 65).toString("base64url") };
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
    const pathname = new URL(String(url)).pathname;
    const match = /^\/studio\/v1\/runs\/([^/]+)$/.exec(pathname);
    const value = match ? rows.get(match[1]!) : pathname === "/studio/v1/entries/greet"
      ? { id: "greet", label: "Greet", status: "ready", runnable: true } : undefined;
    if (!value) return new Response(JSON.stringify({ error: { code: "not_found", message: "no" } }), { status: 404, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  }));
  const open = async (path: string, body: unknown, options: { v1?: boolean; sse?: boolean; token?: boolean } = {}) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      headers: { "content-type": "application/json", ...(options.v1 === false ? {} : { "a2a-version": "1.0" }),
        ...(options.sse ? { accept: "text/event-stream" } : {}) }, url: path, socket: { server }
    });
    const frames: Array<ReturnType<typeof JSON.parse>> = [];
    const res = Object.assign(new EventEmitter(), {
      destroyed: false, writableFinished: false, writableEnded: false, writableNeedDrain: false, headersSent: false,
      writeHead: vi.fn(() => { res.headersSent = true; }),
      write: vi.fn((wire: string) => { frames.push(JSON.parse(wire.slice(6))); return true; }),
      end: vi.fn(() => { res.writableFinished = true; res.writableEnded = true; res.emit("close"); }),
      destroy: vi.fn(() => { res.destroyed = true; res.emit("close"); })
    });
    const replies: Array<{ status: number; body: any; headers: Record<string, string> | undefined }> = [];
    const sendJson = vi.fn((status: number, value: unknown, _head?: boolean, headers?: Record<string, string>) => {
      replies.push({ status, body: value, headers }); res.end();
    });
    const query = async (query: { entryId: string }) => ({ hasMore: false, checked: rows.size,
      runs: [...rows.values()].filter((row) => row.entryId === query.entryId).map((row) => ({ id: row.id, workflowId: "w",
        status: row.status, createdAt: T, updatedAt: row.updatedAt, lastCheckpointId: null, entryId: row.entryId, threadId: row.threadId })) });
    const pending = Promise.resolve(a2aMount.handle({ req, res, method: "POST", pathname: path, cors: {}, upstream,
      authorize: async () => undefined, draining: () => false, sendJson, tokenAccepted: options.token ?? true,
      a2aTaskQuery: query, a2aTaskCursorKey: new Uint8Array(32).fill(7) } as unknown as ServeMountContext));
    cleanups.push(async () => { res.destroy(); await pending; });
    await flush();
    return { res, frames, replies, pending };
  };
  const rpc = async (method: string, params: unknown, options: { v1?: boolean; token?: boolean } = {}) => {
    const call = await open("/a2a/greet", { jsonrpc: "2.0", id: 1, method, params }, options);
    await call.pending;
    return call.replies[0]!;
  };
  return { rows, open, rpc };
}

describe("A2A lifecycle states beyond input-required and failed", () => {
  it("reports a credential wait as AUTH_REQUIRED (v1) and auth-required (0.3), a plain wait as INPUT_REQUIRED", async () => {
    const f = fixture([authWait(), plainWait()]);
    expect((await f.rpc("GetTask", { id: "r1" })).body.result.status.state).toBe("TASK_STATE_AUTH_REQUIRED");
    expect((await f.rpc("GetTask", { id: "r2" })).body.result.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
    expect((await f.rpc("tasks/get", { id: "r1" }, { v1: false })).body.result.status.state).toBe("auth-required");
  });

  it("ListTasks filters AUTH_REQUIRED to the credential wait and keeps it out of INPUT_REQUIRED", async () => {
    const f = fixture([authWait(), plainWait()]);
    const auth = (await f.rpc("ListTasks", { status: "TASK_STATE_AUTH_REQUIRED" })).body.result;
    expect(auth.tasks.map((task: { id: string }) => task.id)).toEqual(["r1"]);
    expect(auth.tasks[0].status.state).toBe("TASK_STATE_AUTH_REQUIRED");
    expect(auth.totalSize).toBe(1);
    const input = (await f.rpc("ListTasks", { status: "TASK_STATE_INPUT_REQUIRED" })).body.result;
    expect(input.tasks.map((task: { id: string }) => task.id)).toEqual(["r2"]);
  });

  it("reports a rejected required approval as REJECTED (v1) and rejected (0.3), a failure after work as FAILED", async () => {
    const f = fixture([rejected(), crashed()]);
    expect((await f.rpc("GetTask", { id: "r3" })).body.result.status.state).toBe("TASK_STATE_REJECTED");
    expect((await f.rpc("GetTask", { id: "r4" })).body.result.status.state).toBe("TASK_STATE_FAILED");
    expect((await f.rpc("tasks/get", { id: "r3" }, { v1: false })).body.result.status.state).toBe("rejected");
    const listed = (await f.rpc("ListTasks", { status: "TASK_STATE_REJECTED" })).body.result;
    expect(listed.tasks.map((task: { id: string }) => task.id)).toEqual(["r3"]);
    const failed = (await f.rpc("ListTasks", { status: "TASK_STATE_FAILED" })).body.result;
    expect(failed.tasks.map((task: { id: string }) => task.id)).toEqual(["r4"]);
  });

  it("streams the status change into AUTH_REQUIRED as one statusUpdate", async () => {
    const f = fixture([{ id: "r1", entryId: "greet", threadId: "t1", status: "running", updatedAt: T, output: null }]);
    const stream = await f.open("/a2a/greet", { jsonrpc: "2.0", id: "s", method: "SubscribeToTask", params: { id: "r1" } }, { sse: true });
    f.rows.set("r1", authWait());
    await tick();
    expect(stream.frames.slice(1).map((frame) => frame.result.statusUpdate.status.state)).toEqual(["TASK_STATE_AUTH_REQUIRED"]);
  });

  it("keeps a failed run with no steps and output { refused: true } FAILED, not REJECTED", async () => {
    const f = fixture([refused()]);
    expect((await f.rpc("GetTask", { id: "r5" })).body.result.status.state).toBe("TASK_STATE_FAILED");
    expect((await f.rpc("tasks/get", { id: "r5" }, { v1: false })).body.result.status.state).toBe("failed");
    expect((await f.rpc("ListTasks", { status: "TASK_STATE_REJECTED" })).body.result.tasks).toEqual([]);
    const failed = (await f.rpc("ListTasks", { status: "TASK_STATE_FAILED" })).body.result;
    expect(failed.tasks.map((task: { id: string }) => task.id)).toEqual(["r5"]);
  });

  it("still refuses a follow-up message to a rejected task with -32004", async () => {
    const f = fixture([rejected()]);
    const reply = await f.rpc("SendMessage", { message: { role: "ROLE_USER", messageId: "m9", taskId: "r3", parts: [{ text: "again" }] } });
    expect(reply.body.error.code).toBe(-32004);
  });
});

// A2A 1.0 §6.3 (multi-turn): an INPUT_REQUIRED task carries the agent's question as status.message, from the current
// wait step's reason, and nothing else from that step.
const v1Question = (id: string, text: string) => ({ role: "ROLE_AGENT", messageId: `${id}:input`, parts: [{ text }] });
const legacyQuestion = (id: string, text: string) => ({ kind: "message", role: "agent", messageId: `${id}:input`, taskId: id,
  contextId: "t1", parts: [{ kind: "text", text }] });
const approvalStep = () => ({ nodeId: "gate", kind: "approval", status: "waiting", superstep: 1,
  waiting: { kind: "approval", nodeId: "gate", reason: "Allowed?", approvalId: "gate", input: null } });
const approvalRequest = (runId: string) => ({ id: `${runId}:gate`, runId, workflowId: "w", traceId: "trace", checkpointId: "c1",
  checkpointCreatedAt: T, nodeId: "gate", approvalId: "gate", reason: "Allowed?", input: null, runCreatedAt: T, runUpdatedAt: T });

describe("A2A input-required status message", () => {
  it("a plain wait reports INPUT_REQUIRED with its reason as status.message (v1 and 0.3)", async () => {
    const f = fixture([plainWait(), { ...plainWait(), id: "r6", status: "paused" }]);
    expect((await f.rpc("GetTask", { id: "r2" })).body.result.status).toEqual({ state: "TASK_STATE_INPUT_REQUIRED",
      message: v1Question("r2", "Which city?"), timestamp: T });
    expect((await f.rpc("tasks/get", { id: "r2" }, { v1: false })).body.result.status).toEqual({ state: "input-required",
      message: legacyQuestion("r2", "Which city?") });
    expect((await f.rpc("GetTask", { id: "r6" })).body.result.status.message).toEqual(v1Question("r6", "Which city?"));
    // ListTasks stays coarse: state and timestamp only.
    const listed = (await f.rpc("ListTasks", { status: "TASK_STATE_INPUT_REQUIRED" })).body.result.tasks;
    expect(listed.map((task: { status: unknown }) => task.status)).toEqual([
      { state: "TASK_STATE_INPUT_REQUIRED", timestamp: T }, { state: "TASK_STATE_INPUT_REQUIRED", timestamp: T }]);
  });

  it("a credential wait keeps its auth message id while a plain wait uses the input one", async () => {
    const f = fixture([authWait(), plainWait()]);
    expect((await f.rpc("GetTask", { id: "r1" })).body.result.status.message)
      .toEqual({ role: "ROLE_AGENT", messageId: "r1:auth", parts: [{ text: "Sign in to the calendar" }] });
    expect((await f.rpc("GetTask", { id: "r2" })).body.result.status.message.messageId).toBe("r2:input");
  });

  it("an approval wait has no status.message", async () => {
    const f = fixture([plainWait(),
      { ...plainWait(), id: "r7", steps: [approvalStep()], approvals: [approvalRequest("r7")],
        checkpoints: [{ id: "c1", phase: "waiting", superstep: 1, nextNodeIds: ["gate"] }] },
      { ...plainWait(), id: "r8", steps: [...plainWait().steps as Row[], approvalStep()], approvals: [approvalRequest("r8")],
        checkpoints: [{ id: "c1", phase: "waiting", superstep: 1, nextNodeIds: ["login", "gate"] }] }]);
    // The same plain wait carries the question; an approval, alone or beside a wait, carries none.
    expect((await f.rpc("GetTask", { id: "r2" })).body.result.status.message).toEqual(v1Question("r2", "Which city?"));
    for (const id of ["r7", "r8"]) {
      expect((await f.rpc("GetTask", { id })).body.result.status).toEqual({ state: "TASK_STATE_INPUT_REQUIRED", timestamp: T });
      expect((await f.rpc("tasks/get", { id }, { v1: false })).body.result.status).toEqual({ state: "input-required" });
    }
  });

  it("several lifted waits have no status.message", async () => {
    const lifted = { kind: "wait", reason: "Which city?", resumeKey: "city",
      pending: [{ kind: "wait", reason: "Which city?", resumeKey: "city" }, { kind: "wait", reason: "Which day?", resumeKey: "day" }] };
    const f = fixture([plainWait(), { ...plainWait(), id: "r9", steps: [waitingStep(lifted)] },
      { ...plainWait(), id: "r10", steps: [waitingStep({ kind: "wait", reason: "Which city?", resumeKey: "city" }),
        { ...waitingStep({ kind: "wait", reason: "Which day?", resumeKey: "day" }), nodeId: "day" }] }]);
    expect((await f.rpc("GetTask", { id: "r2" })).body.result.status.message).toEqual(v1Question("r2", "Which city?"));
    for (const id of ["r9", "r10"]) {
      expect((await f.rpc("GetTask", { id })).body.result.status).toEqual({ state: "TASK_STATE_INPUT_REQUIRED", timestamp: T });
    }
  });

  it("waiting.input never appears in the task", async () => {
    const hidden = ["input-sentinel", "schema-sentinel", "resume-sentinel", "label-sentinel", "metadata-sentinel"];
    const f = fixture([{ ...plainWait(), id: "r11", steps: [{ ...waitingStep({ kind: "wait", reason: "Which city?",
      resumeKey: "resume-sentinel", label: "label-sentinel", input: { value: "input-sentinel" },
      answerSchema: { type: "string", title: "schema-sentinel" } }), metadata: { note: "metadata-sentinel" } }] }]);
    const v1 = (await f.rpc("GetTask", { id: "r11" })).body.result;
    const legacy = (await f.rpc("tasks/get", { id: "r11" }, { v1: false })).body.result;
    expect(v1.status.message).toEqual(v1Question("r11", "Which city?"));
    expect(legacy.status.message).toEqual(legacyQuestion("r11", "Which city?"));
    for (const word of hidden) expect(JSON.stringify([v1, legacy])).not.toContain(word);
  });

  it("the SSE statusUpdate for input-required carries the message", async () => {
    const f = fixture([{ id: "r2", entryId: "greet", threadId: "t1", status: "running", updatedAt: T, output: null }]);
    const v1 = await f.open("/a2a/greet", { jsonrpc: "2.0", id: "s", method: "SubscribeToTask", params: { id: "r2" } }, { sse: true });
    const legacy = await f.open("/a2a/greet", { jsonrpc: "2.0", id: "s", method: "tasks/resubscribe", params: { id: "r2" } },
      { sse: true, v1: false });
    f.rows.set("r2", plainWait());
    await tick();
    expect(v1.frames.slice(1).map((frame) => frame.result.statusUpdate.status)).toEqual([
      { state: "TASK_STATE_INPUT_REQUIRED", message: v1Question("r2", "Which city?"), timestamp: T }]);
    expect(legacy.frames.slice(1).map((frame) => frame.result.status)).toEqual([
      { state: "input-required", message: legacyQuestion("r2", "Which city?") }]);
  });
});

describe("A2A artifact chunks", () => {
  const big = `${"a".repeat(16_384)}${"b".repeat(100)}`;
  const run = (status: string): Row => ({ id: "r1", entryId: "greet", threadId: "t1", status, updatedAt: T, output: big });

  it.each([{ v1: true }, { v1: false }])("sends a long text output as two chunks: append false then true, lastChunk last (v1=$v1)", async ({ v1 }) => {
    const f = fixture([run("running")]);
    const method = v1 ? "SubscribeToTask" : "tasks/resubscribe";
    const stream = await f.open("/a2a/greet", { jsonrpc: "2.0", id: "s", method, params: { id: "r1" } }, { sse: true, v1 });
    f.rows.set("r1", run("succeeded")); await tick(); await stream.pending;
    const updates = stream.frames.map((frame) => frame.result).filter((result) => result.artifactUpdate ?? result.kind === "artifact-update")
      .map((result) => result.artifactUpdate ?? result);
    expect(updates.map((update) => [update.append, update.lastChunk])).toEqual([[false, false], [true, true]]);
    const text = (update: any) => update.artifact.parts[0].text as string;
    expect(updates.map(text).join("")).toBe(big);
    expect(updates.every((update) => update.artifact.artifactId === "r1:output")).toBe(true);
    // The artifact chunks precede the terminal status, and the short-output single frame stays append:false/lastChunk:true.
    const last = stream.frames.at(-1)!.result;
    expect(last.statusUpdate?.status.state ?? last.status.state).toMatch(/COMPLETED|completed/);
  });
});

describe("A2A 401 challenge", () => {
  it("answers an unauthenticated extended-card request with 401 and a WWW-Authenticate challenge", async () => {
    const f = fixture([]);
    const reply = await f.rpc("GetExtendedAgentCard", {}, { token: false });
    expect(reply.status).toBe(401);
    expect(reply.headers?.["www-authenticate"]).toMatch(/^Bearer/);
  });
});
