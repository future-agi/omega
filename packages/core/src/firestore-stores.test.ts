import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { FirestoreData, FirestoreDocumentClient, FirestoreQuery, FirestoreStoreError, FirestoreTransactionClient } from "./firestore-stores.js";
import { workflowRunRecord, type WorkflowRunCreate } from "./workflow-runs.js";
import type { Message } from "./types.js";

// The module is loaded inside each test, so a missing module fails each named test on its own.
const load = () => import("./firestore-stores.js");

const earlier = "2026-01-01T00:00:00.000Z", later = "2026-01-02T00:00:00.000Z";
const digest = (id: string) => createHash("sha256").update(id).digest("hex");
const user = (content: string): Message => ({ role: "user", content });
const assistant = (content: string): Message => ({ role: "assistant", content });
const headPath = (id: string, prefix = "omega") => `${prefix}_threads/${digest(id)}`;
const runPath = (id: string, prefix = "omega") => `${prefix}_workflow_runs/${digest(id)}`;

function fixture(id = "run-a", status: WorkflowRunCreate["run"]["status"] = "waiting", createdAt = earlier): WorkflowRunCreate {
  return {
    workflow: {
      id: "firestore-workflow", name: "Firestore Workflow", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output", config: { inputFrom: "input" } }],
      edges: [{ id: "input-final", source: "input", target: "final" }]
    },
    input: { input: "persisted payload", signal: new AbortController().signal },
    run: { id, workflowId: "firestore-workflow", traceId: `trace-${id}`, status, startedAt: createdAt,
      endedAt: createdAt, supersteps: 1, output: "complete", steps: [], checkpoints: [] },
    createdAt
  };
}

/** Stand-in Firestore: transactions run one at a time and commit their buffered writes together. */
class FakeFirestore implements FirestoreDocumentClient {
  readonly docs = new Map<string, FirestoreData>();
  readonly paths: string[] = [];
  readonly queries: FirestoreQuery[] = [];
  transactions = 0;
  writeCommits = 0;
  maxDeletesPerCommit = 0;
  beforeTransaction: ((count: number) => void) | undefined;
  failNextWriteCommit = false;
  private chain: Promise<unknown> = Promise.resolve();

  runTransaction<T>(run: (tx: FirestoreTransactionClient) => Promise<T>): Promise<T> {
    const result = this.chain.then(async () => {
      this.transactions += 1;
      this.beforeTransaction?.(this.transactions);
      const writes: Array<{ kind: "set"; path: string; data: FirestoreData } | { kind: "delete"; path: string }> = [];
      const tx: FirestoreTransactionClient = {
        get: async (path) => { this.paths.push(path); const doc = this.docs.get(path); return doc === undefined ? undefined : structuredClone(doc); },
        set: (path, data) => { this.paths.push(path); writes.push({ kind: "set", path, data: structuredClone(data) }); },
        delete: (path) => { this.paths.push(path); writes.push({ kind: "delete", path }); }
      };
      const out = await run(tx);
      if (writes.length > 0 && this.failNextWriteCommit) { this.failNextWriteCommit = false; throw new Error("commit failed: driver detail"); }
      for (const write of writes) { if (write.kind === "set") this.docs.set(write.path, write.data); else this.docs.delete(write.path); }
      if (writes.length > 0) this.writeCommits += 1;
      this.maxDeletesPerCommit = Math.max(this.maxDeletesPerCommit, writes.filter((write) => write.kind === "delete").length);
      return out;
    });
    this.chain = result.catch(() => undefined);
    return result;
  }

  async query(query: FirestoreQuery): Promise<FirestoreData[]> {
    this.queries.push(query);
    this.paths.push(query.collection);
    let rows = [...this.docs].filter(([path]) => path.startsWith(`${query.collection}/`) && !path.slice(query.collection.length + 1).includes("/")).map(([, data]) => structuredClone(data));
    if (query.where !== undefined) rows = rows.filter((row) => row[query.where!.field] === query.where!.value);
    if (query.orderBy !== undefined) {
      const { field, direction } = query.orderBy;
      rows.sort((a, b) => ((a[field] as number | string) < (b[field] as number | string) ? -1 : (a[field] as number | string) > (b[field] as number | string) ? 1 : 0) * (direction === "asc" ? 1 : -1));
    }
    return rows.slice(0, query.limit);
  }
}

