import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import type { KeyObject } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { signCard } from "../a2a-card.js";
import { SwarmDatabase } from "../swarm-state.js";
import type { ServeMountContext } from "../types.js";
import {
  SWARM_CLOCK_SKEW_MS,
  SWARM_JOIN_TOKEN_MAX_MS,
  SWARM_SESSION_MAX_MS,
  SWARM_SESSION_MIN_MS,
  SWARM_WORKER_LANES,
  SWARM_WORKER_PROOF_HEADER,
  cardJoinKeyring,
  createMemorySwarmIdentityStore,
  createPostgresSwarmIdentityStore,
  createSqliteSwarmIdentityStore,
  createSwarmIdentity,
  createSwarmIdentityRoutes,
  stampedWorkerBody,
  type SwarmEnrollment,
  type SwarmIdentityOptions,
  type SwarmIdentityStore,
  type SwarmPostgresClient,
  type SwarmScopePath,
  type SwarmScopeState,
} from "./identity.js";

const START = 1_800_000_000_000;
const ORG = "org-a";
const SWARM = "swarm-a";
const HERE = { orgId: ORG, swarmId: SWARM };
const PLACED = {
  ...HERE,
  squadId: "squad-1",
  workerId: "worker-1",
  role: "reviewer",
  sandboxRef: "e2b/sbx-1",
};

const sha256 = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("base64url");
const signed = (fields: unknown, key: KeyObject): string =>
  sign(null, Buffer.from(JSON.stringify(fields), "utf8"), key).toString("base64url");
const publicOf = (key: KeyObject): string =>
  String(createPublicKey(key).export({ format: "jwk" }).x);
const newKey = (): KeyObject => generateKeyPairSync("ed25519").privateKey;

/** A hub key set as an operator configures it: the first key signs, the others only verify. */
function keyringOf(...keys: { readonly kid: string; readonly key: KeyObject }[]) {
  return cardJoinKeyring({
    OMEGA_A2A_SIGNING_KEYRING: JSON.stringify({
      activeKid: keys[0]!.kid,
      keys: keys.map(({ kid, key }) => ({
        kid,
        privateKeyPem: key.export({ type: "pkcs8", format: "pem" }),
      })),
    }),
  });
}
const HUB_KEY = { kid: "hub-1", key: newKey() };

function enrollment(
  joinToken: string,
  key: KeyObject,
  timestamp: number,
  changes: { readonly signer?: KeyObject; readonly publicKey?: string } = {},
) {
  const publicKey = changes.publicKey ?? publicOf(key);
  const nonce = Buffer.alloc(16, 1).toString("base64url");
  return {
    joinToken,
    publicKey,
    nonce,
    timestamp,
    signature: signed(
      ["omega-swarm-enroll/v1", sha256(joinToken), publicKey, nonce, timestamp],
      changes.signer ?? key,
    ),
  };
}

interface Sent {
  readonly sessionId: string;
  readonly key: KeyObject;
  readonly counter: number;
  readonly lane?: number;
  readonly workerId?: string;
  readonly method?: string;
  readonly target?: string;
  readonly body?: string;
  readonly timestamp?: number;
}

function proofOf(sent: Sent): string {
  const worker = Buffer.from(sent.workerId ?? PLACED.workerId, "utf8").toString("base64url");
  const digest = sha256(sent.body ?? "{}");
  const { sessionId, counter, lane = 0, timestamp = START } = sent;
  const method = sent.method ?? "POST";
  const target = sent.target ?? "/swarm/v1/lease";
  const signature = signed(
    ["omega-swarm-request/v1", sessionId, worker, method, target, digest, lane, counter, timestamp],
    sent.key,
  );
  return ["v1", sessionId, worker, lane, counter, timestamp, digest, signature].join(".");
}

const requestOf = (sent: Sent) => ({
  orgId: ORG,
  method: sent.method ?? "POST",
  target: sent.target ?? "/swarm/v1/lease",
  proof: proofOf(sent),
  readBody: async () => Buffer.from(sent.body ?? "{}"),
});

function hub(store: SwarmIdentityStore, options: Partial<SwarmIdentityOptions> = {}) {
  const clock = { now: START };
  const scope: { state: SwarmScopeState; asked: SwarmScopePath[] } = {
    state: { epoch: 1, stopped: false },
    asked: [],
  };
  const service = createSwarmIdentity({
    store,
    keyring: keyringOf(HUB_KEY),
    now: () => clock.now,
    epoch: (path) => {
      scope.asked.push(path);
      return scope.state;
    },
    ...options,
  });
  const place = async (
    worker: Partial<typeof PLACED> = {},
  ): Promise<SwarmEnrollment & { readonly key: KeyObject }> => {
    const key = newKey();
    const placed = { ...PLACED, ...worker };
    const { joinToken } = await service.issueJoinToken(placed);
    return { ...(await service.enroll(placed, enrollment(joinToken, key, clock.now))), key };
  };
  return { service, clock, scope, place };
}

const code = (value: string) => expect.objectContaining({ code: value });

const POSTGRES = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
const PG_SCHEMA = `omega_swarm_identity_${process.pid}_${Date.now().toString(36)}`;
type PgPool = SwarmPostgresClient & { end(): Promise<void> };
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Two stores on one database, as two hubs of one deployment have them. */
type Stores = () => Promise<readonly [SwarmIdentityStore, SwarmIdentityStore]>;

