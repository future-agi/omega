import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { studioOpenApiDocument } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { decideServeRequest, serveActionOf, type ServeAuthHandlers, type ServeAuthRequest } from "./actions.js";

// Structural contract and guarded loading keep the tests collectable on the tests-only parent.
type Context = { kind: string; state?: string; threadId?: string; runId?: string; metadata?: Record<string, any> };
type Request = ServeAuthRequest & { resourceContext?: Context };
type Bind = (auth: ServeAuthHandlers | undefined, store: StudioDevStore) => ServeAuthHandlers | undefined;
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const at = "2026-01-01T00:00:00.000Z";
const principal = { kind: "user", id: "alice" } as const;
const threadOps = ["getThread", "getThreadState", "getThreadHistory", "queryThreadHistory", "getChat", "listThreadRuns", "listThreadSubgraphCheckpoints"];
const runOps = ["getRun", "joinRun", "getRunState", "listRunCheckpoints", "getRunCheckpoint", "getRunCalls", "getRunTrace", "getRunTraceTree", "getRunTotals", "getRunFile"];
function route(operationId: string, id: string): string {
  const paths = studioOpenApiDocument().paths as Record<string, Record<string, { operationId?: string }>>;
  const template = Object.entries(paths).find(([, methods]) => Object.values(methods).some(operation => operation?.operationId === operationId))?.[0];
  expect(template, operationId).toBeDefined();
  return template!.replace(/\{(?:threadId|runId)\}/, encodeURIComponent(id)).replace(/\{checkpointId\}/, "checkpoint");
}
function request(operationId = "getThread", id = "thread"): Request {
  return { ...serveActionOf(operationId)!, operationId, method: operationId === "queryThreadHistory" ? "POST" : "GET", pathname: route(operationId, id), principal };
}
async function fixture(location = ":memory:") {
  const store = await StudioDevStore.open({ location });
  cleanups.push(() => store.close());
  store.threads.create({ id: "thread", name: "fixture", entryId: "greet", metadata: { owner: "alice", nested: { value: 1 } }, createdAt: at, updatedAt: at });
  store.threads.link({ runId: "run", threadId: "thread", entryId: "greet", createdAt: at });
  const modulePath = "./thread-resources.js";
  const module = await import(/* @vite-ignore */ modulePath).catch(() => undefined);
  expect(typeof module?.bindThreadResourceAuth, "persisted-resource binding is available").toBe("function");
  return { store, bind: module!.bindThreadResourceAuth as Bind };
}

it.each([...threadOps, ...runOps])("resolves persisted owner for exact supported operation %s", async operationId => {
  const { store, bind } = await fixture();
  const seen: Request[] = [];
  const auth = bind({ "*": r => { seen.push(r); return { allow: true }; } }, store)!;
  const isThread = threadOps.includes(operationId);
  const original = request(operationId, isThread ? "thread" : "run");
  expect(await decideServeRequest(auth, original)).toEqual({ allow: true });
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ ...original, resourceContext: { kind: isThread ? "thread" : "run", state: isThread ? "found" : "linked", threadId: "thread", metadata: { owner: "alice" } } });
});

it("distinguishes missing thread missing run unbound run and orphan run", async () => {
  const { store, bind } = await fixture();
  store.threads.link({ runId: "stateless", threadId: null, entryId: "greet", createdAt: at });
  store.threads.link({ runId: "orphan", threadId: "gone", entryId: "greet", createdAt: at });
  const seen: unknown[] = [];
  const auth = bind({ "*": (r: Request) => { seen.push(r.resourceContext); return { allow: false, status: 404, reason: "ownership required" }; } }, store)!;
  for (const [op, id] of [["getThread", "gone"], ["getRun", "gone"], ["getRun", "stateless"], ["getRun", "orphan"]]) {
    expect(await decideServeRequest(auth, request(op!, id!))).toMatchObject({ allow: false, status: 404 });
  }
  expect(seen).toEqual([{ kind: "thread", state: "missing", threadId: "gone" }, { kind: "run", state: "missing", runId: "gone" },
    { kind: "run", state: "unbound", runId: "stateless" }, { kind: "run", state: "orphan", runId: "orphan", threadId: "gone" }]);
});

