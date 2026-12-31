import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentReference } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSwarmSecretBroker } from "@omega/core";
import { SwarmDatabase } from "../swarm-state.js";
import {
  cardJoinKeyring,
  createMemorySwarmIdentityStore,
  createSwarmIdentity,
  type SwarmPostgresClient,
  type SwarmScopePath,
} from "./identity.js";
import {
  SWARM_PAUSE_RETRY_MS,
  SWARM_REQUEST_KINDS,
  createMemorySwarmStopStore,
  createPostgresSwarmStopStore,
  createSqliteSwarmStopStore,
  createSwarmKillSwitch,
  verifySwarmStopReceipts,
  type SwarmKillSwitch,
  type SwarmKillSwitchOptions,
  type SwarmPlacedWorker,
  type SwarmRequestKind,
  type SwarmStopScope,
  type SwarmStopStore,
} from "./kill-switch.js";

const START = 1_800_000_000_000;
const ORG = "org-a";
const HERE: SwarmScopePath = {
  orgId: ORG,
  swarmId: "swarm-1",
  squadId: "squad-1",
  workerId: "worker-1",
};
const ASHA: AgentReference = { id: "asha", kind: "human" };
const BEN: AgentReference = { id: "ben", kind: "human" };

const ORG_SCOPE: SwarmStopScope = { level: "org", orgId: ORG };
const SWARM_SCOPE: SwarmStopScope = { level: "swarm", orgId: ORG, swarmId: "swarm-1" };
const SQUAD_SCOPE: SwarmStopScope = {
  level: "squad",
  orgId: ORG,
  swarmId: "swarm-1",
  squadId: "squad-1",
};
const WORKER_SCOPE: SwarmStopScope = {
  level: "worker",
  orgId: ORG,
  swarmId: "swarm-1",
  workerId: "worker-1",
};

/** For each level: its scope, the workers below it, and the nearest workers that are not. */
const LEVELS: readonly (readonly [
  string,
  SwarmStopScope,
  readonly Partial<SwarmScopePath>[],
  readonly Partial<SwarmScopePath>[],
])[] = [
  [
    "org",
    ORG_SCOPE,
    [{}, { workerId: "worker-2" }, { squadId: "squad-2" }, { swarmId: "swarm-2" }],
    [{ orgId: "org-b" }],
  ],
  [
    "swarm",
    SWARM_SCOPE,
    [{}, { workerId: "worker-2" }, { squadId: "squad-2" }],
    [{ swarmId: "swarm-2" }, { orgId: "org-b" }],
  ],
  [
    "squad",
    SQUAD_SCOPE,
    [{}, { workerId: "worker-2" }],
    [
      { squadId: "squad-2", workerId: "worker-3" },
      { swarmId: "swarm-2" },
      { workerId: "squad-1", squadId: "squad-2" },
    ],
  ],
  [
    "worker",
    WORKER_SCOPE,
    [{}],
    [
      { workerId: "worker-2" },
      { swarmId: "swarm-2" },
      { squadId: "worker-1", workerId: "worker-2" },
    ],
  ],
];

const covers = (scope: SwarmStopScope, worker: SwarmScopePath): boolean =>
  Object.entries(scope).every(([key, id]) => key === "level" || Reflect.get(worker, key) === id);
const code = (value: string) => expect.objectContaining({ code: value });

function hub(store: SwarmStopStore, changes: Partial<SwarmKillSwitchOptions> = {}) {
  const clock = { now: START };
  const placed: SwarmPlacedWorker[] = [];
  const destroyed: string[] = [];
  const revoked: string[] = [];
  const kill = createSwarmKillSwitch({
    store,
    now: () => clock.now,
    workersIn: (scope) => placed.filter((worker) => covers(scope, worker)),
    revokeSession: async ({ workerId }) => revoked.push(workerId) > 0,
    secrets: () => undefined,
    onDestroySandbox: ({ sandboxRef }) => void destroyed.push(sandboxRef),
    ...changes,
  });
  const place = async (worker: Partial<SwarmPlacedWorker> = {}): Promise<SwarmPlacedWorker> => {
    const path = { ...HERE, ...worker };
    const { epoch } = await kill.check(path);
    const sandbox = { sandboxRef: `sbx-${path.workerId}`, epoch, ...path };
    placed.push(sandbox);
    return sandbox;
  };
  return { kill, clock, placed, destroyed, revoked, place };
}

/** Which request kinds the worker may make now, and why not the others. */
async function answers(kill: SwarmKillSwitch, worker: SwarmPlacedWorker) {
  const out: Record<string, string> = {};
  for (const kind of SWARM_REQUEST_KINDS)
    out[kind] = await kill.assertAllowed(worker, kind).then(
      () => "allowed",
      (error: { code: string; status: number }) => `${error.status} ${error.code}`,
    );
  return out;
}
const everyKind = (answer: string) =>
  Object.fromEntries(SWARM_REQUEST_KINDS.map((kind) => [kind, answer]));

const POSTGRES = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
type PgPool = SwarmPostgresClient & { end(): Promise<void> };
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Two stores on one database, as two hubs of one deployment have them. */
type Stores = () => Promise<readonly [SwarmStopStore, SwarmStopStore]>;