const sqliteStores: Stores = async () => {
  const folder = mkdtempSync(join(tmpdir(), "omega-swarm-identity-"));
  const databases = [0, 1].map(() => new SwarmDatabase(join(folder, "hub.sqlite")));
  cleanups.push(() => {
    for (const database of databases) database.close();
    rmSync(folder, { recursive: true, force: true });
  });
  return [
    createSqliteSwarmIdentityStore(databases[0]!),
    createSqliteSwarmIdentityStore(databases[1]!),
  ];
};
const memoryStores: Stores = async () => {
  const store = createMemorySwarmIdentityStore();
  return [store, store];
};
const postgresPool = (schema = PG_SCHEMA): PgPool => {
  const require = createRequire(new URL("../../../../../studio/package.json", import.meta.url));
  const { Pool } = require("pg") as { readonly Pool: new (config: object) => PgPool };
  return new Pool({ connectionString: POSTGRES, options: `-c search_path=${schema}` });
};
const postgresStores: Stores = async () => {
  const pools = [postgresPool(), postgresPool()] as const;
  cleanups.push(async () => {
    await pools[0].query("DROP TABLE IF EXISTS omega_swarm_workers, omega_swarm_counters", []);
    for (const pool of pools) await pool.end();
  });
  return [createPostgresSwarmIdentityStore(pools[0]), createPostgresSwarmIdentityStore(pools[1])];
};

const adapters: readonly (readonly [string, Stores, boolean])[] = [
  ["SQLite file", sqliteStores, true],
  ["memory", memoryStores, true],
  ["PostgreSQL", postgresStores, POSTGRES !== ""],
];

describe.each(adapters)("worker identity on a %s store", (_name, stores, runs) => {
  const usesPostgres = stores === postgresStores;
  beforeAll(async () => {
    if (!runs || !usesPostgres) return;
    const pool = postgresPool();
    await pool.query(`CREATE SCHEMA ${PG_SCHEMA}`, []);
    await pool.end();
  });
  afterAll(async () => {
    if (!runs || !usesPostgres) return;
    const pool = postgresPool();
    await pool.query(`DROP SCHEMA ${PG_SCHEMA} CASCADE`, []);
    await pool.end();
  });

  it.skipIf(!runs)(
    "enrolls a placed worker and stamps its identity on a signed request",
    async () => {
      const { service, scope, place } = hub((await stores())[0]);
      const { sessionId, key, worker, expiresAt } = await place();
      expect(worker).toEqual({
        ...HERE,
        squadId: "squad-1",
        workerId: "worker-1",
        role: "reviewer",
      });
      expect(expiresAt).toBe(START + SWARM_SESSION_MIN_MS);
      const claimed = {
        orgId: "org-b",
        tenantId: "org-b",
        swarmId: "swarm-b",
        squadId: "squad-9",
        workerId: "worker-9",
        principal: "worker-9",
        role: "admin",
        sandboxRef: "sbx-9",
        sessionId: "other",
        epoch: 9,
      };
      const body = JSON.stringify({ ...claimed, waitMs: 5 });
      const verified = await service.authenticate(requestOf({ sessionId, key, counter: 1, body }));
      expect(verified.identity).toEqual({
        ...PLACED,
        tenantId: ORG,
        principal: "worker-1",
        epoch: 1,
        sessionId,
      });
      expect(stampedWorkerBody(verified)).toEqual({
        swarmId: SWARM,
        workerId: "worker-1",
        waitMs: 5,
      });
      expect(scope.asked.at(-1)).toEqual({ ...HERE, squadId: "squad-1", workerId: "worker-1" });
    },
  );

  it.skipIf(!runs)("spends a join token once, also when two hubs get it together", async () => {
    const [first, second] = await stores();
    const a = hub(first).service;
    const b = hub(second).service;
    const { joinToken } = await a.issueJoinToken(PLACED);
    const tries = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        (index % 2 === 0 ? a : b).enroll(HERE, enrollment(joinToken, newKey(), START)),
      ),
    );
    expect(tries.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    for (const result of tries)
      if (result.status === "rejected") expect(result.reason).toEqual(code("join_token_spent"));
    await expect(b.enroll(HERE, enrollment(joinToken, newKey(), START))).rejects.toEqual(
      code("join_token_spent"),
    );
  });

  it.skipIf(!runs)(
    "withdraws an unused token when a newer one is issued or the worker is revoked",
    async () => {
      const { service } = hub((await stores())[0]);
      const older = await service.issueJoinToken(PLACED);
      const newer = await service.issueJoinToken(PLACED);
      await expect(
        service.enroll(HERE, enrollment(older.joinToken, newKey(), START)),
      ).rejects.toEqual(code("join_token_spent"));
      expect(await service.revoke(PLACED)).toBe(true);
      await expect(
        service.enroll(HERE, enrollment(newer.joinToken, newKey(), START)),
      ).rejects.toEqual(code("join_token_spent"));
      expect(await service.revoke({ ...PLACED, workerId: "nobody" })).toBe(false);
    },
  );

  it.skipIf(!runs)(
    "accepts each counter of a lane once, and the same on another hub after a failover",
    async () => {
      const [first, second] = await stores();
      const before = hub(first);
      const { sessionId, key } = await before.place();
      const send = (service: typeof before.service, counter: number, lane = 0) =>
        service.authenticate(requestOf({ sessionId, key, counter, lane }));
      await send(before.service, 5);
      await expect(send(before.service, 5)).rejects.toEqual(code("counter_replayed"));
      await expect(send(before.service, 4)).rejects.toEqual(code("counter_replayed"));

      const after = hub(second).service;
      await expect(send(after, 5)).rejects.toEqual(code("counter_replayed"));
      await expect(send(after, 1)).rejects.toEqual(code("counter_replayed"));
      await send(after, 6);
      await send(after, 1, 1); // another lane counts for itself

      const race = await Promise.allSettled(
        Array.from({ length: 10 }, (_, index) => send(index % 2 === 0 ? after : before.service, 7)),
      );
      expect(race.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    },
  );

  it.skipIf(!runs)(
    "refuses a revoked, replaced or expired key and keeps a renewed one",
    async () => {
      const [store] = await stores();
      const { service, clock, place } = hub(store);
      const revoked = await place();
      await service.revoke(PLACED);
      await expect(service.authenticate(requestOf({ ...revoked, counter: 1 }))).rejects.toEqual(
        code("worker_revoked"),
      );

      const replaced = await place();
      const current = await place();
      await expect(service.authenticate(requestOf({ ...replaced, counter: 1 }))).rejects.toEqual(
        code("bad_signature"),
      );
      const { identity } = await service.authenticate(requestOf({ ...current, counter: 1 }));

      clock.now = START + SWARM_SESSION_MIN_MS - 1;
      expect(await service.renew(identity)).toEqual({
        expiresAt: clock.now + SWARM_SESSION_MIN_MS,
      });
      clock.now += SWARM_SESSION_MIN_MS - 1;
      const later = { ...current, timestamp: clock.now };
      await service.authenticate(requestOf({ ...later, counter: 2 }));
      clock.now += 1;
      await expect(service.authenticate(requestOf({ ...later, counter: 3 }))).rejects.toEqual(
        code("session_expired"),
      );
      await expect(service.renew(identity)).rejects.toEqual(code("session_expired"));
      expect(await store.advance(current.sessionId, 0, 99, clock.now)).toBe(false);
    },
  );

  it.skipIf(!runs)(
    "forgets a worker a day after its token and session ended, never a live one",
    async () => {
      const [store] = await stores();
      const { service, clock, place } = hub(store);
      const old = await place({ workerId: "old" });
      await service.authenticate(requestOf({ ...old, workerId: "old", counter: 1 }));
      const live = await place({ workerId: "live" });
      const from = (counter: number) =>
        requestOf({ ...live, workerId: "live", counter, timestamp: clock.now });
      const { identity } = await service.authenticate(from(1));
      for (const end = START + 25 * 60 * 60_000; clock.now < end; ) {
        clock.now += SWARM_SESSION_MIN_MS - 1;
        await service.renew(identity);
      }
      await service.issueJoinToken({ ...PLACED, workerId: "next" });
      expect(await store.session(old.sessionId)).toBeUndefined();
      await expect(service.authenticate(from(1))).rejects.toEqual(code("counter_replayed"));
      await expect(service.authenticate(from(2))).resolves.toMatchObject({
        identity: { workerId: "live" },
      });
    },
  );
});

