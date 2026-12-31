import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalSandboxProvider } from "../sandbox/index.js";
import { execWithSensitiveEnv } from "../sandbox/sensitive-environment.js";
import {
  createSwarmSecretBroker,
  SwarmSecretBrokerError,
  type SwarmSecretAccess,
  type SwarmSecretAuditEntry,
  type SwarmSecretAuthority,
  type SwarmSecretBrokerOptions,
  type SwarmSecretCheck,
  type SwarmSecretEnrollment,
  type SwarmSecretGrant,
  type SwarmSecretLease,
} from "./swarm-secret-broker.js";

const CANARY = 'canary "7f3a" /+& é secret';
const LEASE_MS = 30_000;

/**
 * A hub in memory: the authority the broker reads, with the verbs a test drives it by. Its answers can
 * be held on their way, so the hub moves on before the broker sees them.
 */
function createHub() {
  const enrollments = new Map<string, SwarmSecretEnrollment>();
  const leases = new Map<string, SwarmSecretLease>();
  const epochs = new Map<string, number>();
  let enrolled = 0;
  const hub = {
    now: 1_000_000,
    down: false,
    travel: Promise.resolve(),
    /** Hold every answer given from now on until the returned function is called. */
    hold(): () => void {
      let release: () => void = () => undefined;
      hub.travel = new Promise((resolve) => {
        release = resolve;
      });
      return release;
    },
    async answer<T>(value: T): Promise<T> {
      if (hub.down) throw new Error("hub is down");
      await hub.travel;
      return value;
    },
    epochOf: (swarmId: string, workerId?: string) =>
      (epochs.get(swarmId) ?? 0) +
      (workerId === undefined ? 0 : (epochs.get(`${swarmId}/${workerId}`) ?? 0)),
    bumpEpoch(target: string) {
      epochs.set(target, (epochs.get(target) ?? 0) + 1);
    },
    enroll(workerId: string, role: string, swarmId = "swarm-1") {
      enrolled += 1;
      const enrollment: SwarmSecretEnrollment = {
        swarmId,
        workerId,
        role,
        enrollmentId: `enrollment-${enrolled}`,
        epoch: hub.epochOf(swarmId, workerId),
      };
      enrollments.set(`${swarmId}/${workerId}`, enrollment);
      return enrollment;
    },
    unenroll: (workerId: string, swarmId = "swarm-1") =>
      enrollments.delete(`${swarmId}/${workerId}`),
    lease(workerId: string, leaseId: string, swarmId = "swarm-1") {
      const lease = { swarmId, leaseId, workerId, fence: 1, expiresAtMs: hub.now + LEASE_MS };
      leases.set(`${swarmId}/${leaseId}`, lease);
      return lease;
    },
    dropLease: (leaseId: string, swarmId = "swarm-1") => leases.delete(`${swarmId}/${leaseId}`),
    /** Enroll a worker, lease it work, and return what its pulls present. */
    join(workerId: string, role: string, swarmId = "swarm-1"): SwarmSecretAccess {
      const { enrollmentId } = hub.enroll(workerId, role, swarmId);
      const { leaseId, fence } = hub.lease(workerId, `lease-${workerId}`, swarmId);
      return { swarmId, workerId, enrollmentId, leaseId, fence };
    },
    authority: {
      readEnrollment: ({ swarmId, workerId }) =>
        hub.answer(enrollments.get(`${swarmId}/${workerId}`)),
      readLease: ({ swarmId, leaseId }) => hub.answer(leases.get(`${swarmId}/${leaseId}`)),
      readStopEpoch: ({ swarmId, workerId }) => hub.answer(hub.epochOf(swarmId, workerId)),
    } satisfies SwarmSecretAuthority,
  };
  return hub;
}

function setup(options: Partial<SwarmSecretBrokerOptions> = {}) {
  const hub = createHub();
  const get = vi.fn((key: string): string | undefined => `${CANARY} ${key}`);
  const broker = createSwarmSecretBroker({
    source: { get },
    authority: hub.authority,
    clock: () => hub.now,
    ...options,
  });
  let execs = 0;
  const pull = (access: SwarmSecretAccess, ...keys: string[]) => {
    execs += 1;
    return broker.withExecSecrets(access, { execId: `exec-${execs}`, keys }, async (secrets) =>
      (await secrets.take()).map(({ name, value }) => [name, value === `${CANARY} ${name}`]),
    );
  };
  return { hub, get, broker, pull };
}

