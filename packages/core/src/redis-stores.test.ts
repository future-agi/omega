import { createHash, randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { describe, expect, it } from "vitest";
import {
  REDIS_WORKFLOW_SAVE_SCRIPT, REDIS_WORKFLOW_CAS_SCRIPT,
  RedisStoreError, RedisThreadStore, RedisWorkflowRunStore, type RedisCommandClient
} from "./redis-stores.js";
import { workflowRunRecord, type WorkflowRunCreate } from "./workflow-runs.js";
import type { Message } from "./types.js";

const earlier = "2026-01-01T00:00:00.000Z", later = "2026-01-02T00:00:00.000Z";
const digest = (id: string) => createHash("sha256").update(id).digest("hex");
const runKeys = (prefix: string, id: string) => [
  `${prefix}:{workflow-runs}:run:${digest(id)}`, `${prefix}:{workflow-runs}:created`,
  ...["succeeded", "failed", "waiting"].map((status) => `${prefix}:{workflow-runs}:status:${status}`)
];
const threadKey = (prefix: string, id: string) => `${prefix}:thread:${digest(id)}`;
function fixture(id = "run-a", status: WorkflowRunCreate["run"]["status"] = "waiting", createdAt = earlier): WorkflowRunCreate {
  return {
    workflow: {
      id: "redis-workflow", name: "Redis Workflow", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output", config: { inputFrom: "input" } }],
      edges: [{ id: "input-final", source: "input", target: "final" }]
    },
    input: { input: "persisted payload", signal: new AbortController().signal },
    run: { id, workflowId: "redis-workflow", traceId: `trace-${id}`, status, startedAt: createdAt,
      endedAt: createdAt, supersteps: 1, output: "complete", steps: [], checkpoints: [] },
    createdAt
  };
}

class FakeRedis implements RedisCommandClient {
  readonly calls: string[][] = [];
  readonly strings = new Map<string, string>();
  readonly lists = new Map<string, string[]>();
  readonly sorted = new Map<string, Map<string, number>>();
  readonly sets = new Map<string, Set<string>>();
  async command(args: readonly string[]): Promise<unknown> {
    this.calls.push([...args]);
    return this.execute(args);
  }
  private range(values: string[], start: string, end: string): string[] {
    const from = Number(start), to = Number(end);
    const left = Math.max(0, from < 0 ? values.length + from : from);
    const right = Math.min(values.length - 1, to < 0 ? values.length + to : to);
    return left > right ? [] : values.slice(left, right + 1);
  }
  private execute(args: readonly string[]): unknown {
    const [op, key = "", ...values] = args;
    switch (op) {
      case "GET": return this.strings.get(key) ?? null;
      case "SET": this.strings.set(key, values[0]!); return "OK";
      case "DEL": {
        let count = 0;
        for (const name of [key, ...values]) {
          const existed = [this.strings.delete(name), this.lists.delete(name), this.sorted.delete(name), this.sets.delete(name)].some(Boolean);
          if (existed) count++;
        }
        return count;
      }
      case "RPUSH": {
        const rows = this.lists.get(key) ?? [];
        rows.push(...values); this.lists.set(key, rows); return rows.length;
      }
      case "LRANGE": return this.range(this.lists.get(key) ?? [], values[0]!, values[1]!);
      case "LLEN": return this.lists.get(key)?.length ?? 0;
      case "ZADD": {
        const rows = this.sorted.get(key) ?? new Map<string, number>();
        let added = 0;
        for (let index = 0; index < values.length; index += 2) {
          const member = values[index + 1]!;
          if (!rows.has(member)) added++;
          rows.set(member, Number(values[index]));
        }
        this.sorted.set(key, rows); return added;
      }
      case "ZRANGE": {
        const rows = [...(this.sorted.get(key) ?? new Map<string, number>())];
        rows.sort(([a, x], [b, y]) => x - y || (a < b ? -1 : a > b ? 1 : 0));
        return this.range(rows.map(([member]) => member), values[0]!, values[1]!);
      }
      case "SADD": {
        const members = this.sets.get(key) ?? new Set<string>();
        const before = members.size;
        for (const member of values) members.add(member);
        this.sets.set(key, members); return members.size - before;
      }
      case "SREM": {
        let removed = 0;
        for (const member of values) if (this.sets.get(key)?.delete(member)) removed++;
        return removed;
      }
      case "SMEMBERS": return [...(this.sets.get(key) ?? [])];
      case "EVAL": {
        expect([REDIS_WORKFLOW_SAVE_SCRIPT, REDIS_WORKFLOW_CAS_SCRIPT]).toContain(key);
        expect(values[0]).toBe("5");
        const keys = values.slice(1, 6), argv = values.slice(6);
        const [record, score, member, statusKey, exists, expected] = argv;
        if (key === REDIS_WORKFLOW_CAS_SCRIPT) {
          const current = this.strings.get(keys[0]!) ?? null;
          if ((exists === "0" && current !== null) || (exists === "1" && current !== expected)) return 0;
        }
        this.execute(["SET", keys[0]!, record!]);
        this.execute(["ZADD", keys[1]!, score!, member!]);
        for (const status of keys.slice(2)) this.execute(["SREM", status, member!]);
        this.execute(["SADD", keys[Number(statusKey) - 1]!, member!]);
        return 1;
      }
      default: throw new Error("Unexpected fake command");
    }
  }
}

const turn: Message[] = [{ role: "user", content: "hello" }, { role: "assistant", content: "world" }];

describe("RedisWorkflowRunStore", () => {
  it("saves atomically, reads fresh snapshots, and lists oldest first by status", async () => {
    const client = new FakeRedis(), store = new RedisWorkflowRunStore({ client });
    expect(await store.get("missing")).toBeUndefined();
    expect(await store.list()).toEqual([]);
    await store.save(fixture("new", "succeeded", later));
    const saved = await store.save(fixture("old"));
    expect(client.calls.filter(([op]) => op === "EVAL")).toHaveLength(2);
    expect(client.calls.some(([op]) => ["SET", "ZADD", "SADD", "SREM"].includes(op!))).toBe(false);
    expect(saved.input).not.toHaveProperty("signal");
    expect(await new RedisWorkflowRunStore({ client }).get("old")).toEqual(saved);
    (saved.input as { input: string }).input = "changed after save";
    expect((await store.get("old"))?.input.input).toBe("persisted payload");
    expect((await store.list()).map(({ id }) => id)).toEqual(["old", "new"]);
    expect((await store.list("waiting")).map(({ id }) => id)).toEqual(["old"]);
    await store.save(fixture("old", "failed"));
    expect(await store.list("waiting")).toEqual([]);
    expect((await store.list("failed")).map(({ id }) => id)).toEqual(["old"]);
    expect(await client.command(["SMEMBERS", runKeys("omega", "old")[4]!])).toEqual([]);
    expect((await store.list()).map(({ id }) => id)).toEqual(["old", "new"]);
  });

  it.each([
    ["unfiltered", undefined], ["filtered by status", "waiting"]
  ] as const)("lists two runs created within one millisecond oldest first (%s)", async (_label, status) => {
    const client = new FakeRedis(), store = new RedisWorkflowRunStore({ client });
    await store.save(fixture("a-newer", "waiting", "2026-01-01T00:00:00.0002Z"));
    await store.save(fixture("z-older", "waiting", "2026-01-01T00:00:00.0001Z"));
    expect((await store.list(status)).map(({ id }) => id)).toEqual(["z-older", "a-newer"]);
  });

  it("validates records and normalizes legacy input and stream events", async () => {
    const client = new FakeRedis(), store = new RedisWorkflowRunStore({ client });
    const record = { ...workflowRunRecord(fixture()), streamEvents: undefined, input: { input: "legacy", signal: {} } };
    await client.command(["SET", runKeys("omega", "run-a")[0]!, JSON.stringify(record)]);
    expect(await store.get("run-a")).toMatchObject({ input: { input: "legacy" }, streamEvents: [] });
    expect((await store.get("run-a"))?.input).not.toHaveProperty("signal");
    await client.command(["SET", runKeys("omega", "run-a")[0]!, "{}"]);
    expect(await store.get("run-a")).toBeUndefined();
    await expect(store.save({ ...fixture(), createdAt: "not-a-date" })).rejects.toBeInstanceOf(RedisStoreError);
  });

  it("saveIf creates, updates, and makes no write when build returns undefined", async () => {
    const client = new FakeRedis(), store = new RedisWorkflowRunStore({ client });
    expect(await store.saveIf("run-a", (current) => { expect(current).toBeUndefined(); return undefined; })).toBeUndefined();
    expect(client.calls.some(([op]) => op === "EVAL")).toBe(false);
    expect((await store.saveIf("run-a", () => fixture()))?.status).toBe("waiting");
    expect((await store.saveIf("run-a", (current) => {
      expect(current?.status).toBe("waiting"); return fixture("run-a", "succeeded");
    }))?.status).toBe("succeeded");
    const writes = client.calls.filter(([op]) => op === "EVAL").length;
    expect(await store.saveIf("run-a", () => undefined)).toBeUndefined();
    expect(client.calls.filter(([op]) => op === "EVAL")).toHaveLength(writes);
  });

  it("saveIf retries a conflicting snapshot and rebuilds from the new record", async () => {
    const client = new FakeRedis(), store = new RedisWorkflowRunStore({ client });
    const competing = new RedisWorkflowRunStore({ client });
    await store.save(fixture());
    const seen: (string | undefined)[] = [];
    const result = await store.saveIf("run-a", async (current) => {
      seen.push(current?.status);
      if (seen.length === 1) await competing.save(fixture("run-a", "failed"));
      return fixture("run-a", "succeeded");
    });
    expect(seen).toEqual(["waiting", "failed"]);
    expect(result?.status).toBe("succeeded");
    expect(client.calls.filter(([op, script]) => op === "EVAL" && script === REDIS_WORKFLOW_CAS_SCRIPT)).toHaveLength(2);
    expect(await store.list("failed")).toEqual([]);
  });

  it("saveIf bounds conflicts and never overwrites the competing record", async () => {
    const client = new FakeRedis(), store = new RedisWorkflowRunStore({ client });
    let attempts = 0;
    await expect(store.saveIf("run-a", async () => {
      await store.save({ ...fixture(), metadata: { attempt: ++attempts } });
      return fixture("run-a", "succeeded");
    })).rejects.toMatchObject({ name: "RedisStoreError", message: "Workflow run store save conflicted." });
    expect(attempts).toBe(5);
    expect((await store.get("run-a"))?.metadata).toEqual({ attempt: 5 });
    expect((await store.get("run-a"))?.status).toBe("waiting");
  });

  it("allows only one concurrent waiting-run claimant", async () => {
    const client = new FakeRedis(), first = new RedisWorkflowRunStore({ client }), second = new RedisWorkflowRunStore({ client });
    await first.save(fixture());
    const claim = (current: Awaited<ReturnType<typeof first.get>>) => current?.status === "waiting" ? fixture("run-a", "succeeded") : undefined;
    const results = await Promise.all([first.saveIf("run-a", claim), second.saveIf("run-a", claim)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await first.get("run-a"))?.status).toBe("succeeded");
  });

  it("refuses mismatched ids without writing and preserves builder exceptions", async () => {
    const client = new FakeRedis(), store = new RedisWorkflowRunStore({ client });
    await expect(store.saveIf("run-a", () => fixture("another-run"))).rejects.toBeInstanceOf(RedisStoreError);
    const failure = new Error("application builder failure");
    await expect(store.saveIf("run-a", () => { throw failure; })).rejects.toBe(failure);
    expect(client.calls.some(([op]) => op === "EVAL")).toBe(false);
    expect(await store.get("another-run")).toBeUndefined();
  });
});

describe("RedisThreadStore", () => {
  it("appends one atomic batch, snapshots messages, and isolates sessions", async () => {
    const client = new FakeRedis(), store = new RedisThreadStore({ client });
    expect(await store.load("missing")).toEqual([]);
    await store.append("empty", []);
    expect(client.calls.some(([op]) => op === "RPUSH")).toBe(false);
    const messages: Message[] = structuredClone(turn);
    const pending = store.append("a", messages);
    messages[0] = { role: "user", content: "changed" };
    await pending;
    expect(client.calls.filter(([op]) => op === "RPUSH")).toEqual([["RPUSH", threadKey("omega", "a"), ...turn.map((message) => JSON.stringify(message))]]);
    await store.append("a", [{ role: "user", content: "again" }]);
    await store.append("b", [{ role: "user", content: "other" }]);
    const loaded = await store.load("a");
    expect(loaded).toEqual([...turn, { role: "user", content: "again" }]);
    loaded.splice(0);
    expect(await new RedisThreadStore({ client }).load("a")).toHaveLength(3);
    expect(await store.load("b")).toEqual([{ role: "user", content: "other" }]);
  });

  it("limits to the newest N messages then drops every leading assistant", async () => {
    const client = new FakeRedis(), store = new RedisThreadStore({ client });
    const messages: Message[] = [{ role: "assistant", content: "initial" }, ...turn,
      { role: "assistant", content: "continued" }, { role: "user", content: "next" }, { role: "assistant", content: "last" }];
    await store.append("a", messages);
    expect(await store.load("a")).toEqual(messages);
    expect(await new RedisThreadStore({ client, maxMessages: 4 }).load("a")).toEqual(messages.slice(-2));
    expect(await new RedisThreadStore({ client, maxMessages: 1 }).load("a")).toEqual([]);
    expect(await new RedisThreadStore({ client, maxMessages: 0 }).load("a")).toEqual([]);
    expect(await new RedisThreadStore({ client, maxMessages: 20 }).load("a")).toEqual(messages.slice(1));
    expect(await client.command(["LLEN", threadKey("omega", "a")])).toBe(6);
  });

  it("rejects invalid maxMessages without issuing commands", () => {
    const client = new FakeRedis();
    for (const maxMessages of [-1, 1.5, NaN, Infinity]) {
      expect(() => new RedisThreadStore({ client, maxMessages })).toThrow(RangeError);
    }
    expect(client.calls).toEqual([]);
  });
});

describe("Redis store boundaries", () => {
  it("hashes arbitrary ids in every key and isolates prefixes and store kinds", async () => {
    const client = new FakeRedis(), id = "tenant/{unsafe}:../雪\n";
    const runs = new RedisWorkflowRunStore({ client, prefix: "A:_-9" });
    const threads = new RedisThreadStore({ client, prefix: "A:_-9" });
    await runs.save(fixture(id));
    await threads.append(id, turn);
    expect((await runs.get(id))?.id).toBe(id);
    expect(await threads.load(id)).toEqual(turn);
    expect(await new RedisWorkflowRunStore({ client, prefix: "other" }).get(id)).toBeUndefined();
    expect(await new RedisThreadStore({ client, prefix: "other" }).load(id)).toEqual([]);
    expect(client.strings.has(runKeys("A:_-9", id)[0]!)).toBe(true);
    expect(client.lists.has(threadKey("A:_-9", id))).toBe(true);
    for (const key of [...client.strings.keys(), ...client.lists.keys(), ...client.sorted.keys(), ...client.sets.keys()]) {
      expect(key).not.toContain(id);
    }
    for (const members of client.sets.values()) for (const member of members) expect(member).toBe(digest(id));
  });

  it("rejects invalid prefixes including a trailing newline before any command", () => {
    const client = new FakeRedis();
    for (const prefix of ["", "x".repeat(65), "x\n", "x y", "a{b}", "雪"]) {
      expect(() => new RedisWorkflowRunStore({ client, prefix })).toThrow(RangeError);
      expect(() => new RedisThreadStore({ client, prefix })).toThrow(RangeError);
    }
    expect(() => new RedisWorkflowRunStore({ client, prefix: "x".repeat(64) })).not.toThrow();
    expect(client.calls).toEqual([]);
  });

  it("redacts driver errors on every operation without retaining causes or diagnostics", async () => {
    const secret = "private-driver-payload";
    const client: RedisCommandClient = { command: async () => { throw Object.assign(new Error(secret), { cause: secret, code: secret, reply: secret }); } };
    const runs = new RedisWorkflowRunStore({ client }), threads = new RedisThreadStore({ client });
    const operations = [() => runs.save(fixture()), () => runs.get("a"), () => runs.list(),
      () => runs.saveIf("a", () => fixture("a")), () => threads.append("a", turn), () => threads.load("a")];
    for (const operation of operations) {
      const error: unknown = await operation().then(() => undefined, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(RedisStoreError);
      expect(error).not.toHaveProperty("cause");
      expect(JSON.stringify(error)).not.toContain(secret);
      expect(String(error)).not.toContain(secret);
      expect((error as Error).stack).not.toContain(secret);
    }
  });

  it("redacts corrupt JSON and invalid command replies", async () => {
    const client = new FakeRedis(), runs = new RedisWorkflowRunStore({ client }), threads = new RedisThreadStore({ client });
    await client.command(["SET", runKeys("omega", "a")[0]!, "private-invalid-json"]);
    await client.command(["RPUSH", threadKey("omega", "a"), "private-invalid-json"]);
    await expect(runs.get("a")).rejects.toMatchObject({ name: "RedisStoreError", message: "Workflow run store get failed." });
    await expect(threads.load("a")).rejects.toMatchObject({ name: "RedisStoreError", message: "Thread store load failed." });
    const bad: RedisCommandClient = { command: async () => ({ reply: "private-invalid-reply" }) };
    await expect(new RedisWorkflowRunStore({ client: bad }).get("a")).rejects.toBeInstanceOf(RedisStoreError);
    await expect(new RedisWorkflowRunStore({ client: bad }).list()).rejects.toBeInstanceOf(RedisStoreError);
    await expect(new RedisWorkflowRunStore({ client: bad }).save(fixture())).rejects.toBeInstanceOf(RedisStoreError);
    await expect(new RedisThreadStore({ client: bad }).load("a")).rejects.toBeInstanceOf(RedisStoreError);
  });
});

type ParsedReply = { value: unknown; next: number };
function parseResp(buffer: Buffer, offset = 0): ParsedReply | undefined {
  const end = buffer.indexOf("\r\n", offset);
  if (end < 0) return undefined;
  const marker = buffer.toString("utf8", offset, offset + 1), line = buffer.toString("utf8", offset + 1, end);
  const next = end + 2;
  if (marker === "+") return { value: line, next };
  if (marker === "-") return { value: new Error("Redis test command failed"), next };
  if (marker === ":") return { value: Number(line), next };
  const length = Number(line);
  if (length === -1) return { value: null, next };
  if (marker === "$") {
    if (buffer.length < next + length + 2) return undefined;
    return { value: buffer.toString("utf8", next, next + length), next: next + length + 2 };
  }
  if (marker === "*") {
    const values: unknown[] = [];
    let cursor = next;
    for (let index = 0; index < length; index++) {
      const item = parseResp(buffer, cursor);
      if (!item) return undefined;
      values.push(item.value); cursor = item.next;
    }
    return { value: values, next: cursor };
  }
  throw new Error("Unsupported Redis test reply");
}
class RespClient implements RedisCommandClient {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly pending: { resolve(value: unknown): void; reject(error: Error): void }[] = [];
  private closed = false;
  constructor(private readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      try {
        while (this.pending.length) {
          const reply = parseResp(this.buffer);
          if (!reply) break;
          this.buffer = this.buffer.subarray(reply.next);
          const waiter = this.pending.shift()!;
          if (reply.value instanceof Error) waiter.reject(reply.value); else waiter.resolve(reply.value);
        }
      } catch { this.close(); }
    });
    socket.on("error", () => this.close());
    socket.on("close", () => this.close());
  }
  command(args: readonly string[]): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("Redis test connection closed"));
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.socket.write(`*${args.length}\r\n${args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join("")}`);
    });
  }
  close(): void {
    this.closed = true;
    for (const waiter of this.pending.splice(0)) waiter.reject(new Error("Redis test connection closed"));
    this.socket.destroy();
  }
}