describe("the SQLite store", () => {
  it("syncs a spent token and a revocation to the disk before it answers", async () => {
    const database = new SwarmDatabase();
    cleanups.push(() => database.close());
    const { service, place } = hub(createSqliteSwarmIdentityStore(database));
    const written: string[] = [];
    const run = database.run.bind(database);
    vi.spyOn(database, "run").mockImplementation((sql, ...values) => {
      const { synchronous } = database.all("PRAGMA synchronous")[0] as { synchronous: number };
      if (synchronous === 2) written.push(sql.trim().split(/\s+/u).slice(0, 2).join(" "));
      return run(sql, ...values);
    });
    await place();
    expect(written).toEqual(["UPDATE omega_swarm_workers"]);
    await service.revoke(PLACED);
    expect(written).toHaveLength(2);
  });

  it("drops the counters of a replaced session, and looks for them at most every ten minutes", async () => {
    const database = new SwarmDatabase();
    cleanups.push(() => database.close());
    const { service, clock, place } = hub(createSqliteSwarmIdentityStore(database));
    const counters = () => database.all("SELECT session_id FROM omega_swarm_counters");
    const replaced = await place();
    await service.authenticate(requestOf({ ...replaced, counter: 1 }));
    const current = await place();
    await service.authenticate(requestOf({ ...current, counter: 1 }));
    clock.now += 10 * 60_000 - 1;
    await service.issueJoinToken({ ...PLACED, workerId: "worker-2" });
    expect(counters()).toHaveLength(2);
    clock.now += 1;
    await service.issueJoinToken({ ...PLACED, workerId: "worker-2" });
    expect(counters()).toEqual([{ session_id: current.sessionId }]);
  });

  it("refuses a database that replicates its writes to other hubs", () => {
    const shared = new (class extends SwarmDatabase {})();
    cleanups.push(() => shared.close());
    expect(() => createSqliteSwarmIdentityStore(shared)).toThrow("PostgreSQL");
  });
});

