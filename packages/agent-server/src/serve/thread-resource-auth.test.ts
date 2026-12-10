// Native policy, real persisted SQLite rows, real worker and real HTTP; no replacement authorization implementation.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { studioOpenApiDocument } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-thread-resource-deployment-token-00000000";
const at = "2026-01-01T00:00:00.000Z";
const threadOps = ["getThread", "getThreadState", "getThreadHistory", "getChat", "listThreadRuns", "listThreadSubgraphCheckpoints"];
const runOps = ["getRun", "joinRun", "getRunState", "listRunCheckpoints", "getRunCheckpoint", "getRunCalls", "getRunTrace", "getRunTraceTree", "getRunTotals", "getRunFile"];
// The projects decision a run list asks for its caller, naming only the tracing projects it covers; the project list has no thread context.
const projectsAsk = (id: string) => ({
  resource: "projects", action: "read", operationId: "listProjects", method: "GET", pathname: "/studio/v1/projects",
  principal: { kind: "user", id }, resourceContext: { kind: "unsupported" }
});
function route(operationId: string, id: string) {
  const paths = studioOpenApiDocument().paths as Record<string, { get?: { operationId?: string } }>;
  const template = Object.entries(paths).find(([, methods]) => methods.get?.operationId === operationId)?.[0];
  expect(template, operationId).toBeDefined();
  return template!.replace(/\{(?:threadId|runId)\}/, encodeURIComponent(id)).replace(/\{checkpointId\}/, "absent-checkpoint");
}
async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-resource-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  // Header identities are deterministic test credentials, not a production authentication example.
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: { '*': request => {
        seen.push(request);
        const context = request.resourceContext;
        if (!context || context.kind === 'unsupported') return { allow: true };
        return (context.state === 'found' || context.state === 'linked') && Object.hasOwn(context.metadata, 'owner') && context.metadata.owner === request.principal.id
          ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "thread", entryId: "greet", name: "fixture", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.threads.create({ id: "literal%2Fid", entryId: null, name: "encoded", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, any>> };
  const get = (pathname: string, user = "alice", extra: Record<string, string> = {}) => fetch(server.url + pathname, { headers: { "x-fixture-user": user, ...extra } });
  const post = (pathname: string, body: unknown, user = "alice") => fetch(server.url + pathname, {
    method: "POST", headers: { "content-type": "application/json", "x-fixture-user": user }, body: JSON.stringify(body)
  });
  return { dir, storePath, server, seen, get, post };
}

it("native HTTP owner admission covers all five thread reads and denies nonowner before forwarding", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  for (const operationId of threadOps) {
    f.seen.length = 0;
    forward.mockClear();
    await f.get(route(operationId, "thread"));
    // Some views require run data. These assertions prove admission, not a fabricated downstream success.
    // listThreadRuns makes a second call: the run list's projects decision, for the same principal.
    expect(f.seen).toHaveLength(operationId === "listThreadRuns" ? 2 : 1);
    expect(f.seen[0]).toMatchObject({ operationId, resourceContext: { kind: "thread", state: "found", threadId: "thread", metadata: { owner: "alice" } } });
    if (operationId === "listThreadRuns") expect(f.seen[1]).toEqual(projectsAsk("alice"));
    expect(forward).toHaveBeenCalledOnce();
    forward.mockClear();
    expect((await f.get(route(operationId, "thread"), "bob")).status).toBe(403);
    expect(forward).not.toHaveBeenCalled();
  }
  const response = await f.get("/studio/v1/threads/thread");
  expect(response.status).toBe(200);
  expect((await response.json()).metadata.owner).toBe("alice");
}, 60_000);

it("native HTTP linked run uses parent metadata for all nine reads and A2A delegated denial", async () => {
  const f = await fixture();
  const created = await f.post("/studio/v1/threads/thread/runs", { input: "Ada" });
  expect(created.status).toBe(200);
  const run = await created.json();
  expect(typeof run.id).toBe("string");
  const forward = vi.spyOn(proxy, "forwardRequest");
  for (const operationId of runOps) {
    f.seen.length = 0;
    forward.mockClear();
    await f.get(route(operationId, run.id));
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ operationId, resourceContext: { kind: "run", state: "linked", runId: run.id, threadId: "thread", metadata: { owner: "alice" } } });
    expect(forward).toHaveBeenCalledOnce();
    forward.mockClear();
    expect((await f.get(route(operationId, run.id), "bob")).status).toBe(403);
    expect(forward).not.toHaveBeenCalled();
  }
  f.seen.length = 0;
  const transport = vi.spyOn(globalThis, "fetch");
  const denied = await f.post("/a2a/greet", { jsonrpc: "2.0", id: 1, method: "tasks/get", params: { id: run.id } }, "bob");
  expect(denied.status).toBe(403);
  expect((await denied.json()).error.message).toBe("Operation not permitted");
  expect(f.seen.filter(r => r.operationId === "getRun")).toEqual([expect.objectContaining({ operationId: "getRun", principal: { kind: "user", id: "bob" }, resourceContext: expect.objectContaining({ state: "linked", threadId: "thread" }) })]);
  expect(transport.mock.calls.filter(([url]) => new URL(String(url)).port === String(f.server.studioPort))).toHaveLength(0);
}, 60_000);