function workerGrant(
  access: SwarmSecretAccess,
  key = "API_TOKEN",
  ttlMs?: number,
): SwarmSecretGrant {
  return {
    key,
    scope: { kind: "worker", workerId: access.workerId },
    lease: { swarmId: access.swarmId, leaseId: access.leaseId },
    reason: "deploys",
    ...(ttlMs === undefined ? {} : { ttlMs }),
  };
}

function roleGrant(role: string, key = "API_TOKEN", swarmId = "swarm-1"): SwarmSecretGrant {
  return { key, scope: { kind: "role", swarmId, role }, reason: "role needs it" };
}

/** The error a promise rejects with; fails when it resolves. */
async function rejection(promise: Promise<unknown>): Promise<SwarmSecretBrokerError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(SwarmSecretBrokerError);
  return error as SwarmSecretBrokerError;
}

async function expectDenied(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await rejection(promise);
  expect(error.code).toBe("denied");
  expect(error.denials.map((denial) => denial.reason)).toEqual(error.denials.map(() => reason));
  expect(error.denials.length).toBeGreaterThan(0);
}

/** Every spelling a leak of the canary could take in text. */
function expectNoCanary(...surfaces: unknown[]): void {
  for (const surface of surfaces) {
    const text = `${JSON.stringify(surface)}\n${inspect(surface, { depth: 20, showHidden: true })}`;
    expect(text).not.toContain("7f3a");
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("who gets a secret", () => {
  it("releases a worker's own grant and a grant for its role", async () => {
    const { hub, broker, pull } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker, "API_TOKEN"));
    await broker.grant(roleGrant("deployer", "REGISTRY_TOKEN"));
    expect(await pull(worker, "API_TOKEN", "REGISTRY_TOKEN")).toEqual([
      ["API_TOKEN", true],
      ["REGISTRY_TOKEN", true],
    ]);
  });

  it("denies a key nobody granted, without asking the source", async () => {
    const { hub, get, pull } = setup();
    await expectDenied(pull(hub.join("w1", "deployer"), "API_TOKEN"), "not_granted");
    expect(get).not.toHaveBeenCalled();
  });

  it("denies another worker's grant, even in the same role", async () => {
    const { hub, broker, pull } = setup();
    await broker.grant(workerGrant(hub.join("w1", "deployer")));
    await expectDenied(pull(hub.join("w2", "deployer"), "API_TOKEN"), "not_granted");
  });

  it("denies another role's grant and ignores a role the caller claims", async () => {
    const { hub, broker, pull } = setup();
    await broker.grant(roleGrant("deployer"));
    const tester = { ...hub.join("w2", "tester"), role: "deployer" };
    await expectDenied(pull(tester, "API_TOKEN"), "not_granted");
  });

  it("keeps equal worker, role and lease names of two swarms apart", async () => {
    const { hub, broker, pull } = setup();
    await broker.grant(workerGrant(hub.join("w1", "deployer", "swarm-1")));
    await broker.grant(roleGrant("deployer", "ROLE_TOKEN", "swarm-1"));
    const other = hub.join("w1", "deployer", "swarm-2");
    await expectDenied(pull(other, "API_TOKEN"), "not_granted");
    await expectDenied(pull(other, "ROLE_TOKEN"), "not_granted");
  });

  it("binds a worker grant to its lease: the worker's next lease does not inherit it", async () => {
    const { hub, broker, pull } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker));
    const next = { ...worker, leaseId: hub.lease("w1", "lease-next").leaseId };
    await expectDenied(pull(next, "API_TOKEN"), "not_granted");
  });

  it("denies a worker that names another worker's lease or enrollment", async () => {
    const { hub, broker, pull } = setup();
    const w1 = hub.join("w1", "deployer");
    const w2 = hub.join("w2", "deployer");
    await broker.grant(roleGrant("deployer"));
    await expectDenied(pull({ ...w2, leaseId: w1.leaseId }, "API_TOKEN"), "lease_not_held");
    await expectDenied(pull({ ...w2, enrollmentId: w1.enrollmentId }, "API_TOKEN"), "not_enrolled");
    await expectDenied(pull({ ...w1, workerId: "w2" }, "API_TOKEN"), "not_enrolled");
    await expectDenied(pull({ ...w1, fence: w1.fence + 1 }, "API_TOKEN"), "lease_not_held");
  });

  it("releases all keys or none", async () => {
    const { hub, broker, get, pull } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker));
    const error = await rejection(pull(worker, "API_TOKEN", "OTHER_TOKEN"));
    expect(error.denials).toEqual([{ key: "OTHER_TOKEN", reason: "not_granted" }]);
    expect(get).not.toHaveBeenCalled();
  });
});

