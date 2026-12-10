import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, workflowRunClaimId, type AgentWorkflow, type Sandbox } from "@omega/core";
import { startStudioServer } from "@omega/studio";
import { StudioClient, StudioClientError } from "@omega/studio-protocol/client";
import type { ServeAuthRequest } from "../auth/actions.js";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";

const TOKEN = Buffer.alloc(32, 21).toString("base64url");
const PRIVATE = Buffer.alloc(32, 22).toString("base64url");
const REVISION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
};
const CALL = { name: "greet", arguments: { input: { name: "Ada" } }, _meta: META };
const HEADERS = { "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/call", "Mcp-Name": "greet" };
const RUN = "/studio/v1/runs/run-1";
const ACTIONS = ["decline", "cancel"] as const;
type Action = typeof ACTIONS[number];
type Reply = { status?: number; value?: unknown; raw?: string; disconnect?: boolean };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => { resolve = yes; });
  return { promise, resolve };
}
// Fail promptly on the unsupported base rather than leaving a gate waiting until test timeout.
async function enteredBeforeResponse(entered: ReturnType<typeof deferred>, pending: Promise<Response>) {
  await Promise.race([entered.promise, pending.then(() => { throw new Error("Response preceded required upstream gate"); })]);
}
function waiting(checkpointId = "checkpoint-1", nodeId = "approve") {
  return {
    id: "run-1", status: "waiting", lastCheckpointId: checkpointId, output: null,
    checkpoints: [{ id: checkpointId, phase: "waiting", nextNodeIds: [nodeId] }],
    approvals: [{ runId: "run-1", checkpointId, nodeId, approvalId: nodeId, reason: PRIVATE, input: PRIVATE }],
  };
}
const cancelled = () => ({ id: "run-1", status: "cancelled", output: null });
async function fixture(options: Partial<Pick<FrontServerOptions, "auth" | "authenticate" | "upstream">> = {}) {
  const seen: Array<{ method: string; path: string; body: unknown }> = [];
  const state = {
    run: waiting() as Record<string, unknown>,
    next: { id: "run-1", status: "succeeded", output: { approved: true } } as Record<string, unknown>,
    draining: false, cancelCompleted: false,
    cancelReply: undefined as Reply | undefined, confirmationReply: undefined as Reply | undefined,
    beforeCancel: async () => {}, beforeResume: async () => {}, beforeConfirmation: async () => {},
  };
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const path = req.url ?? "/", method = req.method ?? "GET";
      seen.push({ method, path, body: text ? JSON.parse(text) : null });
      const reply = (response: Reply) => {
        if (response.disconnect) { res.destroy(); return; }
        res.writeHead(response.status ?? 200, { "content-type": "application/json" });
        res.end(response.raw ?? JSON.stringify(response.value));
      };
      if (path === "/studio/v1/entries/greet" || path === "/studio/v1/entries/other") {
        return reply({ value: { id: path.endsWith("greet") ? "greet" : "other", status: "ready", runnable: true } });
      }
      if (path === "/studio/v1/runs" && method === "POST") return reply({ status: 202, value: { id: "run-1", status: "running" } });
      if (path === `${RUN}/join`) return reply({ value: state.run });
      if (path === RUN && method === "GET") {
        if (state.cancelCompleted) {
          await state.beforeConfirmation();
          if (state.confirmationReply) return reply(state.confirmationReply);
        }
        return reply({ value: state.run });
      }
      if (path === `${RUN}/cancel` && method === "POST") {
        await state.beforeCancel();
        state.cancelCompleted = true;
        if (state.cancelReply) return reply(state.cancelReply);
        state.run = cancelled();
        return reply({ value: state.run });
      }
      if (path === `${RUN}/resume` && method === "POST") {
        await state.beforeResume();
        state.run = state.next;
        return reply({ status: 202, value: { id: "run-1", status: "running" } });
      }
      reply({ status: 404, value: { error: { code: "not_found", message: PRIVATE } } });
    })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, draining: () => state.draining,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
    ...options,
  });
  cleanups.push(() => front.close(100));
  const post = (params: Record<string, unknown> = CALL, headers: Record<string, string> = HEADERS) =>
    fetch(`http://127.0.0.1:${front.port}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
    });
  const cancels = () => seen.filter((request) => request.path.startsWith(`${RUN}/cancel`));
  const resumes = () => seen.filter((request) => request.path.endsWith("/resume"));
  return { state, seen, front, post, cancels, resumes };
}
async function issued(f: Awaited<ReturnType<typeof fixture>>, params: Record<string, unknown> = CALL) {
  const response = await f.post(params);
  expect(response.status).toBe(200);
  const result = (await response.json()).result;
  expect(result.resultType).toBe("input_required");
  expect(result.requestState).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(Object.keys(result.inputRequests)).toHaveLength(1);
  return { token: result.requestState as string, key: Object.keys(result.inputRequests)[0]! };
}
function answer(token: string, key: string, value: unknown) {
  return { ...CALL, requestState: token, inputResponses: { [key]: value } };
}
function negative(token: string, key: string, action: Action) { return answer(token, key, { action }); }
function accepted(token: string, key: string, approved = true) { return answer(token, key, { action: "accept", content: { approved } }); }
async function invalidState(response: Response) {
  expect(response.status).toBe(400);
  const body = await response.json();
  expect(body).toMatchObject({ error: { code: -32602, message: "Invalid or expired requestState" } });
  expect(body.result).toBeUndefined();
  expect(JSON.stringify(body)).not.toContain(PRIVATE);
}
async function formMismatch(response: Response) {
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: -32602, message: "Form content does not match requestedSchema" } });
}
async function reasked(response: Response, token: string) {
  expect(response.status).toBe(200);
  const result = (await response.json()).result;
  expect(result).toMatchObject({ resultType: "input_required", requestState: token });
}
async function terminated(response: Response, action: Action, runId = "run-1") {
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.error).toBeUndefined();
  expect(body.result).toMatchObject({ isError: false, content: [{ type: "text" }] });
  expect(body.result.content).toHaveLength(1);
  expect(JSON.parse(body.result.content[0].text)).toEqual({ status: action === "decline" ? "declined" : "cancelled", runId });
  expect(body.result.requestState).toBeUndefined();
  expect(body.result.inputRequests).toBeUndefined();
  expect(body.result.resultType).toBe("complete");
  expect(JSON.stringify(body)).not.toContain(PRIVATE);
}

// These use loopback scripted Studio responses, not a model/provider or a fake runtime success proof.
describe.each(ACTIONS)("deployment MCP %s termination", (action) => {
  it("waits for authorized canonical confirmation after exactly one interrupt cancel", async () => {
    const auth: ServeAuthRequest[] = [];
    const f = await fixture({ auth: { "*": (request) => { auth.push(request); return { allow: true }; } } });
    const { token, key } = await issued(f), offset = f.seen.length, authOffset = auth.length;
    const entered = deferred(), release = deferred();
    f.state.beforeConfirmation = async () => { entered.resolve(); await release.promise; };
    let settled = false;
    const pending = f.post(negative(token, key, action));
    void pending.then(() => { settled = true; });
    try {
      await enteredBeforeResponse(entered, pending);
      expect(settled).toBe(false);
      expect(f.cancels()).toEqual([{ method: "POST", path: `${RUN}/cancel`, body: {} }]);
      expect(f.resumes()).toEqual([]);
      expect(f.seen.slice(offset).map(({ method, path }) => [method, path])).toEqual([
        ["GET", RUN], ["POST", `${RUN}/cancel`], ["GET", RUN],
      ]);
      expect(auth.slice(authOffset).map(({ operationId, resource, action: permission }) => [operationId, resource, permission])).toEqual([
        ["getRun", "runs", "read"], ["cancelRun", "runs", "cancel"], ["getRun", "runs", "read"],
      ]);
    } finally { release.resolve(); }
    await terminated(await pending, action);
    expect(f.seen.filter(({ path }) => path === "/studio/v1/runs")).toHaveLength(1);
  });

  it("refuses every negative replay and changed answer after success", async () => {
    const f = await fixture(), { token, key } = await issued(f);
    await terminated(await f.post(negative(token, key, action)), action);
    for (const params of [negative(token, key, action), negative(token, key, action === "decline" ? "cancel" : "decline"),
      accepted(token, key), accepted(token, key, false)]) await invalidState(await f.post(params));
    expect(f.cancels()).toHaveLength(1);
    expect(f.resumes()).toEqual([]);
  });

  it("refuses identical inflight duplicates before the original cancel settles", async () => {
    const f = await fixture(), { token, key } = await issued(f), entered = deferred(), release = deferred();
    f.state.beforeCancel = async () => { entered.resolve(); await release.promise; };
    const first = f.post(negative(token, key, action));
    try {
      await enteredBeforeResponse(entered, first);
      await invalidState(await f.post(negative(token, key, action)));
      await invalidState(await f.post(negative(token, key, action === "decline" ? "cancel" : "decline")));
      await invalidState(await f.post(accepted(token, key)));
      await invalidState(await f.post(accepted(token, key, false)));
    } finally { release.resolve(); }
    await terminated(await first, action);
    expect(f.cancels()).toHaveLength(1);
    expect(f.resumes()).toEqual([]);
  });

  it("cannot replace an already reserved accepted answer with a cancel", async () => {
    const f = await fixture(), { token, key } = await issued(f), entered = deferred(), release = deferred();
    f.state.beforeResume = async () => { entered.resolve(); await release.promise; };
    const first = f.post(accepted(token, key));
    try {
      await enteredBeforeResponse(entered, first);
      await invalidState(await f.post(negative(token, key, action)));
    } finally { release.resolve(); }
    expect((await first).status).toBe(200);
    expect(f.resumes()).toHaveLength(1);
    expect(f.cancels()).toEqual([]);
  });

  it("refuses an earlier accepted round's cached form once a later round is cancelled", async () => {
    const f = await fixture(), first = await issued(f);
    f.state.next = waiting("checkpoint-2", "second");
    const acceptedParams = accepted(first.token, first.key);
    const response = await f.post(acceptedParams);
    expect(response.status).toBe(200);
    const next = await response.json();
    expect(next.result.resultType).toBe("input_required");
    // Ordinary accepted replay remains exact while the canonical run is not cancelled.
    expect(await (await f.post(acceptedParams)).json()).toEqual(next);
    const params = negative(next.result.requestState, Object.keys(next.result.inputRequests)[0]!, action);
    await terminated(await f.post(params), action);
    await invalidState(await f.post(acceptedParams));
    await invalidState(await f.post(params));
    expect(f.resumes()).toHaveLength(1);
    expect(f.cancels()).toHaveLength(1);
  });

  it("rejects malformed negative variants before consuming the valid answer", async () => {
    const f = await fixture(), { token, key } = await issued(f);
    for (const value of [null, [], {}, { action: null }, { action: true }, { action: "reject" },
      { action, content: {} }, { action, content: null }, { action, content: { approved: false } },
      { action, extra: true }, { action, runId: "other" }, { action, checkpointId: "other" }]) {
      await formMismatch(await f.post(answer(token, key, value)));
    }
    expect(f.cancels()).toEqual([]);
    expect(f.resumes()).toEqual([]);
    await terminated(await f.post(negative(token, key, action)), action);
    expect(f.cancels()).toHaveLength(1);
  });

  it("re-asks for a missing current answer, ignores unsolicited keys and refuses malformed input without consuming state", async () => {
    const f = await fixture(), { token, key } = await issued(f), params = negative(token, key, action);
    for (const inputResponses of [null, []]) {
      const response = await f.post({ ...params, inputResponses });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: -32602, message: "Invalid parameters" } });
    }
    for (const inputResponses of [{}, { wrong: { action } }]) await reasked(await f.post({ ...params, inputResponses }), token);
    await reasked(await f.post({ ...CALL, requestState: token }), token);
    await invalidState(await f.post({ ...CALL, inputResponses: params.inputResponses }));
    expect(f.cancels()).toEqual([]);
    await terminated(await f.post({ ...params, inputResponses: { [key]: { action }, extra: { action } } }), action);
    expect(f.cancels()).toHaveLength(1);
    expect(f.resumes()).toEqual([]);
  });

  it("keeps tool, arguments, context and opaque token bound before cancellation", async () => {
    const f = await fixture(), { token, key } = await issued(f), params = negative(token, key, action);
    for (const change of [{ name: "other" }, { arguments: { input: { name: "Mallory" } } }, { context: {} },
      { context: { runId: "other", checkpointId: "other", principal: "other" } }, { requestState: "run-1" },
      { requestState: `${token[0] === "A" ? "B" : "A"}${token.slice(1)}` }]) {
      await invalidState(await f.post({ ...params, ...change }, { ...HEADERS, "Mcp-Name": change.name ?? "greet" }));
    }
    expect(f.cancels()).toEqual([]);
    await terminated(await f.post(params), action);
    expect(f.cancels()[0]?.path).toBe(`${RUN}/cancel`);
    expect(f.resumes()).toEqual([]);
  });

  it("uses authenticated principal and tenant, while equivalent attribute ordering remains valid", async () => {
    let id = "person-1";
    let attributes: Record<string, unknown> = { tenant: "tenant-1", scope: { read: true, cancel: true } };
    const f = await fixture({ authenticate: () => ({ kind: "user", id, attributes }) });
    const context = { principal: { id: "person-2" }, tenant: "tenant-2", runId: "not-authority" };
    const { token, key } = await issued(f, { ...CALL, context });
    const params = { ...negative(token, key, action), context };
    id = "person-2";
    await invalidState(await f.post(params));
    id = "person-1"; attributes = { ...attributes, tenant: "tenant-2" };
    await invalidState(await f.post(params));
    expect(f.cancels()).toEqual([]);
    attributes = { scope: { cancel: true, read: true }, tenant: "tenant-1" };
    await terminated(await f.post(params), action);
    expect(f.cancels()).toHaveLength(1);
    expect(f.resumes()).toEqual([]);
  });

  it.each(["checkpoint", "node", "run", "running", "succeeded", "cancelled"])("refuses stale %s before any write", async (change) => {
    const f = await fixture(), { token, key } = await issued(f);
    f.state.run = change === "checkpoint" ? waiting("checkpoint-2") : change === "node"
      ? { ...waiting(), approvals: [{ ...waiting().approvals[0], nodeId: "not-current" }] }
      : { ...waiting(), [change === "run" ? "id" : "status"]: change === "run" ? "other" : change };
    await invalidState(await f.post(negative(token, key, action)));
    expect(f.cancels()).toEqual([]);
    expect(f.resumes()).toEqual([]);
  });

  it("requires runs:cancel even when runs:update remains allowed, and latches refusal", async () => {
    let denied = false;
    const cancelAuth = vi.fn(() => denied ? { allow: false as const, status: 403 as const, reason: PRIVATE } : { allow: true as const });
    const f = await fixture({ auth: { "runs:cancel": cancelAuth, "runs:update": () => ({ allow: true }) } });
    const { token, key } = await issued(f); denied = true;
    await invalidState(await f.post(negative(token, key, action)));
    expect(cancelAuth).toHaveBeenCalledTimes(1);
    denied = false;
    await invalidState(await f.post(negative(token, key, action)));
    expect(f.cancels()).toEqual([]);
    expect(f.resumes()).toEqual([]);
  });

  it("does not require runs:update for cancellation but still refuses accept without it", async () => {
    const update = vi.fn(() => ({ allow: false as const, status: 403 as const, reason: PRIVATE }));
    const options = { auth: { "runs:cancel": () => ({ allow: true as const }), "runs:update": update } };
    const f = await fixture(options), { token, key } = await issued(f);
    await terminated(await f.post(negative(token, key, action)), action);
    expect(update).not.toHaveBeenCalled();
    expect(f.cancels()).toHaveLength(1);
    expect(f.resumes()).toEqual([]);
    const other = await fixture(options), positive = await issued(other);
    await invalidState(await other.post(accepted(positive.token, positive.key)));
    expect(update).toHaveBeenCalledTimes(1);
    expect(other.resumes()).toEqual([]);
    expect(other.cancels()).toEqual([]);
  });

  it.each(["execute", "confirmation"])("requires fresh runs:read at %s and cannot replay after recovery", async (phase) => {
    let denied = false;
    const f = await fixture({ auth: { "runs:read": () => denied
      ? { allow: false, status: 404, reason: PRIVATE } : { allow: true } } });
    const { token, key } = await issued(f), params = negative(token, key, action);
    if (phase === "execute") denied = true;
    else f.state.beforeCancel = async () => { denied = true; };
    await invalidState(await f.post(params));
    expect(f.cancels()).toHaveLength(phase === "execute" ? 0 : 1);
    denied = false;
    await invalidState(await f.post(params));
    expect(f.cancels()).toHaveLength(phase === "execute" ? 0 : 1);
    expect(f.resumes()).toEqual([]);
  });

  const failures: Array<{ name: string; reply: Reply }> = [
    { name: "server failure", reply: { status: 500, value: { error: { message: PRIVATE } } } },
    { name: "server cancel deadline", reply: { status: 503, value: { error: { code: "run_failed", message: PRIVATE } } } },
    { name: "claim or terminal-first race", reply: { status: 409, value: { error: { code: "run_not_cancellable", message: PRIVATE } } } },
    { name: "connection lost after acceptance", reply: { disconnect: true } },
    { name: "invalid JSON", reply: { raw: "{" } },
    { name: "empty response", reply: { raw: "" } },
    { name: "null response", reply: { value: null } },
    { name: "wrong run id", reply: { value: { id: "other", status: "cancelled" } } },
    { name: "still waiting", reply: { value: waiting() } },
    { name: "already succeeded", reply: { value: { id: "run-1", status: "succeeded" } } },
  ];
  it.each(failures)("latches cancel outcome: $name, without confirmation-as-recovery or retry", async ({ reply }) => {
    const f = await fixture(), { token, key } = await issued(f), params = negative(token, key, action);
    const offset = f.seen.length;
    f.state.cancelReply = reply;
    // The write may have taken effect even though its reply is unusable.
    f.state.beforeCancel = async () => { f.state.run = cancelled(); };
    await invalidState(await f.post(params));
    expect(f.seen.slice(offset).map(({ method, path }) => [method, path])).toEqual([["GET", RUN], ["POST", `${RUN}/cancel`]]);
    f.state.cancelReply = undefined;
    await invalidState(await f.post(params));
    expect(f.cancels()).toHaveLength(1);
    expect(f.resumes()).toEqual([]);
  });

  it.each(failures)("never reports success or retries after bad confirmation: $name", async ({ reply }) => {
    const f = await fixture(), { token, key } = await issued(f), params = negative(token, key, action);
    f.state.confirmationReply = reply;
    await invalidState(await f.post(params));
    expect(f.cancels()).toHaveLength(1);
    expect(f.seen.at(-1)).toMatchObject({ method: "GET", path: RUN });
    f.state.confirmationReply = undefined;
    await invalidState(await f.post(params));
    expect(f.cancels()).toHaveLength(1);
    expect(f.resumes()).toEqual([]);
  });

  it("propagates a scripted waiting-Omega 409 as sanitized failure with no resume fallback", async () => {
    const f = await fixture(), { token, key } = await issued(f);
    f.state.cancelReply = { status: 409, value: { error: { code: "run_not_cancellable", message: `DECISION ${PRIVATE}` } } };
    await invalidState(await f.post(negative(token, key, action)));
    expect(f.state.run).toEqual(waiting());
    await invalidState(await f.post(negative(token, key, action)));
    expect(f.cancels()).toHaveLength(1);
    expect(f.resumes()).toEqual([]);
    // This is deliberately NOT a real Omega Agent session/view-shape integration proof.
  });

  it.each(["before-request", "during-authorization"])("honors absolute TTL %s before cancel dispatch", async (phase) => {
    const now = performance.now(), clock = vi.spyOn(performance, "now").mockReturnValue(now);
    let expire = false;
    const f = await fixture({ auth: { "runs:cancel": async () => {
      if (expire) clock.mockReturnValue(now + 86_400_000);
      return { allow: true };
    } } });
    const { token, key } = await issued(f);
    if (phase === "before-request") clock.mockReturnValue(now + 86_400_000);
    else expire = true;
    await invalidState(await f.post(negative(token, key, action)));
    expect(f.cancels()).toEqual([]);
    expect(f.resumes()).toEqual([]);
  });

  it("refuses drain both before request admission and during cancel authorization", async () => {
    let beginDrain = () => {};
    const f = await fixture({ auth: { "runs:cancel": () => { beginDrain(); return { allow: true }; } } });
    const { token, key } = await issued(f), params = negative(token, key, action);
    f.state.draining = true;
    expect((await f.post(params)).status).toBe(503);
    f.state.draining = false;
    beginDrain = () => { f.state.draining = true; };
    await invalidState(await f.post(params));
    expect(f.cancels()).toEqual([]);
    expect(f.resumes()).toEqual([]);
  });

  it("cannot cancel when the actual front closes during delayed authorization", async () => {
    const entered = deferred(), release = deferred();
    const f = await fixture({ auth: { "runs:cancel": async () => {
      entered.resolve(); await release.promise; return { allow: true };
    } } });
    const { token, key } = await issued(f), pending = f.post(negative(token, key, action));
    try { await enteredBeforeResponse(entered, pending); }
    catch (error) { release.resolve(); throw error; }
    const closing = f.front.close(1000);
    release.resolve();
    await invalidState(await pending);
    await closing;
    expect(f.cancels()).toEqual([]);
    expect(f.resumes()).toEqual([]);
  });

  it("cancels a real no-model waiting Studio workflow, preserves history and excludes old direct resume", async () => {
    const unavailable = () => { throw new Error("No sandbox I/O in this fixture"); };
    const sandbox: Sandbox = { mode: "local", run: unavailable, readFile: unavailable, writeFile: unavailable, listFiles: unavailable };
    const runtime = new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry(), sandboxFactory: () => sandbox });
    const workflow: AgentWorkflow = { id: "greet", name: "Cancellation fixture", entryNodeIds: ["approve"], outputNodeId: "final",
      nodes: [{ id: "approve", kind: "approval", config: { reason: PRIVATE } }, { id: "final", kind: "output" }],
      edges: [{ id: "approved-final", source: "approve", target: "final" }] };
    const store = new InMemoryWorkflowRunStore();
    const studio = await startStudioServer({ fixture: { workflow, runnerOptions: { runtime } }, store, token: PRIVATE, port: 0 });
    cleanups.push(() => studio.close());
    const auth: ServeAuthRequest[] = [];
    const f = await fixture({ upstream: { host: studio.host, port: studio.port, token: PRIVATE },
      auth: { "*": (request) => { auth.push(request); return { allow: true }; } } });
    // Actual Studio protocol calls through the authorized front; no method is mocked.
    const client = new StudioClient({ baseUrl: `http://127.0.0.1:${f.front.port}`, token: TOKEN });
    const { token, key } = await issued(f);
    const beforeList = await store.list();
    expect(beforeList).toHaveLength(1);
    expect(beforeList[0]?.status).toBe("waiting");
    const runId = beforeList[0]!.id, beforeRecord = (await store.get(runId))!;
    const before = await client.getRun(runId);
    expect(before).toMatchObject({ id: runId, status: "waiting", lastCheckpointId: key });
    expect(before.checkpoints.length).toBeGreaterThan(0);
    expect(workflowRunClaimId(beforeRecord)).toBeUndefined();
    const history = structuredClone(before.checkpoints);
    const steps = structuredClone(beforeRecord.run.steps);
    const checkpoints = structuredClone(beforeRecord.run.checkpoints);
    expect(steps.some((step) => step.nodeId === "final")).toBe(false);
    const authOffset = auth.length;
    await terminated(await f.post(negative(token, key, action)), action, runId);
    expect(auth.slice(authOffset).filter(({ operationId }) => operationId === "cancelRun")).toHaveLength(1);
    expect(auth.slice(authOffset).filter(({ operationId }) => operationId === "resumeRun")).toEqual([]);
    const after = await client.getRun(runId), retained = await store.get(runId);
    expect(after).toMatchObject({ id: runId, status: "cancelled", lastCheckpointId: key });
    expect(after.checkpoints).toEqual(history);
    expect(retained).toBeDefined();
    expect(retained!.run.checkpoints).toEqual(checkpoints);
    expect(retained!.run.steps).toEqual(steps);
    expect(workflowRunClaimId(retained!)).toEqual(expect.any(String));
    // The raw waiting record is retained and claimed, not deleted or rewritten terminal.
    // An actual authorized direct Studio resume of the old checkpoint must be refused.
    let resumeFailure: unknown;
    try { await client.resume(runId, { checkpointId: key, approval: { nodeId: "approve", approved: true } }, { background: true }); }
    catch (error) { resumeFailure = error; }
    expect(resumeFailure).toBeInstanceOf(StudioClientError);
    expect((resumeFailure as StudioClientError).status).toBeGreaterThanOrEqual(400);
    expect((resumeFailure as StudioClientError).status).toBeLessThan(500);
    expect(auth.at(-1)).toMatchObject({ operationId: "resumeRun", resource: "runs", action: "update" });
    await invalidState(await f.post(negative(token, key, action)));
    expect((await client.getRun(runId)).status).toBe("cancelled");
    expect((await store.list()).map((record) => record.id)).toEqual([runId]);
    const finalRecord = (await store.get(runId))!;
    expect(finalRecord.run.checkpoints).toEqual(checkpoints);
    expect(finalRecord.run.steps).toEqual(steps);
    expect(finalRecord.run.steps.some((step) => step.nodeId === "final")).toBe(false);
    expect(workflowRunClaimId(finalRecord)).toBe(workflowRunClaimId(retained!));
    expect(auth.filter(({ operationId }) => operationId === "createRun")).toHaveLength(1);
    expect(auth.filter(({ operationId }) => operationId === "cancelRun")).toHaveLength(1);
    expect(f.seen).toEqual([]);
  });
});