async function threads(client: FakeFirestore, options: Record<string, unknown> = {}) {
  const { FirestoreThreadStore } = await load();
  return new FirestoreThreadStore({ client, ...options });
}
async function runs(client: FakeFirestore, options: Record<string, unknown> = {}) {
  const { FirestoreWorkflowRunStore } = await load();
  return new FirestoreWorkflowRunStore({ client, ...options });
}
async function failure(promise: Promise<unknown>): Promise<FirestoreStoreError> {
  const { FirestoreStoreError: Own } = await load();
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(Own);
  return error as FirestoreStoreError;
}

describe("Firestore thread store", () => {
  it("thread store appends and loads messages in order", async () => {
    const client = new FakeFirestore();
    const store = await threads(client);
    await store.append("s1", [user("one"), assistant("two")]);
    await store.append("s1", [user("three")]);
    await store.append("s2", [user("other")]);
    await store.append("s1", []);
    expect(await store.load("s1")).toEqual([user("one"), assistant("two"), user("three")]);
    expect(await store.load("s2")).toEqual([user("other")]);
    expect(await store.load("never-written")).toEqual([]);
    expect(client.docs.get(headPath("s1"))).toEqual({ seq: 3 });
    expect([...client.docs.keys()].filter((path) => path.startsWith(`${headPath("s1")}/messages/`)).sort())
      .toEqual([1, 2, 3].map((n) => `${headPath("s1")}/messages/${String(n).padStart(12, "0")}`));
  });

  it("maxMessages limits load to the newest messages and drops leading assistant turns", async () => {
    const client = new FakeFirestore();
    const all = [user("u1"), assistant("a1"), user("u2"), assistant("a2"), user("u3")];
    await (await threads(client)).append("s", all);
    expect(await (await threads(client, { maxMessages: 3 })).load("s")).toEqual([user("u2"), assistant("a2"), user("u3")]);
    expect(await (await threads(client, { maxMessages: 2 })).load("s")).toEqual([user("u3")]);
    expect(await (await threads(client, { maxMessages: 4 })).load("s")).toEqual([user("u2"), assistant("a2"), user("u3")]);
    expect(await (await threads(client, { maxMessages: 99 })).load("s")).toEqual(all);
    const before = client.transactions + client.queries.length;
    expect(await (await threads(client, { maxMessages: 0 })).load("s")).toEqual([]);
    expect(client.transactions + client.queries.length).toBe(before);
    const { FirestoreStoreError: Own } = await load();
    for (const bad of [-1, 1.5, "3", Number.NaN]) await expect(threads(client, { maxMessages: bad })).rejects.toBeInstanceOf(Own);
  });

  it("an append writes the head and every message in one transaction or nothing", async () => {
    const client = new FakeFirestore();
    const store = await threads(client);
    await store.append("s", [user("a"), assistant("b"), user("c")]);
    expect(client.writeCommits).toBe(1);
    expect(client.docs.size).toBe(4);
    const other = new FakeFirestore();
    other.failNextWriteCommit = true;
    const error = await failure((await threads(other)).append("s", [user("a"), assistant("b")]));
    expect(error.code).toBe("unavailable");
    expect(error.operation).toBe("append");
    expect(other.docs.size).toBe(0);
    expect(other.writeCommits).toBe(0);
  });

  it("concurrent appends to one thread keep every message once in a single order", async () => {
    const client = new FakeFirestore();
    const store = await threads(client);
    await Promise.all([
      store.append("s", [user("a1"), assistant("a2")]),
      store.append("s", [user("b1"), assistant("b2")]),
      store.append("s", [user("c1"), assistant("c2")])
    ]);
    const loaded = (await store.load("s")).map((message) => message.content as string);
    expect([...loaded].sort()).toEqual(["a1", "a2", "b1", "b2", "c1", "c2"]);
    for (const [first, second] of [["a1", "a2"], ["b1", "b2"], ["c1", "c2"]] as const) expect(loaded.indexOf(second)).toBe(loaded.indexOf(first) + 1);
    expect(client.docs.get(headPath("s"))).toEqual({ seq: 6 });
  });

  it("an append that keeps losing the head check fails with conflict after five attempts", async () => {
    const client = new FakeFirestore();
    client.beforeTransaction = () => {
      const head = client.docs.get(headPath("s"));
      client.docs.set(headPath("s"), { seq: ((head?.seq as number | undefined) ?? 0) + 1 });
    };
    const error = await failure((await threads(client)).append("s", [user("a")]));
    expect(error.code).toBe("conflict");
    expect(error.operation).toBe("append");
    expect(client.writeCommits).toBe(0);
    expect([...client.docs.keys()].filter((path) => path.includes("/messages/"))).toEqual([]);
  });

  it("clear removes a thread's messages and head and later loads are empty", async () => {
    const client = new FakeFirestore();
    const store = await threads(client);
    for (const size of [200, 200, 50]) await store.append("big", Array.from({ length: size }, (_, i) => user(`m${i}`)));
    await store.append("keep", [user("kept")]);
    expect(client.docs.size).toBe(450 + 1 + 2);
    await store.clear("big");
    expect(await store.load("big")).toEqual([]);
    expect([...client.docs.keys()].filter((path) => path.startsWith(headPath("big")))).toEqual([]);
    expect(client.maxDeletesPerCommit).toBeLessThanOrEqual(200);
    expect(await store.load("keep")).toEqual([user("kept")]);
    await store.clear("never-written");
  });

  it("refuses a batch over maxMessagesPerAppend or a document over maxDocumentBytes and never truncates", async () => {
    const client = new FakeFirestore();
    const small = await threads(client, { maxMessagesPerAppend: 2, maxDocumentBytes: 1024 });
    expect((await failure(small.append("s", [user("a"), user("b"), user("c")]))).code).toBe("invalid_input");
    expect((await failure(small.append("s", [user("ok"), user("x".repeat(2000))]))).code).toBe("document_too_large");
    expect((await failure(small.append("s", "not an array" as unknown as Message[]))).code).toBe("invalid_input");
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    expect((await failure(small.append("s", [cyclic as unknown as Message]))).code).toBe("invalid_input");
    expect(client.docs.size).toBe(0);
    const { FirestoreStoreError: Own } = await load();
    for (const bad of [{ maxMessagesPerAppend: 0 }, { maxMessagesPerAppend: 401 }, { maxDocumentBytes: 1023 }, { maxDocumentBytes: 1_000_001 }]) {
      await expect(threads(client, bad)).rejects.toBeInstanceOf(Own);
    }
    const store = await runs(client, { maxDocumentBytes: 1024 });
    expect((await failure(store.save({ ...fixture(), input: { input: "y".repeat(5000) } }))).code).toBe("document_too_large");
    expect(client.docs.size).toBe(0);
  });
});

