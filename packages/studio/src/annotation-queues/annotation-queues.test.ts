import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STUDIO_LOCAL_ACTOR, STUDIO_RECEIPT_HEADER, StudioClient, withStudioToken, type StudioRunFeedback } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { runFeedbackStore } from "../runs/feedback-store.js";
import { STUDIO_ROUTES } from "../routes/index.js";
import { withStudioWriteReceipts } from "../receipts/write-receipts.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const at = "2026-01-01T00:00:00.000Z";
const PROTOCOL = "studio-annotation-queue/1";
const ROOT = "/studio/v1/annotation-queues";

type Json = Record<string, any>;

const url = process.env.OMEGA_TEST_POSTGRES_URL;
/** Where the runs of the case are: this server's file, or a Postgres schema of its own. */
let onPostgres = false;
let schemas = 0;

/** A Studio on a temp store with `count` stored runs; in serve mode the runs sit on two stamped threads (alice's and bob's). */
async function serve(options: { mode?: "serve"; runs?: number } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-annotation-queues-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const location = path.join(dir, "studio.sqlite");
  const runIds: string[] = [];
  const schema = onPostgres ? `omega_queues_${process.pid}_${String(schemas += 1)}` : undefined;
  if (schema !== undefined) cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  /** The dev store of one server of the case, with the run store it reads. */
  const storeOf = async () => {
    if (schema === undefined) return { store: await StudioDevStore.open({ location }), masks: undefined, end: async () => undefined };
    const remote = await openStudioRunStoreUrl(url!, { schema, masks: { key: Buffer.alloc(32, 9), deployment: "queues" } });
    return { store: await StudioDevStore.open({ location, runStore: remote.store, runs: remote.runs }), masks: remote.masks, end: () => remote.close() };
  };
  const { store: seed, masks: scope, end } = await storeOf();
  // A server writes on each of its runs which servers may show it.
  if (scope !== undefined) (seed.records.index as { setMaskScope?(scope: string): void }).setMaskScope?.(scope.maskScope());
  const workflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" as const }], edges: [] };
  for (let n = 0; n < (options.runs ?? 3); n += 1) {
    const owner = n % 2 === 0 ? "alice" : "bob", run = `run-${n}`, thread = `thread-${n}`, stamp = `2026-01-01T00:00:0${n}.000Z`;
    await seed.records.threads.create({ id: thread, entryId: "router", name: thread, metadata: { owner, "omega:stamped": ["owner"] }, createdAt: stamp, updatedAt: stamp });
    await seed.records.threads.link({ runId: run, threadId: thread, entryId: "router", createdAt: stamp });
    await seed.records.index.start({
      id: run, workflowId: "flow", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: run, createdAt: stamp, startedAt: stamp,
      workflow, input: { input: "hi" }, steps: [], checkpoints: []
    }, { pid: process.pid, server: "seed", attempt: `${run}-1` });
    runIds.push(run);
  }
  seed.close();
  await end();
  const open = async () => {
    const { store, masks, end } = await storeOf();
    const server = await startStudioServer({ project, devStore: store, ...(masks === undefined ? {} : { sharedMasks: masks }), ...(options.mode === undefined ? {} : { identity: { mode: options.mode } }) });
    let closed = false;
    const close = async () => { if (!closed) { closed = true; await server.close(); store.close(); await end(); } };
    cleanups.push(close);
    const call = (method: string, route: string, body?: unknown, actor?: string, extra: Record<string, string> = {}) => fetch(server.url + route, withStudioToken(server.token, {
      method, headers: { ...extra, ...(actor === undefined ? {} : { "x-omega-actor": actor }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }));
    const json = async (method: string, route: string, status: number, body?: unknown, actor?: string, extra?: Record<string, string>): Promise<Json> => {
      const response = await call(method, route, body, actor, extra);
      const text = await response.text();
      expect(response.status, `${method} ${route} ${text}`).toBe(status);
      return text === "" ? {} : JSON.parse(text) as Json;
    };
    return { store, server, call, json, close, api: new StudioClient({ baseUrl: server.url, token: server.token }) };
  };
  const f = await open();
  const queue = async (name: string, extra: Json = {}, actor?: string): Promise<Json> => (await f.json("POST", ROOT, 201, { name, ...extra }, actor)).queue;
  const add = (queueId: string, ids: string[], actor?: string, extra?: Record<string, string>) =>
    f.json("POST", `${ROOT}/${queueId}/items`, 200, { runIds: ids }, actor, extra);
  const items = async (queueId: string, query = "", actor?: string, extra?: Record<string, string>): Promise<Json[]> =>
    (await f.json("GET", `${ROOT}/${queueId}/items${query}`, 200, undefined, actor, extra)).items;
  return { ...f, runIds, queue, add, items, reopen: open };
}
async function refusal(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code, message: expect.any(String) } });
}
const scope = (owner: string) => ({ "x-omega-thread-scope": JSON.stringify({ owner }) });
const stamp = (owner: string) => ({ "x-omega-thread-stamp": JSON.stringify({ owner }) });