describe("pull after enrollment", () => {
  it("denies a worker that never enrolled or has no lease", async () => {
    const { hub, broker, pull } = setup();
    await broker.grant(roleGrant("deployer"));
    const worker = hub.join("w1", "deployer");
    hub.unenroll("w1");
    await expectDenied(pull(worker, "API_TOKEN"), "not_enrolled");
    const { enrollmentId } = hub.enroll("w1", "deployer");
    hub.dropLease(worker.leaseId);
    await expectDenied(pull({ ...worker, enrollmentId }, "API_TOKEN"), "lease_not_held");
  });

  it("refuses a worker grant before the worker enrolled with that lease", async () => {
    const { hub, broker } = setup();
    const worker = { ...hub.join("w1", "deployer") };
    hub.unenroll("w1");
    await expect(broker.grant(workerGrant(worker))).rejects.toThrow(/not_enrolled|lease_not_held/u);
    hub.enroll("w1", "deployer");
    await expect(broker.grant(workerGrant({ ...worker, leaseId: "none" }))).rejects.toThrow(
      SwarmSecretBrokerError,
    );
    expect(broker.listGrants()).toEqual([]);
  });

  it("denies when the authority throws or answers with a malformed record", async () => {
    const { hub, broker, pull } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(roleGrant("deployer"));
    hub.down = true;
    await expectDenied(pull(worker, "API_TOKEN"), "authority_unavailable");
    hub.down = false;

    const lease = await hub.authority.readLease(worker);
    const enrollment = await hub.authority.readEnrollment(worker);
    for (const broken of [
      { ...lease, expiresAtMs: Number.NaN },
      { ...lease, expiresAtMs: Number.POSITIVE_INFINITY },
      { ...lease, leaseId: "another" },
      null,
    ]) {
      vi.spyOn(hub.authority, "readLease").mockResolvedValue(broken as SwarmSecretLease);
      await expectDenied(pull(worker, "API_TOKEN"), "authority_unavailable");
    }
    vi.restoreAllMocks();
    vi.spyOn(hub.authority, "readEnrollment").mockResolvedValue({
      ...enrollment,
      workerId: "w2",
    } as SwarmSecretEnrollment);
    await expectDenied(pull(worker, "API_TOKEN"), "authority_unavailable");
    vi.restoreAllMocks();
    vi.spyOn(hub.authority, "readStopEpoch").mockResolvedValue(Number.NaN);
    await expectDenied(pull(worker, "API_TOKEN"), "authority_unavailable");
  });
});

describe("access ends with the lease", () => {
  it("caps a longer TTL at the lease deadline and denies at that instant", async () => {
    const { hub, broker, pull } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker, "API_TOKEN", LEASE_MS * 100));
    const deadline = hub.now + LEASE_MS;
    expect(await broker.checkSecret(worker, "API_TOKEN")).toMatchObject({ expiresAtMs: deadline });
    hub.now = deadline - 1;
    await pull(worker, "API_TOKEN");
    hub.now = deadline;
    await expectDenied(pull(worker, "API_TOKEN"), "lease_expired");
  });

  it("follows a renewed lease, and keeps a shorter TTL as it is", async () => {
    const { hub, broker, pull } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker, "API_TOKEN"));
    await broker.grant(workerGrant(worker, "SHORT_TOKEN", 40_000));
    hub.now += 20_000;
    hub.lease("w1", worker.leaseId);
    hub.now += 19_999;
    await pull(worker, "API_TOKEN", "SHORT_TOKEN");
    hub.now += 1;
    await expectDenied(pull(worker, "SHORT_TOKEN"), "expired");
    await pull(worker, "API_TOKEN");
  });

  it("does not end a grant whose lease is renewed while the sweep's answers travel", async () => {
    const { hub, broker, pull } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker));
    await broker.withExecSecrets(worker, { execId: "e", keys: ["API_TOKEN"] }, async () => {
      hub.now += LEASE_MS - 1;
      const release = hub.hold();
      const swept = broker.revalidate();
      hub.lease("w1", worker.leaseId);
      hub.now += 1;
      release();
      expect(await swept).toEqual({ revokedGrants: 0, abortedExecs: 0, unchecked: 0 });
    });
    await pull(worker, "API_TOKEN");
  });
});

