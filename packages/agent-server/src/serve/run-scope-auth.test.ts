// Authorization-scoped run and interrupt lists through the real front, proxy, Studio, worker and SQLite store.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import type { StudioInterruptList, StudioRunListPage } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-run-scope-deployment-token-000000000000000";
const at = "2026-01-01T00:00:00.000Z";
const forged = { "x-omega-thread-scope": JSON.stringify({ owner: "bob" }) };

// Header identities are deterministic test credentials, not a production authentication example.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
      if (['listThreads', 'listRuns', 'listInterrupts'].includes(request.operationId)) {
        if (user === 'plain') return { allow: true };
        if (user === 'bad') return { allow: true, filter: { owner: 5 } };
        if (user === 'huge') return { allow: true, filter: Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['k' + i, 'v'])) };
        return { allow: true, filter: { owner: user } };
      }
      return { allow: true };
    } }
  };
`;

async function fixture(withPolicy = true) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-scope-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  // The greet entry is the existing deterministic function-model fixture; review uses no model.
  await writeFile(path.join(dir, "entries/review.ts"), `
    import { approvalStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from '@omega/core';
    export const workflow = defineWorkflow({ id: 'review', name: 'Review', steps: [inputStep('input'),
      approvalStep('review', { approvalId: 'review', reason: 'Fixture approval' }), outputStep('final')] });
    export const app = createOmega({ trace: new InMemoryTraceSink() });
  `);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [
      { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
      { id: "review", kind: "workflow", module: "./entries/review.ts", export: "workflow" }
    ],
    ...(withPolicy ? { auth: { path: "./auth.mjs:auth" } } : {})
  }));
  if (withPolicy) await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  // A caller-set owner value cannot plant an unstamped thread in Alice's scope.
  seed.threads.create({ id: "planted", entryId: null, name: "planted", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, user: string | undefined, body?: unknown, extra: Record<string, string> = {}) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, ...(user === undefined ? {} : { "x-fixture-user": user }),
      ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  const create = async (user: string | undefined) => {
    const response = await call("POST", "/studio/v1/threads", user, { metadata: { owner: "caller-controlled" } });
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  };
  const run = async (user: string | undefined, threadId: string | null, entry = "greet") => {
    const response = await call("POST", threadId === null ? "/studio/v1/runs" : `/studio/v1/threads/${encodeURIComponent(threadId)}/runs`,
      user, { entry, input: "Ada" });
    // Synchronous POST waits for the run to finish or reach its approval; no race with initial persistence.
    expect(response.status).toBe(200);
    const body = await response.json() as { id: string; status: string; threadId: string | null };
    expect(typeof body.id).toBe("string");
    expect(body.status).toBe(entry === "review" ? "waiting" : "succeeded");
    expect(body.threadId).toBe(threadId);
    const persisted = await call("GET", `/studio/v1/runs/${encodeURIComponent(body.id)}`, user);
    expect(persisted.status).toBe(200);
    expect((await persisted.json()).id).toBe(body.id);
    return body.id;
  };
  const runs = async (user: string | undefined, extra: Record<string, string> = {}) => {
    const response = await call("GET", "/studio/v1/runs", user, undefined, extra);
    expect(response.status).toBe(200);
    return await response.json() as StudioRunListPage;
  };
  const interrupts = async (user: string | undefined, query = "", extra: Record<string, string> = {}) => {
    const response = await call("GET", `/studio/v1/interrupts${query}`, user, undefined, extra);
    expect(response.status).toBe(200);
    return await response.json() as StudioInterruptList;
  };
  return { call, create, run, runs, interrupts, storePath };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function populate(f: Fixture, entry = "greet") {
  const aliceThread = await f.create("alice"), bobThread = await f.create("bob");
  const alice = await f.run("alice", aliceThread, entry), bob = await f.run("bob", bobThread, entry);
  const planted = await f.run("alice", "planted", entry), stateless = await f.run("alice", null, entry);
  return { aliceThread, bobThread, alice, bob, planted, stateless, all: [alice, bob, planted, stateless].sort() };
}
const runIds = (list: StudioRunListPage) => list.runs.map(run => run.id).sort();
const interruptRuns = (list: StudioInterruptList) => list.interrupts.map(item => item.runId).sort();

it("run lists include only the caller's stamped threads, excluding planted and stateless runs", async () => {
  const f = await fixture(), rows = await populate(f);
  expect(runIds(await f.runs("alice"))).toEqual([rows.alice]);
  expect(runIds(await f.runs("bob"))).toEqual([rows.bob]);
  expect(runIds(await f.runs("nobody"))).toEqual([]);
  expect(runIds(await f.runs("plain"))).toEqual(rows.all);
  // Forged client headers can neither replace the policy's scope nor introduce one without a filter.
  expect(runIds(await f.runs("alice", forged))).toEqual([rows.alice]);
  expect(runIds(await f.runs("plain", forged))).toEqual(rows.all);
  // listThreadRuns is resource admission, not collection filtering.
  const threadRuns = await f.call("GET", `/studio/v1/threads/${rows.bobThread}/runs`, "alice");
  expect(threadRuns.status).toBe(200);
  expect(runIds(await threadRuns.json() as StudioRunListPage)).toEqual([rows.bob]);
  expect(await f.interrupts("alice")).toMatchObject({ interrupts: [], pending: 0 });
}, 60_000);

it("interrupt lists and pending totals share the run scope, including real waiting approvals", async () => {
  const f = await fixture(), rows = await populate(f, "review");
  const alice = await f.interrupts("alice"), bob = await f.interrupts("bob");
  expect(interruptRuns(alice)).toEqual([rows.alice]);
  expect(alice.pending).toBe(1);
  expect(interruptRuns(bob)).toEqual([rows.bob]);
  expect(bob.pending).toBe(1);
  expect(await f.interrupts("nobody")).toMatchObject({ interrupts: [], pending: 0 });
  expect(interruptRuns(await f.interrupts("alice", "?status=all", forged))).toEqual([rows.alice]);
  const plain = await f.interrupts("plain", "", forged);
  expect(interruptRuns(plain)).toEqual(rows.all);
  expect(plain.pending).toBe(4);
  // Caller queries intersect the scope; they cannot widen it. Pending still counts the scoped collection.
  for (const query of [`?runId=${rows.bob}`, `?threadId=${rows.bobThread}`, `?runId=${rows.stateless}`]) {
    expect(await f.interrupts("alice", query)).toMatchObject({ interrupts: [], pending: 1 });
  }
  expect(runIds(await f.runs("alice"))).toEqual([rows.alice]);
}, 60_000);

it("malformed list filters refuse both lists with 403 and no run or interrupt ids", async () => {
  const f = await fixture();
  const thread = await f.create("alice"), runId = await f.run("alice", thread, "review");
  const waiting = await f.interrupts("plain");
  expect(waiting.interrupts).toHaveLength(1);
  for (const user of ["bad", "huge"]) {
    for (const pathname of ["/studio/v1/runs", "/studio/v1/interrupts"]) {
      const response = await f.call("GET", pathname, user);
      expect(response.status).toBe(403);
      const body = await response.text();
      expect(body).not.toContain(runId);
      expect(body).not.toContain(waiting.interrupts[0]!.id);
      expect(body).not.toContain('"runs":');
      expect(body).not.toContain('"interrupts":');
    }
  }
}, 60_000);

it("list scope observes current stamps, and missing parent threads fail closed", async () => {
  const f = await fixture();
  const thread = await f.create("alice"), runId = await f.run("alice", thread, "review");
  expect(runIds(await f.runs("alice"))).toEqual([runId]);
  const store = await StudioDevStore.open({ location: f.storePath });
  try {
    store.threads.update(thread, { metadata: { owner: "bob", "omega:stamped": ["owner"] } }, at);
    expect(runIds(await f.runs("alice"))).toEqual([]);
    expect(await f.interrupts("alice")).toMatchObject({ interrupts: [], pending: 0 });
    expect(runIds(await f.runs("bob"))).toEqual([runId]);
    expect(interruptRuns(await f.interrupts("bob"))).toEqual([runId]);
    store.threads.delete(thread);
    expect(runIds(await f.runs("bob"))).toEqual([]);
    expect(await f.interrupts("bob")).toMatchObject({ interrupts: [], pending: 0 });
    expect(runIds(await f.runs("plain"))).toEqual([runId]);
    expect(interruptRuns(await f.interrupts("plain"))).toEqual([runId]);
  } finally { store.close(); }
}, 60_000);

it("with no authorization handler both lists stay unscoped and ignore client scope headers", async () => {
  const f = await fixture(false), rows = await populate(f, "review");
  expect(runIds(await f.runs(undefined, forged))).toEqual(rows.all);
  const all = await f.interrupts(undefined, "", forged);
  expect(interruptRuns(all)).toEqual(rows.all);
  expect(all.pending).toBe(4);
  const greet = await f.run(undefined, null);
  expect(runIds(await f.runs(undefined))).toEqual([...rows.all, greet].sort());
}, 60_000);
