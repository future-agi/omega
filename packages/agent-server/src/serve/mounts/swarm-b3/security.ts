// The guarded form of the `/swarm/v1` worker routes, for a hub that is given one: signed workers, one stop for every scope,
// secrets by lease, tripwires, and the model relay, wired to each other and to the hub's leases. A hub without it keeps
// its swarm bearer and has none of these routes.
//
// What only the embedder knows is passed in: which sandboxes there are, how one is destroyed, where secrets come from,
// and the stores, which it also closes.

import {
  createSwarmSecretBroker,
  type SecretSource,
  type SwarmSecretAuditEntry,
  type SwarmSecretBroker,
} from "@omega/core";
import type { ServeMountContext } from "../types.js";
import {
  createSwarmIdentity,
  createSwarmIdentityRoutes,
  type SwarmIdentityRoutes,
  type SwarmIdentityService,
  type SwarmIdentityStore,
  type SwarmJoinKeyring,
  type SwarmWorkerIdentity,
} from "./identity.js";
import {
  createSwarmKillSwitch,
  SWARM_PAUSE_RETRY_MS,
  SwarmScopePausedError,
  type SwarmKillSwitch,
  type SwarmKillSwitchOptions,
  type SwarmRequestKind,
  type SwarmStopStore,
} from "./kill-switch.js";
import {
  createSwarmModelRelay,
  createSwarmModelRelayRoutes,
  type SwarmModelRelay,
  type SwarmModelRelayOptions,
} from "./model-relay.js";
import {
  createSwarmTripwires,
  type SwarmTripwireManager,
  type SwarmTripwireOptions,
} from "./tripwires.js";

/** How often a hub finishes stops that a crash, a failed hook or another hub left. */
export const SWARM_ENFORCE_EVERY_MS = 10_000;

/** A live lease as the hub holds it now. */
export interface SwarmHeldMember {
  readonly taskId: string;
  readonly workerId: string;
  readonly fence: number;
  readonly expiresAt: number;
}

/** What the hub lends its security. */
export interface SwarmSecurityHost {
  readLease(swarmId: string, leaseId: string): SwarmHeldMember | undefined;
  isOperator(context: ServeMountContext): boolean;
  isSecure(context: ServeMountContext): boolean;
}

/** What a guarded hub needs from the program that embeds it: its organization, the stores, and which sandboxes there are and how one is destroyed. */
export interface SwarmSecurityOptions
  extends Pick<
    SwarmKillSwitchOptions,
    "workersIn" | "onDestroySandbox" | "revokeTimeoutMs" | "destroyTimeoutMs"
  > {
  /** The one organization this hub belongs to. */
  readonly orgId: string;
  readonly identityStore: SwarmIdentityStore;
  readonly stopStore: SwarmStopStore;
  readonly keyring?: SwarmJoinKeyring;
  readonly sessionTtlMs?: number;
  /** Where granted secrets come from. Without it no grant has a value. */
  readonly secretSource?: SecretSource;
  readonly secretAudit?: (entry: SwarmSecretAuditEntry) => void;
  readonly tripwires?: Omit<SwarmTripwireOptions, "now">;
  /** The model routes this hub pays for. Without it `/swarm/v1/model` does not exist. */
  readonly model?: Omit<SwarmModelRelayOptions, "identity" | "secrets" | "enrollmentIdOf" | "now">;
  readonly enforceEveryMs?: number;
  readonly now?: () => number;
}

/** What a worker did that a tripwire measures. */
export type SwarmWorkerActivity = "leased" | "progress" | "heartbeat" | "message";

/** The guards of one hub, wired to each other: identities, stops, secrets, tripwires and the model relay. */
export interface SwarmSecurity {
  readonly identity: SwarmIdentityService;
  readonly kill: SwarmKillSwitch;
  readonly secrets: SwarmSecretBroker;
  readonly tripwires: SwarmTripwireManager;
  readonly relay?: SwarmModelRelay;
  matches(pathname: string): boolean;
  /** Answers the worker identity routes and `/swarm/v1/model`. */
  handle(context: ServeMountContext): Promise<void>;
  /** Verifies any other worker route. It reads the body, so use the bytes it returns. */
  readonly authenticate: SwarmIdentityRoutes["authenticate"];
  /** Throws unless the worker may make this kind of request now. */
  admit(worker: SwarmWorkerIdentity, kind: SwarmRequestKind): Promise<void>;
  observe(worker: SwarmWorkerIdentity, activity: SwarmWorkerActivity): void;
  /** Ends the model calls and waits for running stops. Close the stores after it. */
  close(): Promise<void>;
}