it("reads fresh persisted metadata after update and database reopen", async () => {
  const scratch = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "thread-resource-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "store.sqlite");
  const { store, bind } = await fixture(location);
  const owners: unknown[] = [];
  const handlers: ServeAuthHandlers = { threads: (r: Request) => { owners.push(r.resourceContext?.metadata?.owner); return { allow: true }; } };
  const auth = bind(handlers, store)!;
  await decideServeRequest(auth, request());
  store.threads.update("thread", { metadata: { owner: "bob" } }, at);
  await decideServeRequest(auth, request());
  store.close();
  const reopened = await StudioDevStore.open({ location });
  cleanups.push(() => reopened.close());
  await decideServeRequest(bind(handlers, reopened)!, request());
  expect(owners).toEqual(["alice", "bob", "bob"]);
});

it("decodes identifiers once and refuses malformed paths before handler lookup data escapes", async () => {
  const { store, bind } = await fixture();
  store.threads.create({ id: "literal%2Fid", name: "encoded", entryId: null, metadata: { owner: "encoded" }, createdAt: at, updatedAt: at });
  const seen: Request[] = [];
  const auth = bind({ threads: r => { seen.push(r); return { allow: true }; } }, store)!;
  await decideServeRequest(auth, request("getThread", "literal%2Fid"));
  expect(seen[0]?.resourceContext).toMatchObject({ threadId: "literal%2Fid", metadata: { owner: "encoded" } });
  const get = vi.spyOn(store.threads, "get");
  expect(await decideServeRequest(auth, { ...request(), pathname: "/studio/v1/threads/%ZZ" })).toMatchObject({ allow: false, status: 403 });
  expect(await decideServeRequest(auth, { ...request(), pathname: "/studio/v1/runs/run" })).toMatchObject({ allow: false, status: 403 });
  expect(get).not.toHaveBeenCalled();
  expect(seen).toHaveLength(1);
});

it("detaches nested metadata without changing database principal or the next request", async () => {
  const { store, bind } = await fixture();
  store.threads.update("thread", { metadata: JSON.parse('{"owner":"alice","nested":{"value":1},"__proto__":{"id":"forged"},"principal":{"id":"forged"},"method":"DELETE","pathname":"/forged"}') }, at);
  const seen: Request[] = [];
  const auth = bind({ threads: (r: Request) => {
    seen.push(r);
    expect(r.resourceContext?.metadata?.nested.value).toBe(1);
    r.resourceContext!.metadata!.nested.value = 99;
    return { allow: true };
  } }, store)!;
  const original = request();
  await decideServeRequest(auth, original);
  await decideServeRequest(auth, original);
  expect(store.threads.get("thread")?.metadata.nested).toEqual({ value: 1 });
  expect(original).not.toHaveProperty("resourceContext");
  expect(seen.map(r => [r.method, r.pathname, r.principal])).toEqual([["GET", original.pathname, principal], ["GET", original.pathname, principal]]);
  expect(principal).toEqual({ kind: "user", id: "alice" });
});

it("fails closed generically on invalid stored metadata and database lookup errors", async () => {
  const { store, bind } = await fixture();
  const handler = vi.fn(() => ({ allow: true as const }));
  const auth = bind({ threads: handler }, store)!;
  for (const value of ["null", "[]", "7", '{"owner":1e400}', "invalid-private-json"]) {
    store.sqlite.prepare("UPDATE studio_threads SET metadata_json = ? WHERE id = ?").run(value, "thread");
    const result = await decideServeRequest(auth, request());
    expect(result).toEqual({ allow: false, status: 403, reason: "Resource authorization unavailable." });
  }
  store.close();
  expect(await decideServeRequest(auth, request())).toEqual({ allow: false, status: 403, reason: "Resource authorization unavailable." });
  expect(handler).not.toHaveBeenCalled();
});

