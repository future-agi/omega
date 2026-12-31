import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTenantLeaseSqliteStore,
  createWorkQueue,
  createWorkQueueSqliteEventStore,
  type JsonObject,
} from "@omega/core";
import { startAgentServer, type AgentServerOptions } from "../agent-server.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { serveTokenDigest } from "../token.js";
import type { ServeMountContext } from "./types.js";
import {
  createSwarmHub,
  createSwarmMount,
  createSwarmPostgresStore,
  type SwarmHub,
  type SwarmMountOptions,
  type SwarmSharedStore,
} from "./swarm.js";

const payload = (value: string): JsonObject => ({ value });

function context(
  pathname: string,
  body: JsonObject,
  /** Null for a caller that the server found no identity for. */
  principal: ServeMountContext["principal"] | null = { kind: "token" },
): ServeMountContext {
  const req = Object.assign(Readable.from([JSON.stringify(body)]), {
    headers: {},
    socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as ServeMountContext["req"];
  const response = {
    headersSent: false,
    once: () => undefined,
    writeHead: () => undefined,
    write: () => true,
    end: () => undefined,
  };
  let answer: unknown;
  const result = {
    method: "POST",
    pathname,
    studioPage: false,
    req,
    res: response as unknown as ServeMountContext["res"],
    cors: {},
    tokenAccepted: true,
    principal: principal ?? undefined,
    upstream: { host: "127.0.0.1", port: 1, token: "test" },
    authorize: async () => undefined,
    authorizeAction: async () => undefined,
    draining: () => false,
    health: () => ({ status: 200, body: {} as never }),
    sendJson: (_status, value) => {
      answer = value;
    },
    sendError: (status, code, message) => {
      answer = { status, error: { code, message } };
    },
  } as ServeMountContext & { readonly answer?: unknown };
  Object.defineProperty(result, "answer", { get: () => answer });
  return result;
}

describe("swarm hub", () => {
  it("keeps one owner per shard and fences a stale owner after takeover", async () => {
    let now = 1_000;
    const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
    const first = createSwarmHub({
      leaseStore: store,
      ownerId: "server-a",
      shardCount: 1,
      now: () => now,
    });
    const second = createSwarmHub({
      leaseStore: store,
      ownerId: "server-b",
      shardCount: 1,
      now: () => now,
    });
    first.createSwarm("alpha", "shared-token");
    second.createSwarm("alpha", "shared-token");
    const lease = first.enqueue({
      swarmId: "alpha",
      nodeId: "node-a",
      subtaskId: "task-a",
      kind: "check",
      payload: payload("one"),
    });
    expect(() =>
      second.enqueue({
        swarmId: "alpha",
        nodeId: "node-b",
        subtaskId: "task-b",
        kind: "check",
        payload: payload("two"),
      }),
    ).toThrow(/shard/);
    const held = await first.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 });
    expect(held).toMatchObject({ item: { id: lease.item.id } });
    now += 31_000;
    second.createSwarm("alpha", "shared-token");
    expect(first.owns("alpha", 0, held!.fence)).toBe(false);
    expect(() =>
      first.complete({ swarmId: "alpha", leaseId: held!.leaseId, fence: held!.fence }),
    ).toThrow(/fence|shard/);
    first.close();
    second.close();
    store.close();
  });

  it("hands a worker only the answers its own member names, a page at a time, and takes a member's long input", async () => {
    const { mount, hub, close } = createSwarmMount({ operatorToken: "operator" });
    hub.createSwarm("alpha", "alpha-token");
    hub.createSwarm("beta", "beta-token");
    const member = { swarmId: "alpha", nodeId: "node-a", kind: "check", payload: {} };
    const leased = async (swarmId: string, subtaskId: string, payload: JsonObject) => {
      hub.enqueue({ ...member, swarmId, subtaskId, payload });
      const { leaseId, fence } = (await hub.lease({ swarmId, workerId: "w", waitMs: 0 }))!;
      return { swarmId, leaseId, fence };
    };
    const first = await leased("alpha", "task-a", {});
    hub.complete({ ...first, result: { artifact: "abcdef".repeat(2 << 20) } });
    const [{ sequence: answer }] = hub.results("alpha") as [{ sequence: number }];

    const meshInbox = [
      "one ",
      { answer, from: 1, to: 3 },
      { answer, from: 4, to: 10 },
      " and ",
      { answer, from: 0, to: 9 << 20 },
      { answer, from: 0, to: 1 },
    ];
    const joining = await leased("alpha", "join", { meshInbox });
    const page = hub.answers(joining);
    expect(page.map((text) => text.length)).toEqual([2, 6, 9 << 20]); // the third fills the page
    expect(page.slice(0, 2)).toEqual(["bc", "efabcd"]);
    expect(hub.answers({ ...joining, from: 3 })).toEqual(["a"]);

    // A member that names none reads none, whatever its worker asks for; nor does one of another swarm.
    const other = await leased("alpha", "other", { meshInbox: "text" });
    expect(hub.answers(other)).toEqual([]);
    const asked = context("/swarm/v1/answers", { ...other, slices: [{ answer, from: 0, to: 9 }] });
    asked.req.headers.authorization = "Bearer alpha-token";
    await mount.handle(asked);
    expect((asked as { answer?: unknown }).answer).toEqual({ texts: [] });
    expect(() => hub.answers({ ...joining, swarmId: "beta" })).toThrow("Unknown swarm lease");
    expect(() => hub.answers({ ...joining, fence: joining.fence + 1 })).toThrow();
    const foreign = await leased("beta", "join", { meshInbox });
    expect(() => hub.answers(foreign)).toThrow("is gone");
    hub.complete({ ...joining, result: { artifact: "joined" } });
    expect(() => hub.answers(joining)).toThrow("Unknown swarm lease");

    const long = context("/swarm/v1/swarms/alpha/enqueue", {
      ...member,
      subtaskId: "task-b",
      payload: { meshInbox: "x".repeat(2 << 20) },
    });
    await mount.handle(long);
    expect((long as { answer?: unknown }).answer).toMatchObject({ deduped: false });

    const refused = [
      context("/swarm/v1/swarms/%zz/enqueue", member),
      context("/swarm/v1/swarms/alpha/enqueue", { ...member, subtaskId: "c", nodeId: "node/b" }),
      context("/swarm/v1/swarms/alpha/enqueue", { ...member, subtaskId: "c", maxAttempts: -1 }),
    ];
    for (const request of refused) {
      await mount.handle(request);
      expect((request as { answer?: unknown }).answer).toMatchObject({ status: 400 });
    }
    close();
  });

  it("leases, renews, completes, and wakes a long poll when work is enqueued", async () => {
    const hub = createSwarmHub({ ownerId: "server-a", shardCount: 1 });
    hub.createSwarm("alpha", "swarm-token");
    const waiting = hub.lease({
      swarmId: "alpha",
      workerId: "worker-a",
      labels: { pool: "local" },
      waitMs: 2_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    hub.enqueue({
      swarmId: "alpha",
      nodeId: "node-a",
      subtaskId: "task-a",
      kind: "check",
      labels: { pool: "local" },
      payload: payload("one"),
    });
    const lease = await waiting;
    expect(lease?.item.labels).toEqual({ pool: "local" });
    const renewed = hub.renew({ swarmId: "alpha", leaseId: lease!.leaseId, fence: lease!.fence });
    expect(renewed.state).toBe("leased");
    const done = hub.complete({
      swarmId: "alpha",
      leaseId: lease!.leaseId,
      fence: lease!.fence,
      result: payload("done"),
    });
    expect(done.state).toBe("done");
    expect(hub.results("alpha")).toHaveLength(1);
    hub.close();
  });

  it("extends a lease on heartbeat without writing a durable event", async () => {
    let now = 1_000;
    const queue = createWorkQueue({ now: () => now });
    const hub = createSwarmHub({ ownerId: "server-a", shardCount: 1, queue, now: () => now });
    hub.createSwarm("alpha", "swarm-token");
    hub.enqueue({
      swarmId: "alpha",
      nodeId: "node-a",
      subtaskId: "task-a",
      kind: "check",
      payload: payload("one"),
    });
    const lease = await hub.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 });
    const logged = queue.listEvents().length;
    now += 10_000;
    const beat = hub.heartbeat({
      swarmId: "alpha",
      workerId: "worker-a",
      leases: [{ leaseId: lease!.leaseId, fence: lease!.fence }],
    });
    expect(beat).toEqual({ renewed: 1, lost: 0 });
    expect(queue.listEvents()).toHaveLength(logged);
    expect(queue.get(lease!.item.id)?.leaseExpiresAt).toBeGreaterThan(lease!.leaseExpiresAt);
    hub.close();
  });

  it("does not take over the run poll: a member leased there could never be settled", () => {
    const { mount, close } = createSwarmMount({ ownerId: "server-a" });
    expect(mount.matches(context("/runs/claim-next", {}))).toBe(false);
    close();
  });

  it("creates a swarm only for the operator, also when the hub holds no operator token", async () => {
    const { hub, mount, close } = createSwarmMount();
    const create = async (principal: ServeMountContext["principal"]) => {
      const request = context("/swarm/v1/swarms", { swarmId: "alpha", token: "t" }, principal);
      await mount.handle(request);
      return hub.authorize("alpha", "t");
    };
    expect(await create({ kind: "user", id: "user-1" } as ServeMountContext["principal"])).toBe(
      false,
    );
    expect(await create({ kind: "token" })).toBe(true);
    close();
  });

  it("re-leases a lone member whose worker stopped heartbeating", async () => {
    let now = 1_000;
    const queue = createWorkQueue({ now: () => now, leaseVisibilityMs: 1_000 });
    const hub = createSwarmHub({ ownerId: "server-a", shardCount: 1, queue, now: () => now });
    hub.createSwarm("alpha", "swarm-token");
    hub.enqueue({
      swarmId: "alpha",
      nodeId: "node-a",
      subtaskId: "task-a",
      kind: "check",
      payload: payload("one"),
    });
    const first = await hub.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 });
    expect(await hub.lease({ swarmId: "alpha", workerId: "worker-b", waitMs: 0 })).toBeUndefined();
    now += 1_001;
    const retried = await hub.lease({ swarmId: "alpha", workerId: "worker-b", waitMs: 0 });
    expect(retried?.item).toMatchObject({ id: first!.item.id, attempts: 1 });
    expect(() =>
      hub.progress({
        swarmId: "alpha",
        workerId: "worker-a",
        leaseId: first!.leaseId,
        fence: first!.fence,
        status: "running",
      }),
    ).toThrow(/Unknown swarm lease/u);
    hub.close();
  });

  it("keeps one member's latest progress for the worker holding its lease", async () => {
    let now = 1_000;
    const queue = createWorkQueue({ now: () => now });
    const hub = createSwarmHub({ ownerId: "server-a", shardCount: 1, queue, now: () => now });
    hub.createSwarm("alpha", "swarm-token");
    hub.enqueue({
      swarmId: "alpha",
      nodeId: "node-a",
      subtaskId: "task-a",
      kind: "check",
      payload: payload("one"),
    });
    const lease = (await hub.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 }))!;
    const held = {
      swarmId: "alpha",
      workerId: "worker-a",
      leaseId: lease.leaseId,
      fence: lease.fence,
    };
    hub.progress({
      ...held,
      status: "running",
      lastLine: `first\n${"x".repeat(300)}`,
      tokens: { input: 1, output: 2 },
    });
    now += 100;
    // Faster than a worker may send: answered, not stored.
    hub.progress({ ...held, status: "running", lastLine: "too soon" });
    expect(hub.progressOf("alpha")).toEqual([
      {
        swarmId: "alpha",
        taskId: "alpha/node-a/task-a",
        workerId: "worker-a",
        status: "running",
        lastLine: `first ${"x".repeat(194)}`,
        tokens: { input: 1, output: 2 },
        at: 1_000,
      },
    ]);
    now += 1_000;
    hub.progress({ ...held, status: "completed", toolName: "shell" });
    expect(hub.progressOf("alpha")).toMatchObject([
      { status: "completed", toolName: "shell", at: 2_100 },
    ]);
    expect(() => hub.progress({ ...held, fence: lease.fence + 1, status: "running" })).toThrow(
      /fence/u,
    );
    expect(() => hub.progress({ ...held, swarmId: "beta", status: "running" })).toThrow(
      /Unknown swarm lease/u,
    );
    hub.close();
  });

  it("stores a worker transcript and serves it only to its swarm", async () => {
    const { hub, mount, close } = createSwarmMount({ ownerId: "server-a" });
    hub.createSwarm("alpha", "swarm-token");
    hub.enqueue({
      swarmId: "alpha",
      nodeId: "node-a",
      subtaskId: "task-a",
      kind: "check",
      payload: payload("one"),
    });
    const lease = (await hub.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 }))!;
    const request = context("/swarm/v1/artifacts", {
      swarmId: "alpha",
      workerId: "worker-a",
      leaseId: lease.leaseId,
      fence: lease.fence,
      content: "the transcript",
    });
    Object.assign(request.req, { headers: { authorization: "Bearer swarm-token" } });
    await mount.handle(request);
    const stored = (request as unknown as { answer: { artifactId: string; sizeBytes: number } })
      .answer;
    expect(stored).toMatchObject({ artifactId: expect.stringMatching(/^sha256-/u), sizeBytes: 14 });
    expect(await hub.readTranscript("alpha", stored.artifactId)).toBe("the transcript");
    expect(await hub.readTranscript("beta", stored.artifactId)).toBeUndefined();
    close();
  });
});