const sqliteStores: Stores = async () => {
  const folder = mkdtempSync(join(tmpdir(), "omega-swarm-stop-"));
  const databases = [0, 1].map(() => new SwarmDatabase(join(folder, "hub.sqlite")));
  cleanups.push(() => {
    for (const database of databases) database.close();
    rmSync(folder, { recursive: true, force: true });
  });
  return [createSqliteSwarmStopStore(databases[0]!), createSqliteSwarmStopStore(databases[1]!)];
};
const memoryStores: Stores = async () => {
  const store = createMemorySwarmStopStore();
  return [store, store];
};
let schemas = 0;
/** Pools on a new, empty schema. */
async function postgresPools(count: number): Promise<readonly PgPool[]> {
  const require = createRequire(new URL("../../../../../studio/package.json", import.meta.url));
  const { Pool } = require("pg") as { readonly Pool: new (config: object) => PgPool };
  const schema = `omega_swarm_stop_${process.pid}_${Date.now().toString(36)}_${++schemas}`;
  const admin = new Pool({ connectionString: POSTGRES, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`, []);
  const pools = Array.from(
    { length: count },
    () => new Pool({ connectionString: POSTGRES, max: 4, options: `-c search_path=${schema}` }),
  );
  cleanups.push(async () => {
    for (const pool of pools) await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`, []);
    await admin.end();
  });
  return pools;
}
const postgresStores: Stores = async () => {
  const pools = await postgresPools(2);
  return [createPostgresSwarmStopStore(pools[0]!), createPostgresSwarmStopStore(pools[1]!)];
};

const adapters: readonly (readonly [string, Stores, boolean])[] = [
  ["SQLite file", sqliteStores, true],
  ["memory", memoryStores, true],
  ["PostgreSQL", postgresStores, POSTGRES !== ""],
];