describe("Firestore workflow run store", () => {
  it("run store saves, gets and lists runs oldest first with a status filter", async () => {
    const client = new FakeFirestore();
    const store = await runs(client);
    const a = await store.save(fixture("run-a", "waiting", later));
    const b = await store.save(fixture("run-b", "failed", earlier));
    const c = await store.save(fixture("run-c", "failed", later));
    expect({ ...a, updatedAt: "" }).toEqual({ ...workflowRunRecord(fixture("run-a", "waiting", later)), updatedAt: "" });
    expect(await store.get("run-a")).toEqual(a);
    expect(await store.get("missing")).toBeUndefined();
    expect((await store.list()).map((run) => run.id)).toEqual(["run-b", "run-a", "run-c"]);
    expect(await store.list("failed")).toEqual([b, c]);
    expect(await store.list("succeeded")).toEqual([]);
    await store.save(fixture("run-a", "succeeded", later));
    expect(client.docs.get(runPath("run-a"))?.rev).toBe(2);
    expect((await store.get("run-a"))?.status).toBe("succeeded");
  });

  it("saveIf passes the current run to build, refuses a mismatched id and lets builder errors through", async () => {
    const client = new FakeFirestore();
    const store = await runs(client);
    let seen: unknown = "unset";
    const created = await store.saveIf("run-a", (current) => { seen = current; return fixture("run-a"); });
    expect(seen).toBeUndefined();
    expect(created?.id).toBe("run-a");
    const updated = await store.saveIf("run-a", (current) => { seen = current; return fixture("run-a", "succeeded"); });
    expect((seen as { status: string }).status).toBe("waiting");
    expect(updated?.status).toBe("succeeded");
    expect(await store.saveIf("run-a", () => undefined)).toBeUndefined();
    expect((await failure(store.saveIf("run-a", () => fixture("run-z")))).code).toBe("invalid_input");
    expect(await store.get("run-z")).toBeUndefined();
    const boom = new Error("builder failed");
    await expect(store.saveIf("run-a", () => { throw boom; })).rejects.toBe(boom);
    let attempts = 0;
    client.beforeTransaction = (count) => { if (count % 2 === 0 && attempts < 2) { attempts += 1; const head = client.docs.get(runPath("run-a"))!; client.docs.set(runPath("run-a"), { ...head, rev: (head.rev as number) + 1 }); } };
    let builds = 0;
    const retried = await store.saveIf("run-a", () => { builds += 1; return fixture("run-a", "failed"); });
    expect(retried?.status).toBe("failed");
    expect(builds).toBeGreaterThan(1);
    client.beforeTransaction = (count) => { if (count % 2 === 0) { const head = client.docs.get(runPath("run-a"))!; client.docs.set(runPath("run-a"), { ...head, rev: (head.rev as number) + 1 }); } };
    expect((await failure(store.saveIf("run-a", () => fixture("run-a")))).code).toBe("conflict");
  });

  it("run store refuses a damaged stored run with corrupt_document and never overwrites it", async () => {
    const client = new FakeFirestore();
    const store = await runs(client);
    const good = { rev: 1, id: "run-a", status: "waiting", createdAt: earlier };
    for (const damaged of [
      { ...good, record: "{not json" }, { ...good, record: "{}" }, { ...good, record: 5 }, { ...good, rev: -1, record: "{}" }, { ...good, rev: "1", record: "{}" }, "nonsense"
    ]) {
      client.docs.set(runPath("run-a"), damaged as FirestoreData);
      const snapshot = structuredClone(client.docs.get(runPath("run-a")));
      expect((await failure(store.get("run-a"))).code).toBe("corrupt_document");
      expect((await failure(store.save(fixture("run-a")))).code).toBe("corrupt_document");
      expect((await failure(store.saveIf("run-a", () => fixture("run-a")))).code).toBe("corrupt_document");
      expect(client.docs.get(runPath("run-a"))).toEqual(snapshot);
    }
    const threadStore = await threads(client);
    client.docs.set(headPath("s"), { seq: -3 });
    expect((await failure(threadStore.load("s"))).code).toBe("corrupt_document");
    expect((await failure(threadStore.append("s", [user("x")]))).code).toBe("corrupt_document");
    expect(client.docs.get(headPath("s"))).toEqual({ seq: -3 });
    client.docs.set(headPath("t"), { seq: 1 });
    client.docs.set(`${headPath("t")}/messages/000000000001`, { seq: 1, message: "{broken" });
    expect((await failure(threadStore.load("t"))).code).toBe("corrupt_document");
  });

  it("list fails with too_many_runs instead of truncating past maxListRuns", async () => {
    const client = new FakeFirestore();
    const store = await runs(client, { maxListRuns: 2 });
    await store.save(fixture("run-a"));
    await store.save(fixture("run-b"));
    expect((await store.list()).length).toBe(2);
    await store.save(fixture("run-c"));
    const error = await failure(store.list());
    expect(error.code).toBe("too_many_runs");
    expect(error.operation).toBe("list");
    expect(client.queries.at(-1)?.limit).toBe(3);
    expect((await failure(store.list("waiting"))).code).toBe("too_many_runs");
    const { FirestoreStoreError: Own } = await load();
    for (const bad of [0, 100_001, 1.5, "2"]) await expect(runs(client, { maxListRuns: bad })).rejects.toBeInstanceOf(Own);
  });
});