it.skipIf(POSTGRES === "")(
  "lets many hubs start together on an empty PostgreSQL schema",
  async () => {
    for (let round = 0; round < 10; round += 1) {
      const schema = `${PG_SCHEMA}_start_${round}`;
      const admin = postgresPool();
      await admin.query(`CREATE SCHEMA ${schema}`, []);
      const pools = Array.from({ length: 8 }, () => postgresPool(schema));
      try {
        await Promise.all(
          pools.map((pool, index) =>
            createPostgresSwarmIdentityStore(pool).revoke(
              { ...HERE, workerId: `worker-${index}` },
              START,
            ),
          ),
        );
      } finally {
        for (const pool of pools) await pool.end();
        await admin.query(`DROP SCHEMA ${schema} CASCADE`, []);
        await admin.end();
      }
    }
  },
);

describe("join tokens", () => {
  it("live five minutes at most and are refused from their last millisecond on", async () => {
    const { service, clock } = hub(createMemorySwarmIdentityStore());
    const { joinToken, expiresAt } = await service.issueJoinToken(PLACED);
    expect(expiresAt).toBe(START + SWARM_JOIN_TOKEN_MAX_MS);
    for (const ttlMs of [SWARM_JOIN_TOKEN_MAX_MS + 1, 0, -1, 1.5, Number.NaN])
      await expect(service.issueJoinToken({ ...PLACED, ttlMs })).rejects.toEqual(
        code("invalid_request"),
      );
    clock.now = expiresAt;
    await expect(service.enroll(HERE, enrollment(joinToken, newKey(), clock.now))).rejects.toEqual(
      code("join_token_expired"),
    );
  });

  it("join only their own organization and swarm", async () => {
    const { service } = hub(createMemorySwarmIdentityStore());
    const { joinToken } = await service.issueJoinToken(PLACED);
    const sent = enrollment(joinToken, newKey(), START);
    for (const elsewhere of [
      { ...HERE, swarmId: "swarm-b" },
      { ...HERE, orgId: "org-b" },
    ])
      await expect(service.enroll(elsewhere, sent)).rejects.toEqual(code("wrong_swarm"));
    await expect(service.enroll(HERE, sent)).resolves.toMatchObject({
      worker: { workerId: "worker-1" },
    });
  });

  it("are refused when altered, signed by another key, or made from another signature of the hub", async () => {
    const { service } = hub(createMemorySwarmIdentityStore());
    const { joinToken } = await service.issueJoinToken(PLACED);
    const [name, version, payload, signature] = joinToken.split(".") as [
      string,
      string,
      string,
      string,
    ];
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as object;
    const encoded = (changes: object): string =>
      Buffer.from(JSON.stringify({ ...claims, ...changes })).toString("base64url");
    const forged = (body: string, key: KeyObject): string =>
      `${name}.${version}.${body}.${sign(null, Buffer.from(`${name}.${version}.${body}`), key).toString("base64url")}`;
    const card = signCard(claims as Record<string, unknown>, {
      privateKey: HUB_KEY.key,
      kid: HUB_KEY.kid,
    }).signatures[0]!;
    const tokens: unknown[] = [
      `${name}.${version}.${encoded({ role: "coordinator" })}.${signature}`,
      forged(payload, newKey()),
      forged(encoded({ kid: "hub-9" }), HUB_KEY.key),
      `${name}.${version}.${payload}.${card.signature}`,
      `omega-join.v2.${payload}.${signature}`,
      `${joinToken}=`,
      `${joinToken}.x`,
      "",
      undefined,
      { joinToken },
    ];
    const sent = enrollment(joinToken, newKey(), START);
    for (const token of tokens)
      await expect(service.enroll(HERE, { ...sent, joinToken: token })).rejects.toEqual(
        code("join_token_invalid"),
      );
  });

  it("stay unspent when the proof of the worker's key fails", async () => {
    const { service, clock } = hub(createMemorySwarmIdentityStore());
    const { joinToken } = await service.issueJoinToken(PLACED);
    const other = await service.issueJoinToken({ ...PLACED, workerId: "worker-2" });
    const key = newKey();
    const good = enrollment(joinToken, key, START);
    const wrong = [
      enrollment(joinToken, key, START, { signer: newKey() }),
      { ...good, publicKey: publicOf(newKey()) },
      { ...good, timestamp: START + 1 },
      { ...good, nonce: Buffer.alloc(16, 2).toString("base64url") },
      { ...enrollment(other.joinToken, key, START), joinToken },
    ];
    for (const sent of wrong)
      await expect(service.enroll(HERE, sent)).rejects.toEqual(code("wrong_key"));
    for (const field of ["publicKey", "nonce", "signature"])
      for (const value of [undefined, "", "AA", 7])
        await expect(service.enroll(HERE, { ...good, [field]: value })).rejects.toEqual(
          code("invalid_request"),
        );
    await expect(
      service.enroll(HERE, enrollment(joinToken, key, START - SWARM_CLOCK_SKEW_MS - 1)),
    ).rejects.toEqual(code("clock_skew"));
    clock.now += SWARM_CLOCK_SKEW_MS;
    await expect(service.enroll(HERE, good)).resolves.toMatchObject({ worker: HERE });
  });

  it("enroll no key that anyone can sign for", async () => {
    const { service } = hub(createMemorySwarmIdentityStore());
    const { joinToken } = await service.issueJoinToken(PLACED);
    const point = Buffer.alloc(32);
    point.writeUInt8(1, 0);
    // This one signature holds for every message under the key `point`.
    const signature = Buffer.concat([point, Buffer.alloc(32)]).toString("base64url");
    const sent = enrollment(joinToken, newKey(), START, { publicKey: point.toString("base64url") });
    await expect(service.enroll(HERE, { ...sent, signature })).rejects.toEqual(
      code("invalid_request"),
    );
    point.writeUInt8(0x80, 31); // the same point with its sign bit set
    await expect(
      service.enroll(HERE, { ...sent, publicKey: point.toString("base64url"), signature }),
    ).rejects.toEqual(code("invalid_request"));
  });

  it("are not issued for ids that could be read two ways", async () => {
    const { service } = hub(createMemorySwarmIdentityStore());
    for (const field of ["orgId", "swarmId", "squadId", "workerId", "role", "sandboxRef"])
      for (const value of ["", " a", "a\n", "a\u0000b", "a\u200bb", "x".repeat(257), 7, undefined])
        await expect(
          service.issueJoinToken({ ...PLACED, [field]: value } as typeof PLACED),
        ).rejects.toEqual(code("invalid_request"));
  });
});

