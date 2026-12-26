import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow, type Sandbox } from "@omega/core";
import { startStudioServer } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";

const TOKEN = Buffer.alloc(32, 21).toString("base64url");
const PRIVATE = Buffer.alloc(32, 22).toString("base64url");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
/** The question whether a message has answered the run before: at no checkpoint, so Studio can only refuse it. */
const asked = () => ({ checkpointId: "a2a:message", metadata: { studioAnswerMessages: KEPT } });
/** What a resume keeps of its message: one hash, and the hash of what it said. */
const KEPT = expect.toSatisfy((kept: object) => Object.entries(kept).length === 1 && /^[0-9a-f]{64} [0-9a-f]{64}$/.test(Object.entries(kept)[0]!.join(" ")));
const methods = ["SendMessage", "message/send", "SendStreamingMessage", "message/stream"] as const;
const isV1 = (method: string) => method.startsWith("Send");
const isStream = (method: string) => method.includes("tream");
function params(method: string, changes: Record<string, unknown> = {}, blocking = false) {
  return { message: { ...(isV1(method) ? { role: "ROLE_USER" } : { kind: "message", role: "user" }),
    messageId: "answer-1", taskId: "r1", parts: [{ ...(isV1(method) ? {} : { kind: "text" }), text: "Ada" }], ...changes },
    configuration: { returnImmediately: !blocking } };
}
function waiting(status = "waiting") {
  return { id: "r1", entryId: "greet", threadId: "t1" as string | null, status, output: null as unknown,
    error: { message: PRIVATE }, lastCheckpointId: "cp1", updatedAt: "2026-11-16T00:00:00Z",
    checkpoints: [{ id: "cp1", phase: "waiting", superstep: 1, nextNodeIds: ["reply"] }],
    steps: [{ nodeId: "reply", status: "waiting", superstep: 1,
      waiting: { kind: "wait", resumeKey: "answer", input: PRIVATE, reason: "What is your name?" } }] };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => { resolve = yes; });
  return { promise, resolve };
}
async function fixture(options: Partial<Pick<FrontServerOptions, "auth" | "authenticate" | "upstream">> = {}) {
  const seen: Array<{ method: string; path: string; body: unknown; prefer?: string }> = [];
  const state = { run: waiting(), draining: false, failResume: false, disconnectResume: false, resumeId: "r1", resumeEntry: "greet",
    beforeResume: async () => {}, nextStatus: "running", joinStatus: "succeeded" };
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const path = req.url ?? "/", method = req.method ?? "GET";
      seen.push({ method, path, body: text ? JSON.parse(text) : null, ...(req.headers.prefer ? { prefer: req.headers.prefer } : {}) });
      const reply = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
      };
      if (path === "/studio/v1/entries/greet") return reply(200, { id: "greet", status: "ready", runnable: true });
      if (path === "/studio/v1/runs/r1") return reply(200, state.run);
      if (path === "/studio/v1/runs/r1/resume" && method === "POST") {
        // The question whether this message has answered the run before: at no checkpoint, so it can only be refused.
        if (text.includes('"checkpointId":"a2a:message"')) return reply(409, { error: { code: "invalid_run", message: PRIVATE } });
        await state.beforeResume();
        if (state.disconnectResume) { res.destroy(); return; }
        if (state.failResume) return reply(500, { error: { code: "internal", message: PRIVATE } });
        state.run.status = state.nextStatus;
        return reply(202, { ...state.run, id: state.resumeId, entryId: state.resumeEntry });
      }
      if (path === "/studio/v1/runs/r1/join") {
        state.run.status = state.joinStatus; state.run.output = "Received Ada";
        return reply(200, state.run);
      }
      if (path === "/studio/v1/threads" && method === "POST") return reply(201, { id: "t9" });
      if (path === "/studio/v1/threads/t1") return reply(200, { id: "t1", entryId: "greet" });
      if (["/studio/v1/threads/t1/runs", "/studio/v1/threads/t9/runs"].includes(path) && method === "POST") {
        state.run.status = "running"; state.run.threadId = path.includes("t9") ? "t9" : "t1";
        return reply(202, state.run);
      }
      reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, draining: () => state.draining,
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }), ...options
  });
  cleanups.push(() => front.close(100));
  const rpc = (method: string, body: unknown, extra: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${front.port}/a2a/greet`, { method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
        ...(isStream(method) ? { accept: "text/event-stream" } : {}), ...extra },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method, params: body }) });
  return { rpc, state, seen, posts: () => seen.filter((item) => item.method === "POST"),
    resumes: () => seen.filter((item) => item.path.endsWith("/resume")) };
}
async function taskResult(response: Response, method: string) {
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).not.toHaveProperty("error");
  expect(JSON.stringify(body)).not.toContain(PRIVATE);
  return method === "SendMessage" ? body.result.task : body.result;
}
async function fault(response: Response, status: number, code: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).not.toContain("text/event-stream");
  const text = await response.text();
  expect(JSON.parse(text)).toMatchObject({ jsonrpc: "2.0", id: 0, error: { code } });
  for (const hidden of [PRIVATE, "contextId", "cp1", "resumeKey"]) expect(text).not.toContain(hidden);
}
async function stream(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  cleanups.push(async () => { await reader.cancel().catch(() => {}); });
  let buffer = "";
  return { next: async () => {
    while (!buffer.includes("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) return undefined;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const boundary = buffer.indexOf("\n\n"), frame = JSON.parse(buffer.slice(0, boundary).replace(/^data: /, ""));
    buffer = buffer.slice(boundary + 2);
    expect(JSON.stringify(frame)).not.toContain(PRIVATE);
    return frame;
  }, cancel: () => reader.cancel() };
}

describe("A2A same-task continuation", () => {
  it.each(["waiting", "paused"])("GetTask maps Studio %s to input-required in both versions", async (status) => {
    const f = await fixture(); f.state.run.status = status;
    // The wait's reason is the agent's question (A2A 1.0 §6.3); its input stays hidden (taskResult checks PRIVATE).
    const message = { GetTask: { role: "ROLE_AGENT", messageId: "r1:input", parts: [{ text: "What is your name?" }] },
      "tasks/get": { kind: "message", role: "agent", messageId: "r1:input", taskId: "r1", contextId: "t1",
        parts: [{ kind: "text", text: "What is your name?" }] } } as const;
    for (const method of ["GetTask", "tasks/get"] as const) {
      expect(await taskResult(await f.rpc(method, { id: "r1" }), method)).toMatchObject({ id: "r1", contextId: "t1",
        status: { state: method === "GetTask" ? "TASK_STATE_INPUT_REQUIRED" : "input-required", message: message[method] } });
    }
    expect(f.posts()).toEqual([]);
  });

  it.each(["SendMessage", "message/send"])("%s resumes the current wait with text under the same task id", async (method) => {
    const f = await fixture();
    expect(await taskResult(await f.rpc(method, params(method)), method)).toMatchObject({ id: "r1", contextId: "t1",
      status: { state: isV1(method) ? "TASK_STATE_WORKING" : "working" } });
    expect(f.posts()).toEqual([expect.objectContaining({ path: "/studio/v1/runs/r1/resume", prefer: "respond-async",
      body: { checkpointId: "cp1", metadata: { workflowResumes: { answer: "Ada" }, studioAnswerMessages: KEPT } } })]);
    expect(f.seen.some((item) => item.path.endsWith("/join"))).toBe(false);
  });

  it.each(["SendMessage", "message/send"])("%s joins a blocking continuation and returns the same completed task", async (method) => {
    const f = await fixture();
    expect(await taskResult(await f.rpc(method, params(method, { contextId: "t1" }, true)), method)).toMatchObject({
      id: "r1", contextId: "t1", status: { state: isV1(method) ? "TASK_STATE_COMPLETED" : "completed" },
      artifacts: [{ artifactId: "r1:output" }] });
    expect(f.resumes()).toHaveLength(1);
    expect(f.seen.at(-1)?.path).toBe("/studio/v1/runs/r1/join");
  });

  it("a waiting checkpoint resumes with data without replacing original input", async () => {
    const f = await fixture();
    const data = { answer: "Ada", nested: { unchanged: true } };
    expect(await taskResult(await f.rpc("SendMessage", params("SendMessage", { parts: [{ data }] })), "SendMessage")).toMatchObject({ id: "r1" });
    expect(f.resumes()[0]?.body).toEqual({ checkpointId: "cp1", metadata: { workflowResumes: { answer: data }, studioAnswerMessages: KEPT } });
  });

  it("a process-interrupted task stays failed and is not continued over A2A", async () => {
    const f = await fixture(); f.state.run.status = "interrupted";
    for (const method of ["GetTask", "tasks/get"]) {
      expect(await taskResult(await f.rpc(method, { id: "r1" }), method)).toMatchObject({
        status: { state: method === "GetTask" ? "TASK_STATE_FAILED" : "failed" } });
    }
    await fault(await f.rpc("SendMessage", params("SendMessage")), 200, -32004);
    expect(f.posts().map((post) => post.body)).toEqual([asked()]);
  });

  it.each(methods)("%s masks unknown, foreign-entry and mismatched-id tasks without writes", async (method) => {
    const f = await fixture();
    await fault(await f.rpc(method, params(method, { taskId: "missing" })), 200, -32001);
    f.state.run.entryId = "other";
    await fault(await f.rpc(method, params(method)), 200, -32001);
    f.state.run.entryId = "greet"; f.state.run.id = "other";
    await fault(await f.rpc(method, params(method)), 200, -32001);
    expect(f.posts()).toEqual([]);
  });

  it.each(methods)("%s masks denied per-row reads before any task or context disclosure", async (method) => {
    for (const status of [403, 404] as const) {
      const deny = vi.fn(() => ({ allow: false as const, status, reason: PRIVATE }));
      const f = await fixture({ auth: { "runs:read": deny } });
      await fault(await f.rpc(method, params(method, { contextId: "wrong" })), 200, -32001);
      expect(deny).toHaveBeenCalledWith(expect.objectContaining({ operationId: "getRun", pathname: "/studio/v1/runs/r1" }));
      expect(f.seen.some((item) => item.path === "/studio/v1/runs/r1")).toBe(false);
      expect(f.posts()).toEqual([]);
    }
  });

  it.each(methods)("%s returns UnsupportedOperation for terminal tasks and invalid params for a context mismatch", async (method) => {
    const f = await fixture();
    await fault(await f.rpc(method, params(method, { contextId: "wrong" })), 200, -32602);
    for (const status of ["succeeded", "failed", "cancelled"]) {
      f.state.run.status = status;
      await fault(await f.rpc(method, params(method)), 200, -32004);
    }
    // Studio is only asked whether it knows the message; no answer is dispatched.
    expect(f.posts().map((post) => post.body)).toEqual(Array.from({ length: 3 }, asked));
  });

  it("a step holding several lifted waits is ambiguous and no answer is dispatched", async () => {
    const f = await fixture();
    (f.state.run.steps[0]!.waiting as Record<string, unknown>).pending = [
      { kind: "wait", resumeKey: "first" }, { kind: "wait", resumeKey: "second" }];
    await fault(await f.rpc("SendMessage", params("SendMessage")), 200, -32004);
    expect(f.resumes().map((post) => post.body)).toEqual([asked()]);
  });

  it("a resume-denied attempt reserves nothing, so the same messageId resumes once permission is granted", async () => {
    let allowed = false;
    const f = await fixture({ auth: { "runs:update": () => allowed ? { allow: true } : { allow: false, status: 403, reason: PRIVATE } } });
    await fault(await f.rpc("SendMessage", params("SendMessage")), 403, -32000);
    expect(f.resumes()).toEqual([]);
    allowed = true;
    expect(await taskResult(await f.rpc("SendMessage", params("SendMessage")), "SendMessage")).toMatchObject({ id: "r1" });
    expect(f.resumes()).toHaveLength(1);
  });

  it.each(methods)("%s releases the claim after fetch-wrapper resume authorization refusal", async (method) => {
    for (const status of [403, 404] as const) {
      let checks = 0;
      const authorize = vi.fn(() => ++checks === 2
        ? { allow: false as const, status, reason: PRIVATE } : { allow: true as const });
      const f = await fixture({ auth: { "runs:update": authorize } });
      const refused = await f.rpc(method, params(method));
      // A2A 1.0 §9.5: the v1 names carry ErrorInfo in error.data; the 0.3 names keep no data.
      expect(await refused.clone().json()).toEqual({ jsonrpc: "2.0", id: 0,
        error: { code: -32001, message: "Entry or task not found", ...(method.includes("/") ? {} : { data: [{
          "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TASK_NOT_FOUND", domain: "a2a-protocol.org" }] }) } });
      await fault(refused, 200, -32001);
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(f.resumes()).toEqual([]);
      expect(f.posts()).toEqual([]);
      // Permission is restored, but the task and messageId are unchanged.
      if (isStream(method)) {
        f.state.nextStatus = "succeeded";
        const events = await stream(await f.rpc(method, params(method))), first = await events.next();
        expect(isV1(method) ? first.result.task : first.result).toMatchObject({ id: "r1" });
        expect(await events.next()).toBeUndefined();
      } else {
        expect(await taskResult(await f.rpc(method, params(method)), method)).toMatchObject({ id: "r1" });
      }
      expect(authorize).toHaveBeenCalledTimes(4);
      expect(f.resumes()).toHaveLength(1);
      expect(f.posts()).toHaveLength(1);
    }
  });

  it("releases the claim when draining begins in fetch-wrapper resume authorization", async () => {
    let checks = 0, drain = () => {};
    const f = await fixture({ auth: { "runs:update": () => {
      if (++checks === 2) drain();
      return { allow: true };
    } } });
    drain = () => { f.state.draining = true; };
    await fault(await f.rpc("SendMessage", params("SendMessage")), 503, -32000);
    expect(f.resumes()).toEqual([]);
    f.state.draining = false;
    expect(await taskResult(await f.rpc("SendMessage", params("SendMessage")), "SendMessage")).toMatchObject({ id: "r1" });
    expect(checks).toBe(4);
    expect(f.resumes()).toHaveLength(1);
  });

  it("a local wait-validation refusal leaves the same messageId available for retry", async () => {
    const f = await fixture(); f.state.run.lastCheckpointId = "stale";
    await fault(await f.rpc("SendMessage", params("SendMessage")), 200, -32004);
    expect(f.resumes().map((post) => post.body)).toEqual([asked()]);
    f.state.run = waiting();
    expect(await taskResult(await f.rpc("SendMessage", params("SendMessage")), "SendMessage")).toMatchObject({ id: "r1" });
    expect(f.resumes().slice(1).map((post) => post.body)).toMatchObject([{ checkpointId: "cp1" }]);
  });

  it("authorizes resume separately and honors draining begun in resume authorization", async () => {
    const denied = await fixture({ auth: { "runs:update": () => ({ allow: false, status: 403, reason: PRIVATE }) } });
    await fault(await denied.rpc("SendMessage", params("SendMessage")), 403, -32000);
    expect(denied.resumes()).toEqual([]);
    let drain = () => {};
    const f = await fixture({ auth: { "runs:update": () => { drain(); return { allow: true }; } } });
    drain = () => { f.state.draining = true; };
    await fault(await f.rpc("SendMessage", params("SendMessage")), 503, -32000);
    expect(f.resumes()).toEqual([]);
  });

  it("messageId replay cannot consume a later checkpoint or bypass renewed read or resume authorization", async () => {
    let denied: "runs:read" | "runs:update" | undefined;
    const f = await fixture({ auth: { runs: (request) => denied === `runs:${request.action}`
      ? { allow: false, status: 403, reason: PRIVATE } : { allow: true } } });
    const first = await taskResult(await f.rpc("SendMessage", params("SendMessage")), "SendMessage");
    f.state.run = { ...waiting(), lastCheckpointId: "cp2", checkpoints: [{ id: "cp2", phase: "waiting", superstep: 1, nextNodeIds: ["reply"] }] };
    expect(await taskResult(await f.rpc("SendMessage", params("SendMessage", { contextId: "t1" })), "SendMessage")).toMatchObject({ id: first.id });
    expect(f.resumes()).toHaveLength(1);
    denied = "runs:read";
    await fault(await f.rpc("SendMessage", params("SendMessage")), 200, -32001);
    denied = "runs:update";
    await fault(await f.rpc("SendMessage", params("SendMessage")), 403, -32000);
    denied = undefined;
    await fault(await f.rpc("SendMessage", params("SendMessage", { parts: [{ text: "changed" }] })), 200, -32602);
    await taskResult(await f.rpc("SendMessage", params("SendMessage", { messageId: "answer-2" })), "SendMessage");
    expect(f.resumes()).toHaveLength(2);
    expect(f.resumes()[1]?.body).toMatchObject({ checkpointId: "cp2" });
  });

  it("concurrent duplicate messageIds dispatch one resume and replay after completion", async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    f.state.beforeResume = async () => { entered.resolve(); await release.promise; };
    const first = f.rpc("SendMessage", params("SendMessage"));
    void first.catch(() => {});
    try {
      await vi.waitFor(() => expect(f.resumes()).toHaveLength(1));
      const duplicate = f.rpc("message/send", params("message/send"));
      void duplicate.catch(() => {});
      await entered.promise;
      release.resolve();
      for (const [method, response] of [["SendMessage", await first], ["message/send", await duplicate]] as const) {
        expect(await taskResult(response, method)).toMatchObject({ id: "r1" });
      }
      f.state.run.status = "succeeded";
      expect(await taskResult(await f.rpc("SendMessage", params("SendMessage")), "SendMessage")).toMatchObject({ id: "r1" });
      expect(f.resumes()).toHaveLength(1);
    } finally { release.resolve(); await first; }
  });

  it("does not retry an uncertain resume with the same messageId", async () => {
    const f = await fixture(); f.state.failResume = true;
    await fault(await f.rpc("SendMessage", params("SendMessage")), 200, -32603);
    f.state.failResume = false;
    await fault(await f.rpc("SendMessage", params("SendMessage")), 200, -32603);
    expect(f.resumes()).toHaveLength(1);
  });

  it("keeps the claim after a post-dispatch connection failure", async () => {
    const f = await fixture(); f.state.disconnectResume = true;
    await fault(await f.rpc("SendMessage", params("SendMessage")), 200, -32603);
    expect(f.resumes()).toHaveLength(1);
    f.state.disconnectResume = false;
    await fault(await f.rpc("SendMessage", params("SendMessage")), 200, -32603);
    expect(f.resumes()).toHaveLength(1);
    expect(f.posts()).toHaveLength(1);
  });

  it("isolates continuation messageIds by authenticated principal", async () => {
    const f = await fixture({ authenticate: (request) => ({ kind: "user", id: String(request.headers["x-user"] ?? "alice") }) });
    await taskResult(await f.rpc("SendMessage", params("SendMessage"), { "x-user": "alice" }), "SendMessage");
    f.state.run = waiting();
    await taskResult(await f.rpc("SendMessage", params("SendMessage"), { "x-user": "bob" }), "SendMessage");
    expect(f.resumes()).toHaveLength(2);
  });

  it.each(["SendMessage", "message/send"])("%s without taskId preserves new-thread and existing-context sends", async (method) => {
    for (const contextId of [undefined, "t1"]) {
      const f = await fixture(), body = params(method);
      const { taskId: _taskId, ...message } = body.message;
      const response = await f.rpc(method, { ...body, message: { ...message, ...(contextId ? { contextId } : {}) } });
      expect(await taskResult(response, method)).toMatchObject({ id: "r1", contextId: contextId ?? "t9" });
      expect(f.posts().map((item) => item.path)).toEqual(contextId ? ["/studio/v1/threads/t1/runs"]
        : ["/studio/v1/threads", "/studio/v1/threads/t9/runs"]);
      expect(f.resumes()).toEqual([]);
    }
  });

  it.each(["SendStreamingMessage", "message/stream"])("%s emits continuation frames for the same task id", async (method) => {
    const f = await fixture(), events = await stream(await f.rpc(method, params(method)));
    const first = await events.next();
    expect(isV1(method) ? first.result.task : first.result).toMatchObject({ id: "r1", contextId: "t1",
      status: { state: isV1(method) ? "TASK_STATE_WORKING" : "working" } });
    f.state.run.status = "succeeded"; f.state.run.output = "Received Ada";
    const artifact = (await events.next()).result, status = (await events.next()).result;
    expect(isV1(method) ? artifact.artifactUpdate : artifact).toMatchObject({ taskId: "r1", contextId: "t1" });
    expect(isV1(method) ? status.statusUpdate : status).toMatchObject({ taskId: "r1", contextId: "t1",
      status: { state: isV1(method) ? "TASK_STATE_COMPLETED" : "completed" } });
    expect(await events.next()).toBeUndefined();
    expect(f.resumes()).toHaveLength(1);
    expect(f.posts()).toHaveLength(1);
  }, 10_000);

  it("rejects ambiguous or stale waits and validates resumed id and entry before disclosure", async () => {
    for (const change of ["ambiguous", "stale", "id", "entry"]) {
      const f = await fixture();
      if (change === "ambiguous") f.state.run.steps.push({ ...f.state.run.steps[0]!, waiting: { ...f.state.run.steps[0]!.waiting, resumeKey: "other" } });
      if (change === "stale") f.state.run.lastCheckpointId = "different";
      if (change === "id") f.state.resumeId = "other";
      if (change === "entry") f.state.resumeEntry = "other";
      await fault(await f.rpc("SendMessage", params("SendMessage")), 200,
        change === "id" || change === "entry" ? -32001 : -32004);
      expect(f.resumes().filter((post) => (post.body as { checkpointId: string }).checkpointId !== "a2a:message")).toHaveLength(change === "id" || change === "entry" ? 1 : 0);
    }
  });

  it("a message sent again after a restart, or to another server, never answers the question after it", async () => {
    const unavailable = () => { throw new Error("No sandbox I/O in this fixture"); };
    const sandbox: Sandbox = { mode: "local", run: unavailable, readFile: unavailable, writeFile: unavailable, listFiles: unavailable };
    const runtime = new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry(), sandboxFactory: () => sandbox });
    const wait = (id: string, reason: string) => ({ id, kind: "wait" as const, config: { resumeKey: id, reason } });
    const workflow: AgentWorkflow = { id: "greet", name: "Two questions", entryNodeIds: ["first"], outputNodeId: "final",
      nodes: [wait("first", "Go on?"), wait("second", "Pay 500 EUR now?"), { id: "final", kind: "output" }],
      edges: [{ id: "a", source: "first", target: "second" }, { id: "b", source: "second", target: "final" }] };
    const store = new InMemoryWorkflowRunStore();
    const studio = await startStudioServer({ fixture: { workflow, runnerOptions: { runtime } }, store, token: PRIVATE, port: 0 });
    cleanups.push(() => studio.close());
    // Each front has its own memory of messages, as a server that was started again, or a second one, has.
    const front = () => fixture({ upstream: { host: studio.host, port: studio.port, token: PRIVATE },
      authenticate: (request) => ({ kind: "user", id: String(request.headers["x-user"] ?? "ann"), attributes: { at: String(Math.random()) } }) });
    const servers = [await front(), await front(), await front()] as const;
    const initial = params("SendMessage", {}, true), { taskId: _taskId, ...message } = initial.message;
    const say = (at: number, id: string, text: string, taskId: string, user = "ann") =>
      servers[at]!.rpc("SendMessage", params("SendMessage", { taskId, messageId: id, parts: [{ text }] }, true), { "x-user": user });
    const answers = async (id: string) => (await store.get(id))?.input.metadata?.workflowResumes;
    const start = async () => (await taskResult(await servers[0].rpc("SendMessage", { ...initial, message }), "SendMessage")).id as string;

    const task = await start();
    const asks = (state: unknown) => expect(state).toMatchObject({ status: { state: "TASK_STATE_INPUT_REQUIRED", message: { parts: [{ text: "Pay 500 EUR now?" }] } } });
    asks(await taskResult(await say(0, "m1", "yes", task), "SendMessage"));
    for (const at of [0, 1, 2, 1]) asks(await taskResult(await say(at, "m1", "yes", task), "SendMessage"));
    expect(await answers(task)).toEqual({ first: "yes" });
    // The same name with other words is a mistake of the client; another name, or another person's, is an answer, whatever its words.
    await fault(await say(2, "m1", "no", task), 200, -32602);
    expect(await answers(task)).toEqual({ first: "yes" });
    expect(await taskResult(await say(1, "m2", "yes", task), "SendMessage")).toMatchObject({ status: { state: "TASK_STATE_COMPLETED" } });
    // The task has ended: a message that it knows gets the task as it is, any other is refused, and nothing starts anew.
    for (const [at, id] of [[1, "m2"], [2, "m2"], [0, "m2"], [2, "m1"]] as const) {
      expect(await taskResult(await say(at, id, "yes", task), "SendMessage")).toMatchObject({ id: task, status: { state: "TASK_STATE_COMPLETED" } });
    }
    await fault(await say(0, "m2", "no", task), 200, -32602);
    for (const at of [0, 1, 2]) await fault(await say(at, "m3", "yes", task), 200, -32004);
    expect(await store.list()).toHaveLength(1);

    const second = await start();
    asks(await taskResult(await say(0, "m1", "yes", second), "SendMessage"));
    expect(await taskResult(await say(1, "m1", "yes", second, "bob"), "SendMessage")).toMatchObject({ status: { state: "TASK_STATE_COMPLETED" } });

    // Two servers take the same message at the same moment: exactly one counts, and both say how the task stands.
    for (let round = 0; round < 4; round += 1) {
      const both = await start();
      for (const response of await Promise.all([say(0, "m1", "yes", both), say(1, "m1", "yes", both), say(2, "m1", "yes", both)])) asks(await taskResult(response, "SendMessage"));
      expect(await answers(both)).toEqual({ first: "yes" });
    }
  }, 60_000);

  it("a message that is known gets the task as it is when the next question is an approval, or when the run was interrupted", async () => {
    const unavailable = () => { throw new Error("No sandbox I/O in this fixture"); };
    const sandbox: Sandbox = { mode: "local", run: unavailable, readFile: unavailable, writeFile: unavailable, listFiles: unavailable };
    const runtime = new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry(), sandboxFactory: () => sandbox });
    const workflow: AgentWorkflow = { id: "greet", name: "A question and an approval", entryNodeIds: ["first"], outputNodeId: "final",
      nodes: [{ id: "first", kind: "wait", config: { resumeKey: "first", reason: "Go on?" } }, { id: "gate", kind: "approval", config: { reason: "Pay 500 EUR?" } }, { id: "final", kind: "output" }],
      edges: [{ id: "a", source: "first", target: "gate" }, { id: "b", source: "gate", target: "final" }] };
    const store = new InMemoryWorkflowRunStore();
    const studio = await startStudioServer({ fixture: { workflow, runnerOptions: { runtime } }, store, token: PRIVATE, port: 0 });
    cleanups.push(() => studio.close());
    const front = () => fixture({ upstream: { host: studio.host, port: studio.port, token: PRIVATE } });
    const servers = [await front(), await front()] as const;
    const initial = params("SendMessage", {}, true), { taskId: _taskId, ...message } = initial.message;
    const task = (await taskResult(await servers[0].rpc("SendMessage", { ...initial, message }), "SendMessage")).id as string;
    const say = (at: number, id: string, text: string) => servers[at]!.rpc("SendMessage", params("SendMessage", { taskId: task, messageId: id, parts: [{ text }] }, true));
    const gate = await taskResult(await say(0, "m1", "yes"), "SendMessage");
    const kept = JSON.stringify(await store.get(task));
    expect(await taskResult(await say(1, "m1", "yes"), "SendMessage")).toEqual(gate);
    // No message answers an approval, and the same name with other words stays a mistake of the client.
    await fault(await say(1, "m2", "yes"), 200, -32004);
    await fault(await (await front()).rpc("SendMessage", params("SendMessage", { taskId: task, messageId: "m1", parts: [{ text: "no" }] })), 200, -32602);
    expect(JSON.stringify(await store.get(task))).toBe(kept);
    // The server ended in the middle of a step: the task has failed over A2A, and nothing continues it.
    const record = (await store.get(task))!;
    await store.save({ ...record, status: "interrupted", run: { ...record.run, status: "interrupted" } } as typeof record);
    const third = await front(), again = (id: string) => third.rpc("SendMessage", params("SendMessage", { taskId: task, messageId: id, parts: [{ text: "yes" }] }));
    expect(await taskResult(await again("m1"), "SendMessage")).toMatchObject({ id: task, status: { state: "TASK_STATE_FAILED" } });
    await fault(await again("m3"), 200, -32004);
    expect((await store.get(task))?.status).toBe("interrupted");
  }, 60_000);

  it("continues a real Studio wait under one durable task and preserves the original input", async () => {
    const unavailable = () => { throw new Error("No sandbox I/O in this fixture"); };
    const sandbox: Sandbox = { mode: "local", run: unavailable, readFile: unavailable, writeFile: unavailable, listFiles: unavailable };
    const runtime = new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry(), sandboxFactory: () => sandbox });
    const workflow: AgentWorkflow = { id: "greet", name: "A2A wait fixture", entryNodeIds: ["reply"], outputNodeId: "final",
      nodes: [{ id: "reply", kind: "wait", config: { resumeKey: "answer", reason: "Reply" } }, { id: "final", kind: "output" }],
      edges: [{ id: "reply-final", source: "reply", target: "final" }] };
    const store = new InMemoryWorkflowRunStore();
    const studio = await startStudioServer({ fixture: { workflow, runnerOptions: { runtime } }, store, token: PRIVATE, port: 0 });
    cleanups.push(() => studio.close());
    const f = await fixture({ upstream: { host: studio.host, port: studio.port, token: PRIVATE } });
    const initial = params("SendMessage", {}, true), { taskId: _taskId, ...message } = initial.message;
    const parked = await taskResult(await f.rpc("SendMessage", { ...initial, message }), "SendMessage");
    expect(parked.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
    const resumed = await taskResult(await f.rpc("SendMessage", params("SendMessage", { taskId: parked.id,
      contextId: parked.contextId, messageId: "answer-real", parts: [{ text: "received" }] }, true)), "SendMessage");
    expect(resumed).toMatchObject({ id: parked.id, contextId: parked.contextId, status: { state: "TASK_STATE_COMPLETED" } });
    const records = await store.list();
    expect(records).toHaveLength(1);
    const record = await store.get(parked.id);
    expect(record?.input.input).toBe("Ada");
    expect(record?.input.metadata?.workflowResumes).toEqual({ answer: "received" });
    expect(JSON.stringify(record?.run.output)).toContain("received");
    expect(f.seen).toEqual([]);
  }, 30_000);
});
