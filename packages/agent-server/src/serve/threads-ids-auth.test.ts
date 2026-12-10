// listThreads `ids` and `select` under an authorization filter, through the real front, proxy, Studio and SQLite store:
// ids narrow the caller's scoped list and never widen it.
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
const TOKEN = "synthetic-thread-ids-deployment-token-00000000000000000";
const at = "2026-01-01T00:00:00.000Z";

// Header identities are deterministic test credentials: creates are stamped with the caller, lists scoped to them.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
      if (request.operationId === 'listThreads') return { allow: true, filter: { owner: user } };
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-ids-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  // A caller-set, unstamped owner value: naming it in ids must not place it in alice's list.
  seed.threads.create({ id: "planted", entryId: null, name: "planted", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, user: string, body?: unknown) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const list = async (user: string, query: string) => {
    const response = await call("GET", `/studio/v1/threads?${query}`, user);
    return { status: response.status, body: await response.json() as { threads: Array<Record<string, unknown>>; total: number; nextOffset: number | null } };
  };
  const create = async (user: string) => {
    const response = await call("POST", "/studio/v1/threads", user, { metadata: {} });
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  };
  return { list, create };
}

it("ids naming another principal's thread return only the caller's own, with total over the scoped subset", async () => {
  const f = await fixture();
  const mine = await f.create("alice");
  const theirs = await f.create("bob");
  const asked = await f.list("alice", `ids=${encodeURIComponent([mine, theirs, "planted"].join(","))}`);
  expect(asked.status).toBe(200);
  expect(asked.body.threads.map(thread => thread.id)).toEqual([mine]);
  expect(asked.body.total).toBe(1);
  expect(asked.body.nextOffset).toBeNull();
  // Only someone else's threads: an empty page indistinguishable from unknown ids.
  const hidden = await f.list("alice", `ids=${encodeURIComponent(theirs)}`);
  expect(hidden).toEqual({ status: 200, body: { threads: [], total: 0, nextOffset: null } });
  expect(await f.list("alice", "ids=no-such-thread")).toEqual(hidden);
  // Bob sees his own thread by id.
  expect((await f.list("bob", `ids=${encodeURIComponent([mine, theirs].join(","))}`)).body.threads.map(thread => thread.id)).toEqual([theirs]);
}, 60_000);

it("select projects the scoped list without exposing other threads", async () => {
  const f = await fixture();
  const mine = await f.create("alice");
  await f.create("bob");
  const projected = await f.list("alice", "select=metadata");
  expect(projected.status).toBe(200);
  expect(projected.body).toEqual({ threads: [{ id: mine, metadata: { owner: "alice", "omega:stamped": ["owner"] } }], total: 1, nextOffset: null });
  expect((await f.list("alice", "select=bogus")).status).toBe(400);
}, 60_000);