it("a foreign run's file is refused exactly like the foreign run, and an unknown index answers the one not-found body", async () => {
  const f = await fixture();
  const created = await f.post("/studio/v1/threads/thread/runs", { input: "Ada" });
  expect(created.status).toBe(200);
  const run = await created.json();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const foreignRun = await f.get(`/studio/v1/runs/${run.id}`, "bob");
  const foreignRunBody = await foreignRun.text();
  forward.mockClear();
  const foreignFile = await f.get(`/studio/v1/runs/${run.id}/files/0`, "bob");
  expect([foreignFile.status, await foreignFile.text()]).toEqual([foreignRun.status, foreignRunBody]);
  expect(foreignFile.status).toBe(403);
  expect(forward).not.toHaveBeenCalled();
  const miss = await f.get(`/studio/v1/runs/${run.id}/files/0`);
  expect([miss.status, await miss.text()]).toEqual([404, "{\"error\":{\"code\":\"not_found\",\"message\":\"Not found\"}}"]);
  // An unknown run is filtered by this fixture's policy exactly as the unknown run itself is (a missing run is not the caller's).
  const unknownRun = await f.get("/studio/v1/runs/no-such-run");
  const unknown = await f.get("/studio/v1/runs/no-such-run/files/0");
  expect([unknown.status, await unknown.text()]).toEqual([unknownRun.status, await unknownRun.text()]);
  expect(unknown.status).toBe(403);
}, 60_000);

it("a run's file read asks the policy exactly what the run read asks, for the owner, another caller and an unknown run", async () => {
  const f = await fixture();
  const created = await f.post("/studio/v1/threads/thread/runs", { input: "Ada" });
  expect(created.status).toBe(200);
  const run = await created.json();
  const asked = async (pathname: string, user: string) => {
    f.seen.length = 0;
    const response = await f.get(pathname, user);
    const body = await response.text();
    return { status: response.status, body, seen: f.seen.map(({ operationId: _operationId, pathname: _pathname, ...rest }) => rest) };
  };
  for (const [user, id] of [["alice", run.id], ["bob", run.id], ["alice", "no-such-run"], ["bob", "no-such-run"]] as const) {
    const read = await asked(`/studio/v1/runs/${encodeURIComponent(id)}`, user);
    const file = await asked(`/studio/v1/runs/${encodeURIComponent(id)}/files/0`, user);
    expect(file.seen, `${user} ${id}`).toEqual(read.seen);
    expect(file.seen, `${user} ${id}`).toHaveLength(1);
    expect(file.seen[0], `${user} ${id}`).toMatchObject({ resource: "runs", action: "read", principal: { kind: "user", id: user } });
    if (read.status === 200) {
      // Admitted: the owner's run has no file parts, so the file read answers the one not-found body.
      expect([file.status, file.body], `${user} ${id}`).toEqual([404, "{\"error\":{\"code\":\"not_found\",\"message\":\"Not found\"}}"]);
    } else {
      expect([file.status, file.body], `${user} ${id}`).toEqual([read.status, read.body]);
    }
  }
}, 60_000);