describe("revocation", () => {
  it("revokes one grant, once", async () => {
    const { hub, broker, pull } = setup();
    const worker = hub.join("w1", "deployer");
    const { id } = await broker.grant(workerGrant(worker));
    expect(broker.revoke(id)).toBe(true);
    expect(broker.revoke(id)).toBe(false);
    expect(broker.revoke("unknown")).toBe(false);
    expect(broker.listGrants()).toEqual([]);
    await expectDenied(pull(worker, "API_TOKEN"), "revoked");
  });

  it("cuts a stopped worker off from worker and role grants, and leaves its peers alone", async () => {
    const { hub, broker, pull } = setup();
    const w1 = hub.join("w1", "deployer");
    const w2 = hub.join("w2", "deployer");
    await broker.grant(workerGrant(w1, "OWN_TOKEN"));
    await broker.grant(roleGrant("deployer"));
    await broker.revokeWorker(w1);
    await expectDenied(pull(w1, "OWN_TOKEN"), "worker_revoked");
    await expectDenied(pull(w1, "API_TOKEN"), "worker_revoked");
    await pull(w2, "API_TOKEN");
  });

  it("lets a stopped worker back in only through a new enrollment", async () => {
    const { hub, broker, pull } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(roleGrant("deployer"));
    await broker.revokeWorker(worker);
    await broker.revalidate();
    await expectDenied(pull(worker, "API_TOKEN"), "worker_revoked");
    const { enrollmentId } = hub.enroll("w1", "deployer");
    await pull({ ...worker, enrollmentId }, "API_TOKEN");
  });

  it("stops a worker while the authority is down, and does not block it for ever", async () => {
    const { hub, broker, pull } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(roleGrant("deployer"));
    hub.down = true;
    await broker.revokeWorker(worker);
    hub.down = false;
    await expectDenied(pull(worker, "API_TOKEN"), "worker_revoked");
    await broker.revalidate();
    await expectDenied(pull(worker, "API_TOKEN"), "worker_revoked");
    const { enrollmentId } = hub.enroll("w1", "deployer");
    await pull({ ...worker, enrollmentId }, "API_TOKEN");
  });

  it("cuts off a lost lease at once, whatever the authority still says", async () => {
    const { hub, broker, pull } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker));
    await broker.grant(roleGrant("deployer", "ROLE_TOKEN"));
    broker.revokeLease(worker);
    await expectDenied(pull(worker, "API_TOKEN"), "lease_lost");
    await expectDenied(pull(worker, "ROLE_TOKEN"), "lease_lost");
  });

  it("denies the next pull after a stop epoch changed, with no call to the broker", async () => {
    const { hub, broker, pull } = setup();
    const w1 = hub.join("w1", "deployer");
    const w2 = hub.join("w2", "deployer");
    await broker.grant(roleGrant("deployer"));
    hub.bumpEpoch("swarm-1/w1");
    await expectDenied(pull(w1, "API_TOKEN"), "epoch_changed");
    await pull(w2, "API_TOKEN");
    hub.bumpEpoch("swarm-1");
    await expectDenied(pull(w2, "API_TOKEN"), "epoch_changed");
  });

  it("does not hand grants from before a stop to a worker that enrolled after it", async () => {
    const { hub, broker, pull } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker, "OWN_TOKEN"));
    await broker.grant(roleGrant("deployer"));
    hub.bumpEpoch("swarm-1");
    const { enrollmentId } = hub.enroll("w1", "deployer");
    const back = { ...worker, enrollmentId };
    await expectDenied(pull(back, "OWN_TOKEN"), "revoked");
    await expectDenied(pull(back, "API_TOKEN"), "revoked");
    await broker.grant(roleGrant("deployer"));
    await pull(back, "API_TOKEN");
  });

  it("sweeps grants whose lease, epoch or TTL ended, and none while the authority is down", async () => {
    const { hub, broker } = setup();
    const w1 = hub.join("w1", "deployer");
    const w2 = hub.join("w2", "deployer");
    await broker.grant(workerGrant(w1, "LOST_TOKEN"));
    await broker.grant(workerGrant(w2, "SHORT_TOKEN", 10));
    await broker.grant(workerGrant(w2, "KEPT_TOKEN"));
    hub.dropLease(w1.leaseId);
    hub.now += 10;
    hub.down = true;
    expect(await broker.revalidate()).toEqual({ revokedGrants: 1, abortedExecs: 0, unchecked: 2 });
    hub.down = false;
    expect(await broker.revalidate()).toEqual({ revokedGrants: 1, abortedExecs: 0, unchecked: 0 });
    expect(broker.listGrants().map(({ key }) => key)).toEqual(["KEPT_TOKEN"]);
    hub.bumpEpoch("swarm-1/w2");
    expect((await broker.revalidate()).revokedGrants).toBe(1);
    expect(broker.listGrants()).toEqual([]);
  });

  type Stop = (context: ReturnType<typeof setup>, access: SwarmSecretAccess, id: string) => unknown;
  const revocations: readonly (readonly [string, Stop])[] = [
    ["the grant is revoked", ({ broker }, _access, id) => broker.revoke(id)],
    ["the worker is stopped", ({ broker }, access) => broker.revokeWorker(access)],
    ["the lease is lost", ({ broker }, access) => broker.revokeLease(access)],
  ];
  const sweeps: readonly (readonly [string, Stop])[] = [
    [
      "the stop epoch changes",
      ({ hub, broker }) => {
        hub.bumpEpoch("swarm-1");
        return broker.revalidate();
      },
    ],
    [
      "the lease runs out",
      ({ hub, broker }) => {
        hub.now += LEASE_MS;
        return broker.revalidate();
      },
    ],
  ];

  it.each(revocations)("aborts a running exec before the call returns when %s", async (_, stop) => {
    const context = setup();
    const worker = context.hub.join("w1", "deployer");
    const { id } = await context.broker.grant(workerGrant(worker));
    const request = { execId: "e", keys: ["API_TOKEN"] };
    await context.broker.withExecSecrets(worker, request, async (secrets) => {
      expect(secrets.signal.aborted).toBe(false);
      const stopped = stop(context, worker, id);
      expect(secrets.signal.aborted).toBe(true);
      await stopped;
      await expect(secrets.take()).rejects.toThrow(SwarmSecretBrokerError);
    });
  });

  it.each(sweeps)("aborts a running exec in the sweep after %s", async (_name, stop) => {
    const context = setup();
    const worker = context.hub.join("w1", "deployer");
    const { id } = await context.broker.grant(workerGrant(worker));
    const request = { execId: "e", keys: ["API_TOKEN"] };
    await context.broker.withExecSecrets(worker, request, async (secrets) => {
      expect(await stop(context, worker, id)).toMatchObject({ abortedExecs: 1 });
      expect(secrets.signal.aborted).toBe(true);
      await expect(secrets.take()).rejects.toThrow(SwarmSecretBrokerError);
    });
  });

  it("aborts only the execs a stop covers", async () => {
    const { hub, broker } = setup();
    const w1 = hub.join("w1", "deployer");
    const w2 = hub.join("w2", "deployer");
    await broker.grant(roleGrant("deployer"));
    await broker.withExecSecrets(w1, { execId: "e", keys: ["API_TOKEN"] }, async (stopped) => {
      await broker.withExecSecrets(w2, { execId: "e", keys: ["API_TOKEN"] }, async (kept) => {
        await broker.revokeWorker(w1);
        expect([stopped.signal.aborted, kept.signal.aborted]).toEqual([true, false]);
        expect(await kept.take()).toHaveLength(1);
      });
    });
  });

  it.each([...revocations, ...sweeps])(
    "releases nothing when %s while the source is read",
    async (_name, stop) => {
      let answer: (value: string) => void = () => undefined;
      const get = vi.fn(
        () =>
          new Promise<string>((resolve) => {
            answer = resolve;
          }),
      );
      const context = setup({ source: { get } });
      const worker = context.hub.join("w1", "deployer");
      const { id } = await context.broker.grant(workerGrant(worker));
      const run = vi.fn();
      const request = { execId: "e", keys: ["API_TOKEN"] };
      const pulled = rejection(context.broker.withExecSecrets(worker, request, run));
      await vi.waitFor(() => expect(get).toHaveBeenCalled());
      await stop(context, worker, id);
      answer(CANARY);
      const error = await pulled;
      expect(error.code).toBe("denied");
      expect(run).not.toHaveBeenCalled();
      expectNoCanary(error, context.broker.audit());
    },
  );

  it.each(revocations)(
    "trusts no answer from before the call when %s: not for a release, not for take()",
    async (_name, stop) => {
      const context = setup();
      const { hub, broker, get } = context;
      const worker = hub.join("w1", "deployer");
      const { id } = await broker.grant(workerGrant(worker));
      let release: () => void = () => undefined;
      get.mockImplementationOnce(() => {
        release = hub.hold();
        return CANARY;
      });
      const run = vi.fn();
      const request = { execId: "before-release", keys: ["API_TOKEN"] };
      const pulled = rejection(broker.withExecSecrets(worker, request, run));
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
      const stopped = stop(context, worker, id);
      release();
      await stopped;
      expect((await pulled).code).toBe("denied");
      expect(run).not.toHaveBeenCalled();

      const next = setup();
      const peer = next.hub.join("w1", "deployer");
      const grant = await next.broker.grant(workerGrant(peer));
      await next.broker.withExecSecrets(
        peer,
        { execId: "before-take", keys: ["API_TOKEN"] },
        async (secrets) => {
          const releaseTake = next.hub.hold();
          const taken = rejection(secrets.take());
          const ended = stop(next, peer, grant.id);
          releaseTake();
          await ended;
          expect((await taken).code).toBe("denied");
        },
      );
    },
  );

  it("asks the authority again at take()", async () => {
    const { hub, broker } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker));
    await broker.withExecSecrets(worker, { execId: "e", keys: ["API_TOKEN"] }, async (secrets) => {
      hub.bumpEpoch("swarm-1");
      await expectDenied(secrets.take(), "epoch_changed");
    });
  });

  it("ends the exec of a revoked grant even when another grant covers its key", async () => {
    const { hub, broker, get, pull } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(roleGrant("deployer"));
    const during = await broker.grant(workerGrant(worker));
    get.mockImplementationOnce(() => {
      broker.revoke(during.id);
      return CANARY;
    });
    const run = vi.fn();
    const pulled = broker.withExecSecrets(worker, { execId: "d", keys: ["API_TOKEN"] }, run);
    await expectDenied(pulled, "revoked");
    expect(run).not.toHaveBeenCalled();
    const before = await broker.grant(workerGrant(worker));
    await broker.withExecSecrets(worker, { execId: "e", keys: ["API_TOKEN"] }, async (secrets) => {
      broker.revoke(before.id);
      await expectDenied(secrets.take(), "revoked");
    });
    await pull(worker, "API_TOKEN");
  });

  it("records no worker grant when the worker is stopped while it is made", async () => {
    const { hub, broker } = setup();
    const worker = hub.join("w1", "deployer");
    const release = hub.hold();
    const granted = rejection(broker.grant(workerGrant(worker)));
    const stopped = broker.revokeWorker(worker);
    release();
    expect((await granted).code).toBe("invalid_grant");
    await stopped;
    expect(broker.listGrants()).toEqual([]);
  });

  it("leaves a running exec alone while the authority is down", async () => {
    const { hub, broker } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker));
    await broker.withExecSecrets(worker, { execId: "e", keys: ["API_TOKEN"] }, async (secrets) => {
      hub.down = true;
      expect(await broker.revalidate()).toEqual({
        revokedGrants: 0,
        abortedExecs: 0,
        unchecked: 2,
      });
      expect(secrets.signal.aborted).toBe(false);
    });
  });
});

