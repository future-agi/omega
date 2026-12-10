import { describe, expect, it } from "vitest";
import { AgentWorkflowRunner, EchoModelProvider, OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "./index.js";
import { claimWaitingWorkflowRun } from "./workflow-run-claim.js";
import {
  MONGO_WORKFLOW_RUN_INDEXES, MongoWorkflowRunStore, MongoWorkflowRunStoreError,
  type MongoWorkflowRunCollection, type MongoWorkflowRunCursor
} from "./mongodb-workflow-run-store.js";
import type { WorkflowRunCreate } from "./workflow-runs.js";

const earlier = "2026-01-01T00:00:00.000Z";
const later = "2026-01-02T00:00:00.000Z";
const workflow: AgentWorkflow = {
  id: "mongo-workflow", name: "Mongo Workflow", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-final", source: "input", target: "final" }]
};

async function fixture(id = "run-a", status: WorkflowRunCreate["run"]["status"] = "waiting", createdAt = earlier,
  extra: Partial<WorkflowRunCreate> = {}): Promise<WorkflowRunCreate> {
  const input = { input: "persisted payload", signal: new AbortController().signal };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
  const run = await new AgentWorkflowRunner({ runtime }).run(workflow, input);
  return { workflow, input, run: { ...run, id, traceId: `trace-${id}`, status, startedAt: createdAt, endedAt: createdAt }, createdAt, ...extra };
}

type Doc = Record<string, unknown>;
const matches = (doc: Doc, filter: Doc): boolean => Object.entries(filter).every(([key, want]) => {
  const have = doc[key];
  if (want !== null && typeof want === "object") {
    const operators = want as Record<string, unknown>;
    expect(Object.keys(operators)).toEqual(["$ne"]);
    return have !== operators.$ne;
  }
  return have === want;
});
/** Implements exactly the structural subset: equality filters (plus $ne), one $set, sort on top-level fields. */
class FakeCollection implements MongoWorkflowRunCollection {
  readonly docs = new Map<string, Doc>();
  readonly calls: string[] = [];
  /** Runs once, right before the next updateOne: lets a test play the competing writer. */
  beforeUpdate: (() => Promise<void>) | undefined;
  failNext: string | undefined;
  async findOne(filter: Doc): Promise<unknown> {
    this.calls.push("findOne"); this.maybeFail("findOne");
    return structuredClone([...this.docs.values()].find((doc) => matches(doc, filter)) ?? null);
  }
  async insertOne(document: Doc): Promise<unknown> {
    this.calls.push("insertOne"); this.maybeFail("insertOne");
    expect(JSON.stringify(document).length).toBeLessThan(16 * 1024 * 1024);
    const id = document._id as string;
    if (this.docs.has(id)) throw Object.assign(new Error("E11000 duplicate key private-detail"), { code: 11000 });
    this.docs.set(id, structuredClone(document));
    return { acknowledged: true };
  }
  async updateOne(filter: Doc, update: Doc): Promise<unknown> {
    this.calls.push("updateOne"); this.maybeFail("updateOne");
    expect(Object.keys(update)).toEqual(["$set"]);
    const hook = this.beforeUpdate; this.beforeUpdate = undefined;
    if (hook) await hook();
    const doc = [...this.docs.values()].find((candidate) => matches(candidate, filter));
    if (doc) Object.assign(doc, structuredClone(update.$set));
    return { matchedCount: doc ? 1 : 0, modifiedCount: doc ? 1 : 0 };
  }
  find(filter: Doc): MongoWorkflowRunCursor {
    this.calls.push("find"); this.maybeFail("find");
    let order: Record<string, 1 | -1> = {};
    const cursor: MongoWorkflowRunCursor = {
      sort: (spec) => { order = spec; return cursor; },
      toArray: async () => structuredClone([...this.docs.values()].filter((doc) => matches(doc, filter)).sort((a, b) => {
        for (const [key, direction] of Object.entries(order)) {
          const left = a[key] as string | number, right = b[key] as string | number;
          if (left !== right) return (left < right ? -1 : 1) * direction;
        }
        return 0;
      }))
    };
    return cursor;
  }
  async deleteMany(filter: Doc): Promise<unknown> {
    this.calls.push("deleteMany"); this.maybeFail("deleteMany");
    let deleted = 0;
    for (const [id, doc] of [...this.docs]) if (matches(doc, filter)) { this.docs.delete(id); deleted++; }
    return { deletedCount: deleted };
  }
  private maybeFail(name: string): void {
    if (this.failNext === name) { this.failNext = undefined; throw Object.assign(new Error("connection string private-detail"), { code: 91 }); }
  }
  kinds(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const doc of this.docs.values()) counts[doc.kind as string] = (counts[doc.kind as string] ?? 0) + 1;
    return counts;
  }
}