it("preserves inherited most-specific dispatch builtin refusals and malformed handler errors", async () => {
  const { store, bind } = await fixture();
  const exact = vi.fn(() => ({ allow: true as const }));
  const resource = vi.fn(() => ({ allow: false as const, status: 404 as const, reason: "resource" }));
  const wildcard = vi.fn(() => ({ allow: false as const, status: 403 as const, reason: "wildcard" }));
  const handlers = Object.create({ "threads:read": exact, threads: resource, "*": wildcard }) as ServeAuthHandlers;
  const auth = bind(handlers, store)!;
  expect(await decideServeRequest(auth, request())).toEqual({ allow: true });
  expect(await decideServeRequest(auth, { ...request(), action: "update", operationId: "updateThread", method: "PATCH" })).toMatchObject({ status: 404 });
  expect(await decideServeRequest(auth, request("getRun", "run"))).toMatchObject({ status: 403 });
  expect(await decideServeRequest(auth, { ...request(), operationId: "getSamples", resource: "server" })).toMatchObject({ status: 403 });
  expect([exact.mock.calls.length, resource.mock.calls.length, wildcard.mock.calls.length]).toEqual([1, 1, 1]);
  await expect(decideServeRequest(bind({ threads: true } as unknown as ServeAuthHandlers, store)!, request())).rejects.toThrow();
});

it("keeps collections stateless creation and unrelated reads unsupported without database lookup", async () => {
  const { store, bind } = await fixture();
  store.close();
  const seen: unknown[] = [];
  const auth = bind({ "*": (r: Request) => { seen.push(r.resourceContext); return { allow: true }; } }, store)!;
  // getInterrupt is owned through its run (interrupt-owner-auth.test.ts), so it is no longer unsupported.
  for (const operationId of ["listThreads", "createThread", "listRuns", "createRun"]) {
    expect(await decideServeRequest(auth, { ...request(), ...serveActionOf(operationId)!, operationId })).toEqual({ allow: true });
  }
  expect(seen).toEqual(Array.from({ length: 4 }, () => ({ kind: "unsupported" })));
});

it("does not look up resources when no original handler would run", async () => {
  const { store, bind } = await fixture();
  store.close();
  expect(bind(undefined, store)).toBeUndefined();
  for (const handlers of [{}, { runs: () => ({ allow: true as const }) }, { threads: undefined }]) {
    expect(await decideServeRequest(bind(handlers, store)!, request())).toEqual({ allow: true });
  }
});
// Existing-resource admission is independent of the action label (copy/create and list/search included).
const existingThreadOps = ["updateThread", "deleteThread", "streamThread", "createThreadRun", "sendChatMessage", "editChatMessage", "retryChatReply", "copyThread"];
const existingRunOps = ["streamRun", "cancelRun", "steerRun", "continueRun", "resumeRun", "rerunRun", "forkRun", "getRunBreakpoints", "putRunBreakpoints", "getRunDrift"];
function existingRequest(operationId: string, id: string): Request {
  const paths = studioOpenApiDocument().paths as Record<string, Record<string, { operationId?: string }>>;
  for (const [template, methods] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      if (operation.operationId !== operationId) continue;
      const pathname = template.replace(/\{(?:threadId|runId)\}/, encodeURIComponent(id)).replace(/\{[^}]+\}/g, "other-owner-reply");
      return { ...serveActionOf(operationId)!, operationId, method: method.toUpperCase(), pathname, principal };
    }
  }
  throw new Error(`Missing operation ${operationId}`);
}

it.each([...existingThreadOps, ...existingRunOps])("binds %s to the existing path resource with detached owner context", async operationId => {
  const { store, bind } = await fixture();
  const isThread = existingThreadOps.includes(operationId);
  const original = existingRequest(operationId, isThread ? "thread" : "run");
  const seen: Request[] = [];
  const auth = bind({ "*": (r: Request) => {
    seen.push(r);
    expect(r.resourceContext).toEqual({ kind: isThread ? "thread" : "run", state: isThread ? "found" : "linked",
      threadId: "thread", ...(isThread ? {} : { runId: "run" }), metadata: { owner: "alice", nested: { value: 1 } } });
    expect(r.principal).toEqual(principal);
    r.resourceContext!.metadata!.nested.value = 99;
    return { allow: true };
  } }, store)!;
  expect(await decideServeRequest(auth, original)).toEqual({ allow: true });
  expect(await decideServeRequest(auth, original)).toEqual({ allow: true });
  expect(seen).toHaveLength(2);
  expect(original).not.toHaveProperty("resourceContext");
  expect(store.threads.get("thread")?.metadata).toEqual({ owner: "alice", nested: { value: 1 } });
});