describe("values live for one exec", () => {
  it("hands values out once, empties them afterwards and reads them anew for the next exec", async () => {
    const { hub, broker, get } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker));
    let kept: readonly unknown[] = [];
    let late: () => Promise<unknown> = async () => undefined;
    await broker.withExecSecrets(worker, { execId: "e1", keys: ["API_TOKEN"] }, async (secrets) => {
      kept = await secrets.take();
      expect(kept).toHaveLength(1);
      await expect(secrets.take()).rejects.toThrow(/already taken/u);
    });
    expect(kept).toEqual([]);
    await broker.withExecSecrets(worker, { execId: "e2", keys: ["API_TOKEN"] }, (secrets) => {
      late = secrets.take;
    });
    await expect(late()).rejects.toThrow(/has ended/u);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("refuses a second pull for the same exec, also after the first one failed", async () => {
    const { hub, broker, get } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker));
    get.mockReturnValueOnce(undefined);
    const pullSame = () =>
      broker.withExecSecrets(worker, { execId: "same", keys: ["API_TOKEN"] }, () => "ran");
    await expectDenied(pullSame(), "no_value");
    await expectDenied(pullSame(), "exec_replayed");
  });

  it("reaches the command of the real local sandbox, and its output comes back redacted", async () => {
    const { hub, broker } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker));
    const provider = createLocalSandboxProvider();
    const workspace = await provider.createWorkspace({ label: "swarm-secret" });
    try {
      const command = {
        command: process.execPath,
        args: [
          "-e",
          "const v = process.env.API_TOKEN; process.stdout.write([v === undefined, v?.length, v].join(' '))",
        ],
      };
      const result = await broker.withExecSecrets(
        worker,
        { execId: "e", keys: ["API_TOKEN"] },
        async (secrets) => execWithSensitiveEnv(provider, workspace, command, await secrets.take()),
      );
      expect(result.stdout).toContain(`false ${`${CANARY} API_TOKEN`.length} [REDACTED`);
      const after = await provider.exec(workspace, command);
      expect(after.stdout).toBe("true  ");
      expectNoCanary(result, after, command, workspace);
    } finally {
      await provider.destroyWorkspace(workspace);
    }
  });
});

