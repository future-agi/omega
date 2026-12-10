// A thread run with `ifNotExists: "create"` through the real front, proxy, Studio and SQLite store: when its thread does
// not exist, the run must also pass `threads:create` (as createThread does, stamp included) before anything is created.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-thread-run-create-deployment-token-0000000";

// Header identities are deterministic test credentials. "runner" may start runs but not create threads; everyone else
// creates threads stamped with their owner, and runs only on threads they own (or on a missing thread id).
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: {
      'threads:create': request => { if (request.principal.id === 'thrower') throw new Error('policy failed'); return request.principal.id === 'runner'
        ? { allow: false, status: 403, reason: 'No thread creation' } : { allow: true, metadata: { owner: request.principal.id } }; },
      '*': request => {
        const context = request.resourceContext;
        if (!context || context.kind === 'unsupported' || context.state === 'missing') return { allow: true };
        return (context.state === 'found' || context.state === 'linked') && context.metadata.owner === request.principal.id
          ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
      }
    }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-run-create-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
      { id: "wait", kind: "workflow", module: "./entries/wait.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const run = (threadId: string, user: string, body: unknown, extra: Record<string, string> = {}, route = "runs") =>
    fetch(`${server.url}/studio/v1/threads/${encodeURIComponent(threadId)}/${route}`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "content-type": "application/json", ...extra },
      body: JSON.stringify(body)
    });
  const stored = async (id: string) => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return { thread: store.threads.get(id), runs: store.threads.runsOf(id) }; } finally { store.close(); }
  };
  const call = (method: string, pathname: string, user: string, body: unknown) => fetch(`${server.url}${pathname}`, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "content-type": "application/json" }, body: JSON.stringify(body)
  });
  const view = async (runId: string) => (await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(runId)}`, {
    headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": "alice" }
  })).json() as Promise<{ status: string }>;
  return { run, stored, call, view, url: server.url };
}

const input = { name: "Ada" };

it("refuses a creating run with 403 and creates nothing when threads:create is denied", async () => {
  const f = await fixture();
  for (const route of ["runs", "runs/stream"]) {
    const id = `denied-${route.replace("/", "-")}`;
    // A client-sent decision header is never trusted.
    const refused = await f.run(id, "runner", { input, ifNotExists: "create" }, { "x-omega-thread-create": "1" }, route);
    expect(refused.status).toBe(403);
    expect(await f.stored(id)).toEqual({ thread: undefined, runs: [] });
  }
  // Without ifNotExists the run is the ordinary one: an unknown thread is 404, nothing is created.
  expect((await f.run("plain-missing", "runner", { input })).status).toBe(404);
  expect((await f.stored("plain-missing")).thread).toBeUndefined();
}, 60_000);

it("an allowed creating run stamps its new thread like createThread, and the stamp then guards the thread", async () => {
  const f = await fixture();
  const created = await f.run("owned", "alice", { input, ifNotExists: "create" }, { "x-omega-thread-stamp": JSON.stringify({ owner: "mallory" }) });
  expect(created.status).toBe(200);
  const run = await created.json();
  expect(run.threadId).toBe("owned");
  const { thread, runs } = await f.stored("owned");
  expect(thread?.metadata).toEqual({ owner: "alice", "omega:stamped": ["owner"] });
  expect(runs).toEqual([run.id]);
  // The thread now exists: ifNotExists create is an ordinary run on it, owned by alice only.
  expect((await f.run("owned", "bob", { input, ifNotExists: "create" })).status).toBe(403);
  expect((await f.run("owned", "runner", { input, ifNotExists: "create" })).status).toBe(403);
  expect((await f.run("owned", "alice", { input, ifNotExists: "create" })).status).toBe(200);
  expect((await f.stored("owned")).runs).toHaveLength(2);
}, 60_000);

it("a concurrent createThread(do_nothing) and creating run on the same new id never 409 the owner", async () => {
  const f = await fixture();
  for (let index = 0; index < 6; index += 1) {
    const id = `both-${index}`;
    const runFirst = index % 2 === 0;
    const create = () => f.call("POST", "/studio/v1/threads", "alice", { threadId: id, ifExists: "do_nothing" });
    const start = () => f.run(id, "alice", { input, ifNotExists: "create" });
    const [a, b] = await Promise.all(runFirst ? [start(), create()] : [create(), start()]);
    const [runAnswer, createAnswer] = runFirst ? [a, b] : [b, a];
    expect({ id, run: runAnswer.status, createSucceeded: createAnswer.status === 200 || createAnswer.status === 201 })
      .toEqual({ id, run: 200, createSucceeded: true });
    const { thread, runs } = await f.stored(id);
    expect(thread?.metadata.owner).toBe("alice");
    expect(runs).toHaveLength(1);
  }
}, 120_000);

it("a creating run whose threads:create policy throws leaves the id unlocked for the next create", async () => {
  const f = await fixture();
  const failed = await f.run("unlocked", "thrower", { input, ifNotExists: "create" });
  expect(failed.status).toBeGreaterThanOrEqual(500);
  const created = await Promise.race([
    f.call("POST", "/studio/v1/threads", "alice", { threadId: "unlocked", ifExists: "do_nothing" }).then(answer => answer.status),
    new Promise(resolve => setTimeout(() => resolve("LOCKED"), 5000))
  ]);
  expect(created).toBe(201);
  expect((await f.stored("unlocked")).thread?.metadata.owner).toBe("alice");
}, 60_000);

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

it("onDisconnect cancel: a run that created its thread is cancelled when its waiting client goes away", async () => {
  const f = await fixture();
  for (const route of ["runs", "runs/stream"]) {
    const id = `leaving-${route.replace("/", "-")}`;
    const controller = new AbortController();
    const waiting = fetch(`${f.url}/studio/v1/threads/${id}/${route}`, {
      method: "POST", signal: controller.signal,
      headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": "alice", "content-type": "application/json" },
      body: JSON.stringify({ entry: "wait", input: {}, ifNotExists: "create", onDisconnect: "cancel" })
    }).catch(() => undefined);
    const { runs } = await until(() => f.stored(id), value => value.runs.length === 1, "the run");
    await until(() => f.view(runs[0]!), value => value.status === "running", "the run to start");
    controller.abort();
    await waiting;
    const ended = await until(() => f.view(runs[0]!), value => value.status !== "running" && value.status !== "queued", "the run to end");
    expect({ id, status: ended.status }).toEqual({ id, status: "cancelled" });
    // The run's create lock went with its answer: the next caller-id create of the id is answered at once.
    expect((await f.call("POST", "/studio/v1/threads", "alice", { threadId: id, ifExists: "do_nothing" })).status).toBe(200);
  }
}, 90_000);