describe.each(adapters)("the kill switch on a %s store", (_name, stores, runs) => {
  it.skipIf(!runs).each(LEVELS)(
    "a stop at %s scope refuses every request below it on every hub, and none beside it",
    async (_level, scope, below, beside) => {
      const [one, two] = await stores();
      const { kill, place } = hub(one);
      const other = hub(two).kill;
      const stopped = await Promise.all(below.map(place));
      const running = await Promise.all(beside.map(place));
      for (const worker of [...stopped, ...running])
        expect(await answers(other, worker)).toEqual(everyKind("allowed"));

      const { epoch, mode } = await kill.stop({ scope, by: ASHA, confirmed: true });
      expect(mode).toBe("stopped");
      for (const worker of stopped) {
        expect(await other.check(worker)).toEqual({ epoch, stopped: true });
        expect(await answers(other, worker)).toEqual(everyKind("401 scope_stopped"));
      }
      for (const worker of running) {
        expect(await other.check(worker)).toEqual({ epoch: 0, stopped: false });
        expect(await answers(other, worker)).toEqual(everyKind("allowed"));
      }
    },
  );

  it.skipIf(!runs)("keeps a worker from before a stop out after the resume", async () => {
    const { kill, place } = hub((await stores())[0]);
    const zombie = await place();
    let last = 0;
    for (const scope of [WORKER_SCOPE, SQUAD_SCOPE, SWARM_SCOPE, ORG_SCOPE, WORKER_SCOPE]) {
      const before = await place();
      const { version } = await kill.stop({ scope, by: ASHA, confirmed: true });
      const { epoch } = await kill.check(HERE);
      expect(epoch).toBeGreaterThan(last);
      last = epoch;
      await kill.resume({ scope, by: ASHA, version });
      expect(await kill.check(HERE)).toEqual({ epoch, stopped: false });
      expect(await answers(kill, before)).toEqual(everyKind("401 stale_epoch"));
      expect(await answers(kill, await place())).toEqual(everyKind("allowed"));
    }
    expect(await answers(kill, zombie)).toEqual(everyKind("401 stale_epoch"));
  });

  it.skipIf(!runs)("holds a stopped worker that is moved to another squad", async () => {
    const { kill, place } = hub((await stores())[0]);
    await kill.stop({ scope: WORKER_SCOPE, by: ASHA });
    const moved = await place({ squadId: "squad-2" });
    expect(await answers(kill, moved)).toEqual(everyKind("401 scope_stopped"));
  });

  it.skipIf(!runs)("holds only claims and model calls in a pause, and ends nothing", async () => {
    const { kill, place, destroyed, revoked } = hub((await stores())[0]);
    await kill.stop({ scope: SWARM_SCOPE, by: ASHA, confirmed: true });
    await kill.resume({ scope: SWARM_SCOPE, by: ASHA, version: 1 });
    await kill.settled();
    const worker = await place();
    const before = await kill.check(worker);
    for (const [, scope] of LEVELS) {
      const { version, epoch } = await kill.status(scope);
      const paused = await kill.pause({ scope, by: ASHA });
      expect(paused).toMatchObject({ mode: "paused", epoch });
      expect(paused.version).toBeGreaterThan(version);
      expect(await kill.check(worker)).toEqual(before);
      expect(await answers(kill, worker)).toEqual({
        ...everyKind("allowed"),
        claim: "429 scope_paused",
        model: "429 scope_paused",
      });
      await expect(kill.assertAllowed(worker, "claim")).rejects.toMatchObject({
        retryAfterMs: SWARM_PAUSE_RETRY_MS,
      });
      await kill.resume({ scope, by: BEN, version: paused.version });
      expect(await answers(kill, worker)).toEqual(everyKind("allowed"));
    }
    await kill.settled();
    expect([destroyed, revoked]).toEqual([[], []]);
  });

  it.skipIf(!runs)("stores every one of many stops made together in one chain", async () => {
    const [one, two] = await stores();
    const hubs = [hub(one).kill, hub(two).kill];
    const stops = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        hubs[index % 2]!.stop({
          scope: index % 3 === 0 ? SWARM_SCOPE : { ...WORKER_SCOPE, workerId: `worker-${index}` },
          by: { id: `person-${index}`, kind: "human" },
          confirmed: true,
        }),
      ),
    );
    expect(new Set(stops.map(({ epoch }) => epoch)).size).toBe(12);
    const receipts = await hubs[0]!.receipts(ORG);
    expect(receipts.map(({ seq }) => seq)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(new Set(receipts.map(({ actor }) => actor)).size).toBe(12);
    expect(verifySwarmStopReceipts(receipts)).toBe(true);
    expect(verifySwarmStopReceipts(await hubs[1]!.receipts(ORG, 5), receipts[4])).toBe(true);
    expect((await hubs[0]!.check(HERE)).stopped).toBe(true);
  });

  it.skipIf(!runs)("never lifts a stop the resuming person has not seen", async () => {
    const [one, two] = await stores();
    const hubs = [hub(one).kill, hub(two).kill] as const;
    for (let round = 0; round < 8; round += 1) {
      const seen = await hubs[0].stop({ scope: SWARM_SCOPE, by: ASHA, confirmed: true });
      const [resumed, second] = await Promise.allSettled([
        hubs[0].resume({
          scope: SWARM_SCOPE,
          by: ASHA,
          version: seen.version,
          confirmed: true,
        }),
        hubs[1].stop({ scope: SWARM_SCOPE, by: BEN, confirmed: true }),
      ]);
      expect(second.status).toBe("fulfilled");
      if (resumed.status === "rejected") expect(resumed.reason).toEqual(code("version_stale"));
      const now = await hubs[0].status(SWARM_SCOPE);
      expect(now).toMatchObject({ mode: "stopped", last: { actor: "ben" } });
      await hubs[0].resume({
        scope: SWARM_SCOPE,
        by: BEN,
        version: now.version,
        confirmed: true,
      });
    }
  });

  it.skipIf(!runs)("asks for --yes before one person lifts another one's stop", async () => {
    const { kill } = hub((await stores())[0]);
    const resume = (by: AgentReference, version: number, confirmed?: boolean) =>
      kill.resume({
        scope: SQUAD_SCOPE,
        by,
        version,
        ...(confirmed === undefined ? {} : { confirmed }),
      });
    const own = await kill.stop({ scope: SQUAD_SCOPE, by: ASHA });
    await expect(resume(BEN, own.version)).rejects.toEqual(code("confirmation_required"));
    await expect(resume(BEN, own.version, false)).rejects.toEqual(code("confirmation_required"));
    expect(await kill.status(SQUAD_SCOPE)).toMatchObject({ mode: "stopped" });
    await expect(resume(ASHA, own.version)).resolves.toMatchObject({ mode: "running" });

    // Ben's stop counts too, though Asha stopped the scope again after it.
    await kill.stop({ scope: SQUAD_SCOPE, by: BEN });
    const both = await kill.stop({ scope: SQUAD_SCOPE, by: ASHA });
    await expect(resume(ASHA, both.version)).rejects.toEqual(code("confirmation_required"));
    await expect(resume(ASHA, both.version, true)).resolves.toMatchObject({ mode: "running" });
    const again = await kill.stop({ scope: SQUAD_SCOPE, by: ASHA });
    await expect(resume(ASHA, again.version)).resolves.toMatchObject({ mode: "running" });
  });

  it.skipIf(!runs)("writes nothing for a control that changes nothing", async () => {
    const { kill } = hub((await stores())[0]);
    expect(await kill.resume({ scope: SQUAD_SCOPE, by: ASHA, version: 0 })).toEqual({
      scope: SQUAD_SCOPE,
      mode: "running",
      epoch: 0,
      version: 0,
    });
    await kill.pause({ scope: SQUAD_SCOPE, by: ASHA });
    await kill.pause({ scope: SQUAD_SCOPE, by: BEN });
    const first = await kill.stop({ scope: SQUAD_SCOPE, by: ASHA, reason: "runs away" });
    const second = await kill.stop({ scope: SQUAD_SCOPE, by: ASHA, reason: "again" });
    expect([second.epoch, second.version]).toEqual([first.epoch, first.version]);
    await expect(kill.pause({ scope: SQUAD_SCOPE, by: ASHA })).rejects.toEqual(
      code("scope_stopped"),
    );
    const receipts = await kill.receipts(ORG);
    expect(receipts.map(({ action }) => action)).toEqual(["pause", "stop"]);
    expect(receipts[1]).toMatchObject({
      scope: SQUAD_SCOPE,
      epoch: 2,
      actor: "asha",
      reason: "runs away",
      at: new Date(START).toISOString(),
      previousHash: receipts[0]!.hash,
    });
  });

  it.skipIf(!runs)("destroys each sandbox once, also when two hubs enforce together", async () => {
    const [one, two] = await stores();
    const first = hub(one);
    const second = hub(two, { workersIn: () => first.placed });
    for (const workerId of ["worker-1", "worker-2", "worker-3"]) await first.place({ workerId });
    await first.place({ swarmId: "swarm-2", workerId: "beside" });
    const { epoch, enforcement } = await first.kill.stop({
      scope: SWARM_SCOPE,
      by: ASHA,
      confirmed: true,
    });
    await Promise.all([enforcement, second.kill.enforce(SWARM_SCOPE)]);
    await second.kill.enforce(ORG_SCOPE);
    expect([...first.destroyed, ...second.destroyed].sort()).toEqual([
      "sbx-worker-1",
      "sbx-worker-2",
      "sbx-worker-3",
    ]);
    const stops = await second.kill.sandboxStops(ORG);
    expect(stops).toHaveLength(3);
    expect(stops[0]).toEqual({
      worker: { ...HERE, sandboxRef: "sbx-worker-1", epoch: 0 },
      stopEpoch: epoch,
      state: "destroyed",
      attempts: 1,
      updatedAt: START,
    });
  });

  it.skipIf(!runs)("tries a failed or abandoned destruction again", async () => {
    const [one, two] = await stores();
    const first = hub(one, { onDestroySandbox: () => Promise.reject(new Error("provider away")) });
    const worker = await first.place();
    const { enforcement } = await first.kill.stop({ scope: SQUAD_SCOPE, by: ASHA });
    expect(await enforcement).toMatchObject({
      fenced: 1,
      destroyed: 0,
      failures: [{ step: "destroy-sandbox", worker, error: new Error("provider away") }],
    });
    expect(await first.kill.sandboxStops(ORG)).toMatchObject([{ state: "failed", attempts: 1 }]);

    // A hub that crashed after its claim leaves it open until its time is over.
    expect(await one.claimSandbox(worker, 1, START, START + 60_000)).toBe(true);
    const second = hub(two, { workersIn: () => [worker] });
    second.clock.now = START + 59_999;
    expect(await second.kill.enforce(ORG_SCOPE)).toMatchObject({ destroyed: 0, failures: [] });
    second.clock.now += 1;
    expect(await second.kill.enforce(ORG_SCOPE)).toMatchObject({ destroyed: 1 });
    expect(await second.kill.sandboxStops(ORG)).toMatchObject([
      { state: "destroyed", attempts: 3 },
    ]);
  });

  it.skipIf(!runs)("is in force on another hub within a second, with 1,000 workers", async () => {
    const [one, two] = await stores();
    const workers = Array.from({ length: 1_000 }, (_, index) => ({
      ...HERE,
      workerId: `worker-${index}`,
      sandboxRef: `sbx-${index}`,
      epoch: 0,
    }));
    const { kill } = hub(one, { workersIn: () => workers });
    const other = hub(two).kill;
    await other.check(HERE);
    const startedAt = performance.now();
    await kill.stop({ scope: ORG_SCOPE, by: ASHA, confirmed: true });
    await expect(other.assertAllowed(workers[999]!, "settle")).rejects.toEqual(
      code("scope_stopped"),
    );
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    await kill.settled();
  });
});

