// `ifNotExists` on a thread run (LangGraph `if_not_exists`), through the real /studio/v1 routes on a file-backed dev
// store with a scripted (deterministic) function model. "create" starts a run on a thread id the caller chose,
// creating that thread with the run, both or neither; "reject" (the default) answers 404 for an unknown thread.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { withStudioToken } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { admitOnThread, startsWaitingOn } from "./thread-admission.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function project(dir: string): StudioProject {
  const model = functionModel({ id: "if-not-exists-scripted-deterministic", respond: async () => "done" });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const definition = defineWorkflow({
    id: "flow", name: "Flow",
    steps: [inputStep("input"), agentStep("reply", agent({ id: "replier", name: "Replier", model: model.id, instructions: "Reply.", memory: false })),
      outputStep("final")]
  });
  const workflow: AgentWorkflow = definition.workflow;
  return {
    name: "if-not-exists-unit", root: dir, source: "manifest", secretValues: [],
    entries: [{
      id: "flow", kind: "workflow", label: "flow", source: { module: "./entries/flow.ts", export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
    }]
  };
}

async function start(serve = false) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-if-not-exists-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: project(dir), devStore: store,
    ...(serve ? { identity: { mode: "serve" as const, deployment: null, authHandlers: true } } : {}) });
  cleanups.push(async () => { await server.close(); store.close(); });
  const call = (method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}) => decidedFetch(server.url + pathname, withStudioToken(server.token, {
    method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }));
  const runs = (threadId: string) => `/studio/v1/threads/${encodeURIComponent(threadId)}/runs`;
  const raw = (method: string, pathname: string, body: string) => decidedFetch(server.url + pathname, withStudioToken(server.token, {
    method, headers: { "content-type": "application/json" }, body
  }));
  return { store, call, runs, raw };
}

const input = { message: "hi" };

it("creates an unknown thread with exactly the chosen id and starts the run on it, waiting or in the background", async () => {
  const { store, call, runs } = await start();
  const waited = await call("POST", runs("chosen:1"), { input, ifNotExists: "create" });
  expect(waited.status).toBe(200);
  const run = await waited.json();
  expect(run).toMatchObject({ threadId: "chosen:1", entryId: "flow", status: "succeeded" });
  expect(store.threads.get("chosen:1")).toMatchObject({ id: "chosen:1", entryId: "flow", name: "chosen:1", metadata: {} });
  expect(store.threads.runsOf("chosen:1")).toEqual([run.id]);
  const thread = await call("GET", "/studio/v1/threads/chosen%3A1");
  expect(thread.status).toBe(200);

  const background = await call("POST", runs("chosen-2"), { input, entry: "flow", ifNotExists: "create" }, { prefer: "respond-async" });
  expect(background.status).toBe(202);
  const queued = await background.json();
  expect(queued.threadId).toBe("chosen-2");
  expect(store.threads.runsOf("chosen-2")).toEqual([queued.id]);
  expect((await call("GET", `/studio/v1/runs/${queued.id}/join`)).status).toBe(200);
});

it("answers 404 and creates nothing for an unknown thread when ifNotExists is reject or absent", async () => {
  const { store, call, runs } = await start();
  for (const body of [{ input }, { input, ifNotExists: "reject" }]) {
    const refused = await call("POST", runs("missing"), body);
    expect(refused.status).toBe(404);
    expect(await refused.json()).toMatchObject({ error: { code: "thread_not_found" } });
  }
  expect(store.threads.get("missing")).toBeUndefined();
  expect(store.threads.list()).toEqual([]);
});

it("leaves an existing thread unchanged when ifNotExists is create", async () => {
  const { store, call, runs } = await start();
  const created = await call("POST", "/studio/v1/threads", { threadId: "kept", name: "kept name", metadata: { team: "a" } });
  expect(created.status).toBe(201);
  const before = store.threads.get("kept");
  expect((await call("POST", runs("kept"), { input, ifNotExists: "maybe" })).status).toBe(400);
  const ran = await call("POST", runs("kept"), { input, ifNotExists: "create" });
  expect(ran.status).toBe(200);
  expect(store.threads.get("kept")).toEqual({ ...before, entryId: "flow" });
  expect(store.threads.runsOf("kept")).toHaveLength(1);
});

it("a refused run start leaves no new thread behind", async () => {
  const { store, call, runs } = await start();
  const refusals: Array<[unknown, number]> = [
    [{ input, ifNotExists: "create", breakpoints: ["no-such-step"] }, 400],
    [{ input, ifNotExists: "create", webhook: "https://hooks.example.com/run-done" }, 400],
    [{ input, ifNotExists: "create", entry: "no-such-entry" }, 404],
    [{ input, ifNotExists: "create", preset: { id: "no-such-preset" } }, 404],
    [{ input, ifNotExists: "create", fromThreadState: "yes" }, 400],
    [{ input, ifNotExists: "maybe" }, 400]
  ];
  for (const [body, status] of refusals) {
    const refused = await call("POST", runs("never"), body);
    expect({ body, status: refused.status }).toEqual({ body, status });
  }
  expect(store.threads.get("never")).toBeUndefined();
  // The id rules createThread applies: a malformed id or a deleted thread's id is never created by a run either.
  const malformed = await call("POST", runs(".dot"), { input, ifNotExists: "create" });
  expect(malformed.status).toBe(400);
  expect(await call("POST", "/studio/v1/threads", { threadId: "gone" }).then(response => response.status)).toBe(201);
  expect((await call("DELETE", "/studio/v1/threads/gone")).status).toBe(200);
  const revoked = await call("POST", runs("gone"), { input, ifNotExists: "create" });
  expect(revoked.status).toBe(409);
  expect(await revoked.json()).toMatchObject({ error: { code: "thread_exists" } });
  expect(store.threads.list()).toEqual([]);
  // A stateless run has no thread to create.
  expect((await call("POST", "/studio/v1/runs", { input, ifNotExists: "create" })).status).toBe(400);
});