describe("no value leaves the exec", () => {
  it("keeps the canary out of grants, decisions, audit, sink, results, errors and output", async () => {
    const written: unknown[] = [];
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, "write").mockImplementation((chunk) => written.push(chunk) > 0);
    }
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void written.push(args));
    }
    vi.spyOn(process, "emitWarning").mockImplementation((warning) => void written.push(warning));
    const sunk: SwarmSecretAuditEntry[] = [];
    const { hub, broker, get } = setup({ auditSink: (entry) => sunk.push(entry) });
    const worker = hub.join("w1", "deployer");
    const grant = await broker.grant(workerGrant(worker));
    const exec = (execId: string, run: (value: string) => unknown) =>
      broker.withExecSecrets(worker, { execId, keys: ["API_TOKEN"] }, async (secrets) =>
        run((await secrets.take())[0]?.value ?? ""),
      );

    const result = await exec("e1", (value) => ({
      raw: `out ${value}`,
      json: JSON.stringify({ value }),
      twice: JSON.stringify(JSON.stringify(value)),
      url: `https://host/?t=${encodeURIComponent(value)}`,
      form: new URLSearchParams({ value }).toString(),
      [value]: [value],
    }));
    const failed = await rejection(
      exec("e2", (value) => {
        throw Object.assign(new Error(`bad ${value}`, { cause: value }), { body: value });
      }),
    );
    const thrownText = await rejection(exec("e3", (value) => Promise.reject(value)));
    get.mockImplementationOnce(() => {
      throw new Error(`vault said ${CANARY}`);
    });
    const sourceFailed = await rejection(exec("e4", () => "never"));

    expect(result.raw).toBe("out [REDACTED:SENSITIVE_ENV]");
    expect(failed.message).toContain("bad [REDACTED:SENSITIVE_ENV]");
    expect(failed.cause).toBeUndefined();
    expect(sourceFailed.denials).toEqual([{ key: "API_TOKEN", reason: "source_error" }]);
    const decision = await broker.checkSecret(worker, "API_TOKEN");
    vi.restoreAllMocks();
    expectNoCanary(grant, broker.listGrants(), decision, broker.audit(), sunk, broker, written);
    expectNoCanary(result, failed, failed.stack, thrownText, sourceFailed, sourceFailed.stack);
  });

  it("audits every grant, release, denial and revocation with who and why", async () => {
    const sunk: SwarmSecretAuditEntry[] = [];
    const { hub, broker, pull } = setup({ auditSink: (entry) => sunk.push(entry) });
    const worker = hub.join("w1", "deployer");
    const { id } = await broker.grant(workerGrant(worker));
    await pull(worker, "API_TOKEN");
    await expectDenied(pull(worker, "OTHER_TOKEN"), "not_granted");
    broker.revokeLease(worker);
    const who = { swarmId: "swarm-1", workerId: "w1", leaseId: "lease-w1" };
    expect(broker.audit()).toMatchObject([
      { ...who, kind: "grant", key: "API_TOKEN", grantId: id, reason: "deploys" },
      { ...who, kind: "release", key: "API_TOKEN", grantId: id, execId: "exec-1" },
      { ...who, kind: "deny", key: "OTHER_TOKEN", execId: "exec-2", reason: "not_granted" },
      { ...who, kind: "revoke", key: "API_TOKEN", grantId: id, reason: "lease_lost" },
    ]);
    expect(sunk).toEqual(broker.audit());
  });

  it("grants and releases nothing it cannot audit, and still revokes", async () => {
    let failing = true;
    const { hub, broker, pull } = setup({
      auditSink: () => {
        if (failing) throw new Error("disk full");
      },
    });
    const worker = hub.join("w1", "deployer");
    await expect(broker.grant(workerGrant(worker))).rejects.toThrow(/audit/u);
    expect(broker.listGrants()).toEqual([]);
    failing = false;
    const { id } = await broker.grant(workerGrant(worker));
    failing = true;
    expect((await rejection(pull(worker, "API_TOKEN"))).code).toBe("audit_unavailable");
    expect(() => broker.revoke(id)).toThrow(/audit/u);
    failing = false;
    await expectDenied(pull(worker, "API_TOKEN"), "revoked");
  });
});