describe("MongoWorkflowRunStore (the contract every run store keeps)", () => {
  it("saves, reads fresh snapshots, and lists oldest first by status", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    expect(await store.get("missing")).toBeUndefined();
    expect(await store.list()).toEqual([]);
    await store.save(await fixture("new", "succeeded", later));
    const saved = await store.save(await fixture("old"));
    expect(saved.input).not.toHaveProperty("signal");
    expect(await new MongoWorkflowRunStore({ collection }).get("old")).toEqual(saved);
    (saved.input as { input: string }).input = "changed after save";
    expect((await store.get("old"))?.input.input).toBe("persisted payload");
    expect((await store.list()).map(({ id }) => id)).toEqual(["old", "new"]);
    expect((await store.list("waiting")).map(({ id }) => id)).toEqual(["old"]);
    await store.save(await fixture("old", "failed"));
    expect(await store.list("waiting")).toEqual([]);
    expect((await store.list("failed")).map(({ id }) => id)).toEqual(["old"]);
  });

  it.each([["unfiltered", undefined], ["filtered by status", "waiting"]] as const)(
    "lists two runs created within one millisecond oldest first (%s)", async (_label, status) => {
      const store = new MongoWorkflowRunStore({ collection: new FakeCollection() });
      await store.save(await fixture("a-newer", "waiting", "2026-01-01T00:00:00.0002Z"));
      await store.save(await fixture("z-older", "waiting", "2026-01-01T00:00:00.0001Z"));
      expect((await store.list(status)).map(({ id }) => id)).toEqual(["z-older", "a-newer"]);
    });

  it("orders runs with equal creation times by id", async () => {
    const store = new MongoWorkflowRunStore({ collection: new FakeCollection() });
    for (const id of ["b", "c", "a"]) await store.save(await fixture(id));
    expect((await store.list()).map(({ id }) => id)).toEqual(["a", "b", "c"]);
  });

  it("round trips ids with separators and non-ASCII text without mixing runs", async () => {
    const store = new MongoWorkflowRunStore({ collection: new FakeCollection() });
    const ids = ["a:1", "a", "run/é", "$set", "x.y", "a:1:2"];
    for (const id of ids) await store.save(await fixture(id, "waiting", earlier, { streamEvents: [{ id }] }));
    for (const id of ids) expect((await store.get(id))?.streamEvents).toEqual([{ id }]);
    expect((await store.list()).map(({ id }) => id).sort()).toEqual([...ids].sort());
  });

  it("keeps stream events in order and drops non-objects", async () => {
    const store = new MongoWorkflowRunStore({ collection: new FakeCollection() });
    const events = [{ n: 1 }, { n: 2, nested: { "a.b": { "$c": [1, null] } } }, { n: 3 }];
    await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: events }));
    expect((await store.get("run-a"))?.streamEvents).toEqual(events);
  });

  it("saveIf creates, updates, and makes no write when build returns undefined", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    expect(await store.saveIf("run-a", (current) => { expect(current).toBeUndefined(); return undefined; })).toBeUndefined();
    expect(collection.docs.size).toBe(0);
    expect((await store.saveIf("run-a", async () => fixture()))?.status).toBe("waiting");
    expect((await store.saveIf("run-a", async (current) => {
      expect(current?.status).toBe("waiting"); return fixture("run-a", "succeeded");
    }))?.status).toBe("succeeded");
    const writes = collection.calls.filter((name) => name === "updateOne" || name === "insertOne").length;
    expect(await store.saveIf("run-a", () => undefined)).toBeUndefined();
    expect(collection.calls.filter((name) => name === "updateOne" || name === "insertOne")).toHaveLength(writes);
  });

  it("allows only one concurrent waiting-run claimant", async () => {
    const collection = new FakeCollection(), first = new MongoWorkflowRunStore({ collection }), second = new MongoWorkflowRunStore({ collection });
    await first.save(await fixture());
    const claim = async (current: Awaited<ReturnType<typeof first.get>>) => current?.status === "waiting" ? fixture("run-a", "succeeded") : undefined;
    const results = await Promise.all([first.saveIf("run-a", claim), second.saveIf("run-a", claim)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await first.get("run-a"))?.status).toBe("succeeded");
  });

  it("backs claimWaitingWorkflowRun: of two claimants only one wins", async () => {
    const collection = new FakeCollection(), first = new MongoWorkflowRunStore({ collection }), second = new MongoWorkflowRunStore({ collection });
    await first.save(await fixture());
    const outcomes = await Promise.allSettled([claimWaitingWorkflowRun(first, "run-a"), claimWaitingWorkflowRun(second, "run-a")]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
  });

  it("refuses mismatched ids without writing and preserves builder exceptions", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    await expect(store.saveIf("run-a", async () => fixture("another-run"))).rejects.toThrow(/another-run/);
    const failure = new Error("application builder failure");
    await expect(store.saveIf("run-a", () => { throw failure; })).rejects.toBe(failure);
    expect(collection.docs.size).toBe(0);
  });

  it("validates a record before any write", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    await expect(store.save({ ...(await fixture()), createdAt: "not-a-date" })).rejects.toBeInstanceOf(MongoWorkflowRunStoreError);
    expect(collection.docs.size).toBe(0);
  });

  it("skips stored documents that are not valid runs and normalizes legacy records", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    await store.save(await fixture("good"));
    collection.docs.set("run:bad", { _id: "run:bad", kind: "run", runId: "bad", status: "waiting", createdAt: earlier, version: 1, token: "t", chunks: 0, record: "{}" });
    collection.docs.set("run:worse", { _id: "run:worse", kind: "run", runId: "worse", status: "waiting", createdAt: earlier, version: 1, token: "t", chunks: 0, record: "{not json" });
    expect(await store.get("bad")).toBeUndefined();
    expect(await store.get("worse")).toBeUndefined();
    expect((await store.list()).map(({ id }) => id)).toEqual(["good"]);
  });

  it("delegates ordered candidate queries to the shared helper", async () => {
    const store = new MongoWorkflowRunStore({ collection: new FakeCollection() });
    await store.save(await fixture("run-a"));
    expect(typeof store.listOrdered).toBe("function");
    await store.save(await fixture("run-b", "failed"));
    const found = await store.listOrdered({ runIds: ["run-b", "run-a", "missing"], statuses: ["waiting", "failed"], limit: 5 });
    expect(found.map(({ id }) => id).sort()).toEqual(["run-a", "run-b"]);
  });
});