describe("signed requests", () => {
  it("are refused when anything that was signed is changed, without using up the counter", async () => {
    const { service, place } = hub(createMemorySwarmIdentityStore());
    const worker = await place();
    const other = await place({ workerId: "worker-2" });
    const good = requestOf({ ...worker, counter: 1, target: "/swarm/v1/lease?a=1" });
    const parts = good.proof.split(".");
    const withPart = (index: number, value: string) => ({
      ...good,
      proof: parts.map((part, at) => (at === index ? value : part)).join("."),
    });
    for (const changed of [
      { ...good, method: "GET" },
      { ...good, target: "/swarm/v1/complete?a=1" },
      { ...good, target: "/swarm/v1/lease?a=2" },
      { ...good, target: "/swarm/v1/lease" },
      withPart(1, other.sessionId),
      withPart(1, "A".repeat(22)),
      withPart(2, Buffer.from("worker-2").toString("base64url")),
      withPart(3, "1"),
      withPart(4, "2"),
      withPart(5, String(START + 1)),
      withPart(6, sha256("other")),
      withPart(7, "A".repeat(86)),
      requestOf({ ...worker, key: newKey(), counter: 1 }),
      requestOf({ ...other, sessionId: worker.sessionId, counter: 1 }),
    ])
      await expect(service.authenticate(changed)).rejects.toEqual(code("bad_signature"));
    await expect(service.authenticate(good)).resolves.toMatchObject({ identity: PLACED });
  });

  it("are refused when a worker signs as another one, or in another swarm or organization", async () => {
    const { service, place } = hub(createMemorySwarmIdentityStore());
    const worker = await place();
    await place({ workerId: "worker-2" });
    await expect(
      service.authenticate(requestOf({ ...worker, workerId: "worker-2", counter: 1 })),
    ).rejects.toEqual(code("wrong_worker"));
    const good = requestOf({ ...worker, counter: 1 });
    await expect(service.authenticate({ ...good, swarmId: "swarm-b" })).rejects.toEqual(
      code("wrong_swarm"),
    );
    await expect(service.authenticate({ ...good, orgId: "org-b" })).rejects.toEqual(
      code("wrong_swarm"),
    );
    await expect(service.authenticate({ ...good, swarmId: SWARM })).resolves.toMatchObject({
      identity: { swarmId: SWARM },
    });
  });

  it("are refused when the body is not the signed one, and read no body before the signature holds", async () => {
    const { service, place } = hub(createMemorySwarmIdentityStore());
    const worker = await place();
    let reads = 0;
    const tampered = {
      ...requestOf({ ...worker, counter: 1, body: '{"fence":1}' }),
      readBody: async () => {
        reads += 1;
        return Buffer.from('{"fence":2}');
      },
    };
    await expect(service.authenticate({ ...tampered, method: "PUT" })).rejects.toEqual(
      code("bad_signature"),
    );
    expect(reads).toBe(0);
    await expect(service.authenticate(tampered)).rejects.toEqual(code("body_mismatch"));
    await expect(service.authenticate(tampered)).rejects.toEqual(code("counter_replayed"));
    expect(reads).toBe(1);
  });

  it("are refused outside the clock window and for a proof that is not well formed", async () => {
    const { service, place } = hub(createMemorySwarmIdentityStore());
    const worker = await place();
    for (const timestamp of [START - SWARM_CLOCK_SKEW_MS - 1, START + SWARM_CLOCK_SKEW_MS + 1])
      await expect(
        service.authenticate(requestOf({ ...worker, counter: 1, timestamp })),
      ).rejects.toEqual(code("clock_skew"));
    const good = requestOf({ ...worker, counter: 1 });
    for (const proof of [undefined, "", [good.proof], `${good.proof}, ${good.proof}`, "v1.a.b"])
      await expect(service.authenticate({ ...good, proof })).rejects.toEqual(
        code("proof_required"),
      );
    await expect(
      service.authenticate(requestOf({ ...worker, counter: 1, lane: SWARM_WORKER_LANES })),
    ).rejects.toEqual(code("invalid_request"));
    await expect(
      service.authenticate(requestOf({ ...worker, counter: 1, lane: SWARM_WORKER_LANES - 1 })),
    ).resolves.toBeDefined();
  });
});

