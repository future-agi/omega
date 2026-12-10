// Real front, persisted thread metadata and Studio's annotation queue routes: queues are stamped by the decision that creates them and
// scoped like presets and tracing projects. A caller whose queue decision carries a filter reaches only queues stamped into it; another
// scope's queue and an unstamped one answer exactly as a missing queue does.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { STAMPING_OPERATIONS } from "./auth/actions.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "f".repeat(43), at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// admin is unscoped. alice and bob create queues stamped for themselves and read only what is stamped into their filter. mallory's
// create carries a filter her stamp does not satisfy; trent's carries a filter and no stamp at all.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
    auth: { '*': request => {
      const id = request.principal.id;
      if (id === 'admin') return { allow: true };
      if (request.operationId === 'createAnnotationQueue') {
        if (id === 'mallory') return { allow: true, filter: { owner: 'mallory' }, metadata: { owner: 'someone-else' } };
        if (id === 'trent') return { allow: true, filter: { owner: 'trent' } };
        return { allow: true, filter: { owner: id }, metadata: { owner: id } };
      }
      return { allow: true, filter: { owner: id } };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "annotation-queue-stamp-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  const workflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" as const }], edges: [] };
  for (const [thread, owner, run] of [["thread-a", "alice", "run-a"], ["thread-b", "bob", "run-b"]] as const) {
    seed.threads.create({ id: thread, entryId: "greet", name: thread, metadata: { owner, "omega:stamped": ["owner"] }, createdAt: at, updatedAt: at });
    seed.threads.link({ runId: run, threadId: thread, entryId: "greet", createdAt: at });
    seed.index.start({
      id: run, workflowId: "flow", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: run, createdAt: at, startedAt: at,
      workflow, input: { input: "hi" }, steps: [], checkpoints: []
    }, { pid: process.pid, server: "seed", attempt: `${run}-1` });
  }
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (user: string, method: string, suffix: string, body?: unknown) => fetch(`${server.url}/studio/v1/annotation-queues${suffix}`, {
    method, headers: { "content-type": "application/json", "x-fixture-user": user }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const ok = async (user: string, method: string, suffix: string, body?: unknown, status = 200): Promise<any> => {
    const response = await call(user, method, suffix, body);
    const text = await response.text();
    expect(response.status, `${user} ${method} ${suffix} ${text}`).toBe(status);
    return text === "" ? {} : JSON.parse(text);
  };
  const queue = async (user: string, name = `Review ${user}`) => (await ok(user, "POST", "", { name }, 201)).queue.id as string;
  return { call, ok, queue };
}

// Every route that names a queue, as a caller would send it.
const ROUTES = (queue: string): Array<[string, string, unknown?]> => [
  ["GET", `/${queue}`], ["DELETE", `/${queue}`], ["DELETE", `/${queue}?force=true`],
  ["POST", `/${queue}/items`, { runIds: ["run-a"] }], ["GET", `/${queue}/items`], ["POST", `/${queue}/next`],
  ["POST", `/${queue}/items/item_x/review`, { feedback: [{ key: "thumbs", value: true }] }], ["DELETE", `/${queue}/items/item_x`]
];

describe("annotation queues are stamped and scoped like presets", () => {
  it("creates a queue stamped by the decision, and a scoped list shows only the queues stamped into the caller's filter", async () => {
    const f = await fixture();
    const alice = await f.queue("alice"), bob = await f.queue("bob"), open = await f.queue("admin");
    const listed = (user: string) => f.ok(user, "GET", "").then((page) => (page.items as Array<{ id: string }>).map((entry) => entry.id).sort());
    expect(await listed("alice")).toEqual([alice]);
    expect(await listed("bob")).toEqual([bob]);
    expect(await listed("admin")).toEqual([alice, bob, open].sort());
    expect((await f.ok("alice", "GET", "")).items[0].counts).toBeNull();
  }, 60_000);

  it("answers a get, delete or item route on another scope's queue, or an unstamped one, byte-identically to an unknown queue", async () => {
    const f = await fixture();
    const bob = await f.queue("bob"), unstamped = await f.queue("admin");
    const missing = "queue_missing";
    const norm = (text: string, id: string) => text.replaceAll(id, "<id>");
    for (const target of [bob, unstamped]) {
      const routes = ROUTES(target), baseline = ROUTES(missing);
      for (const [index, [method, suffix, body]] of routes.entries()) {
        const denied = await f.call("alice", method, suffix, body);
        const unknown = await f.call("alice", baseline[index]![0], baseline[index]![1], baseline[index]![2]);
        const [deniedText, unknownText] = [await denied.text(), await unknown.text()];
        expect(denied.status, `${method} ${suffix}`).toBe(404);
        expect(unknown.status, `${method} ${suffix}`).toBe(404);
        expect(norm(deniedText, target), `${method} ${suffix}`).toBe(norm(unknownText, missing));
        expect(JSON.parse(deniedText)).toMatchObject({ error: { code: "queue_not_found" } });
      }
    }
    // Nothing was touched: the owner still reads their queue and it is not emptied by the refusals.
    expect((await f.ok("bob", "GET", `/${bob}`)).queue.id).toBe(bob);
    expect((await f.ok("admin", "GET", `/${unstamped}`)).queue.id).toBe(unstamped);
  }, 60_000);

  it("adds to a covered queue only the runs in the caller's scope, reporting the others as not found", async () => {
    const f = await fixture();
    const queue = await f.queue("alice");
    expect(await f.ok("alice", "POST", `/${queue}/items`, { runIds: ["run-a", "run-b"] }))
      .toEqual({ protocol: "studio-annotation-queue/1", added: 1, skipped: [{ runId: "run-b", reason: "not_found" }] });
    const listed = JSON.stringify(await f.ok("alice", "GET", `/${queue}/items`));
    expect(listed).toContain("run-a");
    expect(listed).not.toContain("run-b");
  }, 60_000);

  it("keeps a queue_not_empty answer fixed: it counts covered and out-of-scope pending items alike and reveals neither a count nor a scope", async () => {
    const f = await fixture();
    const own = await f.queue("alice", "Own"), mixed = await f.queue("alice", "Mixed");
    await f.ok("alice", "POST", `/${own}/items`, { runIds: ["run-a"] });
    await f.ok("admin", "POST", `/${mixed}/items`, { runIds: ["run-b"] });
    const answers: string[] = [];
    for (const queue of [own, mixed]) {
      const response = await f.call("alice", "DELETE", `/${queue}`);
      const text = await response.text();
      expect(response.status).toBe(409);
      expect(JSON.parse(text)).toMatchObject({ error: { code: "queue_not_empty" } });
      expect(text).not.toMatch(/run-|owner|\b[0-9]+ (pending|item)/);
      answers.push(text.replaceAll(queue, "<id>"));
    }
    expect(answers[0]).toBe(answers[1]);
    expect((await f.ok("admin", "GET", `/${mixed}`)).queue.counts).toEqual({ pending: 1, done: 0 });
  }, 60_000);

  it("force-deletes a queue only when every item in it, pending or done, is in the caller's scope, and otherwise removes nothing", async () => {
    const f = await fixture();
    const mixedPending = await f.queue("alice", "Mixed pending"), mixedDone = await f.queue("alice", "Mixed done"), own = await f.queue("alice", "Own");
    await f.ok("alice", "POST", `/${own}/items`, { runIds: ["run-a"] });
    await f.ok("admin", "POST", `/${mixedPending}/items`, { runIds: ["run-a", "run-b"] });
    await f.ok("admin", "POST", `/${mixedDone}/items`, { runIds: ["run-b"] });
    const [doneItem] = (await f.ok("admin", "GET", `/${mixedDone}/items`)).items as Array<{ id: string }>;
    await f.ok("admin", "POST", `/${mixedDone}/items/${doneItem!.id}/review`, { feedback: [{ key: "thumbs", value: true }] });
    const refusals: string[] = [];
    for (const queue of [mixedPending, mixedDone]) {
      const response = await f.call("alice", "DELETE", `/${queue}?force=true`);
      const text = await response.text();
      expect(response.status, text).toBe(409);
      expect(JSON.parse(text)).toMatchObject({ error: { code: "queue_not_empty" } });
      refusals.push(text.replaceAll(queue, "<id>"));
      // Removes nothing: the queue and every item in it stay.
      expect((await f.ok("admin", "GET", `/${queue}`)).queue.id).toBe(queue);
    }
    expect(refusals[0]).toBe(refusals[1]);
    expect((await f.ok("admin", "GET", `/${mixedPending}`)).queue.counts).toEqual({ pending: 2, done: 0 });
    expect((await f.ok("admin", "GET", `/${mixedDone}`)).queue.counts).toEqual({ pending: 0, done: 1 });
    expect(await f.ok("alice", "DELETE", `/${own}?force=true`)).toMatchObject({ id: own, deleted: true });
    expect((await f.call("admin", "GET", `/${own}`)).status).toBe(404);
  }, 60_000);

  it("refuses a filtered create whose stamp does not satisfy its filter with 403 before anything is created", async () => {
    const f = await fixture();
    for (const user of ["mallory", "trent"]) {
      const response = await f.call(user, "POST", "", { name: `Review ${user}` });
      expect(response.status, user).toBe(403);
      await response.text();
    }
    expect((await f.ok("admin", "GET", "")).items).toEqual([]);
  }, 60_000);

  it("leaves an unscoped caller unchanged: it sees every queue with counts, and deletes with force", async () => {
    const f = await fixture();
    const alice = await f.queue("alice"), admin = await f.queue("admin");
    await f.ok("alice", "POST", `/${alice}/items`, { runIds: ["run-a"] });
    expect((await f.ok("admin", "GET", `/${alice}`)).queue.counts).toEqual({ pending: 1, done: 0 });
    expect((await f.ok("admin", "GET", "")).items).toHaveLength(2);
    expect(await f.ok("admin", "DELETE", `/${alice}?force=true`)).toMatchObject({ id: alice, deleted: true });
    expect(await f.ok("admin", "DELETE", `/${admin}`)).toMatchObject({ id: admin, deleted: true });
  }, 60_000);

  it("lists createAnnotationQueue among the stamping operations", () => {
    expect(STAMPING_OPERATIONS).toContain("createAnnotationQueue");
  });
});