describe("MongoWorkflowRunStore (MongoDB behavior)", () => {
  it("a competing save between the read and the conditional update is a conflict, retried against the new record", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    const competing = new MongoWorkflowRunStore({ collection });
    await store.save(await fixture());
    const seen: (string | undefined)[] = [];
    collection.beforeUpdate = async () => { await competing.save(await fixture("run-a", "failed")); };
    const result = await store.saveIf("run-a", async (current) => { seen.push(current?.status); return fixture("run-a", "succeeded"); });
    expect(seen).toEqual(["waiting", "failed"]);
    expect(result?.status).toBe("succeeded");
    expect((await store.get("run-a"))?.status).toBe("succeeded");
    expect(await store.list("failed")).toEqual([]);
  });

  it("bounds conflicts at five attempts and never overwrites the competing record", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    const competing = new MongoWorkflowRunStore({ collection });
    await store.save(await fixture());
    let attempts = 0;
    const error = await store.saveIf("run-a", async () => {
      attempts++;
      collection.beforeUpdate = async () => { await competing.save(await fixture("run-a", "waiting", earlier, { metadata: { attempt: attempts } })); };
      return fixture("run-a", "succeeded");
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MongoWorkflowRunStoreError);
    expect(error).toMatchObject({ code: "conflict", operation: "saveIf", message: "Workflow run store saveIf conflicted." });
    expect(attempts).toBe(5);
    expect((await store.get("run-a"))?.metadata).toEqual({ attempt: 5 });
    expect((await store.get("run-a"))?.status).toBe("waiting");
  });

  it("a losing writer leaves none of its event documents behind", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: [{ n: 1 }] }));
    const before = collection.kinds();
    const competing = new MongoWorkflowRunStore({ collection });
    collection.beforeUpdate = async () => { await competing.save(await fixture("run-a", "failed", earlier, { streamEvents: [{ n: 2 }] })); };
    await store.save(await fixture("run-a", "succeeded", earlier, { streamEvents: [{ n: 3 }] }));
    expect(collection.kinds()).toEqual(before);
    expect((await store.get("run-a"))?.streamEvents).toEqual([{ n: 3 }]);
  });

  it("a concurrent insert of the same new run is a conflict that retries, not a duplicate-key failure", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    const original = collection.insertOne.bind(collection);
    let raced = false;
    collection.insertOne = async (document) => {
      if (!raced && document.kind === "run") {
        raced = true;
        await new MongoWorkflowRunStore({ collection: Object.assign(Object.create(collection), { insertOne: original }) }).save(await fixture("run-a", "failed"));
      }
      return original(document);
    };
    expect((await store.save(await fixture("run-a", "succeeded"))).status).toBe("succeeded");
    expect((await store.get("run-a"))?.status).toBe("succeeded");
    expect(collection.kinds()["run"]).toBe(1);
  });

  it("spreads a large run's events over bounded documents and reads them back in order", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection, maxChunkBytes: 4096 });
    const events = Array.from({ length: 600 }, (_, n) => ({ n, text: "x".repeat(100) }));
    await store.save(await fixture("big", "waiting", earlier, { streamEvents: events }));
    const chunks = [...collection.docs.values()].filter((doc) => doc.kind === "events");
    expect(chunks.length).toBeGreaterThan(10);
    for (const doc of chunks) expect(Buffer.byteLength((doc.events as string[]).join(""))).toBeLessThanOrEqual(4096);
    const head = collection.docs.get("run:big")!;
    expect(head.chunks).toBe(chunks.length);
    expect(JSON.parse(head.record as string).streamEvents).toEqual([]);
    expect((await store.get("big"))?.streamEvents).toEqual(events);
  });

  it("an event larger than the chunk bound gets a document of its own", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection, maxChunkBytes: 1024 });
    const events = [{ n: 1 }, { n: 2, text: "y".repeat(5000) }, { n: 3 }];
    await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: events }));
    expect((await store.get("run-a"))?.streamEvents).toEqual(events);
  });

  it("replacing a run deletes the previous save's event documents and no other run's", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection, maxChunkBytes: 1024 });
    const many = (tag: string) => Array.from({ length: 40 }, (_, n) => ({ tag, n, pad: "p".repeat(80) }));
    await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: many("first") }));
    await store.save(await fixture("run-b", "waiting", earlier, { streamEvents: many("other") }));
    const before = [...collection.docs.values()].filter((doc) => doc.runId === "run-b").length;
    await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: [{ tag: "second" }] }));
    expect([...collection.docs.values()].filter((doc) => doc.kind === "events" && doc.runId === "run-a")).toHaveLength(1);
    expect([...collection.docs.values()].filter((doc) => doc.runId === "run-b")).toHaveLength(before);
    expect((await store.get("run-a"))?.streamEvents).toEqual([{ tag: "second" }]);
    expect((await store.get("run-b"))?.streamEvents).toHaveLength(40);
  });

  it("a head whose event documents are gone reads as a failure, never as a run with missing events", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: [{ n: 1 }] }));
    await collection.deleteMany({ kind: "events", runId: "run-a" });
    await expect(store.get("run-a")).rejects.toMatchObject({ name: "MongoWorkflowRunStoreError", operation: "get" });
  });

  it("a deleted run is absent from get and list", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: [{ n: 1 }] }));
    await store.save(await fixture("run-b"));
    await collection.deleteMany({ runId: "run-a" });
    expect(await store.get("run-a")).toBeUndefined();
    expect((await store.list()).map(({ id }) => id)).toEqual(["run-b"]);
    expect((await store.save(await fixture("run-a", "failed"))).status).toBe("failed");
    expect((await store.get("run-a"))?.streamEvents).toEqual([]);
  });

  it("filters carry only the run id, a status or a token as data, never record text", async () => {
    const seen: string[] = [];
    const collection = new FakeCollection();
    for (const name of ["findOne", "find", "deleteMany", "updateOne"] as const) {
      const original = (collection[name] as (...args: never[]) => unknown).bind(collection);
      (collection as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => { seen.push(JSON.stringify(args[0])); return original(...(args as never[])); };
    }
    const store = new MongoWorkflowRunStore({ collection });
    await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: [{ secret: "payload-text" }] }));
    await store.get("run-a"); await store.list("waiting");
    expect(seen.length).toBeGreaterThan(3);
    for (const filter of seen) expect(filter).not.toMatch(/payload-text|persisted payload/);
  });

  it("rejects an unusable maxChunkBytes before any call", () => {
    const collection = new FakeCollection();
    for (const maxChunkBytes of [0, 1023, 1.5, Number.NaN, 8 * 1024 * 1024 + 1]) {
      expect(() => new MongoWorkflowRunStore({ collection, maxChunkBytes })).toThrow(RangeError);
    }
    expect(collection.calls).toEqual([]);
  });

  it("documents the indexes the caller creates", () => {
    expect(MONGO_WORKFLOW_RUN_INDEXES.map(({ name }) => name)).toEqual(["omega_run_status_created", "omega_run_events"]);
    expect(MONGO_WORKFLOW_RUN_INDEXES[0]!.spec).toEqual({ kind: 1, status: 1, createdAt: 1, runId: 1 });
    expect(MONGO_WORKFLOW_RUN_INDEXES[1]!.spec).toEqual({ kind: 1, runId: 1, token: 1, index: 1 });
  });
});