describe("swarm hub placement", () => {
  it("leases an item only to a labelled worker that satisfies its requires labels", async () => {
    const hub = createSwarmHub({ ownerId: "server-a", shardCount: 1 });
    hub.createSwarm("alpha", "swarm-token");
    const enqueue = (subtaskId: string, labels: Record<string, string>) =>
      hub.enqueue({
        swarmId: "alpha",
        nodeId: "node-a",
        subtaskId,
        kind: "member",
        labels,
        payload: payload(subtaskId),
      });
    enqueue("gpu", { gpu: "a10" });
    expect(await hub.lease({ swarmId: "alpha", workerId: "bare-1", waitMs: 0 })).toBeUndefined();
    const cpu = { pool: "cpu" };
    expect(
      await hub.lease({ swarmId: "alpha", workerId: "cpu-1", labels: cpu, waitMs: 0 }),
    ).toBeUndefined();
    const gpu = await hub.lease({
      swarmId: "alpha",
      workerId: "gpu-1",
      labels: { gpu: "a10", pool: "gpu" },
      waitMs: 0,
    });
    expect(gpu?.item.subtaskId).toBe("gpu");
    enqueue("any", {});
    expect(
      (await hub.lease({ swarmId: "alpha", workerId: "cpu-1", labels: cpu, waitMs: 0 }))?.item
        .subtaskId,
    ).toBe("any");
    hub.close();
  });

  it("reports queued and leased demand grouped by requires labels", async () => {
    const hub = createSwarmHub({ ownerId: "server-a", shardCount: 2 });
    hub.createSwarm("alpha", "swarm-token");
    const enqueue = (subtaskId: string, labels: Record<string, string>) =>
      hub.enqueue({
        swarmId: "alpha",
        nodeId: `node-${subtaskId}`,
        subtaskId,
        kind: "member",
        labels,
        payload: payload(subtaskId),
      });
    enqueue("c", { gpu: "a10", zone: "us" });
    enqueue("d", { zone: "us", gpu: "a10" });
    await hub.lease({
      swarmId: "alpha",
      workerId: "w",
      labels: { gpu: "a10", zone: "us" },
      waitMs: 0,
    });
    enqueue("a", {});
    enqueue("b", {});
    const demand = [...hub.demand("alpha")].sort(
      (left, right) => Object.keys(left.requires).length - Object.keys(right.requires).length,
    );
    expect(demand).toEqual([
      { requires: {}, queued: 2, leased: 0 },
      { requires: { gpu: "a10", zone: "us" }, queued: 1, leased: 1 },
    ]);
    hub.close();
  });
});