describe("the stop epoch", () => {
  it("refuses a stopped scope at every step and keeps earlier workers out after the resume", async () => {
    const { service, scope, place } = hub(createMemorySwarmIdentityStore());
    const worker = await place();
    const { identity } = await service.authenticate(requestOf({ ...worker, counter: 1 }));
    const waiting = await service.issueJoinToken({ ...PLACED, workerId: "worker-2" });
    const joining = enrollment(waiting.joinToken, newKey(), START);
    const steps = (counter: number) => [
      () => service.enroll(HERE, joining),
      () => service.authenticate(requestOf({ ...worker, counter })),
      () => service.assertCurrent(identity),
      () => service.renew(identity),
    ];
    scope.state = { epoch: 2, stopped: true };
    for (const step of [...steps(2), () => service.issueJoinToken(PLACED)])
      await expect(step()).rejects.toEqual(code("scope_stopped"));
    scope.state = { epoch: 2, stopped: false };
    for (const step of steps(3)) await expect(step()).rejects.toEqual(code("stale_epoch"));
    const again = await place();
    await expect(service.authenticate(requestOf({ ...again, counter: 1 }))).resolves.toMatchObject({
      identity: { epoch: 2 },
    });
  });

  it("names the stop, not the counter, when a stopped worker repeats a request", async () => {
    const { service, scope, place } = hub(createMemorySwarmIdentityStore());
    const worker = await place();
    const used = requestOf({ ...worker, counter: 1 });
    await service.authenticate(used);
    await expect(service.authenticate(used)).rejects.toEqual(code("counter_replayed"));

    scope.state = { epoch: 2, stopped: true };
    await expect(service.authenticate(used)).rejects.toEqual(code("scope_stopped"));
    // Whoever cannot sign for the worker is not told that it was stopped.
    const forged = requestOf({ ...worker, key: newKey(), counter: 1 });
    await expect(service.authenticate(forged)).rejects.toEqual(code("bad_signature"));

    // The resume lets in neither the old request nor one that the stop refused.
    const refusedOnce = requestOf({ ...worker, counter: 2 });
    await expect(service.authenticate(refusedOnce)).rejects.toEqual(code("scope_stopped"));
    scope.state = { epoch: 2, stopped: false };
    for (const request of [used, refusedOnce])
      await expect(service.authenticate(request)).rejects.toEqual(code("stale_epoch"));
  });

  it("catches a stop or a revocation that lands while the body arrives", async () => {
    const { service, scope, place } = hub(createMemorySwarmIdentityStore());
    const worker = await place();
    const during = (counter: number, event: () => unknown) => ({
      ...requestOf({ ...worker, counter }),
      readBody: async () => {
        await event();
        return Buffer.from("{}");
      },
    });
    await expect(
      service.authenticate(during(1, () => (scope.state = { epoch: 2, stopped: true }))),
    ).rejects.toEqual(code("scope_stopped"));
    scope.state = { epoch: 1, stopped: false };
    await expect(service.authenticate(during(2, () => service.revoke(PLACED)))).rejects.toEqual(
      code("worker_revoked"),
    );
  });

  it("fails closed when the stop state cannot be read or makes no sense", async () => {
    const { service, scope, place } = hub(createMemorySwarmIdentityStore());
    const worker = await place();
    let counter = 0;
    for (const state of [{}, { epoch: Number.NaN, stopped: false }, { epoch: 1 }]) {
      scope.state = state as SwarmScopeState;
      await expect(
        service.authenticate(requestOf({ ...worker, counter: ++counter })),
      ).rejects.toEqual(code("scope_stopped"));
    }
    const broken = hub(createMemorySwarmIdentityStore(), {
      epoch: () => Promise.reject(new Error("store away")),
    });
    await expect(broken.service.issueJoinToken(PLACED)).rejects.toThrow("store away");
  });
});

it("rotates the hub's key without stopping a worker, and refuses the old key once it is retired", async () => {
  const store = createMemorySwarmIdentityStore();
  const next = { kid: "hub-2", key: newKey() };
  let ring = keyringOf(HUB_KEY);
  const keyring = {
    signingKey: () => ring.signingKey(),
    publicJwks: () => ring.publicJwks(),
  };
  const { service, place } = hub(store, { keyring });
  const working = await place();
  const pending = await service.issueJoinToken({ ...PLACED, workerId: "worker-2" });
  const late = await service.issueJoinToken({ ...PLACED, workerId: "worker-3" });
  await service.authenticate(requestOf({ ...working, counter: 1 }));

  ring = keyringOf(next, HUB_KEY);
  await service.authenticate(requestOf({ ...working, counter: 2 }));
  await service.enroll(HERE, enrollment(pending.joinToken, newKey(), START));
  await place({ workerId: "worker-4" });

  ring = keyringOf(next);
  const { identity } = await service.authenticate(requestOf({ ...working, counter: 3 }));
  await service.renew(identity);
  await place({ workerId: "worker-5" });
  await expect(service.enroll(HERE, enrollment(late.joinToken, newKey(), START))).rejects.toEqual(
    code("join_token_invalid"),
  );
});