it.skipIf(POSTGRES === "")(
  "lets many hubs start together on an empty PostgreSQL schema",
  async () => {
    for (let round = 0; round < 5; round += 1) {
      const pools = await postgresPools(8);
      const states = await Promise.all(
        pools.map((pool) => hub(createPostgresSwarmStopStore(pool)).kill.check(HERE)),
      );
      expect(states).toEqual(pools.map(() => ({ epoch: 0, stopped: false })));
    }
  },
);

describe("who may control a swarm", () => {
  const kinds = ["system", "agent", "tool", "remote_agent", undefined] as const;
  it.each(kinds)("refuses a caller of kind %s, --yes or not", async (kind) => {
    const { kill } = hub(createMemorySwarmStopStore());
    const by = { id: "asha", ...(kind === undefined ? {} : { kind }) } as AgentReference;
    const control = { scope: SQUAD_SCOPE, by, confirmed: true, version: 0 };
    for (const call of [kill.stop, kill.pause, kill.resume])
      await expect(call(control)).rejects.toMatchObject({ code: "human_required", status: 403 });
    expect(await kill.receipts(ORG)).toEqual([]);
  });

  it("asks for --yes before a stop of a swarm or an organization, and not below", async () => {
    const { kill, place, destroyed } = hub(createMemorySwarmStopStore());
    const worker = await place();
    for (const scope of [ORG_SCOPE, SWARM_SCOPE])
      for (const confirmed of [undefined, false, "yes" as unknown as boolean])
        await expect(
          kill.stop({ scope, by: ASHA, ...(confirmed === undefined ? {} : { confirmed }) }),
        ).rejects.toMatchObject({ code: "confirmation_required", status: 409 });
    await kill.settled();
    expect(await kill.receipts(ORG)).toEqual([]);
    expect(destroyed).toEqual([]);
    expect(await answers(kill, worker)).toEqual(everyKind("allowed"));
    for (const scope of [SQUAD_SCOPE, WORKER_SCOPE])
      await expect(kill.stop({ scope, by: ASHA })).resolves.toMatchObject({ mode: "stopped" });
  });

  it("refuses scopes, names and reasons that could be read two ways", async () => {
    const { kill } = hub(createMemorySwarmStopStore());
    const stop = (scope: object, by: AgentReference = ASHA, reason?: string) =>
      kill.stop({
        scope: scope as SwarmStopScope,
        by,
        confirmed: true,
        ...(reason === undefined ? {} : { reason }),
      });
    for (const scope of [
      { level: "org", orgId: "" },
      { level: "swarm", orgId: ORG },
      { level: "squad", orgId: ORG, swarmId: "swarm-1", squadId: "squad-1 " },
      { level: "worker", orgId: ORG, swarmId: "swarm-1", workerId: "a\u200bb" },
      { level: "team", orgId: ORG, swarmId: "swarm-1" },
    ])
      await expect(stop(scope)).rejects.toEqual(code("invalid_request"));
    await expect(stop(ORG_SCOPE, { id: "", kind: "human" })).rejects.toEqual(
      code("invalid_request"),
    );
    for (const reason of ["x".repeat(281), "two\nlines"])
      await expect(stop(ORG_SCOPE, ASHA, reason)).rejects.toEqual(code("invalid_request"));
    expect(await kill.receipts(ORG)).toEqual([]);
  });
});