it.each([...existingThreadOps, ...existingRunOps])("keeps %s lookup-free without a matching handler and preserves precedence", async operationId => {
  const { store, bind } = await fixture();
  const original = existingRequest(operationId, existingThreadOps.includes(operationId) ? "thread" : "run");
  const exact = vi.fn(() => ({ allow: true as const }));
  const fallback = vi.fn(() => ({ allow: true as const }));
  const handlers = Object.create({ [`${original.resource}:${original.action}`]: exact, [original.resource]: fallback, "*": fallback });
  expect(await decideServeRequest(bind(handlers, store)!, original)).toEqual({ allow: true });
  expect(exact).toHaveBeenCalledOnce();
  expect(fallback).not.toHaveBeenCalled();
  store.close();
  expect(bind(undefined, store)).toBeUndefined();
  expect(await decideServeRequest(bind({}, store)!, original)).toEqual({ allow: true });
});

it("refuses an interrupt whose lookup query fails instead of trusting the id's run prefix", async () => {
  // This store has no studio_interrupts table, so the lookup throws; "run" is a linked run the prefix would name.
  const { store, bind } = await fixture();
  const handler = vi.fn(() => ({ allow: true as const }));
  const auth = bind({ runs: handler }, store)!;
  for (const [operationId, method, suffix] of [["getInterrupt", "GET", ""], ["resolveInterrupt", "POST", "/resolve"]] as const) {
    const pathname = `/studio/v1/interrupts/${encodeURIComponent("run:review")}${suffix}`;
    const result = await decideServeRequest(auth, { ...serveActionOf(operationId)!, operationId, method, pathname, principal });
    expect(result).toEqual({ allow: false, status: 403, reason: "Resource authorization unavailable." });
  }
  expect(handler).not.toHaveBeenCalled();
});

// The bound table (agent-server.ts wires it for the front, Studio and channel mounts) decides a project or annotation queue delete in the
// same order as the raw one: `<resource>:delete` → `<resource>:write` (its allow, refusal and filter) → `<resource>` → `*` → allow.
it.each([["projects", "deleteProject", "/studio/v1/projects/p"], ["annotationQueues", "deleteAnnotationQueue", "/studio/v1/annotation-queues/q"]] as const)(
  "bound table: a %s delete is decided by delete, then write, then the resource key, then *, then the default", async (resource, operationId, pathname) => {
    const { store, bind } = await fixture();
    const allow = () => ({ allow: true } as const);
    const deny = (reason: string) => () => ({ allow: false, status: 403, reason } as const);
    const deleting = { ...serveActionOf(operationId)!, operationId, method: "DELETE", pathname, principal };
    expect(deleting.action).toBe("delete");
    const decide = (table: ServeAuthHandlers) => decideServeRequest(bind(table, store)!, deleting);
    const del = `${resource}:delete`, write = `${resource}:write`;
    // Step 1: delete over write (both ways).
    expect(await decide({ [del]: deny("delete"), [write]: allow, [resource]: allow, "*": allow })).toMatchObject({ allow: false, reason: "delete" });
    expect(await decide({ [del]: allow, [write]: deny("write") })).toMatchObject({ allow: true });
    // Step 2: write over the resource key and *; its filter reaches the delete (Studio scopes the delete by it).
    expect(await decide({ [write]: deny("write"), [resource]: allow, "*": allow })).toMatchObject({ allow: false, reason: "write" });
    expect(await decide({ [write]: () => ({ allow: true, filter: { team: "a" } }), "*": allow })).toMatchObject({ allow: true, filter: { team: "a" } });
    // Step 3: the resource key over *.
    expect(await decide({ [resource]: deny("resource"), "*": allow })).toMatchObject({ allow: false, reason: "resource" });
    // Step 4: * over the default.
    expect(await decide({ "*": deny("star") })).toMatchObject({ allow: false, reason: "star" });
    // Step 5: the default allows.
    expect(await decide({ "threads:delete": deny("other") })).toMatchObject({ allow: true });
  });
