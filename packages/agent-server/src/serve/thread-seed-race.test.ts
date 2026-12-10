// SEED-1 (fi-security, pf3b): two tenants racing on one caller-chosen thread id, through the real front, proxy, Studio and SQLite store.
// Tenant B starts a seed (or a state update) on an id that does not exist yet, so its decision passes the owner filter (a missing target
// has nothing to hide). B's body is held open; tenant A then creates the id; then B's body completes. B must be refused exactly as a
// hidden thread is (404, the answer B's read of A's thread gets), nothing of B's may reach Studio, and A's thread keeps its state.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { startsRun } from "./front-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-thread-seed-race-deployment-token-00000000";
const SEED = { supersteps: [{ updates: [{ values: { a: 1 }, asNode: "greeter" }] }] };
const STATE = { values: { note: "tenant b" } };

// Header identities are deterministic test credentials. A create stamps its owner; every by-id thread operation carries the owner filter,
// so another caller's thread is hidden (404) and a missing id passes. `decided` records each decision, so the test knows B was admitted.
const POLICY = `
  export const decided = [];
  export const auth = {
    authenticate: ({ headers }) => headers['x-fixture-user'] === undefined ? undefined : { kind: 'user', id: headers['x-fixture-user'] },
    auth: { '*': request => {
      decided.push({ operationId: request.operationId, resource: request.resource, action: request.action, user: request.principal.id,
        state: request.resourceContext && request.resourceContext.state });
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: request.principal.id } };
      if (['seedThread', 'updateThreadState', 'getThread', 'getThreadState'].includes(request.operationId)) return { allow: true, filter: { owner: request.principal.id } };
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-seed-race-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { decided } = await importUserModule("./auth.mjs", dir) as { decided: Array<Record<string, string | undefined>> };
  const call = async (method: string, pathname: string, user: string, body?: unknown) => {
    const response = await fetch(`${server.url}${pathname}`, {
      method, headers: { "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, text: await response.text() };
  };
  const stored = async (id: string) => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return { thread: store.threads.get(id), runs: [...store.threads.runsOf(id)] }; } finally { store.close(); }
  };
  /**
   * B's write with its body held open: the headers go out (so the front decides on them), no body byte is sent until `release`
   * is called, and `answer` settles with B's response.
   */
  const held = (pathname: string, user: string, headers: Record<string, string> = {}) => {
    let release!: (body: unknown) => void;
    const answer = new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = httpRequest(`${server.url}${pathname}`, { method: "POST", headers: { "x-fixture-user": user, "content-type": "application/json", ...headers } }, res => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      req.flushHeaders();
      release = body => { req.end(JSON.stringify(body)); };
    });
    return { answer, release: (body: unknown) => release(body) };
  };
  return { call, stored, held, decided };
}

/** B's write on `id` held open while A creates `id`, then released; returns B's answer and A's thread before and after. */
async function race(f: Awaited<ReturnType<typeof fixture>>, route: "seed" | "state", operationId: string, id: string, body: unknown, headers: Record<string, string> = {}) {
  const forward = vi.spyOn(proxy, "forwardRequest");
  const b = f.held(`/studio/v1/threads/${id}/${route}`, "bob", headers);
  // B's decision is made on its headers, against a missing id (the filter passes it).
  await vi.waitFor(() => {
    expect(f.decided.filter(entry => entry.operationId === operationId && entry.user === "bob" && entry.resource === "runs").map(entry => entry.state)).toEqual(["missing"]);
  }, { timeout: 10_000, interval: 10 });
  // A creates the id while B's body is still open.
  expect((await f.call("POST", "/studio/v1/threads", "alice", { threadId: id, entryId: "greet" })).status).toBe(201);
  const before = { state: await f.call("GET", `/studio/v1/threads/${id}/state`, "alice"), stored: await f.stored(id) };
  expect(before.state.status).toBe(200);
  expect(before.stored.thread?.metadata).toMatchObject({ owner: "alice" });
  const forwardedBefore = forward.mock.calls.length;
  b.release(body);
  const answer = await b.answer;
  const forwardedForB = forward.mock.calls.slice(forwardedBefore).filter(args => String((args[0] as { url?: string }).url ?? "").includes(`/${route}`));
  const after = { state: await f.call("GET", `/studio/v1/threads/${id}/state`, "alice"), stored: await f.stored(id) };
  return { answer, before, after, forwardedForB, hidden: await f.call("GET", `/studio/v1/threads/${id}`, "bob") };
}

it("SEED-1-RACE-SEED: a seed decided on a missing id is refused as a hidden thread once another tenant creates the id, and nothing is written", async () => {
  const f = await fixture();
  const id = "raced-seed-thread";
  const { answer, before, after, forwardedForB, hidden } = await race(f, "seed", "seedThread", id, SEED, { "idempotency-key": "seed-race-key-1" });
  expect(hidden.status).toBe(404);
  // Exactly the hidden thread's answer: B's own read of A's thread.
  expect(answer).toEqual(hidden);
  expect(forwardedForB).toEqual([]);
  // A's thread is untouched: no run, no checkpoint, the same state and the same metadata.
  expect(after.stored.runs).toEqual([]);
  expect(after.state).toEqual(before.state);
  expect(after.stored.thread).toEqual(before.stored.thread);
  // A, the owner, is still admitted to its own thread's seed route (a workflow entry cannot seed there: 409).
  expect((await f.call("POST", `/studio/v1/threads/${id}/seed`, "alice", SEED)).status).toBe(409);
}, 60_000);

it("SEED-1-RACE-STATE: a state update decided on a missing id is refused as a hidden thread once another tenant creates the id, and nothing is written", async () => {
  const f = await fixture();
  const id = "raced-state-thread";
  const { answer, before, after, forwardedForB, hidden } = await race(f, "state", "updateThreadState", id, STATE);
  expect(hidden.status).toBe(404);
  expect(answer).toEqual(hidden);
  expect(forwardedForB).toEqual([]);
  expect(after.stored.runs).toEqual([]);
  expect(after.state).toEqual(before.state);
  expect(after.stored.thread).toEqual(before.stored.thread);
}, 60_000);

it("SEED-1-MISSING-STAYS-MISSING: a seed or state update on an id nobody creates still gets Studio's unknown-thread 404", async () => {
  const f = await fixture();
  for (const [route, body] of [["seed", SEED], ["state", STATE]] as const) {
    const answer = await f.call("POST", `/studio/v1/threads/no-such-thread/${route}`, "bob", body);
    expect(answer.status, route).toBe(404);
    expect(JSON.parse(answer.text), route).toMatchObject({ error: { code: "thread_not_found" } });
  }
}, 60_000);

it("SEED-1-DRAIN: a seed is a run-starting write that a drain refuses, as a state update is", () => {
  expect(startsRun("POST", "/studio/v1/threads/t-1/seed")).toBe(true);
  expect(startsRun("POST", "/studio/v1/threads/t-1/state")).toBe(true);
  expect(startsRun("GET", "/studio/v1/threads/t-1/state")).toBe(false);
});