it("an empty file index answers what an unknown index answers, for the owner, another caller and an unknown run", async () => {
  const f = await fixture();
  const created = await f.post("/studio/v1/threads/thread/runs", { input: "Ada" });
  expect(created.status).toBe(200);
  const run = await created.json();
  for (const [user, id] of [["alice", run.id], ["bob", run.id], ["alice", "no-such-run"]] as const) {
    const unknown = await f.get(`/studio/v1/runs/${encodeURIComponent(id)}/files/9`, user);
    const empty = await f.get(`/studio/v1/runs/${encodeURIComponent(id)}/files/`, user);
    expect([empty.status, await empty.text()], `${user} ${id}`).toEqual([unknown.status, await unknown.text()]);
  }
  const owner = await f.get(`/studio/v1/runs/${run.id}/files/`);
  expect([owner.status, await owner.text()]).toEqual([404, "{\"error\":{\"code\":\"not_found\",\"message\":\"Not found\"}}"]);
}, 60_000);

it("MCP delegated join sees persisted unbound state and refuses before its upstream read", async () => {
  const f = await fixture();
  const transport = vi.spyOn(globalThis, "fetch");
  const response = await f.post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "greet", arguments: { input: "Ada" } } });
  expect(response.status).toBe(403);
  expect((await response.json()).error.message).toBe("Operation not permitted");
  const joined = f.seen.filter(r => r.operationId === "joinRun");
  expect(joined).toEqual([expect.objectContaining({ resourceContext: expect.objectContaining({ kind: "run", state: "unbound" }), principal: { kind: "user", id: "alice" } })]);
  expect(transport.mock.calls.filter(([url]) => new URL(String(url)).port === String(f.server.studioPort) && new URL(String(url)).pathname.endsWith("/join"))).toHaveLength(0);
}, 60_000);

it("native HTTP ignores forged ownership and decodes once while malformed encoding never forwards", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const denied = await f.get('/studio/v1/threads/thread?owner=bob&metadata=%7B%22owner%22%3A%22bob%22%7D', "bob", { "x-owner": "bob", "x-resource-context": '{"metadata":{"owner":"bob"}}' });
  expect(denied.status).toBe(403);
  expect(forward).not.toHaveBeenCalled();
  expect(f.seen[0]).toMatchObject({ method: "GET", pathname: "/studio/v1/threads/thread", principal: { id: "bob" }, resourceContext: { metadata: { owner: "alice" } } });
  expect((await f.get("/studio/v1/threads/literal%252Fid")).status).toBe(200);
  expect(f.seen.at(-1)?.resourceContext.threadId).toBe("literal%2Fid");
  forward.mockClear();
  const count = f.seen.length;
  const malformed = await f.get("/studio/v1/threads/%ZZ");
  expect(malformed.status).toBe(403);
  expect(await malformed.text()).not.toContain("URIError");
  expect(f.seen).toHaveLength(count);
  expect(forward).not.toHaveBeenCalled();
}, 60_000);

it("native HTTP authorizations observe metadata changes without restarting the server", async () => {
  const f = await fixture();
  expect((await f.get("/studio/v1/threads/thread")).status).toBe(200);
  const store = await StudioDevStore.open({ location: f.storePath });
  try { store.threads.update("thread", { metadata: { owner: "bob" } }, at); }
  finally { store.close(); }
  expect((await f.get("/studio/v1/threads/thread")).status).toBe(403);
  expect((await f.get("/studio/v1/threads/thread", "bob")).status).toBe(200);
  expect(f.seen.at(-1)?.resourceContext.metadata.owner).toBe("bob");
}, 60_000);