describe("MongoWorkflowRunStore errors", () => {
  it.each(["findOne", "insertOne", "find", "deleteMany", "updateOne"] as const)("redacts a driver failure in %s", async (name) => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: [{ n: 1 }] }));
    collection.failNext = name;
    const failing = name === "find" || name === "findOne" ? store.get("run-a")
      : store.save(await fixture("run-a", "failed", earlier, { streamEvents: [{ n: 2 }] }));
    const error = await failing.then(() => undefined, (caught: unknown) => caught);
    if (name === "deleteMany") return; // a failed cleanup leaves harmless orphans and does not fail the save
    expect(error).toBeInstanceOf(MongoWorkflowRunStoreError);
    expect(JSON.stringify(error)).not.toMatch(/private-detail/);
    expect(String((error as Error).message)).not.toMatch(/private-detail/);
    expect((error as Error).cause).toBeUndefined();
    expect(error).toMatchObject({ code: "database_error", mongoCode: 91 });
  });

  it("keeps only an own integer driver code", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    collection.findOne = async () => { throw Object.assign(Object.create({ code: 5 }), { message: "private-detail" }); };
    const error = await store.get("run-a").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MongoWorkflowRunStoreError);
    expect(error).not.toHaveProperty("mongoCode");
    collection.findOne = async () => { throw Object.assign(new Error("private-detail"), { code: "E11000" }); };
    expect(await store.get("run-a").catch((caught: unknown) => caught)).not.toHaveProperty("mongoCode");
  });

  it("a failed cleanup after a successful save does not fail the save", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: [{ n: 1 }] }));
    collection.failNext = "deleteMany";
    expect((await store.save(await fixture("run-a", "failed"))).status).toBe("failed");
    expect((await store.get("run-a"))?.status).toBe("failed");
  });
});