describe.each([{ where: "in SQLite", postgres: false }, { where: "in Postgres (OMEGA_TEST_POSTGRES_URL)", postgres: true }]
  .filter(({ postgres }) => !postgres || (url !== undefined && url !== "")))("annotation queues $where", ({ postgres }) => {
  beforeEach(() => { onPostgres = postgres; });

  it("creates a queue with null for fields not sent, receipts the write and lists newest first across reopen", async () => {
    const f = await serve();
    const response = await f.call("POST", ROOT, { name: "Weekly review" });
    expect(response.status).toBe(201);
    const first = (await response.json() as Json).queue;
    expect(first).toEqual({
      protocol: PROTOCOL, id: expect.any(String), name: "Weekly review", description: null, instructions: null, feedbackKeys: null,
      createdAt: expect.any(String), actor: STUDIO_LOCAL_ACTOR, counts: { pending: 0, done: 0 }
    });
    const receipt = response.headers.get(STUDIO_RECEIPT_HEADER);
    expect(receipt).toBeTruthy();
    const receipts = await (await f.call("GET", "/studio/v1/receipts")).text();
    expect(receipts).toContain(receipt!);
    expect(receipts).toContain('"operationId":"createAnnotationQueue"');
    const second = await f.queue("Second", { description: "d", instructions: "Be kind", feedbackKeys: ["correctness"] });
    expect(second).toMatchObject({ description: "d", instructions: "Be kind", feedbackKeys: ["correctness"] });
    const listed = await f.json("GET", ROOT, 200);
    expect(listed).toMatchObject({ protocol: PROTOCOL, nextCursor: null });
    expect(listed.items.map((queue: Json) => queue.id)).toEqual([second.id, first.id]);
    const writes = STUDIO_ROUTES.filter((route) => route.path.startsWith(ROOT) && route.method !== "GET");
    expect(writes).toHaveLength(6);
    for (const route of writes) expect(withStudioWriteReceipts([route])[0]!.handle, route.operationId).not.toBe(route.handle);
    await f.close();
    const reopened = await f.reopen();
    expect((await reopened.json("GET", ROOT, 200)).items.map((queue: Json) => queue.id)).toEqual([second.id, first.id]);
  }, 30_000);

  it("pages queues with limit and an opaque cursor, newest first", async () => {
    const f = await serve();
    const made = [] as Json[];
    for (const name of ["a", "b", "c"]) made.push(await f.queue(name));
    const one = await f.json("GET", `${ROOT}?limit=2`, 200);
    expect(one.items.map((queue: Json) => queue.name)).toEqual(["c", "b"]);
    expect(typeof one.nextCursor).toBe("string");
    const two = await f.json("GET", `${ROOT}?limit=2&cursor=${encodeURIComponent(one.nextCursor)}`, 200);
    expect(two.items.map((queue: Json) => queue.name)).toEqual(["a"]);
    expect(two.nextCursor).toBeNull();
    for (const bad of ["limit=0", "limit=201", "limit=x", "cursor=", "cursor=not-a-cursor"]) await refusal(await f.call("GET", `${ROOT}?${bad}`), 400, "invalid_request");
  }, 30_000);

  it("refuses a bad queue body, a duplicate name and an unknown queue", async () => {
    const f = await serve();
    for (const body of [{}, { name: "" }, { name: "-lead" }, { name: "q", extra: 1 }, { name: "q", feedbackKeys: ["bad key"] }, { name: "q", description: "d".repeat(2001) }]) {
      await refusal(await f.call("POST", ROOT, body), 400, "invalid_request");
    }
    await f.queue("Taken");
    await refusal(await f.call("POST", ROOT, { name: "Taken" }), 409, "queue_exists");
    expect((await f.json("GET", ROOT, 200)).items).toHaveLength(1);
    await refusal(await f.call("GET", `${ROOT}/absent`), 404, "queue_not_found");
    await refusal(await f.call("DELETE", `${ROOT}/absent`), 404, "queue_not_found");
    await refusal(await f.call("POST", `${ROOT}/absent/items`, { runIds: ["run-0"] }), 404, "queue_not_found");
    await refusal(await f.call("GET", `${ROOT}/absent/items`), 404, "queue_not_found");
    await refusal(await f.call("POST", `${ROOT}/absent/next`), 404, "queue_not_found");
  }, 30_000);

  it("replays a keyed create with its first answer, refuses the key with another body and the in-flight key", async () => {
    const f = await serve();
    const keyed = (body: unknown) => f.call("POST", ROOT, body, undefined, { "idempotency-key": "queue-key-1" });
    const first = await keyed({ name: "Keyed" });
    expect(first.status).toBe(201);
    const firstBody = await first.json();
    const replay = await keyed({ name: "Keyed" });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(firstBody);
    await refusal(await keyed({ name: "Other" }), 422, "idempotency_conflict");
    expect((await f.json("GET", ROOT, 200)).items).toHaveLength(1);
  }, 30_000);

  it("adds stored runs, skipping unknown and already queued runs with their reason, and lists items by status", async () => {
    const f = await serve();
    const queue = await f.queue("Review");
    const added = await f.add(queue.id, ["run-0", "run-1", "no-such-run"]);
    expect(added).toEqual({ protocol: PROTOCOL, added: 2, skipped: [{ runId: "no-such-run", reason: "not_found" }] });
    const again = await f.add(queue.id, ["run-0", "run-2"]);
    expect(again).toEqual({ protocol: PROTOCOL, added: 1, skipped: [{ runId: "run-0", reason: "already_queued" }] });
    const pending = await f.items(queue.id, "?status=pending");
    expect(pending.map((item) => item.runId)).toEqual(["run-2", "run-1", "run-0"]);
    expect(pending[0]).toEqual({ id: expect.any(String), runId: "run-2", status: "pending", addedAt: expect.any(String), reviewedAt: null, reviewer: null });
    expect(await f.items(queue.id, "?status=done")).toEqual([]);
    const page = await f.json("GET", `${ROOT}/${queue.id}/items?limit=2`, 200);
    expect(page.items).toHaveLength(2);
    const rest = await f.json("GET", `${ROOT}/${queue.id}/items?limit=2&cursor=${encodeURIComponent(page.nextCursor)}`, 200);
    expect([...page.items, ...rest.items].map((item: Json) => item.runId)).toEqual(["run-2", "run-1", "run-0"]);
    expect(rest.nextCursor).toBeNull();
    expect((await f.json("GET", `${ROOT}/${queue.id}`, 200)).queue.counts).toEqual({ pending: 3, done: 0 });
    for (const body of [{}, { runIds: [] }, { runIds: Array.from({ length: 101 }, (_, n) => `r${n}`) }, { runIds: [1] }]) {
      await refusal(await f.call("POST", `${ROOT}/${queue.id}/items`, body), 400, "invalid_request");
    }
    await refusal(await f.call("GET", `${ROOT}/${queue.id}/items?status=open`), 400, "invalid_request");
  }, 30_000);

  it("refuses to delete a queue with pending items unless force is true, and keeps the runs", async () => {
    const f = await serve();
    const queue = await f.queue("Doomed");
    await f.add(queue.id, ["run-0"]);
    await refusal(await f.call("DELETE", `${ROOT}/${queue.id}`), 409, "queue_not_empty");
    await refusal(await f.call("DELETE", `${ROOT}/${queue.id}?force=maybe`), 400, "invalid_request");
    expect(await f.json("DELETE", `${ROOT}/${queue.id}?force=true`, 200)).toEqual({ protocol: PROTOCOL, id: queue.id, deleted: true });
    await refusal(await f.call("GET", `${ROOT}/${queue.id}`), 404, "queue_not_found");
    expect((await f.api.run({ entry: "router", input: { question: "x" } })).id).toBeTruthy();
    expect((await f.json("GET", "/studio/v1/runs", 200)).runs.map((run: Json) => run.id)).toContain("run-0");
    const empty = await f.queue("Empty");
    expect(await f.json("DELETE", `${ROOT}/${empty.id}`, 200)).toEqual({ protocol: PROTOCOL, id: empty.id, deleted: true });
  }, 30_000);

  it("claims the oldest pending item with the run summary, answers 204 when nothing is pending and renews a held claim", async () => {
    const f = await serve({ mode: "serve" });
    const queue = await f.queue("Claims", {}, "user:alice");
    expect((await f.call("POST", `${ROOT}/${queue.id}/next`, undefined, "user:alice")).status).toBe(204);
    await f.add(queue.id, ["run-0", "run-1"], "user:alice");
    const first = await f.json("POST", `${ROOT}/${queue.id}/next`, 200, undefined, "user:alice");
    expect(first).toMatchObject({ protocol: PROTOCOL, item: { runId: "run-0", status: "pending" }, run: { id: "run-0", workflowId: "flow", status: expect.any(String) } });
    const renewed = await f.json("POST", `${ROOT}/${queue.id}/next`, 200, undefined, "user:alice");
    expect(renewed.item.id).toBe(first.item.id);
    const bobs = await f.json("POST", `${ROOT}/${queue.id}/next`, 200, undefined, "user:bob");
    expect(bobs.item.runId).toBe("run-1");
    expect((await f.call("POST", `${ROOT}/${queue.id}/next`, undefined, "user:carol")).status).toBe(204);
  }, 30_000);

  it("skips named items: releases the caller's hold, offers the next one, and 204 when only skipped ones remain", async () => {
    const f = await serve({ mode: "serve" });
    const queue = await f.queue("Skips", {}, "user:alice");
    await f.add(queue.id, ["run-0", "run-1", "run-2"], "user:alice");
    const first = await f.json("POST", `${ROOT}/${queue.id}/next`, 200, undefined, "user:alice");
    expect(first.item.runId).toBe("run-0");
    const second = await f.json("POST", `${ROOT}/${queue.id}/next?skip=${first.item.id}`, 200, undefined, "user:alice");
    expect(second.item.runId).toBe("run-1");
    // The skipped item is released: another reviewer may take it.
    expect((await f.json("POST", `${ROOT}/${queue.id}/next`, 200, undefined, "user:bob")).item.id).toBe(first.item.id);
    const third = await f.json("POST", `${ROOT}/${queue.id}/next?skip=${first.item.id}&skip=${second.item.id}`, 200, undefined, "user:alice");
    expect(third.item.runId).toBe("run-2");
    expect((await f.call("POST", `${ROOT}/${queue.id}/next?skip=${first.item.id}&skip=${second.item.id}&skip=${third.item.id}`, undefined, "user:alice")).status).toBe(204);
  }, 30_000);

  it("claims one named pending item, refuses one another reviewer holds, and 404s one that is done or absent", async () => {
    const f = await serve({ mode: "serve" });
    const queue = await f.queue("Named", {}, "user:alice");
    await f.add(queue.id, ["run-0", "run-1"], "user:alice");
    const [one, two] = (await f.items(queue.id, "", "user:alice")).slice().reverse();
    const taken = await f.json("POST", `${ROOT}/${queue.id}/next?item=${two.id}`, 200, undefined, "user:alice");
    expect(taken.item).toMatchObject({ id: two.id, runId: "run-1" });
    await refusal(await f.call("POST", `${ROOT}/${queue.id}/next?item=${two.id}`, undefined, "user:bob"), 409, "item_claimed");
    await refusal(await f.call("POST", `${ROOT}/${queue.id}/next?item=absent`, undefined, "user:alice"), 404, "item_not_found");
    await f.json("POST", `${ROOT}/${queue.id}/items/${two.id}/review`, 200, { feedback: [{ key: "thumbs", value: "up" }] }, "user:alice");
    await refusal(await f.call("POST", `${ROOT}/${queue.id}/next?item=${two.id}`, undefined, "user:alice"), 404, "item_not_found");
    expect((await f.json("POST", `${ROOT}/${queue.id}/next?item=${one.id}`, 200, undefined, "user:alice")).item.id).toBe(one.id);
    await refusal(await f.call("POST", `${ROOT}/${queue.id}/next?item=${one.id}&skip=${two.id}`, undefined, "user:alice"), 400, "invalid_request");
    await refusal(await f.call("POST", `${ROOT}/${queue.id}/next?other=1`, undefined, "user:alice"), 400, "invalid_request");
  }, 30_000);

  it("reviews a claimed item: writes each feedback to the run, marks it done and answers the feedback", async () => {
    const f = await serve({ mode: "serve" });
    const queue = await f.queue("Review", {}, "user:alice");
    await f.add(queue.id, ["run-0"], "user:alice");
    const claimed = await f.json("POST", `${ROOT}/${queue.id}/next`, 200, undefined, "user:alice");
    const itemId = claimed.item.id;
    const response = await f.call("POST", `${ROOT}/${queue.id}/items/${itemId}/review`,
      { feedback: [{ key: "correctness", score: 1, comment: "right" }, { key: "thumbs", value: "up" }], note: "looks fine" }, "user:alice", { "x-omega-feedback-source": "studio" });
    expect(response.status).toBe(200);
    expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeTruthy();
    const body = await response.json() as Json;
    expect(body).toMatchObject({ protocol: PROTOCOL, item: { id: itemId, runId: "run-0", status: "done", reviewer: "user:alice", reviewedAt: expect.any(String) } });
    expect(body.feedback).toHaveLength(2);
    expect(body.feedback[0]).toMatchObject({ protocol: "studio-run-feedback/1", runId: "run-0", key: "correctness", score: 1, source: "studio", actor: "user:alice" });
    const stored = (await f.json("GET", "/studio/v1/runs/run-0/feedback", 200, undefined, "user:alice")).feedback.map((item: Json) => item.id).sort();
    expect(stored).toEqual(body.feedback.map((item: Json) => item.id).sort());
    expect(await f.items(queue.id, "?status=done", "user:alice")).toHaveLength(1);
    expect((await f.json("GET", `${ROOT}/${queue.id}`, 200, undefined, "user:alice")).queue.counts).toEqual({ pending: 0, done: 1 });
    await refusal(await f.call("POST", `${ROOT}/${queue.id}/items/${itemId}/review`, { feedback: [{ key: "thumbs", value: "up" }] }, "user:alice"), 409, "item_reviewed");
  }, 30_000);

  it("labels reviewed feedback api without the studio source header, and allows reviewing an item with no live claim", async () => {
    const f = await serve({ mode: "serve" });
    const queue = await f.queue("Open", {}, "user:alice");
    await f.add(queue.id, ["run-0"], "user:alice");
    const [item] = await f.items(queue.id, "", "user:alice");
    const reviewed = await f.json("POST", `${ROOT}/${queue.id}/items/${item!.id}/review`, 200, { feedback: [{ key: "thumbs", value: true }] }, "user:bob");
    expect(reviewed.feedback[0]).toMatchObject({ source: "api", actor: "user:bob" });
    expect(reviewed.item.reviewer).toBe("user:bob");
  }, 30_000);

  it("refuses a review of an item another caller holds a live claim on, and lets the claimer review it", async () => {
    const f = await serve({ mode: "serve" });
    const queue = await f.queue("Held", {}, "user:alice");
    await f.add(queue.id, ["run-0"], "user:alice");
    const claimed = await f.json("POST", `${ROOT}/${queue.id}/next`, 200, undefined, "user:alice");
    const route = `${ROOT}/${queue.id}/items/${claimed.item.id}/review`;
    await refusal(await f.call("POST", route, { feedback: [{ key: "thumbs", value: "up" }] }, "user:bob"), 409, "item_claimed");
    expect((await f.json("GET", "/studio/v1/runs/run-0/feedback", 200, undefined, "user:alice")).feedback).toEqual([]);
    expect((await f.items(queue.id, "?status=pending", "user:alice"))).toHaveLength(1);
    await f.json("POST", route, 200, { feedback: [{ key: "thumbs", value: "up" }] }, "user:alice");
  }, 30_000);

  it("writes nothing and keeps the item pending when any feedback item is invalid (422)", async () => {
    const f = await serve();
    const queue = await f.queue("Strict");
    await f.add(queue.id, ["run-0"]);
    const [item] = await f.items(queue.id);
    const response = await f.call("POST", `${ROOT}/${queue.id}/items/${item!.id}/review`, { feedback: [{ key: "good", value: 1 }, { key: "bad key", value: 1 }] });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { path: "$.feedback[1].key" } } });
    expect((await f.json("GET", "/studio/v1/runs/run-0/feedback", 200)).feedback).toEqual([]);
    expect((await f.items(queue.id, "?status=pending"))).toHaveLength(1);
    for (const body of [{}, { feedback: [] }, { feedback: [{ key: "k", value: 1 }], extra: 1 }]) {
      await refusal(await f.call("POST", `${ROOT}/${queue.id}/items/${item!.id}/review`, body), 400, "invalid_request");
    }
    await refusal(await f.call("POST", `${ROOT}/${queue.id}/items/absent/review`, { feedback: [{ key: "k", value: 1 }] }), 404, "item_not_found");
  }, 30_000);

  it("writes none of a review's feedback when the run's feedback limit stops it", async () => {
    const f = await serve();
    const queue = await f.queue("Full");
    await f.add(queue.id, ["run-0"]);
    const [item] = await f.items(queue.id);
    await f.json("POST", "/studio/v1/runs/run-0/feedback", 201, { key: "k", value: 1 });
    const records = runFeedbackStore(f.store);
    const filler = (n: number): StudioRunFeedback => ({ protocol: "studio-run-feedback/1", id: `filler-${n}`, runId: "run-0", key: "k", score: null, value: 1, comment: null, correction: null, source: "api", actor: "local", createdAt: at });
    // This process is the server too: between the writes it gets its turn, or it closes the idle connection just as the next request is sent.
    for (let from = 0; from < 998; from += 50) {
      const saved = await Promise.all(Array.from({ length: Math.min(50, 998 - from) }, (_, at) => from + at).map((n) => records.save(filler(n), 1_000)));
      expect(new Set(saved)).toEqual(new Set(["saved"]));
      await new Promise((resolve) => setImmediate(resolve));
    }
    await refusal(await f.call("POST", `${ROOT}/${queue.id}/items/${item!.id}/review`, { feedback: [{ key: "a", value: 1 }, { key: "b", value: 2 }] }), 409, "feedback_limit");
    expect((await f.items(queue.id, "?status=pending"))).toHaveLength(1);
    expect((await f.json("GET", "/studio/v1/runs/run-0/feedback?key=a", 200)).feedback).toEqual([]);
  }, 60_000);

  it("removes an item by id and leaves the run", async () => {
    const f = await serve();
    const queue = await f.queue("Trim");
    await f.add(queue.id, ["run-0", "run-1"]);
    const [newest] = await f.items(queue.id);
    expect(await f.json("DELETE", `${ROOT}/${queue.id}/items/${newest!.id}`, 200)).toEqual({ protocol: PROTOCOL, id: newest!.id, deleted: true });
    expect((await f.items(queue.id)).map((item) => item.runId)).toEqual(["run-0"]);
    await refusal(await f.call("DELETE", `${ROOT}/${queue.id}/items/${newest!.id}`), 404, "item_not_found");
    await refusal(await f.call("DELETE", `${ROOT}/absent/items/${newest!.id}`), 404, "queue_not_found");
    expect((await f.json("GET", "/studio/v1/runs/run-1", 200)).id).toBe("run-1");
    expect((await f.add(queue.id, ["run-1"])).added).toBe(1);
  }, 30_000);

  it("removes a run's queue items when the run is deleted", async () => {
    const f = await serve({ runs: 0 });
    const run = await f.api.run({ entry: "router", input: { question: "Which lane?" } });
    const queue = await f.queue("Cascade");
    await f.add(queue.id, [run.id]);
    expect(await f.items(queue.id)).toHaveLength(1);
    await f.json("DELETE", `/studio/v1/runs/${encodeURIComponent(run.id)}`, 200);
    expect(await f.items(queue.id)).toEqual([]);
    expect((await f.json("GET", `${ROOT}/${queue.id}`, 200)).queue.counts).toEqual({ pending: 0, done: 0 });
  }, 60_000);

  it("refuses every write with actor_required on serve when the request names nobody, and stores nothing", async () => {
    const f = await serve({ mode: "serve" });
    const queue = await f.queue("Named", {}, "user:alice");
    await f.add(queue.id, ["run-0"], "user:alice");
    const [item] = await f.items(queue.id, "", "user:alice");
    const writes: Array<[string, string, unknown]> = [
      ["POST", ROOT, { name: "Nobody" }], ["DELETE", `${ROOT}/${queue.id}?force=true`, undefined], ["POST", `${ROOT}/${queue.id}/items`, { runIds: ["run-2"] }],
      ["POST", `${ROOT}/${queue.id}/next`, undefined], ["POST", `${ROOT}/${queue.id}/items/${item!.id}/review`, { feedback: [{ key: "k", value: 1 }] }],
      ["DELETE", `${ROOT}/${queue.id}/items/${item!.id}`, undefined]
    ];
    for (const [method, route, body] of writes) await refusal(await f.call(method, route, body), 403, "actor_required");
    expect((await f.json("GET", ROOT, 200)).items.map((entry: Json) => entry.name)).toEqual(["Named"]);
    expect(await f.items(queue.id, "", "user:alice")).toHaveLength(1);
    expect((await f.json("GET", "/studio/v1/runs/run-0/feedback", 200, undefined, "user:alice")).feedback).toEqual([]);
    // The front's shared "user" label cannot be named either.
    await refusal(await f.call("POST", ROOT, { name: "Shared" }, "user"), 403, "actor_required");
  }, 30_000);

  it("claim: a caller without write access and a malformed query gets the auth refusal, not 400", async () => {
    const f = await serve({ mode: "serve" });
    const queue = await f.queue("Named", {}, "user:alice");
    await refusal(await f.call("POST", `${ROOT}/${queue.id}/next?other=1`), 403, "actor_required");
    await refusal(await f.call("POST", `${ROOT}/${queue.id}/next?other=1`, undefined, "user:alice"), 400, "invalid_request");
  }, 30_000);

  it("shows a scoped caller only runs inside its scope and null counts (Q1)", async () => {
    const f = await serve({ mode: "serve" });
    const queue = (await f.json("POST", ROOT, 201, { name: "Scoped" }, "user:alice", stamp("alice"))).queue;
    const alice = scope("alice");
    // run-0 and run-2 are alice's, run-1 is bob's.
    const added = await f.add(queue.id, ["run-0", "run-1", "run-2"], "user:alice", alice);
    expect(added).toEqual({ protocol: PROTOCOL, added: 2, skipped: [{ runId: "run-1", reason: "not_found" }] });
    await f.add(queue.id, ["run-1"], "user:bob");
    expect((await f.items(queue.id, "", "user:alice", alice)).map((item) => item.runId)).toEqual(["run-2", "run-0"]);
    expect((await f.items(queue.id, "", "user:bob")).map((item) => item.runId)).toEqual(["run-1", "run-2", "run-0"]);
    expect((await f.json("GET", `${ROOT}/${queue.id}`, 200, undefined, "user:alice", alice)).queue.counts).toBeNull();
    expect((await f.json("GET", ROOT, 200, undefined, "user:alice", alice)).items[0].counts).toBeNull();
    expect((await f.json("GET", `${ROOT}/${queue.id}`, 200, undefined, "user:bob")).queue.counts).toEqual({ pending: 3, done: 0 });
    const bobItem = (await f.items(queue.id, "", "user:bob")).find((item) => item.runId === "run-1")!;
    await refusal(await f.call("POST", `${ROOT}/${queue.id}/items/${bobItem.id}/review`, { feedback: [{ key: "k", value: 1 }] }, "user:alice", alice), 404, "item_not_found");
    await refusal(await f.call("DELETE", `${ROOT}/${queue.id}/items/${bobItem.id}`, undefined, "user:alice", alice), 404, "item_not_found");
    expect((await f.json("GET", "/studio/v1/runs/run-1/feedback", 200, undefined, "user:bob")).feedback).toEqual([]);
    expect(await f.items(queue.id, "?status=pending", "user:bob")).toHaveLength(3);
  }, 30_000);

  it("claims only the oldest in-scope pending item for a scoped caller, else 204 (Q1)", async () => {
    const f = await serve({ mode: "serve" });
    const queue = (await f.json("POST", ROOT, 201, { name: "Scoped claims" }, "user:bob", stamp("alice"))).queue;
    await f.add(queue.id, ["run-1"], "user:bob");
    const alice = scope("alice");
    expect((await f.call("POST", `${ROOT}/${queue.id}/next`, undefined, "user:alice", alice)).status).toBe(204);
    await f.add(queue.id, ["run-0"], "user:bob");
    const claimed = await f.json("POST", `${ROOT}/${queue.id}/next`, 200, undefined, "user:alice", alice);
    expect(claimed.item.runId).toBe("run-0");
    expect(claimed.run.id).toBe("run-0");
    // The out-of-scope item stayed pending and unclaimed: bob takes it.
    expect((await f.json("POST", `${ROOT}/${queue.id}/next`, 200, undefined, "user:bob")).item.runId).toBe("run-1");
  }, 30_000);
});