const cleanups: (() => unknown)[] = [];
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "omega-swarm-shared-"));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const POSTGRES = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
const PSQL = process.env.OMEGA_TEST_PSQL?.trim() || "psql";
const SCHEMA = `omega_swarm_hub_${process.pid}_${Date.now().toString(36)}`;
let schemas = 0;

/** Stores that several servers open for themselves, as separate processes do. */
const STORES: readonly (readonly [string, boolean, () => SwarmSharedStore])[] = [
  [
    "SQLite files",
    true,
    () => ({
      leases: () =>
        createTenantLeaseSqliteStore({ databasePath: path.join(directory, "leases.sqlite") }),
      log: (streamId) =>
        createWorkQueueSqliteEventStore({
          databasePath: path.join(directory, "logs.sqlite"),
          streamId,
        }),
    }),
  ],
  [
    "PostgreSQL",
    POSTGRES !== "",
    () => {
      schemas += 1;
      return createSwarmPostgresStore({
        connectionString: POSTGRES,
        schema: `${SCHEMA}_${schemas}`,
      });
    },
  ],
];

describe.each(STORES)("swarm hubs of several servers on %s", (_name, available, openStore) => {
  let store: SwarmSharedStore;
  /** Each server's clock. */
  let clock: Record<string, number>;
  beforeEach(() => {
    if (!available) return;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    store = openStore();
    clock = {};
  });
  afterAll(() => {
    if (POSTGRES === "") return;
    const drop = Array.from(
      { length: schemas },
      (_, index) => `DROP SCHEMA IF EXISTS "${SCHEMA}_${index + 1}" CASCADE;`,
    ).join(" ");
    if (drop !== "")
      execFileSync(PSQL, ["-X", "-q", "-d", POSTGRES, "-c", drop], { stdio: "ignore" });
  });

  const server = (ownerId: string, options: SwarmMountOptions = {}) => {
    clock[ownerId] ??= 1_000_000;
    const made = createSwarmMount({
      shared: store,
      ownerId,
      operatorToken: "operator",
      now: () => clock[ownerId]!,
      ...options,
    });
    let open = true;
    const close = (): void => {
      if (open) made.close();
      open = false;
    };
    cleanups.push(close);
    const post = async (route: string, token: string, body: JsonObject = {}) => {
      const request = context(`/swarm/v1/${route}`, body, null);
      request.req.headers.authorization = `Bearer ${token}`;
      await made.mount.handle(request);
      return (request as { answer?: any }).answer;
    };
    return { ...made, hub: made.hub, close, post };
  };
  const pass = (ms: number): void => {
    for (const owner of Object.keys(clock)) clock[owner]! += ms;
  };
  const member = (subtaskId: string) => ({
    swarmId: "alpha",
    nodeId: "node-a",
    subtaskId,
    kind: "check",
    payload: payload(subtaskId),
  });
  const lease = async (hub: SwarmHub, workerId = "worker-a") => {
    const { leaseId, fence, item } = (await hub.lease({ swarmId: "alpha", workerId, waitMs: 0 }))!;
    return { held: { swarmId: "alpha", leaseId, fence }, item };
  };
  const log = () => {
    const events = store.log("omega-swarm-queue");
    try {
      return events.load();
    } finally {
      events.close?.();
    }
  };

  it.runIf(available)(
    "gives a shard one owner, and tells a worker at another server that its lease still holds",
    async () => {
      const a = server("server-a");
      const b = server("server-b");
      await a.post("swarms", "operator", { swarmId: "alpha", token: "swarm-token" });
      const { swarmId: _swarm, ...task } = member("task-a");
      expect(await b.post("swarms/alpha/enqueue", "operator", task)).toMatchObject({
        status: 409,
        error: { code: "shard_not_owned" },
      });
      await a.post("swarms/alpha/enqueue", "operator", task);

      const worker = { swarmId: "alpha", workerId: "worker-a" };
      // Server B knows the worker's token, though the swarm was made at server A.
      expect(await b.post("lease", "swarm-token", { ...worker, waitMs: 0 })).toMatchObject({
        status: 503,
        error: { code: "shard_not_owned" },
      });
      expect(await b.post("lease", "not-a-token", worker)).toMatchObject({ status: 401 });
      const { lease: held } = await a.post("lease", "swarm-token", { ...worker, waitMs: 0 });
      expect(held.item.subtaskId).toBe("task-a");

      const { leaseId, fence } = held;
      const beat = { ...worker, leases: [{ leaseId, fence }] };
      expect(await b.post("heartbeat", "swarm-token", beat)).toMatchObject({ status: 503 });
      expect(
        await b.post("complete", "swarm-token", { ...worker, leaseId, fence: fence + 1 }),
      ).toMatchObject({ status: 409 });
      expect(await a.post("heartbeat", "swarm-token", beat)).toEqual({ renewed: 1, lost: 0 });
      expect([a.hub.owns("alpha", 0), b.hub.owns("alpha", 0)]).toEqual([true, false]);
      expect(b.hub.demand("alpha")).toEqual([{ requires: {}, queued: 0, leased: 1 }]);
      expect(b.hub.busyWorkers("alpha")).toEqual(["worker-a"]);
    },
  );

  it.runIf(available)(
    "goes on at another server with the results, their order and the finished members",
    async () => {
      const a = server("server-a");
      const b = server("server-b");
      a.hub.createSwarm("alpha", "swarm-token");
      for (const id of ["one", "two", "three"]) a.hub.enqueue(member(id));
      const one = await lease(a.hub);
      a.hub.complete({ ...one.held, result: { artifact: "ONE" } });
      const seen = b.hub.results("alpha");
      expect(seen).toEqual(a.hub.results("alpha"));
      expect(seen).toMatchObject([{ status: "done", result: { artifact: "ONE" } }]);
      a.close();

      pass(1_000); // how long server B believed that A has the shard
      expect(b.hub.enqueue(member("one"))).toMatchObject({
        deduped: true,
        item: { state: "done" },
      });
      expect(b.hub.enqueue(member("two"))).toMatchObject({ deduped: true });
      for (const artifact of ["TWO", "THREE"])
        b.hub.complete({ ...(await lease(b.hub)).held, result: { artifact } });
      const later = b.hub.results("alpha", seen[0]!.sequence);
      expect(later.map(({ result }) => result?.artifact)).toEqual(["TWO", "THREE"]);
      const board = b.hub.queryMembers("alpha").members;
      expect(board.map(({ id, status }) => [id, status]).sort()).toEqual([
        ["node-a/one", "ok"],
        ["node-a/three", "ok"],
        ["node-a/two", "ok"],
      ]);

      // A server that starts later has the same, also when the finished members left the queue.
      pass(120_000);
      vi.advanceTimersByTime(1_000);
      expect(server("server-c").hub.results("alpha")).toEqual(b.hub.results("alpha"));
    },
  );

  it.runIf(available)(
    "takes over a dead server's running member by itself, once its worker had time to stop",
    async () => {
      const a = server("server-a");
      const b = server("server-b");
      a.hub.createSwarm("alpha", "swarm-token");
      a.hub.enqueue(member("task-a"));
      const old = await lease(a.hub);
      const asked = () => b.hub.lease({ swarmId: "alpha", workerId: "worker-b", waitMs: 0 });
      await expect(asked()).rejects.toThrow(/shard/u);

      clock["server-b"]! += 31_000; // server A renewed nothing
      vi.advanceTimersByTime(1_000);
      expect(b.hub.owns("alpha", 0)).toBe(true);
      expect(() => b.hub.complete(old.held)).toThrow(/fence|shard/u);
      expect(await asked()).toBeUndefined();
      clock["server-b"]! += 31_000;
      expect((await asked())?.item).toMatchObject({ id: old.item.id, attempts: 1 });
    },
  );

  it.runIf(available)(
    "refuses every write of a server that does not know that its shard was taken over",
    async () => {
      const a = server("server-a");
      const b = server("server-b");
      a.hub.createSwarm("alpha", "swarm-token");
      for (const id of ["one", "two"]) a.hub.enqueue(member(id));
      const { held } = await lease(a.hub);
      // By its own clock server A still has the shard, so only the store can refuse it.
      clock["server-b"]! += 31_000;
      b.hub.createSwarm("alpha", "swarm-token");
      const before = log();
      expect(before.at(-1)?.type).toBe("checkpoint");
      const writes: (() => unknown)[] = [
        () => a.hub.complete({ ...held, result: { artifact: "stale" } }),
        () => a.hub.renew(held),
        () => a.hub.fail({ ...held, error: "stale" }),
        () => a.hub.enqueue(member("three")),
        () => a.hub.lease({ swarmId: "alpha", workerId: "worker-c", waitMs: 0 }),
        () => a.hub.cancel("alpha", "alpha/node-a/two"),
      ];
      for (const write of writes)
        await expect((async () => write())()).rejects.toThrow(/shard|fence/u);
      expect(log()).toEqual(before);
      expect(b.hub.results("alpha")).toEqual([]);
      expect([a.hub.owns("alpha", 0), b.hub.owns("alpha", 0)]).toEqual([false, true]);
      expect(b.hub.enqueue(member("three")).deduped).toBe(false);
    },
  );

  it.runIf(available)(
    "refuses a write when the takeover comes between its check and its place in the log",
    async () => {
      const b = server("server-b");
      let meanwhile: (() => void) | undefined;
      const interrupted =
        <Args extends unknown[], Out>(write: (...args: Args) => Out) =>
        (...args: Args): Out => {
          const act = meanwhile;
          meanwhile = undefined;
          act?.();
          return write(...args);
        };
      const between: SwarmSharedStore = {
        leases: store.leases,
        log: (streamId) => {
          const inner = store.log(streamId);
          if (streamId !== "omega-swarm-queue") return inner;
          return {
            load: () => inner.load(),
            loadAfter: (seq) => inner.loadAfter!(seq),
            append: interrupted((event) => inner.append(event)),
            appendBatch: interrupted((events) => inner.appendBatch!(events)),
            replace: (events) => inner.replace!(events),
            ...(inner.appendIfCurrent === undefined
              ? {}
              : {
                  appendIfCurrent: interrupted((event, last) =>
                    inner.appendIfCurrent!(event, last),
                  ),
                }),
            close: () => inner.close?.(),
          };
        },
      };
      const a = server("server-a", { shared: between });
      a.hub.createSwarm("alpha", "swarm-token");
      a.hub.enqueue(member("one"));
      const { held } = await lease(a.hub);
      let after: ReturnType<typeof log> = [];
      meanwhile = () => {
        clock["server-b"]! += 31_000;
        b.hub.createSwarm("alpha", "swarm-token");
        after = log();
      };
      expect(() => a.hub.complete({ ...held, result: { artifact: "late" } })).toThrow(/shard/u);
      expect(after.at(-1)?.type).toBe("checkpoint");
      expect(log()).toEqual(after);
      expect(b.hub.demand("alpha")).toEqual([{ requires: {}, queued: 0, leased: 1 }]);
    },
  );

  it.runIf(available)("opens nothing for a server that nobody uses for a swarm", async () => {
    const leases = vi.fn(store.leases);
    const made = createSwarmMount({ shared: { ...store, leases }, operatorToken: "operator" });
    cleanups.push(() => made.close());
    const ask = async (route: string, token?: string, body: JsonObject = {}) => {
      const request = context(`/swarm/v1/${route}`, body, null);
      if (token !== undefined) request.req.headers.authorization = `Bearer ${token}`;
      await made.mount.handle(request);
      return (request as { answer?: any }).answer;
    };
    for (const route of ["lease", "heartbeat", "swarms", "swarms/alpha/enqueue"])
      expect(await ask(route)).toMatchObject({ status: 401 });
    expect(await ask("swarms", "not-a-token")).toMatchObject({ status: 401 });
    expect([leases.mock.calls.length, vi.getTimerCount()]).toEqual([0, 0]);
    expect(await ask("swarms", "operator", { swarmId: "alpha" })).toMatchObject({
      swarmId: "alpha",
    });
    expect([leases.mock.calls.length, vi.getTimerCount() > 0]).toEqual([1, true]);
  });

  it.runIf(available)(
    "says that a transcript is not here when another server keeps it",
    async () => {
      const [a, b] = ["server-a", "server-b"].map((ownerId) =>
        server(ownerId, { databasePath: path.join(directory, `${ownerId}.sqlite`) }),
      ) as [ReturnType<typeof server>, ReturnType<typeof server>];
      a.hub.createSwarm("alpha", "swarm-token");
      a.hub.enqueue(member("one"));
      const { held } = await lease(a.hub);
      const { artifactId } = await a.hub.storeTranscript({
        ...held,
        workerId: "worker-a",
        content: "what the member did",
      });
      expect(await a.hub.readTranscript("alpha", artifactId)).toBe("what the member did");
      expect(await b.hub.readTranscript("alpha", artifactId)).toBeUndefined();
    },
  );

  it.runIf(available)("obeys a control that was given at another server", async () => {
    const a = server("server-a");
    const b = server("server-b");
    a.hub.createSwarm("alpha", "swarm-token");
    a.hub.enqueue(member("one"));
    const control = (hub: SwarmHub, action: "hold" | "release" | "steer" | "stop") =>
      hub.control({
        swarmId: "alpha",
        scope: action === "steer" ? "member" : "swarm",
        action,
        actor: "op",
        ...(action === "steer" ? { targetId: "one", note: "look at the logs" } : {}),
      });
    const next = () => a.hub.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 });
    control(b.hub, "steer");
    control(b.hub, "hold");
    pass(250);
    expect(await next()).toBeUndefined();
    control(b.hub, "release");
    pass(250);
    expect((await next())?.item).toMatchObject({
      subtaskId: "one",
      steerNotes: [{ note: "look at the logs", from: "op" }],
    });
    control(b.hub, "stop");
    expect(() => a.hub.enqueue(member("two"))).toThrow(/stopped/u);
    vi.advanceTimersByTime(1_000);
    expect(b.hub.results("alpha")).toMatchObject([
      { status: "failed", error: "stopped_by_operator" },
    ]);
    const receipts = a.hub.receipts("alpha");
    expect(receipts.map(({ action }) => action)).toEqual(["steer", "hold", "release", "stop"]);
    for (const [index, receipt] of receipts.entries())
      expect(receipt.previousHash).toBe(receipts[index - 1]?.hash ?? null);

    a.close();
    pass(1_000);
    expect(() => b.hub.enqueue(member("two"))).toThrow(/stopped/u);
  });

  it.runIf(available)(
    "lets each server run its own swarm on the one log, and replaces a token everywhere",
    async () => {
      const a = server("server-a");
      const b = server("server-b");
      a.hub.createSwarm("alpha", "alpha-token");
      b.hub.createSwarm("beta", "beta-token");
      for (let index = 0; index < 5; index += 1)
        for (const [hub, swarmId] of [
          [a.hub, "alpha"],
          [b.hub, "beta"],
        ] as const) {
          hub.enqueue({ ...member(`m-${index}`), swarmId });
          const held = (await hub.lease({ swarmId, workerId: "w", waitMs: 0 }))!;
          const { leaseId, fence } = held;
          hub.complete({ swarmId, leaseId, fence, result: { artifact: `${swarmId}-${index}` } });
        }
      const expected = [0, 1, 2, 3, 4];
      for (const { hub } of [a, b])
        for (const swarmId of ["alpha", "beta"])
          expect(hub.results(swarmId).map(({ result }) => result?.artifact)).toEqual(
            expected.map((index) => `${swarmId}-${index}`),
          );

      expect(b.hub.authorize("alpha", "alpha-token")).toBe(true);
      expect(b.hub.authorize("alpha", "beta-token")).toBe(false);
      b.hub.createSwarm("alpha", "new-token");
      expect(a.hub.authorize("alpha", "new-token")).toBe(true);
      expect(a.hub.authorize("alpha", "alpha-token")).toBe(false);
      expect(() => a.hub.createSwarm("alpha")).toThrow(/already has a token/u);
    },
  );

  it.runIf(available)("keeps large answers, and text that a database refuses", async () => {
    const a = server("server-a");
    a.hub.createSwarm("alpha", "swarm-token");
    const artifacts = ["a", "b", "c"].map((letter) => letter.repeat(9 << 20));
    artifacts.push("it's 100% \\u0000 $1 \u0000 \n \ud83d end");
    for (const [index, artifact] of artifacts.entries()) {
      a.hub.enqueue(member(`m-${index}`));
      a.hub.complete({ ...(await lease(a.hub)).held, result: { artifact } });
    }
    // More than one log of state: a server that starts now reads them all.
    const kept = server("server-b").hub.results("alpha");
    expect(kept.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4]);
    expect(kept.slice(0, 3).map(({ result }) => (result?.artifact as string).length)).toEqual(
      artifacts.slice(0, 3).map(({ length }) => length),
    );
    expect(kept[3]!.result?.artifact).toMatch(/^it's 100% \\u0000 \$1 .+ end$/su);
  });

  it.runIf(available)(
    "finishes a swarm that an earlier server left in its local file",
    async () => {
      const databasePath = path.join(directory, "runs.swarm.sqlite");
      const before = createSwarmHub({ databasePath, ownerId: "server-old" });
      before.createSwarm("alpha", "swarm-token");
      before.enqueue(member("left"));
      before.close();
      const warned: string[] = [];
      const open = () => {
        const made = createSwarmMount(
          { databasePath, shared: store, ownerId: "server-a" },
          (line) => warned.push(line),
        );
        cleanups.push(() => made.close());
        return made;
      };
      const first = open();
      expect(warned).toEqual([expect.stringContaining("The local swarm file has work left")]);
      first.hub.complete((await lease(first.hub)).held);
      first.close();
      const second = open();
      expect(warned).toHaveLength(1);
      second.hub.createSwarm("alpha", "swarm-token");
      second.hub.enqueue(member("shared"));
      expect(log().length).toBeGreaterThan(0);
    },
  );
});