describe("Firestore store hygiene", () => {
  it("session and run ids become sha256 document ids, never raw path segments", async () => {
    const client = new FakeFirestore();
    const session = "../evil/ session?id=1&x#y";
    await (await threads(client)).append(session, [user("hi")]);
    await (await runs(client)).save(fixture("run/with/slashes ../x"));
    for (const path of [...client.docs.keys(), ...client.paths]) {
      expect(path).toMatch(/^omega_(threads|workflow_runs)(\/[0-9a-f]{64}(\/messages(\/\d{12})?)?)?$/);
      expect(path).not.toContain("evil");
      expect(path).not.toContain("slashes");
    }
    expect(client.docs.has(headPath(session))).toBe(true);
    expect(client.docs.has(runPath("run/with/slashes ../x"))).toBe(true);
    const { FirestoreStoreError: Own } = await load();
    const store = await threads(client);
    for (const bad of ["", "x".repeat(1025), 7 as unknown as string]) {
      await expect(store.append(bad, [user("a")])).rejects.toBeInstanceOf(Own);
      await expect(store.load(bad)).rejects.toBeInstanceOf(Own);
    }
  });

  it("errors carry a code and operation only, never message text, record JSON, ids or driver text", async () => {
    const { FirestoreStoreError: Own } = await load();
    const secret = "SECRET-driver-text /private/path";
    const broken: FirestoreDocumentClient = {
      runTransaction: async () => { throw Object.assign(new Error(secret), { code: 7 }); },
      query: async () => { throw new Error(secret); }
    };
    const { FirestoreThreadStore, FirestoreWorkflowRunStore } = await load();
    const thread = new FirestoreThreadStore({ client: broken }), run = new FirestoreWorkflowRunStore({ client: broken });
    const errors = [
      await failure(thread.append("session-secret-id", [user("message-secret-text")])),
      await failure(thread.load("session-secret-id")),
      await failure(run.save(fixture("run-secret-id"))),
      await failure(run.get("run-secret-id")),
      await failure(run.list())
    ];
    for (const error of errors) {
      expect(error.code).toBe("unavailable");
      expect(error.cause).toBeUndefined();
      const rendered = `${error.message} ${error.stack?.split("\n")[0] ?? ""} ${JSON.stringify(error)} ${Object.getOwnPropertyNames(error).map((key) => String((error as unknown as Record<string, unknown>)[key])).join(" ")}`;
      for (const leak of [secret, "secret-id", "message-secret-text", "private", "SECRET"]) expect(rendered).not.toContain(leak);
    }
    expect(errors.map((error) => error.operation)).toEqual(["append", "load", "save", "get", "list"]);
    const own = new Own("conflict", "append");
    const passing = new FirestoreThreadStore({ client: { runTransaction: async () => { throw own; }, query: async () => [] } });
    await expect(passing.append("s", [user("a")])).rejects.toBe(own);
    // A damaged document names neither its text nor its record.
    const client = new FakeFirestore();
    client.docs.set(runPath("run-a"), { rev: 1, id: "run-a", status: "waiting", createdAt: earlier, record: "{\"leak\":\"RECORD-JSON\"}" });
    const damaged = await failure(new FirestoreWorkflowRunStore({ client }).get("run-a"));
    expect(`${damaged.message} ${JSON.stringify(damaged)}`).not.toMatch(/RECORD-JSON|run-a/u);
  });

  it("ignores options inherited from an Object.create base and refuses a bad collectionPrefix", async () => {
    const { FirestoreThreadStore, FirestoreWorkflowRunStore, FirestoreStoreError: Own } = await load();
    const client = new FakeFirestore();
    expect(() => new FirestoreThreadStore(Object.create({ client }) as never)).toThrow(Own);
    expect(() => new FirestoreWorkflowRunStore(Object.create({ client }) as never)).toThrow(Own);
    const base = { maxMessages: 0, collectionPrefix: "inherited", maxMessagesPerAppend: 1 };
    const store = new FirestoreThreadStore(Object.assign(Object.create(base), { client }) as never);
    await store.append("s", [user("a"), user("b")]);
    expect(await store.load("s")).toHaveLength(2);
    expect(client.docs.has(headPath("s"))).toBe(true);
    for (const bad of ["", "a/b", "a b", "x".repeat(65), "é", "a.b", 5, null]) {
      expect(() => new FirestoreThreadStore({ client, collectionPrefix: bad } as never), String(bad)).toThrow(Own);
      expect(() => new FirestoreWorkflowRunStore({ client, collectionPrefix: bad } as never), String(bad)).toThrow(Own);
    }
    await new FirestoreThreadStore({ client, collectionPrefix: "My-prefix_1" }).append("p", [user("x")]);
    expect(client.docs.has(headPath("p", "My-prefix_1"))).toBe(true);
    expect(() => new FirestoreThreadStore({ client: {} } as never)).toThrow(Own);
  });
});