describe("MongoWorkflowRunStore damaged and ambiguous heads", () => {
  const damaged = { _id: "run:run-a", kind: "run", runId: "run-a", status: "waiting", createdAt: earlier, version: 3, token: "t", chunks: 0, record: "{not json" };

  it("save refuses to replace a head document that exists but cannot be read", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    collection.docs.set("run:run-a", structuredClone(damaged));
    const error = await store.save(await fixture("run-a")).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MongoWorkflowRunStoreError);
    expect(error).toMatchObject({ code: "corrupt_record", operation: "save" });
    expect(collection.docs.get("run:run-a")).toEqual(damaged);
    expect(collection.kinds()).toEqual({ run: 1 });
  });

  it("saveIf refuses to replace a head document that exists but cannot be read, and never runs its builder", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    collection.docs.set("run:run-a", structuredClone(damaged));
    let built = 0;
    const error = await store.saveIf("run-a", async () => { built++; return fixture("run-a"); }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "corrupt_record", operation: "saveIf" });
    expect(built).toBe(0);
    expect(collection.docs.get("run:run-a")).toEqual(damaged);
  });

  it("get and list still treat a damaged head as not a run", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    collection.docs.set("run:run-a", structuredClone(damaged));
    expect(await store.get("run-a")).toBeUndefined();
    expect(await store.list()).toEqual([]);
  });

  it("keeps the new event documents when the head switch applied and the driver then failed", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: [{ n: 1 }] }));
    const update = collection.updateOne.bind(collection);
    collection.updateOne = async (filter, change) => {
      await update(filter, change);
      throw Object.assign(new Error("socket timeout private-detail"), { code: 91 });
    };
    const error = await store.save(await fixture("run-a", "failed", earlier, { streamEvents: [{ n: 2 }] })).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "unknown_outcome", operation: "save" });
    expect(JSON.stringify(error)).not.toMatch(/private-detail/);
    const reader = new MongoWorkflowRunStore({ collection });
    expect(await reader.get("run-a")).toMatchObject({ status: "failed", streamEvents: [{ n: 2 }] });
  });

  it("keeps the new event documents when a first save's head insert applied and the driver then failed", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    const insert = collection.insertOne.bind(collection);
    collection.insertOne = async (document) => {
      const result = await insert(document);
      if (document.kind === "run") throw Object.assign(new Error("socket timeout private-detail"), { code: 91 });
      return result;
    };
    const error = await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: [{ n: 1 }] })).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "unknown_outcome" });
    expect((await new MongoWorkflowRunStore({ collection }).get("run-a"))?.streamEvents).toEqual([{ n: 1 }]);
  });

  it("still removes the new event documents when the head switch did not apply", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: [{ n: 1 }] }));
    const before = collection.kinds();
    collection.updateOne = async () => { throw Object.assign(new Error("refused private-detail"), { code: 91 }); };
    const error = await store.save(await fixture("run-a", "failed", earlier, { streamEvents: [{ n: 2 }] })).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "database_error", mongoCode: 91 });
    expect(collection.kinds()).toEqual(before);
    expect((await store.get("run-a"))?.status).toBe("waiting");
  });

  it("surfaces an unknown outcome when the head cannot be re-read after an ambiguous failure", async () => {
    const collection = new FakeCollection(), store = new MongoWorkflowRunStore({ collection });
    await store.save(await fixture("run-a", "waiting", earlier, { streamEvents: [{ n: 1 }] }));
    const find = collection.findOne.bind(collection);
    collection.updateOne = async () => { collection.findOne = async () => { throw new Error("down"); }; throw Object.assign(new Error("x"), { code: 91 }); };
    const eventsBefore = collection.kinds().events;
    const error = await store.save(await fixture("run-a", "failed", earlier, { streamEvents: [{ n: 2 }] })).catch((caught: unknown) => caught);
    collection.findOne = find;
    expect(error).toMatchObject({ code: "unknown_outcome" });
    expect(collection.kinds().events).toBe((eventsBefore ?? 0) + 1);
  });
});