it("refuses a shared store beside a queue of the caller", () => {
  const shared = STORES[0]![2]();
  expect(() => createSwarmHub({ shared, queue: createWorkQueue() })).toThrow(/not both/u);
  expect(existsSync(path.join(directory, "logs.sqlite"))).toBe(false);
});

describe("swarm approvers behind the real server", () => {
  const TOKEN = "synthetic-swarm-approver-token-000000000000000";
  const authenticate: NonNullable<AgentServerOptions["authenticate"]> = ({ headers }) => {
    const user = headers["x-fixture-user"];
    if (user === "broken") throw new Error("no sign-in now");
    return typeof user === "string" ? { kind: "user", id: user } : null;
  };
  const caller =
    (origin: string) =>
    async (route: string, headers: Record<string, string>, method = "POST", body: object = {}) => {
      const response = await fetch(`${origin}/swarm/v1/swarms${route}`, {
        method,
        headers: { "content-type": "application/json", ...headers },
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as any };
    };
  const operator = { authorization: `Bearer ${TOKEN}` };
  const as = (user: string) => ({ "x-fixture-user": user });

  async function front(approvers?: readonly string[]) {
    const upstream = createServer((_req, res) => res.writeHead(404).end("{}"));
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
      upstream.closeAllConnections();
      upstream.close();
    });
    const swarm = createSwarmMount({
      ownerId: "server-a",
      operatorToken: TOKEN,
      authenticate,
      ...(approvers === undefined ? {} : { approvers }),
    });
    cleanups.push(() => swarm.close());
    const server = await startFrontServer({
      host: "127.0.0.1",
      port: 0,
      tokenDigest: serveTokenDigest(TOKEN),
      upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: TOKEN },
      origins: new ServeOriginPolicy([]),
      studioPage: false,
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
      draining: () => false,
      authenticate,
      mounts: [swarm.mount],
      env: {},
    });
    cleanups.push(() => server.close(100));
    const call = caller(`http://127.0.0.1:${server.port}`);
    await call("", operator, "POST", { swarmId: "alpha", token: "swarm-token" });
    return call;
  }

  it("lets a named user and the operator control a swarm, and nobody else", async () => {
    const call = await front(["ada", "service:deploy", "dispatch:job"]);
    expect(await call("/alpha/hold", as("ada"))).toMatchObject({
      status: 200,
      body: { status: "delivered", receipt: { actor: "ada" } },
    });
    expect(await call("/alpha/release", operator)).toMatchObject({
      status: 200,
      body: { receipt: { actor: "operator" } },
    });
    expect((await call("/alpha/hold", as("bob"))).status).toBe(403);
    // Neither a failed sign-in, nor a worker, nor a name that no user may have.
    for (const headers of [
      {},
      as("broken"),
      as("service:deploy"),
      as("dispatch:job"),
      { authorization: "Bearer swarm-token" },
    ])
      expect((await call("/alpha/hold", headers)).status).toBe(401);
    expect((await call("/alpha/receipts", as("bob"), "GET")).status).toBe(403);
    const { body } = await call("/alpha/receipts", as("ada"), "GET");
    expect(body.receipts.map(({ actor }: { actor: string }) => actor)).toEqual(["ada", "operator"]);
    // An approver controls a swarm; making one and giving it work stays with the operator.
    expect((await call("", as("ada"), "POST", { swarmId: "beta" })).status).toBe(401);
    expect((await call("/alpha/enqueue", as("ada"))).status).toBe(401);
  });

  it("knows only the operator when nobody is named", async () => {
    const call = await front();
    expect((await call("/alpha/hold", as("ada"))).status).toBe(401);
    expect((await call("/alpha/hold", operator)).status).toBe(200);
  });

  it("gets the list from omega serve, which refuses one that is not a list of users", async () => {
    const options: AgentServerOptions = {
      projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
      token: TOKEN,
      port: 0,
      storePath: path.join(directory, "runs.sqlite"),
      env: {},
      authenticate,
    };
    for (const swarmApprovers of ["ada", ["ada", ""], [7]])
      await expect(
        startAgentServer({ ...options, swarmApprovers } as unknown as AgentServerOptions),
      ).rejects.toThrow("swarmApprovers must be a list of user ids");
    const server = await startAgentServer({ ...options, swarmApprovers: ["ada"] });
    cleanups.push(() => server.close());
    const call = caller(server.url);
    await call("", operator, "POST", { swarmId: "alpha", token: "swarm-token" });
    expect(await call("/alpha/hold", as("ada"))).toMatchObject({
      status: 200,
      body: { receipt: { actor: "ada" } },
    });
    expect((await call("/alpha/release", as("bob"))).status).toBe(403);
  });
});