it("signs with a new key as soon as the key file holds one", async () => {
  const folder = mkdtempSync(join(tmpdir(), "omega-swarm-key-"));
  const file = join(folder, "hub.pem");
  cleanups.push(() => {
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  });
  const replaceKey = (): void =>
    writeFileSync(file, newKey().export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  replaceKey();
  vi.stubEnv("OMEGA_A2A_SIGNING_KEY_FILE", file);
  const { service, place } = hub(createMemorySwarmIdentityStore(), { keyring: cardJoinKeyring() });
  const working = await place();
  const open = await service.issueJoinToken({ ...PLACED, workerId: "worker-2" });
  replaceKey();
  await expect(service.enroll(HERE, enrollment(open.joinToken, newKey(), START))).rejects.toEqual(
    code("join_token_invalid"),
  );
  await place({ workerId: "worker-3" });
  await expect(service.authenticate(requestOf({ ...working, counter: 1 }))).resolves.toBeDefined();
});

it("takes only session lengths between 10 and 15 minutes", () => {
  const store = createMemorySwarmIdentityStore();
  for (const sessionTtlMs of [SWARM_SESSION_MIN_MS - 1, SWARM_SESSION_MAX_MS + 1, Number.NaN])
    expect(() => hub(store, { sessionTtlMs })).toThrow(RangeError);
  expect(() => hub(store, { sessionTtlMs: SWARM_SESSION_MAX_MS })).not.toThrow();
});

// The worker's half of the protocol is in packages/cli/src/swarm/join-token.ts; its test holds the same vector.
it("accepts the wire format the worker client is pinned to", async () => {
  const seed = Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.alloc(32, 7),
  ]);
  const key = createPrivateKey({ key: seed, format: "der", type: "pkcs8" });
  const sessionId = Buffer.alloc(16, 2).toString("base64url");
  const store: SwarmIdentityStore = {
    ...createMemorySwarmIdentityStore(),
    advance: async () => true,
    session: async () => ({
      ...PLACED,
      sessionId,
      publicKey: publicOf(key),
      epoch: 1,
      expiresAt: Number.MAX_SAFE_INTEGER,
      revoked: false,
    }),
  };
  const { service } = hub(store, { now: () => 1_700_000_000_000 });
  await expect(
    service.authenticate({
      orgId: ORG,
      method: "POST",
      target: "/swarm/v1/renew?x=1",
      proof:
        "v1.AgICAgICAgICAgICAgICAg.d29ya2VyLTE.3.9.1700000000000.snCtHAtI8LqPBbgYSmioWpWTK2WE8ydSgOth2n-nWCs.tjd71VlNNDzF0rRtmmRK1rv5EWLdEBWSvSDWaJkLo-bGpaqrXCQAz70bsx5VMX0CSe7wxr4_x8VmWxx4ziu_BQ",
      readBody: async () => Buffer.from('{"leaseId":"l1"}'),
    }),
  ).resolves.toMatchObject({ identity: { workerId: "worker-1" } });
  expect(enrollment("omega-join.v1.payload.signature", key, 1_700_000_000_000).signature).toBe(
    "V08exIA6RLHqse2oiPleLV1_HGMV2nwHrUvK17l8uznjosEWljcYOviM1vyz2OXz8TcdLtcgqYIPQ4p7AUtgCg",
  );
});