describe("the check for a model relay", () => {
  it("answers what a pull would, with no source read, audit entry or value", async () => {
    const { hub, broker, get } = setup();
    const worker = hub.join("w1", "deployer");
    const own = await broker.grant(workerGrant(worker, "ANTHROPIC_API_KEY"));
    const role = await broker.grant(roleGrant("deployer", "OPENAI_API_KEY"));
    const audited = broker.audit().length;
    const check: SwarmSecretCheck = broker;
    const expiresAtMs = hub.now + LEASE_MS;
    expect(await check.checkSecret(worker, "ANTHROPIC_API_KEY")).toEqual({
      allowed: true,
      grantId: own.id,
      scopeKind: "worker",
      expiresAtMs,
    });
    expect(await check.checkSecret(worker, "OPENAI_API_KEY")).toEqual({
      allowed: true,
      grantId: role.id,
      scopeKind: "role",
      expiresAtMs,
    });
    expect(await check.checkSecret(worker, "GEMINI_API_KEY")).toEqual({
      allowed: false,
      reason: "not_granted",
    });
    await broker.revokeWorker(worker);
    expect(await check.checkSecret(worker, "OPENAI_API_KEY")).toEqual({
      allowed: false,
      reason: "worker_revoked",
    });
    expect(get).not.toHaveBeenCalled();
    expect(broker.audit()).toHaveLength(audited + 1);
  });

  it("answers malformed requests instead of rejecting", async () => {
    const { hub, broker } = setup();
    const worker = hub.join("w1", "deployer");
    for (const access of [
      undefined,
      null,
      {},
      { ...worker, fence: "1" },
      { ...worker, leaseId: "" },
    ]) {
      expect(await broker.checkSecret(access as SwarmSecretAccess, "API_TOKEN")).toEqual({
        allowed: false,
        reason: "invalid_request",
      });
    }
    expect(await broker.checkSecret(worker, "lower")).toEqual({
      allowed: false,
      reason: "invalid_request",
    });
  });
});