it("keeps the members it runs when it takes over a shard of another server", async () => {
  let now = 1_000_000;
  const directory = mkdtempSync(path.join(tmpdir(), "omega-swarm-takeover-"));
  const shared = {
    leases: () => createTenantLeaseSqliteStore({ databasePath: path.join(directory, "leases") }),
    log: (streamId: string) =>
      createWorkQueueSqliteEventStore({
        databasePath: path.join(directory, streamId.replaceAll("/", "-")),
      }),
  };
  const open = (ownerId: string) => createSwarmHub({ shared, ownerId, now: () => now });
  const [a, b] = [open("a"), open("b")];
  try {
    a.createSwarm("alpha", "token-a");
    b.createSwarm("beta", "token-b");
    b.enqueue({ swarmId: "beta", nodeId: "n", subtaskId: "m", kind: "work", payload: {} });
    const held = (await b.lease({ swarmId: "beta", workerId: "w", waitMs: 0 }))!;
    const leases = [{ leaseId: held.leaseId, fence: held.fence }];
    const beat = () => b.heartbeat({ swarmId: "beta", workerId: "w", leases });
    for (const step of [10_000, 10_000]) {
      now += step;
      expect(beat()).toMatchObject({ renewed: 1 });
    }
    a.close();
    b.createSwarm("alpha", "token-a");
    now += 15_000;
    expect(beat()).toMatchObject({ renewed: 1, lost: 0 });
  } finally {
    b.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
