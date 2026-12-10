import { describe, expect, it } from "vitest";
import { ownField } from "./own-fields.js";
import { workflowRunRecord, type WorkflowRunCreate } from "./workflow-runs.js";
import type { Message } from "./types.js";
import type { DynamoDbCommand, DynamoDbDocumentClient, DynamoDbStoreError, DynamoDbThreadStore, DynamoDbWorkflowRunStore } from "./dynamodb-stores.js";

// Keep RED failures in named tests, rather than failing test collection on the missing module.
async function load(): Promise<Record<string, unknown>> {
  const modulePath = "./dynamodb-stores.js";
  const loaded: unknown = await import(modulePath).catch(() => undefined);
  expect(loaded, "dynamodb-stores must exist").toBeDefined();
  return loaded as Record<string, unknown>;
}
async function threadStore(options: Record<string, unknown>): Promise<DynamoDbThreadStore> {
  const factory = (await load()).DynamoDbThreadStore;
  expect(typeof factory, "DynamoDbThreadStore must be exported").toBe("function");
  return new (factory as new (options: Record<string, unknown>) => DynamoDbThreadStore)(options);
}
async function runStore(options: Record<string, unknown>): Promise<DynamoDbWorkflowRunStore> {
  const factory = (await load()).DynamoDbWorkflowRunStore;
  expect(typeof factory, "DynamoDbWorkflowRunStore must be exported").toBe("function");
  return new (factory as new (options: Record<string, unknown>) => DynamoDbWorkflowRunStore)(options);
}

type Item = Record<string, unknown>;
const TABLE = "omega-fixture-table";
const keyOf = (pk: unknown, sk: unknown) => `${String(pk)}\u0000${String(sk)}`;