describe("the worker routes", () => {
  const BASE = `/swarm/v1/swarms/${SWARM}/workers`;

  function routes() {
    const built = hub(createMemorySwarmIdentityStore());
    const mounted = createSwarmIdentityRoutes({
      identity: built.service,
      orgId: ORG,
      isOperator: ({ req }) => req.headers.authorization === "Bearer operator",
      isSecure: ({ req }) => req.headers["x-test-plain"] === undefined,
    });
    const context = (
      pathname: string,
      body: string,
      headers: Record<string, string>,
      method = "POST",
      search = "",
    ) => {
      const answer: { status?: number; value?: any; headers?: Record<string, string> } = {};
      const value = {
        method,
        pathname,
        search,
        cors: { "access-control-allow-origin": "https://studio.test" },
        req: Object.assign(Readable.from(body === "" ? [] : [Buffer.from(body)]), { headers }),
        sendJson: (status: number, sent: unknown, _head: boolean, sentHeaders: any) =>
          Object.assign(answer, { status, value: sent, headers: sentHeaders }),
        sendError: (status: number, error: string, _message: string, sentHeaders: any) =>
          Object.assign(answer, { status, value: error, headers: sentHeaders }),
      } as unknown as ServeMountContext;
      return { value, answer };
    };
    const call = async (
      pathname: string,
      body: string,
      headers: Record<string, string> = {},
      method?: string,
    ) => {
      const { value, answer } = context(pathname, body, headers, method);
      await mounted.handle(value);
      return answer;
    };
    return { ...built, mounted, context, call };
  }
  const placement = JSON.stringify({
    workerId: "worker-1",
    squadId: "squad-1",
    role: "reviewer",
    sandboxRef: "e2b/sbx-1",
    orgId: "org-b",
    swarmId: "swarm-b",
  });
  const operator = { authorization: "Bearer operator" };

  it("place, enroll, renew and revoke a worker", async () => {
    const { mounted, context, call } = routes();
    expect(mounted.matches(`${BASE}/enroll`)).toBe(true);
    for (const other of [`${BASE}/enroll/x`, `${BASE}`, "/swarm/v1/lease", `x${BASE}/enroll`])
      expect(mounted.matches(other)).toBe(false);

    const issued = await call(`${BASE}/join-tokens`, placement, operator);
    expect(issued).toMatchObject({
      status: 201,
      headers: {
        "cache-control": "no-store",
        "access-control-allow-origin": "https://studio.test",
      },
    });
    const key = newKey();
    const joining = JSON.stringify(enrollment(issued.value.joinToken, key, START));
    const enrolled = await call(`${BASE}/enroll`, joining);
    expect(enrolled).toMatchObject({
      status: 201,
      value: { worker: { ...HERE, role: "reviewer" } },
    });
    expect(await call(`${BASE}/enroll`, joining)).toMatchObject({
      status: 401,
      value: "join_token_spent",
    });

    const { sessionId } = enrolled.value;
    const proof = (counter: number, target: string, body: string) => ({
      [SWARM_WORKER_PROOF_HEADER]: proofOf({ sessionId, key, counter, target, body }),
    });
    expect(await call(`${BASE}/renew`, "{}", proof(1, `${BASE}/renew`, "{}"))).toMatchObject({
      status: 200,
      value: { expiresAt: START + SWARM_SESSION_MIN_MS },
    });
    const lease = context("/swarm/v1/lease", '{"workerId":"x"}', {
      ...proof(2, "/swarm/v1/lease", '{"workerId":"x"}'),
    });
    expect(stampedWorkerBody(await mounted.authenticate(lease.value))).toEqual({
      swarmId: SWARM,
      workerId: "worker-1",
    });
    expect(await call(`${BASE}/revoke`, '{"workerId":"worker-1"}', operator)).toMatchObject({
      status: 200,
      value: { revoked: true },
    });
    expect(await call(`${BASE}/renew`, "{}", proof(3, `${BASE}/renew`, "{}"))).toMatchObject({
      status: 401,
      value: "worker_revoked",
    });
  });

  it("sign the query, hold a worker to the swarm in the path and keep a short token short", async () => {
    const { mounted, context, call, place } = routes();
    const { sessionId, key } = await place();
    const signedFor = (counter: number, target: string) => ({
      [SWARM_WORKER_PROOF_HEADER]: proofOf({ sessionId, key, counter, target }),
    });
    const asked = (counter: number, target: string) =>
      context("/swarm/v1/x", "{}", signedFor(counter, target), "POST", "?a=1").value;
    await expect(mounted.authenticate(asked(1, "/swarm/v1/x"))).rejects.toEqual(
      code("bad_signature"),
    );
    await expect(mounted.authenticate(asked(1, "/swarm/v1/x?a=1"))).resolves.toBeDefined();
    const elsewhere = "/swarm/v1/swarms/swarm-b/workers/renew";
    expect(await call(elsewhere, "{}", signedFor(2, elsewhere))).toMatchObject({
      status: 401,
      value: "wrong_swarm",
    });
    const short = JSON.stringify({ ...JSON.parse(placement), ttlMs: 30_000 });
    expect(await call(`${BASE}/join-tokens`, short, operator)).toMatchObject({
      status: 201,
      value: { expiresAt: START + 30_000 },
    });
  });

  it("let no worker place or revoke one, and refuse plain http", async () => {
    const { place, call } = routes();
    const { sessionId, key } = await place();
    for (const action of ["join-tokens", "revoke"]) {
      const target = `${BASE}/${action}`;
      const proof = proofOf({ sessionId, key, counter: 1, target, body: placement });
      expect(await call(target, placement, { [SWARM_WORKER_PROOF_HEADER]: proof })).toMatchObject({
        status: 401,
        value: "unauthorized",
      });
    }
    const plain = { ...operator, "x-test-plain": "1" };
    for (const action of ["join-tokens", "enroll", "renew", "revoke"])
      expect(await call(`${BASE}/${action}`, placement, plain)).toMatchObject({
        status: 400,
        value: "insecure_transport",
      });
  });

  it("answer a bad request with its reason and hide any other failure", async () => {
    const { call, scope } = routes();
    const send = (body: string) => call(`${BASE}/join-tokens`, body, operator);
    expect(await send("{")).toMatchObject({ status: 400, value: "invalid_request" });
    expect(await send("[]")).toMatchObject({ status: 400, value: "invalid_request" });
    expect(await send("{}")).toMatchObject({ status: 400, value: "invalid_request" });
    expect(await send(" ".repeat(20_000))).toMatchObject({ status: 413, value: "body_too_large" });
    expect(await call(`${BASE}/enroll`, "", {}, "GET")).toMatchObject({ status: 405 });
    expect(await call("/swarm/v1/swarms/%zz/workers/enroll", "{}")).toMatchObject({ status: 400 });
    Object.defineProperty(scope, "state", {
      get: () => {
        throw new Error("/secret/path is locked");
      },
    });
    const failed = await send(placement);
    expect(failed).toMatchObject({ status: 500, value: "server_error" });
    expect(JSON.stringify(failed)).not.toContain("/secret/path");
  });
});
