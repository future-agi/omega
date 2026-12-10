// A serving replica's lease (A7) against a fake lease seam: a renew that fails while the lease is still live is retried,
// and only a confirmed end gives the incarnation up, for a fresh registered one that is renewed and released instead.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import type { StudioRunIndexStore } from "./run-store.js";
import { startReplicaLease } from "./replica-lease.js";

const LEASE_MS = 3_000, TICK_MS = 1_000;

function fakeLeases() {
  const live = new Map<string, boolean>();
  const leases = {
    register: vi.fn(async (identity: RuntimeIdentity, _milliseconds: number) => { live.set(identity.incarnation, true); return 1; }),
    renew: vi.fn(async (_identity: RuntimeIdentity, sequence: number, _milliseconds: number) => sequence + 1),
    isLive: vi.fn(async (identity: RuntimeIdentity): Promise<boolean | undefined> => live.get(identity.incarnation)),
    expire: vi.fn(async (identity: RuntimeIdentity, sequence: number) => { live.set(identity.incarnation, false); return sequence + 1; })
  };
  return { leases, live, index: { leases } as unknown as StudioRunIndexStore };
}

/** Lets the renew chain (renew, then the liveness check, then a register) settle after a tick. */
async function settle(): Promise<void> { for (let turn = 0; turn < 50; turn += 1) await Promise.resolve(); }
async function tick(): Promise<void> { await vi.advanceTimersByTimeAsync(TICK_MS); await settle(); }

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("a replica lease's renewal", () => {
  it("a transient renew failure keeps the lease and the next renew succeeds", async () => {
    const fake = fakeLeases();
    const lease = (await startReplicaLease(fake.index, "studio_server_test", LEASE_MS))!;
    const first = lease.incarnation;
    // A busy store: the lease is still live, so the failure is retried on the next tick, not taken as the end.
    fake.leases.renew.mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    await tick();
    // The liveness check itself fails as well: still not a confirmed end.
    fake.leases.renew.mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    fake.leases.isLive.mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    await tick();
    await tick();
    expect(fake.leases.renew).toHaveBeenCalledTimes(3);
    expect(fake.leases.renew.mock.calls[2]).toEqual([first, 1, LEASE_MS]);
    await tick();
    expect(fake.leases.renew.mock.calls[3]).toEqual([first, 2, LEASE_MS]);
    expect(fake.leases.register).toHaveBeenCalledOnce();
    expect(lease.incarnation).toBe(first);
    await lease.release();
  });

  it("a confirmed lost lease switches to a fresh registered incarnation and renews it", async () => {
    const fake = fakeLeases();
    const onLeaseLost = vi.fn();
    const lease = (await startReplicaLease(fake.index, "studio_server_test", LEASE_MS, onLeaseLost))!;
    const first = lease.incarnation;
    // The row ran out (a stalled event loop) or a peer revoked it: the lease confirms it ended.
    fake.live.set(first.incarnation, false);
    fake.leases.renew.mockRejectedValueOnce(new Error("Revision ownership lost"));
    await tick();
    const fresh = lease.incarnation;
    expect(fresh.incarnation).not.toBe(first.incarnation);
    expect(fresh).toMatchObject({ deploymentId: first.deploymentId, revision: first.revision, runtimeId: first.runtimeId });
    expect(fake.leases.register).toHaveBeenCalledTimes(2);
    expect(fake.leases.register.mock.calls[1]).toEqual([fresh, LEASE_MS]);
    expect(onLeaseLost).toHaveBeenCalledOnce();
    expect(onLeaseLost.mock.calls[0]).toEqual([]);
    await tick();
    expect(fake.leases.renew.mock.calls.at(-1)).toEqual([fresh, 1, LEASE_MS]);
    expect(await fake.leases.isLive(fresh)).toBe(true);
    await lease.release();
  });

  it("release after a switch revokes the current incarnation", async () => {
    const fake = fakeLeases();
    const lease = (await startReplicaLease(fake.index, "studio_server_test", LEASE_MS))!;
    const first = lease.incarnation;
    fake.live.set(first.incarnation, false);
    fake.leases.renew.mockRejectedValueOnce(new Error("Revision ownership lost"));
    await tick();
    const fresh = lease.incarnation;
    await tick();
    await lease.release();
    expect(fake.leases.expire).toHaveBeenCalledOnce();
    expect(fake.leases.expire.mock.calls[0]).toEqual([fresh, 2]);
    expect(fake.live.get(fresh.incarnation)).toBe(false);
    // Released: no renewal after it.
    const renewals = fake.leases.renew.mock.calls.length;
    await tick();
    expect(fake.leases.renew).toHaveBeenCalledTimes(renewals);
  });
});