/** An in-memory table implementing the six commands, with the condition forms the stores use. */
class FakeDynamo implements DynamoDbDocumentClient {
  readonly items = new Map<string, Item>();
  readonly calls: DynamoDbCommand[] = [];
  /** Return an error to fail a command before it runs. */
  hook: ((command: DynamoDbCommand) => Error | undefined) | undefined;
  constructor(readonly pageSize = 1000) {}
  put(item: Item): void { this.items.set(keyOf(item.pk, item.sk), structuredClone(item)); }
  private condition(expression: unknown, values: unknown, names: unknown, existing: Item | undefined): boolean {
    if (expression === undefined) return true;
    const bound = (values ?? {}) as Record<string, unknown>;
    if (expression === "attribute_not_exists(pk)") return existing === undefined;
    const match = /^(#[a-z]+) = (:[a-z]+)$/.exec(String(expression));
    if (!match) throw new Error(`fake: unsupported condition ${String(expression)}`);
    const attribute = ((names ?? {}) as Record<string, string>)[match[1]!]!;
    return existing !== undefined && existing[attribute] === bound[match[2]!];
  }
  private conditionFailure(name = "ConditionalCheckFailedException"): Error {
    const error = new Error("The conditional request failed"); error.name = name; return error;
  }
  async send(command: DynamoDbCommand): Promise<unknown> {
    this.calls.push(structuredClone(command));
    const failure = this.hook?.(command);
    if (failure) throw failure;
    const input = command.input as Record<string, any>;
    switch (command.name) {
      case "GetItem": return { Item: structuredClone(this.items.get(keyOf(input.Key.pk, input.Key.sk))) };
      case "PutItem": {
        if (!this.condition(input.ConditionExpression, input.ExpressionAttributeValues, input.ExpressionAttributeNames, this.items.get(keyOf(input.Item.pk, input.Item.sk)))) throw this.conditionFailure();
        this.put(input.Item); return {};
      }
      case "DeleteItem": this.items.delete(keyOf(input.Key.pk, input.Key.sk)); return {};
      case "TransactWriteItems": {
        const actions = input.TransactItems as Record<string, any>[];
        for (const action of actions) {
          const part = (action.Put ?? action.Delete) as Record<string, any>;
          const key = action.Put ? part.Item : part.Key;
          if (!this.condition(part.ConditionExpression, part.ExpressionAttributeValues, part.ExpressionAttributeNames, this.items.get(keyOf(key.pk, key.sk)))) throw this.conditionFailure("TransactionCanceledException");
        }
        for (const action of actions) {
          if (action.Put) this.put(action.Put.Item); else this.items.delete(keyOf(action.Delete.Key.pk, action.Delete.Key.sk));
        }
        return {};
      }
      case "Query": {
        const values = input.ExpressionAttributeValues as Record<string, string>;
        const match = /^pk = (:[a-z]+)(?: AND begins_with\(sk, (:[a-z]+)\))?$/.exec(String(input.KeyConditionExpression));
        if (!match) throw new Error("fake: unsupported key condition");
        let rows = [...this.items.values()].filter((item) => item.pk === values[match[1]!] && (match[2] === undefined || String(item.sk).startsWith(values[match[2]]!)))
          .sort((a, b) => (String(a.sk) < String(b.sk) ? -1 : 1));
        if (input.ScanIndexForward === false) rows.reverse();
        if (input.ExclusiveStartKey) {
          const at = rows.findIndex((row) => row.sk === input.ExclusiveStartKey.sk);
          rows = rows.slice(at + 1);
        }
        const limit = Math.min(this.pageSize, typeof input.Limit === "number" ? input.Limit : this.pageSize);
        const page = rows.slice(0, limit);
        return { Items: structuredClone(page), ...(rows.length > limit && page.length > 0 ? { LastEvaluatedKey: { pk: page.at(-1)!.pk, sk: page.at(-1)!.sk } } : {}) };
      }
      case "UpdateItem": throw new Error("fake: UpdateItem is not used");
    }
  }
}

const user = (content: string): Message => ({ role: "user", content });
const assistant = (content: string): Message => ({ role: "assistant", content });
const earlier = "2026-01-01T00:00:00.000Z", later = "2026-01-02T00:00:00.000Z";
function fixture(id = "run-a", status: WorkflowRunCreate["run"]["status"] = "waiting", createdAt = earlier): WorkflowRunCreate {
  return {
    workflow: {
      id: "dynamo-workflow", name: "Dynamo Workflow", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output", config: { inputFrom: "input" } }],
      edges: [{ id: "input-final", source: "input", target: "final" }]
    },
    input: { input: "persisted payload" },
    run: { id, workflowId: "dynamo-workflow", traceId: `trace-${id}`, status, startedAt: createdAt, endedAt: createdAt, supersteps: 1, output: "complete", steps: [], checkpoints: [] },
    createdAt
  };
}
/** A record without its write-time stamp, which differs between two builds of the same input. */
const stable = (record: unknown) => ({ ...(record as object), updatedAt: undefined });
async function failure(work: Promise<unknown>): Promise<DynamoDbStoreError> {
  const error = await work.then(() => undefined, (e: unknown) => e);
  expect(error, "expected a rejection").toBeInstanceOf(Error);
  expect((error as Error).name).toBe("DynamoDbStoreError");
  return error as DynamoDbStoreError;
}

describe("DynamoDbThreadStore", () => {
  it("thread store appends and loads messages in order across Query pages", async () => {
    const client = new FakeDynamo(2);
    const store = await threadStore({ client, tableName: TABLE });
    await store.append("session-1", [user("one"), assistant("two"), user("three")]);
    await store.append("session-1", [assistant("four"), user("five")]);
    await store.append("session-2", [user("other")]);
    expect((await store.load("session-1")).map((m) => m.content)).toEqual(["one", "two", "three", "four", "five"]);
    expect((await store.load("session-2")).map((m) => m.content)).toEqual(["other"]);
    expect(await store.load("missing")).toEqual([]);
    expect(client.calls.filter((c) => c.name === "Query").length).toBeGreaterThan(2);
    expect(client.calls.every((c) => JSON.stringify(c.input).includes(TABLE))).toBe(true);
  });

  it("concurrent appends to one thread keep every message once, in a single order", async () => {
    const client = new FakeDynamo();
    const store = await threadStore({ client, tableName: TABLE });
    await Promise.all(["a", "b", "c"].map((name) => store.append("shared", [user(name)])));
    const loaded = (await store.load("shared")).map((m) => m.content as string);
    expect([...loaded].sort()).toEqual(["a", "b", "c"]);
    expect((await store.load("shared")).map((m) => m.content)).toEqual(loaded);
  });

  it("an append that loses the conditional write three times fails with conflict and writes nothing", async () => {
    const client = new FakeDynamo();
    let attempts = 0;
    client.hook = (command) => {
      if (command.name !== "TransactWriteItems") return undefined;
      attempts++;
      const error = new Error("canceled"); error.name = "TransactionCanceledException"; return error;
    };
    const store = await threadStore({ client, tableName: TABLE });
    const error = await failure(store.append("session-1", [user("lost")]));
    expect(error.code).toBe("conflict");
    expect(attempts).toBe(3);
    expect(client.items.size).toBe(0);
  });

  it("refuses an item over 400 KB with item_too_large and never truncates", async () => {
    const client = new FakeDynamo();
    const store = await threadStore({ client, tableName: TABLE });
    const error = await failure(store.append("session-1", [user("x".repeat(400 * 1024 + 1))]));
    expect(error.code).toBe("item_too_large");
    expect(client.items.size).toBe(0);
    expect(client.calls.some((c) => c.name === "TransactWriteItems" || c.name === "PutItem")).toBe(false);
    const runs = await runStore({ client, tableName: TABLE });
    const big = fixture(); big.run = { ...big.run, output: "y".repeat(400 * 1024 + 1) };
    expect((await failure(runs.save(big))).code).toBe("item_too_large");
    expect(client.items.size).toBe(0);
  });

  it("append refuses a non-array or unserializable batch with invalid_input", async () => {
    const client = new FakeDynamo();
    const store = await threadStore({ client, tableName: TABLE });
    expect((await failure(store.append("session-1", null as unknown as Message[]))).code).toBe("invalid_input");
    const unserializable = { role: "user", content: BigInt(1) } as unknown as Message;
    expect((await failure(store.append("session-1", [unserializable]))).code).toBe("invalid_input");
    expect(client.calls).toEqual([]);
  });
});

describe("DynamoDbWorkflowRunStore", () => {
  it("run store saves, loads and lists runs with the same results as RedisWorkflowRunStore", async () => {
    const client = new FakeDynamo(2);
    const store = await runStore({ client, tableName: TABLE });
    const a = fixture("run-a", "waiting", later), b = fixture("run-b", "succeeded", earlier), c = fixture("run-c", "waiting", earlier);
    expect(stable(await store.save(a))).toEqual(stable(workflowRunRecord(a)));
    await store.save(b); await store.save(c);
    expect(stable(await store.get("run-a"))).toEqual(stable(workflowRunRecord(a)));
    expect(await store.get("missing")).toBeUndefined();
    expect((await store.list()).map((r) => r.id)).toEqual(["run-b", "run-c", "run-a"]);
    expect((await store.list("waiting")).map((r) => r.id)).toEqual(["run-c", "run-a"]);
    expect((await store.list("failed"))).toEqual([]);
    await store.save({ ...a, run: { ...a.run, status: "succeeded" } });
    expect((await store.list("waiting")).map((r) => r.id)).toEqual(["run-c"]);
    // Re-saving with a new creation time moves the run in the listing and leaves no second entry.
    await store.save({ ...a, createdAt: "2025-12-31T00:00:00.000Z" });
    expect((await store.list()).map((r) => r.id)).toEqual(["run-a", "run-b", "run-c"]);
    const created = await store.saveIf("run-d", (current) => current === undefined ? fixture("run-d", "waiting", later) : undefined);
    expect(created?.id).toBe("run-d");
    expect(await store.saveIf("run-d", () => undefined)).toBeUndefined();
  });

  it("run store refuses a stale head write with conflict", async () => {
    const client = new FakeDynamo();
    const store = await runStore({ client, tableName: TABLE });
    await store.save(fixture("run-a"));
    let builds = 0;
    const error = await failure(store.saveIf("run-a", (current) => {
      builds++;
      // A competing writer lands between this read and this write, every time.
      const head = client.items.get(keyOf("run#run-a", "head"))!;
      client.put({ ...head, rev: (head.rev as number) + 1 });
      return { ...fixture("run-a", "failed"), input: { input: String(current?.status) } };
    }));
    expect(error.code).toBe("conflict");
    expect(builds).toBeGreaterThan(1);
    expect((await store.get("run-a"))?.status).toBe("waiting");
  });

  it("run store refuses a damaged head and never overwrites it", async () => {
    const client = new FakeDynamo();
    client.put({ pk: "run#run-a", sk: "head", rev: 1, record: "{not json" });
    const before = structuredClone([...client.items.entries()]);
    const store = await runStore({ client, tableName: TABLE });
    expect((await failure(store.get("run-a"))).code).toBe("corrupt_item");
    expect((await failure(store.save(fixture("run-a")))).code).toBe("corrupt_item");
    expect((await failure(store.saveIf("run-a", () => fixture("run-a")))).code).toBe("corrupt_item");
    expect([...client.items.entries()]).toEqual(before);
  });

  it("list returns each run once when the index holds a stale entry for it", async () => {
    const client = new FakeDynamo();
    const store = await runStore({ client, tableName: TABLE });
    await store.save(fixture("run-a"));
    // A concurrent save moved run-a while list paged the index: the old entry and the new one are both read.
    client.put({ pk: "index#runs", sk: "created#0000000000000001#run-a", id: "run-a" });
    expect((await store.list()).map((r) => r.id)).toEqual(["run-a"]);
  });
});

describe("DynamoDB store boundaries", () => {
  it("errors carry a code only, never message text, record JSON or key values", async () => {
    const secret = "never-print-this-sentence";
    const client = new FakeDynamo();
    client.hook = () => new Error(`${secret} run#run-a ${JSON.stringify({ role: "user" })}`);
    const threads = await threadStore({ client, tableName: TABLE });
    const runs = await runStore({ client, tableName: TABLE });
    const errors = [
      await failure(threads.append("session-1", [user(secret)])), await failure(threads.load("session-1")),
      await failure(runs.get("run-a")), await failure(runs.save(fixture("run-a"))), await failure(runs.list())
    ];
    for (const error of errors) {
      expect(error.code).toBe("unavailable");
      expect(error.message).not.toMatch(/never-print|run#|session-1|run-a|role/);
      expect(error.cause).toBeUndefined();
      expect(Object.keys(error).sort()).toEqual(["code", "name"]);
    }
  });

  it("ids that contain # or are empty are refused", async () => {
    const client = new FakeDynamo();
    const threads = await threadStore({ client, tableName: TABLE });
    const runs = await runStore({ client, tableName: TABLE });
    for (const id of ["", "a#b", "#"]) {
      expect((await failure(threads.append(id, [user("x")]))).code).toBe("invalid_input");
      expect((await failure(threads.load(id))).code).toBe("invalid_input");
      expect((await failure(runs.get(id))).code).toBe("invalid_input");
      expect((await failure(runs.save(fixture(id)))).code).toBe("invalid_input");
    }
    expect(client.calls).toEqual([]);
  });

  it("ignores options inherited from an Object.create base", async () => {
    // Options come from the caller's own objects, never from Object.prototype.
    const client = new FakeDynamo();
    const keys = { tableName: "inherited-table", maxMessages: 1, client };
    const previous = new Map<string, PropertyDescriptor | undefined>();
    try {
      for (const [key, value] of Object.entries(keys)) {
        previous.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
        Object.defineProperty(Object.prototype, key, { value, writable: true, configurable: true });
      }
      const factory = (await load()).DynamoDbThreadStore as new (options: Record<string, unknown>) => unknown;
      expect(() => new factory({})).toThrow();
      const own = await threadStore(Object.assign(Object.create({}) as Record<string, unknown>, { client, tableName: TABLE }));
      await own.append("session-1", [user("one"), assistant("two"), user("three")]);
      expect((await own.load("session-1")).length).toBe(3);
      expect(client.calls.some((c) => JSON.stringify(c.input).includes("inherited-table"))).toBe(false);
      expect(ownField({}, "tableName")).toBeUndefined();
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      }
    }
  });
});