/** Makes the guards of a swarm hub. Pass it as `security`: from then on the worker routes take signed requests only. */
export function createSwarmSecurity(
  host: SwarmSecurityHost,
  options: SwarmSecurityOptions,
): SwarmSecurity {
  const { orgId, identityStore, stopStore } = options;
  const now = options.now ?? Date.now;
  const clock = { now };
  const enrolled = async (worker: { readonly swarmId: string; readonly workerId: string }) => {
    const { swarmId, workerId } = worker;
    const session = await identityStore.current({ orgId, swarmId, workerId });
    return session === undefined || session.revoked || session.expiresAt <= now()
      ? undefined
      : session;
  };

  const kill = createSwarmKillSwitch({
    ...clock,
    store: stopStore,
    workersIn: options.workersIn,
    onDestroySandbox: options.onDestroySandbox,
    revokeSession: (worker) => identity.revoke(worker),
    secrets: (org) => (org === orgId ? secrets : undefined),
    ...(options.revokeTimeoutMs === undefined ? {} : { revokeTimeoutMs: options.revokeTimeoutMs }),
    ...(options.destroyTimeoutMs === undefined
      ? {}
      : { destroyTimeoutMs: options.destroyTimeoutMs }),
  });
  const identity = createSwarmIdentity({
    ...clock,
    store: identityStore,
    epoch: kill.check,
    ...(options.keyring === undefined ? {} : { keyring: options.keyring }),
    ...(options.sessionTtlMs === undefined ? {} : { sessionTtlMs: options.sessionTtlMs }),
  });
  const secrets = createSwarmSecretBroker({
    clock: now,
    source: options.secretSource ?? { get: () => undefined },
    ...(options.secretAudit === undefined ? {} : { auditSink: options.secretAudit }),
    authority: {
      async readEnrollment({ swarmId, workerId }) {
        const session = await enrolled({ swarmId, workerId });
        if (session === undefined) return undefined;
        const { role, epoch, sessionId } = session;
        return { swarmId, workerId, role, epoch, enrollmentId: sessionId };
      },
      readLease({ swarmId, leaseId }) {
        const held = host.readLease(swarmId, leaseId);
        if (held === undefined) return undefined;
        const { workerId, fence, expiresAt } = held;
        return { swarmId, leaseId, workerId, fence, expiresAtMs: expiresAt };
      },
      readStopEpoch: kill.stopEpochReader(
        orgId,
        // Also of a worker whose session ended: what it still holds has to be found and revoked.
        async ({ swarmId, workerId }) =>
          (await identityStore.current({ orgId, swarmId, workerId }))?.squadId,
      ),
    },
  });
  const tripwires = createSwarmTripwires({ ...options.tripwires, now });
  const admit: SwarmSecurity["admit"] = async (worker, kind) => {
    await identity.assertCurrent(worker);
    await kill.assertAllowed(worker, kind);
    if ((kind === "claim" || kind === "model") && tripwires.isPaused(worker))
      throw new SwarmScopePausedError(SWARM_PAUSE_RETRY_MS);
  };

  const identityRoutes = createSwarmIdentityRoutes({
    identity,
    orgId,
    isOperator: host.isOperator,
    isSecure: host.isSecure,
  });
  const { authenticate } = identityRoutes;
  const { model } = options;
  const relay =
    model === undefined
      ? undefined
      : createSwarmModelRelay({
          ...model,
          now,
          identity,
          secrets,
          onSpend: (event) => {
            if (event.kind === "settled") {
              const { swarmId, squadId, workerId, balances, at } = event;
              const worker = { orgId, swarmId, squadId, workerId };
              tripwires.observeSpend(worker, balances.worker.committedMicroUsd, at);
            }
            model.onSpend?.(event);
          },
        });
  const modelRoutes =
    relay === undefined
      ? undefined
      : createSwarmModelRelayRoutes({
          authenticate,
          relay: {
            // Asked once, before the call: a pause holds new calls and ends none that runs.
            async *call(request, signal) {
              await admit(request.identity, "model");
              yield* relay.call(request, signal);
            },
          },
        });

  const enforce = (): void =>
    void kill.enforce({ level: "org", orgId }).catch(() => {
      // The store did not answer. Every request is refused meanwhile, and the next round tries again.
    });
  const enforcer = setInterval(enforce, options.enforceEveryMs ?? SWARM_ENFORCE_EVERY_MS);
  enforcer.unref();
  enforce();

  return {
    identity,
    kill,
    secrets,
    tripwires,
    ...(relay === undefined ? {} : { relay }),
    matches: (pathname) =>
      identityRoutes.matches(pathname) || modelRoutes?.matches(pathname) === true,
    handle: (context) =>
      modelRoutes?.matches(context.pathname) === true
        ? modelRoutes.handle(context)
        : identityRoutes.handle(context),
    authenticate,
    admit,
    observe(worker, activity) {
      if (activity === "message") tripwires.observeMessage(worker, now());
      else if (activity === "heartbeat") tripwires.checkStalledLease(worker, now());
      else tripwires.recordLeaseProgress(worker, now());
    },
    async close() {
      clearInterval(enforcer);
      await relay?.close();
      await kill.settled();
    },
  };
}