it("a keyed retry replays the same run and never creates a second thread", async () => {
  const { store, call, runs } = await start();
  const headers = { "idempotency-key": "create-thread-run-1" };
  const first = await call("POST", runs("keyed"), { input, ifNotExists: "create" }, headers);
  expect(first.status).toBe(200);
  const run = await first.json();
  const again = await call("POST", runs("keyed"), { input, ifNotExists: "create" }, headers);
  expect(again.status).toBe(200);
  expect(again.headers.get("idempotent-replayed")).toBe("true");
  expect((await again.json()).id).toBe(run.id);
  expect(store.threads.list().map(thread => thread.id)).toEqual(["keyed"]);
  expect(store.threads.runsOf("keyed")).toEqual([run.id]);
});

it("in omega serve, creates only with the front's threads:create decision and refuses a thread that appeared after it", async () => {
  const { store, call, runs } = await start(true);
  const allowed = { "x-omega-thread-create": "1", "x-omega-thread-stamp": JSON.stringify({ owner: "alice" }) };
  const undecided = await call("POST", runs("served"), { input, ifNotExists: "create" });
  expect(undecided.status).toBe(404);
  expect(store.threads.get("served")).toBeUndefined();
  const created = await call("POST", runs("served"), { input, ifNotExists: "create" }, allowed);
  expect(created.status).toBe(200);
  expect(store.threads.get("served")?.metadata).toEqual({ owner: "alice", "omega:stamped": ["owner"] });
  // The decision was made for a missing thread: it never runs on one that exists by the time Studio starts the run.
  const appeared = await call("POST", runs("served"), { input, ifNotExists: "create" }, allowed);
  expect(appeared.status).toBe(409);
  expect(await appeared.json()).toMatchObject({ error: { code: "thread_exists" } });
  expect(store.threads.runsOf("served")).toHaveLength(1);
  expect((await call("POST", runs("served"), { input, ifNotExists: "create" })).status).toBe(200);
});

it("in omega serve, a keyed retry that raced the creating request replays its run instead of 409", async () => {
  const { store, call, runs } = await start(true);
  // Both requests carry the front's create decision: each saw the thread missing when it was authorized.
  const allowed = { "x-omega-thread-create": "1", "x-omega-thread-stamp": JSON.stringify({ owner: "alice" }), "idempotency-key": "raced-create-1" };
  const first = await call("POST", runs("raced"), { input, ifNotExists: "create" }, allowed);
  expect(first.status).toBe(200);
  const run = await first.json();
  const retry = await call("POST", runs("raced"), { input, ifNotExists: "create" }, allowed);
  expect(retry.status).toBe(200);
  expect(retry.headers.get("idempotent-replayed")).toBe("true");
  expect((await retry.json()).id).toBe(run.id);
  expect(store.threads.runsOf("raced")).toEqual([run.id]);
  // An unkeyed (or differently keyed) request that raced it still gets the refusal: it was decided for a missing thread.
  const other = await call("POST", runs("raced"), { input, ifNotExists: "create" }, { ...allowed, "idempotency-key": "raced-create-2" });
  expect(other.status).toBe(409);
  expect(store.threads.runsOf("raced")).toEqual([run.id]);
});

it("outside omega serve, two concurrent creating runs on one new id both start: one creates, one runs on it", async () => {
  const { store, call, runs } = await start();
  for (const id of ["pair-1", "pair-2"]) {
    const body = { input, ifNotExists: "create", multitaskStrategy: "enqueue" };
    // Hold the id's admission until both starts have read the thread as missing and wait on it.
    const hold = await admitOnThread(store, id);
    const pending = [call("POST", runs(id), body), call("POST", runs(id), body)];
    // Both starts have read the thread as missing once both wait on its admission.
    while (startsWaitingOn(store, id) < 2) await new Promise(resolve => setTimeout(resolve, 10));
    expect(store.threads.get(id)).toBeUndefined();
    hold();
    const answers = await Promise.all(pending);
    expect({ id, statuses: answers.map(answer => answer.status) }).toEqual({ id, statuses: [200, 200] });
    const ran = await Promise.all(answers.map(answer => answer.json() as Promise<{ id: string; threadId: string }>));
    expect(ran.every(run => run.threadId === id)).toBe(true);
    expect(new Set(store.threads.runsOf(id))).toEqual(new Set(ran.map(run => run.id)));
    expect(store.threads.list().filter(thread => thread.id === id)).toHaveLength(1);
  }
});

it("an unknown thread without ifNotExists is 404 before its body is read, even when the body is malformed or too large", async () => {
  const { store, raw } = await start();
  for (const body of ["{not json", "x".repeat(2 * 1024 * 1024)]) {
    const refused = await raw("POST", "/studio/v1/threads/nowhere/runs", body);
    expect(refused.status).toBe(404);
    expect(await refused.json()).toMatchObject({ error: { code: "thread_not_found" } });
  }
  // A body that asks to create its thread is still read and checked first.
  expect((await raw("POST", "/studio/v1/threads/nowhere/runs", JSON.stringify({ input: {}, ifNotExists: "maybe" }))).status).toBe(400);
  expect(store.threads.get("nowhere")).toBeUndefined();
});