// Row 29: deterministic native-policy fixtures, real worker/HTTP, and persisted before/after evidence.
it("native HTTP owner admission also covers the POST history query and denies nonowner before forwarding", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const target = operationRoute("queryThreadHistory", "thread", "run");
  expect(target.method).toBe("POST");
  f.seen.length = 0;
  forward.mockClear();
  await f.post(target.pathname, {});
  expect(f.seen).toHaveLength(1);
  expect(f.seen[0]).toMatchObject({ operationId: "queryThreadHistory", resourceContext: { kind: "thread", state: "found", threadId: "thread", metadata: { owner: "alice" } } });
  expect(forward).toHaveBeenCalledOnce();
  forward.mockClear();
  expect((await f.post(target.pathname, {}, "bob")).status).toBe(403);
  expect(forward).not.toHaveBeenCalled();
}, 60_000);
const mutationThreadOps = ["updateThread", "deleteThread", "streamThread", "createThreadRun", "sendChatMessage", "editChatMessage", "retryChatReply", "copyThread"];
const mutationRunOps = ["streamRun", "cancelRun", "continueRun", "resumeRun", "rerunRun", "forkRun", "getRunBreakpoints", "putRunBreakpoints", "getRunDrift"];
const mutationOps = [...mutationThreadOps, ...mutationRunOps];
function operationRoute(operationId: string, threadId: string, runId: string, turnId = "turn") {
  const paths = studioOpenApiDocument().paths as Record<string, Record<string, { operationId?: string }>>;
  for (const [template, methods] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      if (operation.operationId !== operationId) continue;
      return { method: method.toUpperCase(), pathname: template.replaceAll("{threadId}", encodeURIComponent(threadId))
        .replaceAll("{runId}", encodeURIComponent(runId)).replaceAll("{turnId}", encodeURIComponent(turnId)) };
    }
  }
  throw new Error(`Missing operation ${operationId}`);
}
async function mutationFixture(operationId = "updateThread", withPolicy = true) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-mutation-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "entries/review.ts"), `
    import { approvalStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from '@omega/core';
    export const workflow = defineWorkflow({ id: 'review', name: 'Review', steps: [inputStep('input'),
      approvalStep('review', { approvalId: 'review', reason: 'Fixture approval' }), outputStep('final')] });
    export const app = createOmega({ trace: new InMemoryTraceSink() });
  `);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [
      { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
      { id: "chat", kind: "agent", module: "./entries/greet.ts", export: "greeter" },
      { id: "review", kind: "workflow", module: "./entries/review.ts", export: "workflow" }
    ], ...(withPolicy ? { auth: { path: "./auth.mjs:auth" } } : {})
  }));
  // Synthetic identities only. Changing status exercises policy-owned 403 and concealment-style 404.
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const policy = { status: 403, denyChatRetry: false };
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: { '*': request => {
        seen.push(request);
        const context = request.resourceContext;
        if (policy.denyChatRetry && request.resource === 'threads' && request.action === 'create_run' && context?.threadId === 'thread') {
          return { allow: false, status: policy.status, reason: 'Chat retry denied' };
        }
        if (policy.denyChatRetry && request.operationId === 'rerunRun') return { allow: true };
        if (!context || context.kind === 'unsupported') return { allow: true };
        return (context.state === 'found' || context.state === 'linked') && Object.hasOwn(context.metadata, 'owner') && context.metadata.owner === request.principal.id
          ? { allow: true } : { allow: false, status: policy.status, reason: 'Ownership required' };
      } }
    };
  `);
  const chat = ["sendChatMessage", "editChatMessage", "retryChatReply"].includes(operationId);
  const paused = ["cancelRun", "continueRun", "getRunBreakpoints", "putRunBreakpoints"].includes(operationId);
  const entryId = chat ? "chat" : operationId === "resumeRun" ? "review" : "greet";
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  for (const [id, owner] of [["thread", "alice"], ["other", "bob"]]) {
    seed.threads.create({ id: id!, entryId, name: "fixture", metadata: { owner: owner!, nested: { value: 1 } }, createdAt: at, updatedAt: at });
  }
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const store = await StudioDevStore.open({ location: storePath });
  cleanups.push(() => store.close());
  const { seen, policy } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, any>>; policy: { status: 403 | 404; denyChatRetry: boolean } };
  const send = (target: { method: string; pathname: string }, body?: unknown, user = "alice", headers: Record<string, string> = {}) => fetch(server.url + target.pathname, {
    method: target.method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  const initial = await send({ method: "POST", pathname: `/studio/v1/threads/thread/${chat ? "chat/messages" : "runs"}` },
    chat ? { message: "Ada" } : { input: "Ada", ...(paused ? { breakpoints: { before: ["greeter"] } } : {}) });
  expect(initial.status).toBe(200);
  const run = await initial.json() as Record<string, any>;
  expect(run.status).toBe(paused ? "paused" : operationId === "resumeRun" ? "waiting" : "succeeded");
  let turnId = "turn";
  if (chat) {
    const transcript = await send({ method: "GET", pathname: "/studio/v1/threads/thread/chat" }).then(r => r.json());
    turnId = transcript.transcript.find((message: { role: string }) => message.role === "user").turn;
    expect(typeof turnId).toBe("string");
  }
  seen.length = 0;
  return { server, store, seen, policy, send, run, turnId };
}
type MutationFixture = Awaited<ReturnType<typeof mutationFixture>>;
function mutationBody(operationId: string, f: MutationFixture): unknown {
  switch (operationId) {
    case "updateThread": return { name: "renamed", metadata: { owner: "alice", nested: { value: 2 } } };
    case "createThreadRun": return { input: "Grace" };
    case "sendChatMessage": case "editChatMessage": return { message: "Grace" };
    case "retryChatReply": case "rerunRun": case "copyThread": return {};
    case "continueRun": return { checkpointId: f.run.checkpoints.at(-1).id, breakpoints: {} };
    case "resumeRun": return { checkpointId: f.run.checkpoints.at(-1).id, approval: { nodeId: "review", approved: true } };
    case "forkRun": return { checkpointId: f.run.checkpoints.find((c: { phase: string; completedNodeIds: string[] }) => c.phase === "after_superstep" && c.completedNodeIds.includes("input")).id };
    case "putRunBreakpoints": return { before: [], after: ["greeter"] };
    default: return undefined;
  }
}
// Raw rows include metadata, run status/count, claims, checkpoints, events, links, receipts and breakpoints.
// Comparing all tables also catches transient create/delete attempts that leave a receipt or tombstone.
function persistedState(store: StudioDevStore) {
  return store.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => {
    const name = String(row.name);
    return [name, store.sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all().map(value => JSON.stringify(value)).sort()];
  });
}
async function expectMutationDenied(f: MutationFixture, target: { method: string; pathname: string }, body: unknown, status: 403 | 404, reason = "Ownership required") {
  const before = persistedState(f.store);
  const forward = vi.spyOn(proxy, "forwardRequest").mockClear();
  const response = await f.send(target, body, "bob");
  // Check before reading: an SSE prelude must not precede a later denial.
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(response.headers.get("content-type")).not.toContain("text/event-stream");
  const bytes = await response.text(); // Must finish, not an open stream with a JSON fragment.
  expect(JSON.parse(bytes)).toMatchObject({ error: { message: reason } });
  expect(bytes).not.toMatch(/^(?:event|data|id):/m);
  expect(response.bodyUsed).toBe(true);
  expect(forward).not.toHaveBeenCalled();
  expect(persistedState(f.store)).toEqual(before);
}
async function ownerOutcome(f: MutationFixture, operationId: string, policy: boolean) {
  const target = operationRoute(operationId, "thread", f.run.id, f.turnId);
  const before = persistedState(f.store);
  const forward = vi.spyOn(proxy, "forwardRequest").mockClear();
  f.seen.length = 0;
  const response = await f.send(target, mutationBody(operationId, f));
  const expectedStatus = ["copyThread", "forkRun"].includes(operationId) ? 201 : 200;
  expect(response.status).toBe(expectedStatus);
  expect(forward).toHaveBeenCalledOnce();
  if (policy) {
    const thread = mutationThreadOps.includes(operationId);
    // A fork names a checkpoint, so the front also asks the thread-read decision for it, after the fork's own.
    if (operationId === "forkRun") expect(f.seen.splice(1).map(request => request.operationId)).toEqual(["getThreadState"]);
    expect(f.seen).toEqual([expect.objectContaining({ operationId, principal: { kind: "user", id: "alice" },
      resourceContext: { kind: thread ? "thread" : "run", state: thread ? "found" : "linked", threadId: "thread",
        ...(thread ? {} : { runId: f.run.id }), metadata: { owner: "alice", nested: { value: 1 } } } })]);
  } else expect(f.seen).toEqual([]);
  if (operationId === "streamThread" || operationId === "streamRun") {
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    let bytes = "";
    try {
      while (!bytes.includes("event:") || !bytes.includes("data:")) {
        const next = await reader.read();
        expect(next.done).toBe(false);
        bytes += new TextDecoder().decode(next.value);
        expect(bytes.length).toBeLessThan(1_000_000);
      }
      expect(bytes).toContain("data:");
    } finally { await reader.cancel(); }
    expect(persistedState(f.store)).toEqual(before);
  } else {
    const body = await response.json();
    if (operationId === "updateThread") expect(body).toMatchObject({ name: "renamed", metadata: { owner: "alice", nested: { value: 2 } } });
    if (operationId === "cancelRun") expect(body).toMatchObject({ id: f.run.id, status: "cancelled" });
    if (["continueRun", "resumeRun"].includes(operationId)) expect(body).toMatchObject({ id: f.run.id, status: "succeeded" });
    if (["createThreadRun", "rerunRun", "sendChatMessage", "editChatMessage", "retryChatReply"].includes(operationId)) {
      expect(body).toMatchObject({ threadId: "thread", status: "succeeded" });
      expect(body.id).not.toBe(f.run.id);
    }
    if (operationId === "forkRun") { expect(body.run.status).toBe("succeeded"); expect(body.run.id).not.toBe(f.run.id); }
    if (operationId === "putRunBreakpoints") expect(body.breakpoints).toEqual({ before: [], after: ["greeter"] });
    if (operationId === "copyThread") expect(body.id).not.toBe("thread");
  }
  const thread = f.store.threads.get("thread");
  const counts = { threads: f.store.threads.list().length, runs: f.store.threads.links().length };
  const createsRun = ["createThreadRun", "rerunRun", "forkRun", "sendChatMessage", "editChatMessage", "retryChatReply", "copyThread"].includes(operationId);
  expect(counts).toEqual({ threads: operationId === "deleteThread" ? 1 : operationId === "copyThread" ? 3 : 2,
    runs: operationId === "deleteThread" ? 0 : createsRun ? 2 : 1 });
  return { status: response.status, counts, thread: thread === undefined ? null : { name: thread.name, metadata: thread.metadata },
    statuses: f.store.sqlite.prepare("SELECT status FROM studio_runs ORDER BY status").all(),
    breakpoints: f.store.sqlite.prepare("SELECT breakpoints_json FROM studio_run_breakpoints ORDER BY breakpoints_json").all() };
}

it.each(mutationOps)("HTTP %s denies both policy statuses without upstream traces; owner matches no-handler effects", async operationId => {
  const f = await mutationFixture(operationId);
  const target = operationRoute(operationId, "thread", f.run.id, f.turnId);
  for (const status of [403, 404] as const) {
    f.policy.status = status;
    f.seen.length = 0;
    await expectMutationDenied(f, target, mutationBody(operationId, f), status);
    // A refused fork is refused by its own decision before the checkpoint's read is asked.
    const thread = mutationThreadOps.includes(operationId);
    expect(f.seen).toEqual([expect.objectContaining({ operationId, principal: { kind: "user", id: "bob" },
      resourceContext: { kind: thread ? "thread" : "run", state: thread ? "found" : "linked", threadId: "thread",
        ...(thread ? {} : { runId: f.run.id }), metadata: { owner: "alice", nested: { value: 1 } } } })]);
  }
  const admitted = await ownerOutcome(f, operationId, true);
  const baseline = await mutationFixture(operationId, false);
  expect(admitted).toEqual(await ownerOutcome(baseline, operationId, false));
}, 90_000);

it("authorizes a chat rerun as both a run create and a retry on its thread, including keyed replays", async () => {
  const f = await mutationFixture("retryChatReply");
  const rerun = operationRoute("rerunRun", "thread", f.run.id);
  const retry = operationRoute("retryChatReply", "thread", f.run.id);
  const key = { "Idempotency-Key": "chat-rerun" };
  const forward = vi.spyOn(proxy, "forwardRequest");
  const before = f.store.threads.runsOf("thread");
  f.policy.denyChatRetry = true;
  const direct = await f.send(retry, {});
  expect(direct.status).toBe(403);
  const refusal = await direct.json();
  expect(refusal).toMatchObject({ error: { code: "forbidden", message: "Chat retry denied" } });
  f.seen.length = 0;
  const denied = await f.send(rerun, {}, "alice", key);
  expect(denied.status).toBe(403);
  expect(await denied.json()).toEqual(refusal);
  expect(forward).not.toHaveBeenCalled();
  expect(f.store.threads.runsOf("thread")).toEqual(before);
  expect(f.seen).toEqual([
    expect.objectContaining({ operationId: "rerunRun", resource: "runs", action: "create" }),
    expect.objectContaining({ operationId: "retryChatReply", resource: "threads", action: "create_run",
      resourceContext: { kind: "thread", state: "found", threadId: "thread", metadata: { owner: "alice", nested: { value: 1 } } } })
  ]);

  f.policy.denyChatRetry = false;
  const allowed = await f.send(rerun, {}, "alice", key);
  expect(allowed.status).toBe(200);
  const run = await allowed.json();
  expect(run).toMatchObject({ threadId: "thread", status: "succeeded", policy: { rerunOf: f.run.id } });
  expect(f.store.threads.runsOf("thread")).toEqual([...before, run.id]);
  const replay = await f.send(rerun, {}, "alice", key);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({ id: run.id });

  f.policy.denyChatRetry = true;
  f.policy.status = 404;
  forward.mockClear();
  const concealed = await f.send(rerun, {}, "alice", key);
  expect(concealed.status).toBe(404);
  expect(await concealed.json()).toMatchObject({ error: { code: "not_found", message: "Chat retry denied" } });
  expect(forward).not.toHaveBeenCalled();
  expect(f.store.threads.runsOf("thread")).toEqual([...before, run.id]);

  const deleted = await f.send(operationRoute("deleteRun", "thread", f.run.id));
  expect(deleted.status).toBe(200);
  expect(f.store.threads.runsOf("thread")).toEqual([run.id]);
  forward.mockClear();
  const missing = await f.send(rerun, {}, "alice", key);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ error: { code: "not_found" } });
  expect(forward).not.toHaveBeenCalled();
}, 60_000);

it("all newly supported HTTP operations fail closed on malformed paths and corrupt metadata without upstream effects", async () => {
  const f = await mutationFixture();
  for (const operationId of mutationOps) {
    const target = operationRoute(operationId, "thread", f.run.id);
    const pathname = target.pathname.replace(mutationThreadOps.includes(operationId) ? "/threads/thread" : `/runs/${f.run.id}`,
      mutationThreadOps.includes(operationId) ? "/threads/%ZZ" : "/runs/%ZZ");
    f.seen.length = 0;
    await expectMutationDenied(f, { ...target, pathname }, mutationBody(operationId, f), 403, "Resource authorization unavailable.");
    expect(f.seen).toEqual([]);
  }
  // Every parameter is decoded, including the second id on edit/retry routes.
  for (const operationId of ["editChatMessage", "retryChatReply"]) {
    const target = operationRoute(operationId, "thread", "reply", "turn");
    await expectMutationDenied(f, { ...target, pathname: target.pathname.replace(/\/(reply|turn)\//, "/%ZZ/") }, {}, 403, "Resource authorization unavailable.");
    expect(f.seen).toEqual([]);
  }
  for (const corrupt of ["null", "[]", "7", '{"owner":1e400}', "invalid-private-json"]) {
    f.store.sqlite.prepare("UPDATE studio_threads SET metadata_json = ? WHERE id = ?").run(corrupt, "thread");
    for (const operationId of mutationOps) {
      f.seen.length = 0;
      await expectMutationDenied(f, operationRoute(operationId, "thread", f.run.id), mutationBody(operationId, f), 403, "Resource authorization unavailable.");
      expect(f.seen).toEqual([]);
    }
  }
}, 90_000);

it("new HTTP operations report missing unbound and orphan states to the policy without side effects", async () => {
  const f = await mutationFixture();
  f.policy.status = 404;
  f.store.threads.link({ runId: "unbound", threadId: null, entryId: "greet", createdAt: at });
  f.store.threads.link({ runId: "orphan", threadId: "gone", entryId: "greet", createdAt: at });
  for (const operationId of mutationOps) {
    const thread = mutationThreadOps.includes(operationId);
    for (const state of thread ? ["missing"] : ["missing", "unbound", "orphan"]) {
      f.seen.length = 0;
      await expectMutationDenied(f, operationRoute(operationId, "missing", state), mutationBody(operationId, f), 404);
      expect(f.seen).toEqual([expect.objectContaining({ operationId, resourceContext: thread
        ? { kind: "thread", state: "missing", threadId: "missing" }
        : { kind: "run", state, runId: state, ...(state === "orphan" ? { threadId: "gone" } : {}) } })]);
    }
  }
}, 90_000);

it("copy uses the source and chat edit/retry use the path thread, not body or reply ownership", async () => {
  const f = await mutationFixture("retryChatReply");
  const ownReply = await f.send({ method: "POST", pathname: "/studio/v1/threads/other/chat/messages" }, { message: "Bob" }, "bob");
  expect(ownReply.status).toBe(200);
  const bobRun = await ownReply.json();
  for (const operationId of ["copyThread", "editChatMessage", "retryChatReply"]) {
    f.seen.length = 0;
    await expectMutationDenied(f, operationRoute(operationId, "thread", bobRun.id, f.turnId),
      { metadata: { owner: "bob" }, threadId: "other", message: "Forged owner" }, 403);
    expect(f.seen).toEqual([expect.objectContaining({ operationId, principal: { kind: "user", id: "bob" },
      resourceContext: { kind: "thread", state: "found", threadId: "thread", metadata: { owner: "alice", nested: { value: 1 } } } })]);
  }
}, 60_000);

it("HTTP collections and resource-free creates remain unsupported while listThreadRuns retains thread context", async () => {
  const f = await mutationFixture();
  for (const operationId of ["listThreads", "listRuns", "createThread", "createRun"]) {
    f.seen.length = 0;
    const target = operationRoute(operationId, "thread", f.run.id);
    const body = operationId === "createThread" ? { entryId: "greet", metadata: { owner: "bob" } }
      : operationId === "createRun" ? { entry: "greet", input: "Stateless" } : undefined;
    const response = await f.send(target, body, "bob");
    expect(response.status).toBe(operationId === "createThread" ? 201 : 200);
    const value = await response.json();
    // listRuns makes a second call: the run list's projects decision, for the same principal.
    expect(f.seen).toEqual([expect.objectContaining({ operationId, resourceContext: { kind: "unsupported" } }),
      ...(operationId === "listRuns" ? [projectsAsk("bob")] : [])]);
    if (operationId === "listThreads") expect(value.threads.some((thread: { id: string }) => thread.id === "thread")).toBe(true);
    if (operationId === "createRun") expect(f.store.threads.linkOf(value.id)?.threadId).toBeNull();
  }
  f.seen.length = 0;
  expect((await f.send(operationRoute("listThreadRuns", "thread", f.run.id))).status).toBe(200);
  // The second call is the run list's projects decision, for the same principal.
  expect(f.seen).toEqual([expect.objectContaining({ operationId: "listThreadRuns", resourceContext: {
    kind: "thread", state: "found", threadId: "thread", metadata: { owner: "alice", nested: { value: 1 } }
  } }), projectsAsk("alice")]);
}, 60_000);