describe("failing closed", () => {
  it("refuses when the store does not answer", async () => {
    const store = createMemorySwarmStopStore();
    const { kill, place } = hub({
      ...store,
      latest: () => Promise.reject(new Error("store away")),
    });
    await expect(place()).rejects.toThrow("store away");
    const worker = { ...HERE, sandboxRef: "sbx", epoch: 0 };
    for (const kind of SWARM_REQUEST_KINDS)
      await expect(kill.assertAllowed(worker, kind)).rejects.toThrow("store away");
  });

  it.each([
    ["epoch", "'many'"],
    ["epoch", "-1"],
    ["action", "'lift'"],
    ["level", "'team'"],
  ])("refuses when a stored %s is %s", async (column, value) => {
    const database = new SwarmDatabase();
    cleanups.push(() => database.close());
    const { kill } = hub(createSqliteSwarmStopStore(database));
    await kill.stop({ scope: SQUAD_SCOPE, by: ASHA });
    await kill.settled();
    // A changed level is no longer found by its scope, so it is read here through the organization's receipts.
    database.run(`UPDATE omega_swarm_stop_receipts SET ${column} = ${value}`);
    const read = column === "level" ? kill.receipts(ORG) : kill.check(HERE);
    await expect(read).rejects.toThrow("not readable");
  });

  it("refuses an unknown request kind, a missing id and an epoch that was never given", async () => {
    const { kill, place } = hub(createMemorySwarmStopStore());
    const worker = await place();
    for (const kind of ["admin", "toString"])
      await expect(kill.assertAllowed(worker, kind as SwarmRequestKind)).rejects.toEqual(
        code("invalid_request"),
      );
    for (const field of ["orgId", "swarmId", "squadId", "workerId"])
      for (const id of [undefined, ""])
        await expect(
          kill.check({ ...HERE, [field]: id } as unknown as SwarmScopePath),
        ).rejects.toEqual(code("invalid_request"));
    for (const epoch of [1, -1, Number.NaN, undefined, "0"])
      await expect(
        kill.assertAllowed({ ...worker, epoch: epoch as number }, "claim"),
      ).rejects.toEqual(code("stale_epoch"));
  });
});

