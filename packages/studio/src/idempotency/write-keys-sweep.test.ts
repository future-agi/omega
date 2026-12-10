// The stored answers of keyed writes (studio_write_keys) do not pile up: a keyed write sweeps the answers of other keys that are past
// their 24 hours, and keeps a live key and a pending reservation. Both stores: the SQLite file (the store's clock), and a Postgres run
// store (the database's clock, also swept by retention) when OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StudioDevStore } from "../store/dev-store.js";
import { openPostgresPool, type PostgresPool } from "../runs/postgres-connection.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "../runs/postgres-run-store.js";
import { STUDIO_IDEMPOTENCY_TTL_MS } from "../threads/idempotency.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-06-01T00:00:00.000Z");

describe("write keys on the SQLite file: an expired answer of another key is swept", () => {
  async function open() {
    const dir = await mkdtemp(path.join(tmpdir(), "studio-write-key-sweep-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    let now = T0;
    const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), clock: () => new Date(now) });
    cleanups.push(() => store.close());
    const keys = () => store.sqlite.prepare("SELECT key FROM studio_write_keys ORDER BY key").all().map((row) => String(row.key));
    return { store, keys, at: (ms: number) => { now = ms; } };
  }

  it("a keyed write sweeps another key's answer past its 24 hours", async () => {
    const f = await open();
    const old = f.store.writeKeys.begin("old-key", "fp-old");
    if (old.kind !== "new") throw new Error("expected a new key");
    f.store.writeKeys.complete(old.reservation, 201, JSON.stringify({ added: [{ id: "row-old" }] }), null);

    f.at(T0 + STUDIO_IDEMPOTENCY_TTL_MS + HOUR);
    expect(f.store.writeKeys.begin("next-key", "fp-next").kind).toBe("new");
    expect(f.keys()).toEqual(["next-key"]);
  });

  it("keeps a live key's answer and a pending reservation, and sweeps only the expired answer", async () => {
    const f = await open();
    const old = f.store.writeKeys.begin("old-key", "fp-old");
    if (old.kind !== "new") throw new Error("expected a new key");
    f.store.writeKeys.complete(old.reservation, 201, "{}", null);
    // A reservation that was not completed: the sweep leaves it to its own key.
    expect(f.store.writeKeys.begin("pending-key", "fp-pending").kind).toBe("new");

    f.at(T0 + 2 * HOUR);
    const live = f.store.writeKeys.begin("live-key", "fp-live");
    if (live.kind !== "new") throw new Error("expected a new key");
    f.store.writeKeys.complete(live.reservation, 201, JSON.stringify({ kept: true }), null);

    f.at(T0 + STUDIO_IDEMPOTENCY_TTL_MS + HOUR);
    expect(f.store.writeKeys.begin("next-key", "fp-next").kind).toBe("new");
    expect(f.keys()).toEqual(["live-key", "next-key", "pending-key"]);
    expect(f.store.writeKeys.begin("live-key", "fp-live")).toMatchObject({ kind: "replay", status: 201, body: { kept: true } });
  });
});

describe.skipIf(url === undefined || url === "")("write keys on a Postgres run store: an expired answer of another key is swept (OMEGA_TEST_POSTGRES_URL)", () => {
  let serial = 0;
  async function open() {
    serial += 1;
    const schema = `omega_write_key_sweep_${String(process.pid)}_${String(serial)}`;
    await dropPostgresStudioRunStoreSchema(url!, schema);
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const pool: PostgresPool = await openPostgresPool(url!, schema, 2);
    cleanups.push(() => pool.end());
    /** One server's store on the schema: each has its own connections. */
    const server = async (): Promise<PostgresStudioRunStore> => {
      const store = await createPostgresStudioRunStore(url!, { schema, max: 4 });
      cleanups.push(() => store.close());
      return store;
    };
    const keys = async () => (await pool.query("SELECT key FROM studio_write_keys ORDER BY key")).rows.map((row) => String(row.key));
    /** Time passes for one key: what the database stored moves back past its 24 hours, as the database's clock moving on would. */
    const age = (key: string) => pool.query("UPDATE studio_write_keys SET created_at = '2000-01-01T00:00:00.000Z', expires_at = '2000-01-02T00:00:00.000Z' WHERE key = $1", [key]);
    return { server, keys, age };
  }

  it("a keyed write on another server sweeps another key's answer past its 24 hours, and keeps a live key and a pending reservation", async () => {
    const f = await open();
    const first = await f.server();
    const old = await first.writeKeys.begin("old-key", "fp-old");
    if (old.kind !== "new") throw new Error("expected a new key");
    await first.writeKeys.complete(old.reservation, 201, { added: [{ id: "row-old" }] }, null);
    const live = await first.writeKeys.begin("live-key", "fp-live");
    if (live.kind !== "new") throw new Error("expected a new key");
    await first.writeKeys.complete(live.reservation, 201, { kept: true }, null);
    expect((await first.writeKeys.begin("pending-key", "fp-pending")).kind).toBe("new");
    await f.age("old-key");
    await f.age("pending-key");

    const second = await f.server();
    expect((await second.writeKeys.begin("next-key", "fp-next")).kind).toBe("new");
    expect(await f.keys()).toEqual(["live-key", "next-key", "pending-key"]);
    expect(await second.writeKeys.begin("live-key", "fp-live")).toMatchObject({ kind: "replay", status: 201, body: { kept: true } });
  });

  it("retention sweeps an expired answer and keeps a live one", async () => {
    const f = await open();
    const store = await f.server();
    for (const key of ["old-key", "live-key"]) {
      const begun = await store.writeKeys.begin(key, `fp-${key}`);
      if (begun.kind !== "new") throw new Error("expected a new key");
      await store.writeKeys.complete(begun.reservation, 201, { key }, null);
    }
    await f.age("old-key");
    await store.retention.apply({ now: new Date() });
    expect(await f.keys()).toEqual(["live-key"]);
  });
});