describe("bad input", () => {
  it.each([
    ["a reserved key", { key: "NODE_OPTIONS" }],
    ["an Omega key", { key: "OMEGA_SWARM_TOKEN" }],
    ["a lower-case key", { key: "api_token" }],
    ["no reason", { reason: " " }],
    ["a zero TTL", { ttlMs: 0 }],
    ["an endless TTL", { ttlMs: Number.POSITIVE_INFINITY }],
    ["an unknown scope", { scope: { kind: "everyone" } }],
    ["no scope", { scope: undefined }],
    ["a role without a swarm", { scope: { kind: "role", role: "deployer" } }],
    ["a worker without a lease", { lease: undefined }],
  ])("refuses a grant with %s", async (_name, change) => {
    const { hub, broker } = setup();
    const grant = { ...workerGrant(hub.join("w1", "deployer")), ...change } as SwarmSecretGrant;
    await expect(broker.grant(grant)).rejects.toThrow(SwarmSecretBrokerError);
    expect(broker.audit()).toEqual([]);
  });

  it("refuses a pull without keys, with a bad key or without an exec id", async () => {
    const { hub, broker } = setup();
    const worker = hub.join("w1", "deployer");
    for (const request of [
      { execId: "e", keys: [] },
      { execId: "e", keys: ["PATH"] },
      { execId: "", keys: ["API_TOKEN"] },
      { execId: "e", keys: Array.from({ length: 129 }, (_, index) => `K_${index}`) },
    ]) {
      const error = await rejection(broker.withExecSecrets(worker, request, () => "ran"));
      expect(error.code).toBe("invalid_request");
    }
  });

  it("takes no field from a polluted Object.prototype", async () => {
    const { hub, broker, pull } = setup();
    const worker = hub.join("w1", "deployer");
    await broker.grant(workerGrant(worker, "SHORT_TOKEN", 10));
    const { enrollmentId: _left, ...partial } = worker;
    const polluted = { enrollmentId: worker.enrollmentId, ttlExpiresAtMs: Number.MAX_VALUE };
    for (const [name, value] of Object.entries(polluted)) {
      Object.defineProperty(Object.prototype, name, { value, configurable: true });
    }
    try {
      expect(await broker.checkSecret(partial as SwarmSecretAccess, "SHORT_TOKEN")).toEqual({
        allowed: false,
        reason: "invalid_request",
      });
      hub.now += 10;
      await expectDenied(pull(worker, "SHORT_TOKEN"), "expired");
    } finally {
      for (const name of Object.keys(polluted)) Reflect.deleteProperty(Object.prototype, name);
    }
  });

  it("refuses to start without a source or an authority", () => {
    const { authority } = createHub();
    const source = { get: () => undefined };
    for (const options of [{ source }, { authority }, { source, authority: {} }]) {
      expect(() => createSwarmSecretBroker(options as SwarmSecretBrokerOptions)).toThrow(
        /required/u,
      );
    }
  });
});