describe("Firestore store review repairs", () => {
  it("clear deletes a message appended while it runs before it removes the head", async () => {
    const client = new FakeFirestore();
    const store = await threads(client);
    await store.append("s", [user("a"), user("b")]);
    const messages = `${headPath("s")}/messages/`;
    let injected = false;
    // Once every message is gone but the head is still there, another instance appends one message.
    client.beforeTransaction = () => {
      if (injected || !client.docs.has(headPath("s")) || [...client.docs.keys()].some((path) => path.startsWith(messages))) return;
      injected = true;
      client.docs.set(`${messages}000000000003`, { seq: 3, message: JSON.stringify(user("late")) });
      client.docs.set(headPath("s"), { seq: 3 });
    };
    await store.clear("s");
    expect(injected).toBe(true);
    expect([...client.docs.keys()].filter((path) => path.startsWith(headPath("s")))).toEqual([]);
  });

  it("load leaves out message rows above the head count", async () => {
    const client = new FakeFirestore();
    client.docs.set(headPath("s"), { seq: 1 });
    client.docs.set(`${headPath("s")}/messages/000000000001`, { seq: 1, message: JSON.stringify(user("current")) });
    client.docs.set(`${headPath("s")}/messages/000000000005`, { seq: 5, message: JSON.stringify(user("orphan")) });
    expect((await (await threads(client, { maxMessages: 10 })).load("s")).map((message) => message.content)).not.toContain("orphan");
    expect(await (await threads(client)).load("s")).toEqual([user("current")]);
  });

  it("clear stops with corrupt_document when a message row does not go away", async () => {
    const client = new FakeFirestore();
    client.docs.set(headPath("s"), { seq: 1 });
    client.docs.set(`${headPath("s")}/messages/000000000001`, { seq: 7, message: JSON.stringify(user("a")) });
    const query = client.query.bind(client);
    let calls = 0;
    // A budget so an endless loop fails this test instead of hanging it.
    client.query = async (q) => { calls += 1; if (calls > 50) throw new Error("query budget spent"); return query(q); };
    const error = await failure((await threads(client)).clear("s"));
    expect(error.code).toBe("corrupt_document");
    expect(error.operation).toBe("clear");
    expect(calls).toBeLessThanOrEqual(5);
    expect(client.docs.has(headPath("s"))).toBe(true);
  });

  it("clear fails with corrupt_document on a non-array query result or a null row and keeps the head", async () => {
    for (const answer of [{} as unknown as FirestoreData[], [null] as unknown as FirestoreData[]]) {
      const client = new FakeFirestore();
      client.docs.set(headPath("s"), { seq: 1 });
      client.query = async () => answer;
      const error = await failure((await threads(client)).clear("s"));
      expect(error.code).toBe("corrupt_document");
      expect(error.operation).toBe("clear");
      expect(client.docs.has(headPath("s"))).toBe(true);
    }
  });

  it("append refuses a message load could not read back, with invalid_input", async () => {
    const client = new FakeFirestore();
    const store = await threads(client);
    const bad: unknown[] = [{ content: "no role" }, { role: 5, content: "x" }, "text", 5, null, [user("a")], Object.create({ role: "user" }), { role: "user", toJSON: () => "x" }];
    for (const message of bad) {
      expect((await failure(store.append("s", [user("ok"), message as Message]))).code, String(message)).toBe("invalid_input");
    }
    expect(client.docs.size).toBe(0);
    expect(await store.load("s")).toEqual([]);
  });

  it("stored document fields are read as own properties, not inherited ones", async () => {
    const inherited = (data: FirestoreData): FirestoreData => Object.create(data) as FirestoreData;
    const record = JSON.stringify(workflowRunRecord(fixture()));
    const client: FirestoreDocumentClient = {
      runTransaction: (run) => run({
        get: async (path) => inherited(path.includes("workflow_runs") ? { rev: 1, record } : { seq: 1 }),
        set: () => undefined,
        delete: () => undefined
      }),
      query: async () => [inherited({ seq: 1, message: JSON.stringify(user("x")) })]
    };
    const { FirestoreThreadStore, FirestoreWorkflowRunStore } = await load();
    expect((await failure(new FirestoreThreadStore({ client }).load("s"))).code).toBe("corrupt_document");
    expect((await failure(new FirestoreWorkflowRunStore({ client }).get("run-a"))).code).toBe("corrupt_document");
  });

  it("an append whose messages total more than 9,000,000 bytes fails with document_too_large", async () => {
    const client = new FakeFirestore();
    const store = await threads(client);
    const batch = Array.from({ length: 10 }, (_, i) => user(String(i).padEnd(950_000, "x")));
    const error = await failure(store.append("s", batch));
    expect(error.code).toBe("document_too_large");
    expect(error.operation).toBe("append");
    expect(client.docs.size).toBe(0);
  });
});