describe.skipIf(!process.env.OMEGA_TEST_REDIS_URL)("Redis stores real RESP round trip", () => {
  it("round trips records, indexes, CAS claims, and limited Unicode threads against Redis", async () => {
    const url = new URL(process.env.OMEGA_TEST_REDIS_URL!);
    if (url.protocol !== "redis:") throw new Error("The Redis test URL must use redis:");
    const socket = createConnection({ host: url.hostname, port: Number(url.port || 6379) });
    const client = new RespClient(socket), prefix = `omega-test-${randomUUID()}`;
    const runs = new RedisWorkflowRunStore({ client, prefix }), threads = new RedisThreadStore({ client, prefix, maxMessages: 2 });
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = () => reject(new Error("Redis test connection failed"));
        socket.once("error", failed);
        socket.once("connect", () => { socket.off("error", failed); resolve(); });
      });
      if (url.password) await client.command(["AUTH", ...(url.username ? [decodeURIComponent(url.username)] : []), decodeURIComponent(url.password)]);
      if (url.pathname.length > 1) await client.command(["SELECT", url.pathname.slice(1)]);
      const initial = await runs.save(fixture("雪"));
      expect(await runs.get("雪")).toEqual(initial);
      await runs.save(fixture("later", "failed", later));
      expect((await runs.list()).map(({ id }) => id)).toEqual(["雪", "later"]);
      const claims = await Promise.all([0, 1].map(() => runs.saveIf("雪", (current) => current?.status === "waiting" ? fixture("雪", "succeeded") : undefined)));
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await runs.list("waiting")).toEqual([]);
      expect((await runs.list("succeeded")).map(({ id }) => id)).toEqual(["雪"]);
      await threads.append("session/雪", [...turn, { role: "user", content: "雪\r\n" }, { role: "assistant", content: "done" }]);
      expect(await threads.load("session/雪")).toEqual([{ role: "user", content: "雪\r\n" }, { role: "assistant", content: "done" }]);
      expect(await threads.load("other")).toEqual([]);
    } finally {
      try { await client.command(["DEL", ...new Set([...runKeys(prefix, "雪"), ...runKeys(prefix, "later"), threadKey(prefix, "session/雪")])]); }
      finally { client.close(); }
    }
  });
});
