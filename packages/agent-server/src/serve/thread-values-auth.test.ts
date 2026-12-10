// listThreads `values` and `extract` under an authorization filter, through the real front, proxy, Studio and SQLite
// store: values narrows the caller's scoped list, counts only it, and the 1000-candidate limit counts only the caller's
// own threads, so a refusal cannot tell anyone how many threads of other principals exist.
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
const TOKEN = "synthetic-thread-values-deployment-token-000000000000000";
const at = "2026-01-01T00:00:00.000Z";

// Header identities are deterministic test credentials: creates are stamped with the caller, lists and counts scoped to them.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
      if (request.operationId === 'listThreads' || request.operationId === 'countThreads') return { allow: true, filter: { owner: user } };
      return { allow: true };
    } }
  };
`;

async function fixture(otherThreads: number) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-values-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  // bob's threads, stamped as a create through the front would stamp them; none has runs, so each one's values are {}.
  for (let index = 0; index < otherThreads; index += 1)
    seed.threads.create({ id: `bob-${index}`, entryId: null, name: `bob ${index}`, metadata: { owner: "bob", "omega:stamped": ["owner"] }, createdAt: at, updatedAt: at });
  // A caller-set, unstamped owner value: it is not alice's thread.
  seed.threads.create({ id: "planted", entryId: null, name: "planted", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, user: string, body?: unknown) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const list = async (user: string, params: Record<string, string>) => {
    const response = await call("GET", `/studio/v1/threads?${new URLSearchParams(params)}`, user);
    return { status: response.status, body: await response.json() as { threads: Array<Record<string, unknown>>; total: number; error?: { code: string } } };
  };
  const count = async (user: string, body: unknown) => {
    const response = await call("POST", "/studio/v1/threads/count", user, body);
    return { status: response.status, body: await response.json() as { count?: number; error?: { code: string } } };
  };
  /** A thread of `user` with one finished greet run on `input`. */
  const threadWith = async (user: string, input: unknown) => {
    const created = await call("POST", "/studio/v1/threads", user, { entryId: "greet" });
    expect(created.status).toBe(201);
    const id = (await created.json()).id as string;
    const run = await call("POST", `/studio/v1/threads/${encodeURIComponent(id)}/runs`, user, { input });
    expect(run.status).toBe(200);
    expect((await run.json()).status).toBe("succeeded");
    return id;
  };
  return { list, count, threadWith };
}

const json = (value: unknown) => JSON.stringify(value);

it("values and extract cover only the caller's threads; total and count are over that scoped set", async () => {
  const f = await fixture(0);
  const mine = await f.threadWith("alice", "Ada");
  await f.threadWith("alice", "Grace");
  const theirs = await f.threadWith("bob", "Ada");
  const values = { values: json({ input: "Ada" }) };
  const asked = await f.list("alice", { ...values, extract: json({ name: "input" }) });
  expect(asked.status).toBe(200);
  expect(asked.body.threads.map(thread => [thread.id, thread.extracted])).toEqual([[mine, { name: "Ada" }]]);
  expect(asked.body.total).toBe(1);
  expect((await f.count("alice", { values: { input: "Ada" } })).body).toEqual({ count: 1 });
  // Naming bob's thread in ids finds nothing for alice; bob sees his own.
  expect((await f.list("alice", { ...values, ids: theirs })).body).toEqual({ threads: [], total: 0, nextOffset: null });
  expect((await f.list("bob", values)).body.threads.map(thread => thread.id)).toEqual([theirs]);
  // values {} matches every thread in scope, and only those (not the planted one).
  expect((await f.list("alice", { values: json({}) })).body.total).toBe(2);
  // count with ids is scoped the same way: bob's thread and the planted one count for nobody but their owner.
  expect((await f.count("alice", { ids: [theirs] })).body).toEqual({ count: 0 });
  expect((await f.count("alice", { ids: [mine, theirs, "planted"] })).body).toEqual({ count: 1 });
  expect((await f.count("bob", { ids: [mine, theirs] })).body).toEqual({ count: 1 });
}, 60_000);

it("the values limit counts only the caller's own candidates: 1001 threads of another principal do not refuse alice", async () => {
  const f = await fixture(1001);
  const mine = await f.threadWith("alice", "Ada");
  const asked = await f.list("alice", { values: json({ input: "Ada" }) });
  expect(asked.status).toBe(200);
  expect(asked.body.threads.map(thread => thread.id)).toEqual([mine]);
  expect((await f.count("alice", { values: { input: "Ada" } })).body).toEqual({ count: 1 });
  // bob's own 1001 candidates are over the limit for bob.
  const refused = await f.list("bob", { values: json({ input: "Ada" }) });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toMatchObject({ code: "values_scan_too_large" });
  const refusedCount = await f.count("bob", { values: { input: "Ada" } });
  expect(refusedCount.status).toBe(400);
  expect(refusedCount.body.error).toMatchObject({ code: "values_scan_too_large" });
}, 120_000);
