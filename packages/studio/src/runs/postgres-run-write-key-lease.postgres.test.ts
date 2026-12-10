// A keyed write whose key is committed pending before its write runs (run cancel and evaluate on a run store URL) holds the key
// under a lease its server renews. Two stores opened on one schema stand for two servers. The lease is judged on the DATABASE's
// clock, never a server's: the servers' own clocks (each store's `clock` option) are skewed by a minute in the tests that say so,
// and time passes by moving the stored lapse back, as the database's clock moving on would. Runs only when OMEGA_TEST_POSTGRES_URL
// names a database.
import { afterEach, describe, expect, it } from "vitest";
import { StudioProtocolError } from "@omega/studio-protocol";
import { STUDIO_IDEMPOTENCY_TTL_MS } from "../threads/idempotency.js";
import { WRITE_KEY_HEARTBEAT_MS, WRITE_KEY_LEASE_MS } from "./postgres-run-keys.js";
import { openPostgresPool } from "./postgres-connection.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SKEW_MS = 60_000;
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

describe.skipIf(url === undefined || url === "")("the lease on a pending write key (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  /** Two servers on one schema; `skews` is how far each server's own clock is off (ms). */
  async function open(label: string, skews: readonly [number, number] = [0, 0]) {
    const schema = `omega_key_lease_${label}_${String(process.pid)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const servers: PostgresStudioRunStore[] = [];
    for (const skew of skews) {
      const store = await createPostgresStudioRunStore(url!, { schema, max: 3, clock: () => new Date(Date.now() + skew) });
      cleanups.push(() => store.close());
      servers.push(store);
    }
    const pool = await openPostgresPool(url!, schema, 1);
    cleanups.push(() => pool.end());
    return {
      first: servers[0]!.writeKeys, second: servers[1]!.writeKeys,
      /** The database's clock moves on by `ms`: every stored lapse is that much nearer. */
      pass: async (key: string, ms: number) => {
        await pool.query(`UPDATE studio_write_keys SET expires_at = to_char((expires_at::timestamptz - $2 * interval '1 millisecond') AT TIME ZONE 'UTC', ${ISO}) WHERE key = $1`, [key, ms]);
      },
      /** How long the pending row has left on the database's clock (ms). */
      left: async (key: string) => Number((await pool.query(
        "SELECT extract(epoch FROM (expires_at::timestamptz - clock_timestamp())) * 1000 AS ms FROM studio_write_keys WHERE key = $1", [key])).rows[0]?.ms)
    };
  }
  const inFlight = async (attempt: Promise<unknown>) => {
    const error = await attempt.then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(StudioProtocolError);
    expect(error).toMatchObject({ code: "idempotency_in_flight", status: 409 });
  };

  it("a lease that is live keeps the key in flight for another server, and renewing it moves the lapse on", async () => {
    const { pass, first, second } = await open("live");
    const begun = await first.begin("lease-key", "fp", WRITE_KEY_LEASE_MS);
    expect(begun.kind).toBe("new");
    if (begun.kind !== "new") return;
    await pass("lease-key", WRITE_KEY_LEASE_MS - 2_000);
    await inFlight(second.begin("lease-key", "fp", WRITE_KEY_LEASE_MS));
    // The first server renews at a beat of its own; the lease now runs from the renewal.
    expect(await first.renew(begun.reservation, WRITE_KEY_LEASE_MS)).toBe(true);
    await pass("lease-key", WRITE_KEY_LEASE_MS - 2_000);
    await inFlight(second.begin("lease-key", "fp", WRITE_KEY_LEASE_MS));
    expect(WRITE_KEY_HEARTBEAT_MS).toBeLessThan(WRITE_KEY_LEASE_MS);
  });

  it("renewing a lease sets its lapse a full lease from the database's now, not from where the renewal was", async () => {
    const { pass, left, first } = await open("renewal");
    const begun = await first.begin("lease-key", "fp", WRITE_KEY_LEASE_MS);
    if (begun.kind !== "new") throw new Error("expected a new key");
    await pass("lease-key", WRITE_KEY_LEASE_MS - 3_000);
    expect(await left("lease-key")).toBeLessThan(4_000);
    expect(await first.renew(begun.reservation, WRITE_KEY_LEASE_MS)).toBe(true);
    expect(await left("lease-key")).toBeGreaterThan(WRITE_KEY_LEASE_MS - 3_000);
    expect(await left("lease-key")).toBeLessThanOrEqual(WRITE_KEY_LEASE_MS);
  });

  it("a lapsed lease is taken over by the next request with the key, once, and the first server's late answer is refused", async () => {
    const { pass, first, second } = await open("lapsed");
    const stopped = await first.begin("lease-key", "fp", WRITE_KEY_LEASE_MS);
    if (stopped.kind !== "new") throw new Error("expected a new key");
    await pass("lease-key", WRITE_KEY_LEASE_MS + 1_000);
    const taken = await second.begin("lease-key", "fp", WRITE_KEY_LEASE_MS);
    expect(taken.kind).toBe("new");
    if (taken.kind !== "new") return;
    // A third request meets the new owner's live lease, not a second takeover.
    await inFlight(first.begin("lease-key", "fp", WRITE_KEY_LEASE_MS));
    // The stopped server can no longer renew or answer the key: one answer per key.
    expect(await first.renew(stopped.reservation, WRITE_KEY_LEASE_MS)).toBe(false);
    await expect(first.complete(stopped.reservation, 200, { by: "stopped" }, null)).rejects.toMatchObject({ code: "idempotency_conflict" });
    await second.complete(taken.reservation, 200, { by: "taken" }, null);
    expect(await first.begin("lease-key", "fp", WRITE_KEY_LEASE_MS)).toMatchObject({ kind: "replay", status: 200, body: { by: "taken" } });
  });

  it("a live lease still answers a different request with the key 422, and a lapsed one frees the key for any request", async () => {
    const { pass, first, second } = await open("fingerprint");
    await first.begin("lease-key", "fp", WRITE_KEY_LEASE_MS);
    await expect(second.begin("lease-key", "another", WRITE_KEY_LEASE_MS)).rejects.toMatchObject({ code: "idempotency_conflict", status: 422 });
    await pass("lease-key", WRITE_KEY_LEASE_MS + 1_000);
    // The lapsed row is gone; the key belongs to whichever request reaches it first, and the other is then the different one.
    expect((await second.begin("lease-key", "another", WRITE_KEY_LEASE_MS)).kind).toBe("new");
    await expect(first.begin("lease-key", "fp", WRITE_KEY_LEASE_MS)).rejects.toMatchObject({ code: "idempotency_conflict", status: 422 });
  });

  it("an answer completed under a lease lives the key's 24 hours, not the lease, and a key without a lease is unchanged", async () => {
    const { pass, first, second } = await open("answer");
    const leased = await first.begin("leased-key", "fp", WRITE_KEY_LEASE_MS);
    const plain = await first.begin("plain-key", "fp");
    if (leased.kind !== "new" || plain.kind !== "new") throw new Error("expected new keys");
    await first.complete(leased.reservation, 200, { ok: true }, "receipt-1");
    await first.complete(plain.reservation, 200, { ok: true }, "receipt-2");
    for (const key of ["leased-key", "plain-key"]) await pass(key, WRITE_KEY_LEASE_MS * 10);
    expect(await second.begin("leased-key", "fp", WRITE_KEY_LEASE_MS)).toMatchObject({ kind: "replay", status: 200, receiptId: "receipt-1" });
    expect(await second.begin("plain-key", "fp")).toMatchObject({ kind: "replay", status: 200, receiptId: "receipt-2" });
    for (const key of ["leased-key", "plain-key"]) await pass(key, STUDIO_IDEMPOTENCY_TTL_MS);
    expect((await second.begin("leased-key", "fp", WRITE_KEY_LEASE_MS)).kind).toBe("new");
    expect((await second.begin("plain-key", "fp")).kind).toBe("new");
  });

  it("an unleased pending key is not taken over before its 24 hours (the keyed write inside one transaction)", async () => {
    const { pass, first, second } = await open("plain");
    await first.begin("plain-key", "fp");
    await pass("plain-key", WRITE_KEY_LEASE_MS * 10);
    await inFlight(second.begin("plain-key", "fp"));
  });

  // The database's clock judges the lease: a server whose own clock is a minute off neither takes a live lease early nor keeps
  // a lapsed one alive. (Each case fails when a server's clock is read instead.)
  it("DB-CLOCK: a server whose clock runs a minute behind does not take over a live lease", async () => {
    const { first, second } = await open("behind", [-SKEW_MS, 0]);
    const begun = await first.begin("lease-key", "fp", WRITE_KEY_LEASE_MS);
    expect(begun.kind).toBe("new");
    await inFlight(second.begin("lease-key", "fp", WRITE_KEY_LEASE_MS));
  });

  it("DB-CLOCK: a server whose clock runs a minute ahead does not take over a live lease", async () => {
    const { first, second } = await open("ahead", [0, SKEW_MS]);
    expect((await first.begin("lease-key", "fp", WRITE_KEY_LEASE_MS)).kind).toBe("new");
    await inFlight(second.begin("lease-key", "fp", WRITE_KEY_LEASE_MS));
  });

  it("DB-CLOCK: a lease the database's clock has lapsed is taken over though its server's clock runs a minute ahead", async () => {
    const { pass, first, second } = await open("lapsed_ahead", [SKEW_MS, 0]);
    const begun = await first.begin("lease-key", "fp", WRITE_KEY_LEASE_MS);
    if (begun.kind !== "new") throw new Error("expected a new key");
    await pass("lease-key", WRITE_KEY_LEASE_MS + 1_000);
    expect((await second.begin("lease-key", "fp", WRITE_KEY_LEASE_MS)).kind).toBe("new");
  });

  it("DB-CLOCK: a renewal sets the lapse one lease from the database's now, whatever the renewing server's clock says", async () => {
    for (const [label, skew] of [["renew_ahead", SKEW_MS], ["renew_behind", -SKEW_MS]] as const) {
      const { left, first } = await open(label, [skew, 0]);
      const begun = await first.begin("lease-key", "fp", WRITE_KEY_LEASE_MS);
      if (begun.kind !== "new") throw new Error("expected a new key");
      expect(await first.renew(begun.reservation, WRITE_KEY_LEASE_MS)).toBe(true);
      const remaining = await left("lease-key");
      expect(remaining).toBeGreaterThan(WRITE_KEY_LEASE_MS - 2_000);
      expect(remaining).toBeLessThanOrEqual(WRITE_KEY_LEASE_MS);
    }
  });
});