describe("the enforcement of a stop", () => {
  const never = (): Promise<never> => new Promise(() => undefined);

  it("is not waited for by the stop, and gives up on hooks that never answer", async () => {
    const signals: AbortSignal[] = [];
    const { kill, place } = hub(createMemorySwarmStopStore(), {
      revokeTimeoutMs: 20,
      destroyTimeoutMs: 20,
      secrets: () => ({ revokeWorker: never, revalidate: never }),
      revokeSession: never,
      onDestroySandbox: (_worker, signal) => {
        signals.push(signal);
        return never();
      },
    });
    const worker = await place();
    const finished = vi.fn();
    const { enforcement } = await kill.stop({ scope: SQUAD_SCOPE, by: ASHA });
    void enforcement.then(finished);
    expect(await answers(kill, worker)).toEqual(everyKind("401 scope_stopped"));
    expect(finished).not.toHaveBeenCalled();

    const { failures, destroyed } = await enforcement;
    expect(destroyed).toBe(0);
    expect(failures.map(({ step }) => step).sort()).toEqual([
      "destroy-sandbox",
      "revoke-grants",
      "revoke-grants",
      "revoke-session",
    ]);
    expect(signals.map(({ aborted }) => aborted)).toEqual([true]);
    expect(await kill.sandboxStops(ORG)).toMatchObject([{ state: "failed" }]);
  });

  it("goes on with every other worker and step when a hook throws", async () => {
    const destroyed: string[] = [];
    const { kill, place } = hub(createMemorySwarmStopStore(), {
      secrets: () => {
        throw new Error("no broker");
      },
      revokeSession: () => {
        throw new Error("no sessions");
      },
      onDestroySandbox: ({ sandboxRef }) => {
        if (sandboxRef === "sbx-worker-1") throw new Error("no sandbox");
        destroyed.push(sandboxRef);
      },
    });
    for (const workerId of ["worker-1", "worker-2", "worker-3"]) await place({ workerId });
    const { enforcement } = await kill.stop({ scope: SQUAD_SCOPE, by: ASHA });
    const { failures } = await enforcement;
    expect(destroyed.sort()).toEqual(["sbx-worker-2", "sbx-worker-3"]);
    expect(failures.map(({ step }) => step).sort()).toEqual([
      "destroy-sandbox",
      "revoke-grants",
      "revoke-session",
      "revoke-session",
      "revoke-session",
    ]);
  });

  it("still ends grants when the workers cannot be listed, and says what it could not check", async () => {
    const revalidate = vi.fn(async () => ({ unchecked: 2 }));
    const { kill } = hub(createMemorySwarmStopStore(), {
      workersIn: () => Promise.reject(new Error("no list")),
      secrets: () => ({ revalidate, revokeWorker: async () => undefined }),
    });
    const { enforcement } = await kill.stop({ scope: SQUAD_SCOPE, by: ASHA });
    const { failures } = await enforcement;
    expect(revalidate).toHaveBeenCalledOnce();
    expect(failures.map(({ step }) => step).sort()).toEqual(["list-workers", "revoke-grants"]);
  });

  it("begins only when the stop is stored", async () => {
    const store = createMemorySwarmStopStore();
    const seen: boolean[] = [];
    const { kill, place } = hub(store, {
      secrets: () => ({
        revokeWorker: async () => undefined,
        revalidate: async () => {
          seen.push((await kill.check(HERE)).stopped);
          return { unchecked: 0 };
        },
      }),
    });
    await place();
    await (await kill.stop({ scope: SQUAD_SCOPE, by: ASHA })).enforcement;
    expect(seen).toEqual([true]);
  });

  it("leaves workers alone that the list names beside the scope", async () => {
    const { kill, placed, place, destroyed, revoked } = hub(createMemorySwarmStopStore(), {
      workersIn: () => placed,
    });
    await place();
    await place({ squadId: "squad-2", workerId: "worker-2" });
    // An organization has epochs of its own: this one is lower, and says nothing about a stop in another.
    await place({ orgId: "org-b", workerId: "worker-3", epoch: -1 });
    const { enforcement } = await kill.stop({ scope: SQUAD_SCOPE, by: ASHA });
    expect(await enforcement).toMatchObject({ fenced: 1, destroyed: 1, failures: [] });
    expect(destroyed).toEqual(["sbx-worker-1"]);
    expect(revoked).toEqual(["worker-1"]);
  });

  it("destroys the old sandbox of a worker that was placed again, and keeps its new session", async () => {
    const { kill, place, destroyed, revoked } = hub(createMemorySwarmStopStore(), {
      // The hub was away from the provider while it stopped, so the old sandbox is left.
      onDestroySandbox: ({ sandboxRef }) => {
        if (!away) destroyed.push(sandboxRef);
        else throw new Error("provider away");
      },
    });
    let away = true;
    await place({ sandboxRef: "old" });
    const { version, enforcement } = await kill.stop({ scope: WORKER_SCOPE, by: ASHA });
    await enforcement;
    expect(revoked).toEqual(["worker-1"]);
    await kill.resume({ scope: WORKER_SCOPE, by: ASHA, version });
    const fresh = await place({ sandboxRef: "new" });
    away = false;
    expect(await kill.enforce(ORG_SCOPE)).toMatchObject({ fenced: 1, revokedSessions: 0 });
    expect(destroyed).toEqual(["old"]);
    expect(revoked).toEqual(["worker-1"]);
    expect(await answers(kill, fresh)).toEqual(everyKind("allowed"));
  });

  it("keeps the session of a worker that moved out of the squad before its stop", async () => {
    const { kill, place, destroyed, revoked } = hub(createMemorySwarmStopStore(), {
      workersIn: () => [old, moved],
    });
    const old = await place({ sandboxRef: "old" });
    const moved = await place({ sandboxRef: "new", squadId: "squad-2" });
    await (await kill.stop({ scope: SQUAD_SCOPE, by: ASHA })).enforcement;
    expect(destroyed).toEqual(["old"]);
    expect(revoked).toEqual([]);
    expect(await answers(kill, moved)).toEqual(everyKind("allowed"));
  });

  it("ends no session once another hub has resumed the scope", async () => {
    const store = createMemorySwarmStopStore();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const revokeWorker = vi.fn(() => held);
    const { kill, place, revoked } = hub(store, {
      secrets: () => ({ revokeWorker, revalidate: async () => ({ unchecked: 0 }) }),
    });
    const worker = await place();
    const { version, enforcement } = await kill.stop({ scope: SQUAD_SCOPE, by: ASHA });
    await vi.waitFor(() => expect(revokeWorker).toHaveBeenCalledOnce());
    await hub(store).kill.resume({ scope: SQUAD_SCOPE, by: ASHA, version });
    release();
    expect(await enforcement).toMatchObject({ revokedSessions: 0, destroyed: 1, failures: [] });
    await kill.enforce(ORG_SCOPE);
    expect(revokeWorker).toHaveBeenCalledOnce();
    expect(revoked).toEqual([]);
    expect(await answers(kill, worker)).toEqual(everyKind("401 stale_epoch"));
  });

  it("ends the old sessions before a resume lets workers be placed again", async () => {
    const order: string[] = [];
    let release = (): void => undefined;
    let waiting = false;
    const { kill, place } = hub(createMemorySwarmStopStore(), {
      revokeSession: async () => {
        waiting = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        order.push("revoked");
        return true;
      },
    });
    await place();
    const { version } = await kill.stop({ scope: WORKER_SCOPE, by: ASHA });
    const resumed = kill
      .resume({ scope: WORKER_SCOPE, by: ASHA, version })
      .then(() => order.push("resumed"));
    await vi.waitFor(() => expect(waiting).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual([]);
    release();
    await resumed;
    expect(order).toEqual(["revoked", "resumed"]);
  });
});

it("ends the session, the grant and the running exec of a real identity and secret broker", async () => {
  const hubKey = generateKeyPairSync("ed25519").privateKey;
  const LEASE = { swarmId: "swarm-1", leaseId: "lease-1" };
  const enrolled = new Map<string, SwarmScopePath & { sessionId: string; epoch: number }>();
  const { kill, place, destroyed } = hub(createMemorySwarmStopStore(), {
    revokeSession: (worker) => identity.revoke(worker),
    secrets: (orgId) => (orgId === ORG ? broker : undefined),
  });
  const identity = createSwarmIdentity({
    store: createMemorySwarmIdentityStore(),
    epoch: kill.check,
    keyring: cardJoinKeyring({
      OMEGA_A2A_SIGNING_KEYRING: JSON.stringify({
        activeKid: "hub",
        keys: [{ kid: "hub", privateKeyPem: hubKey.export({ type: "pkcs8", format: "pem" }) }],
      }),
    }),
    now: () => START,
  });
  const broker = createSwarmSecretBroker({
    source: { get: async () => "value" },
    clock: () => START,
    authority: {
      readEnrollment: ({ swarmId, workerId }) => {
        const found = enrolled.get(workerId);
        return found === undefined
          ? undefined
          : {
              swarmId,
              workerId,
              role: "reviewer",
              enrollmentId: found.sessionId,
              epoch: found.epoch,
            };
      },
      readLease: (lease) => ({
        ...lease,
        workerId: "worker-1",
        fence: 1,
        expiresAtMs: START + 60_000,
      }),
      readStopEpoch: kill.stopEpochReader(ORG, ({ workerId }) => enrolled.get(workerId)?.squadId),
    },
  });

  const enroll = async () => {
    const worker = await place();
    const key = generateKeyPairSync("ed25519").privateKey;
    const { joinToken } = await identity.issueJoinToken({ ...worker, role: "reviewer" });
    const publicKey = String(createPublicKey(key).export({ format: "jwk" }).x);
    const nonce = Buffer.alloc(16, 1).toString("base64url");
    const digest = createHash("sha256").update(joinToken).digest("base64url");
    const proof = JSON.stringify(["omega-swarm-enroll/v1", digest, publicKey, nonce, START]);
    const signature = sign(null, Buffer.from(proof), key).toString("base64url");
    const { sessionId } = await identity.enroll(HERE, {
      joinToken,
      publicKey,
      nonce,
      timestamp: START,
      signature,
    });
    const { orgId, swarmId, squadId, workerId, sandboxRef, epoch } = worker;
    const session = { orgId, swarmId, squadId, workerId, epoch, sessionId };
    enrolled.set(workerId, session);
    return { ...session, sandboxRef, role: "reviewer", tenantId: orgId, principal: workerId };
  };
  const accessOf = ({ sessionId }: { readonly sessionId: string }) => ({
    ...LEASE,
    workerId: "worker-1",
    enrollmentId: sessionId,
    fence: 1,
  });
  const grantBoth = async () => {
    const terms = { key: "API_KEY", reason: "test" };
    await broker.grant({ ...terms, scope: { kind: "worker", workerId: "worker-1" }, lease: LEASE });
    await broker.grant({ ...terms, scope: { kind: "role", swarmId: "swarm-1", role: "reviewer" } });
  };

  for (const [, scope] of LEVELS) {
    const worker = await enroll();
    await identity.assertCurrent(worker);
    await grantBoth();
    let started = (): void => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const exec = broker.withExecSecrets(
      accessOf(worker),
      { execId: `exec-${scope.level}`, keys: ["API_KEY"] },
      async ({ signal }) => {
        started();
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return "aborted";
      },
    );
    await running;

    const stopped = await kill.stop({ scope, by: ASHA, confirmed: true });
    await expect(identity.assertCurrent(worker)).rejects.toMatchObject({ status: 401 });
    await expect(identity.renew(worker)).rejects.toEqual(code("scope_stopped"));
    await expect(identity.issueJoinToken(worker)).rejects.toEqual(code("scope_stopped"));
    expect(await broker.checkSecret(accessOf(worker), "API_KEY")).toMatchObject({ allowed: false });
    expect(await stopped.enforcement).toMatchObject({ revokedSessions: 1, failures: [] });
    await expect(exec).resolves.toBe("aborted");
    expect(broker.listGrants().filter(({ scope: { kind } }) => kind === "worker")).toEqual([]);
    expect(destroyed.at(-1)).toBe(worker.sandboxRef);

    await kill.resume({ scope, by: ASHA, version: stopped.version });
    await expect(identity.assertCurrent(worker)).rejects.toEqual(code("worker_revoked"));
    expect(await broker.checkSecret(accessOf(worker), "API_KEY")).toMatchObject({ allowed: false });
    const fresh = await enroll();
    await identity.assertCurrent(fresh);
    await grantBoth();
    expect(await broker.checkSecret(accessOf(fresh), "API_KEY")).toMatchObject({ allowed: true });
    for (const { id } of broker.listGrants()) broker.revoke(id);
  }
  // A worker whose squad is not known gets nothing.
  enrolled.set("worker-1", { ...enrolled.get("worker-1")!, squadId: "" });
  expect(await broker.checkSecret(accessOf(enrolled.get("worker-1")!), "API_KEY")).toEqual({
    allowed: false,
    reason: "authority_unavailable",
  });
});

it("tells the secret broker the epoch a worker was placed with, and the one of a whole swarm", async () => {
  const { kill } = hub(createMemorySwarmStopStore());
  const read = kill.stopEpochReader(ORG, () => "squad-1");
  const swarm = { swarmId: "swarm-1" };
  expect(await read(swarm)).toBe(0);
  const swarmEpochs: number[] = [];
  for (const scope of [WORKER_SCOPE, SQUAD_SCOPE, SWARM_SCOPE, ORG_SCOPE]) {
    await kill.stop({ scope, by: ASHA, confirmed: true });
    expect(await read({ ...swarm, workerId: "worker-1" })).toBe((await kill.check(HERE)).epoch);
    swarmEpochs.push(await read(swarm));
  }
  expect(swarmEpochs).toEqual([0, 0, 3, 4]);
});

describe("the receipts", () => {
  it("show any change, gap or reordering", async () => {
    const { kill } = hub(createMemorySwarmStopStore());
    await kill.stop({ scope: SQUAD_SCOPE, by: ASHA, reason: "runs away" });
    await kill.resume({ scope: SQUAD_SCOPE, by: ASHA, version: 1 });
    await kill.stop({ scope: WORKER_SCOPE, by: BEN });
    const receipts = await kill.receipts(ORG);
    const [first, second, third] = receipts;
    expect(verifySwarmStopReceipts(receipts)).toBe(true);
    for (const forged of [
      [{ ...first!, actor: "ben" }, second!, third!],
      [first!, { ...second!, scope: ORG_SCOPE }, third!],
      [first!, { ...second!, hash: first!.hash }, third!],
      [first!, third!],
      [second!, third!],
      [first!, third!, second!],
    ])
      expect(verifySwarmStopReceipts(forged)).toBe(false);
    expect(verifySwarmStopReceipts([third!], second)).toBe(true);
    expect(verifySwarmStopReceipts([third!], first)).toBe(false);
  });

  it("keep one chain for each organization", async () => {
    const { kill } = hub(createMemorySwarmStopStore());
    await kill.stop({ scope: SQUAD_SCOPE, by: ASHA });
    await kill.stop({ scope: { ...SQUAD_SCOPE, orgId: "org-b" }, by: BEN });
    for (const orgId of [ORG, "org-b"])
      expect(await kill.receipts(orgId)).toMatchObject([{ seq: 1, scope: { orgId } }]);
  });
});

describe("the SQLite store", () => {
  it("syncs a stop to the disk before it answers", async () => {
    const database = new SwarmDatabase();
    cleanups.push(() => database.close());
    const { kill } = hub(createSqliteSwarmStopStore(database));
    const synced: string[] = [];
    const run = database.run.bind(database);
    vi.spyOn(database, "run").mockImplementation((sql, ...values) => {
      const { synchronous } = database.all("PRAGMA synchronous")[0] as { synchronous: number };
      if (synchronous === 2) synced.push(sql.trim().split(/\s+/u).slice(0, 3).join(" "));
      return run(sql, ...values);
    });
    await kill.stop({ scope: SQUAD_SCOPE, by: ASHA });
    expect(synced).toEqual(["INSERT INTO omega_swarm_stop_receipts"]);
  });

  it("keeps a stop across a restart of the hub", async () => {
    const folder = mkdtempSync(join(tmpdir(), "omega-swarm-stop-"));
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, "hub.sqlite");
    const before = new SwarmDatabase(file);
    const { epoch } = await hub(createSqliteSwarmStopStore(before)).kill.stop({
      scope: SWARM_SCOPE,
      by: ASHA,
      confirmed: true,
    });
    before.close();
    const after = new SwarmDatabase(file);
    cleanups.push(() => after.close());
    const { kill } = hub(createSqliteSwarmStopStore(after));
    expect(await kill.check(HERE)).toEqual({ epoch, stopped: true });
  });

  it("refuses a database that replicates its writes to other hubs", () => {
    const shared = new (class extends SwarmDatabase {})();
    cleanups.push(() => shared.close());
    expect(() => createSqliteSwarmStopStore(shared)).toThrow("PostgreSQL");
  });
});
