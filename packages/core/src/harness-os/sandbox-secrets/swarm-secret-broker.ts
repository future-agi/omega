/**
 * @module harness-os/sandbox-secrets/swarm-secret-broker
 *
 * Secrets for the workers of a swarm. A grant names a key for one worker's lease, or for a role in a
 * swarm; everything else is denied. A worker pulls values after it enrolled, while it holds a lease,
 * for one exec at a time.
 *
 * - **The authority is asked every time.** Enrollment, lease and stop epoch are read through
 *   {@link SwarmSecretAuthority} on each decision and again after the secret source answered, so a
 *   renewed lease carries on and a stop during the read releases nothing. The role comes from the
 *   enrollment, never from the caller.
 * - **Revoking does not wait.** `revoke`, `revokeWorker` and `revokeLease` deny new pulls and abort
 *   running execs before they return, whatever the authority still says.
 * - **Access ends with the lease.** A decision's `expiresAtMs` is the earlier of the grant's own TTL
 *   and the lease deadline as it stands now.
 * - **Values live for one exec.** They exist only inside {@link SwarmSecretBroker.withExecSecrets},
 *   in the shape `execWithSensitiveEnv` takes. No grant, decision, audit entry or error holds one.
 * - **Grants live in this process.** After a restart nothing is granted until it is granted again.
 *   `auditSink` is where a durable audit trail goes.
 */
import { createId } from "../../id.js";
import { ownField, regExpTest } from "../../own-fields.js";
import { secretValueSpellingsOf } from "../../provider-secret-mask.js";
import {
  isReservedSensitiveEnvironmentName,
  redactSensitiveProjection,
  redactSensitiveText,
  type ValidatedSensitiveEnvironment,
} from "../sandbox/sensitive-environment.js";
import type { SandboxSensitiveEnvironmentVariable } from "../sandbox/types.js";
import type { SecretSource } from "./types.js";

/**
 * One worker of one swarm. Worker ids are unique within their swarm and swarm ids within one broker:
 * a hub that serves several organizations keeps a broker for each.
 */
export interface SwarmSecretWorkerRef {
  readonly swarmId: string;
  readonly workerId: string;
}

/** One lease of one swarm. */
export interface SwarmSecretLeaseRef {
  readonly swarmId: string;
  readonly leaseId: string;
}

/** A worker's enrollment, as the hub recorded it once the worker proved its identity. */
export interface SwarmSecretEnrollment extends SwarmSecretWorkerRef {
  readonly role: string;
  /** New for every enrollment, so an earlier session of the same worker id is told apart. */
  readonly enrollmentId: string;
  /** The worker's stop epoch when it enrolled. */
  readonly epoch: number;
}

/** A lease as the queue holds it now. */
export interface SwarmSecretLease extends SwarmSecretLeaseRef {
  readonly workerId: string;
  readonly fence: number;
  readonly expiresAtMs: number;
}

/** A worker, or a whole swarm. */
export interface SwarmSecretStopTarget {
  readonly swarmId: string;
  readonly workerId?: string;
}

/**
 * What the hub knows, read anew for every decision. A read that fails or returns a malformed record
 * denies.
 */
export interface SwarmSecretAuthority {
  /** The worker's current enrollment; undefined when it has none. */
  readEnrollment(
    worker: SwarmSecretWorkerRef,
  ): SwarmSecretEnrollment | undefined | Promise<SwarmSecretEnrollment | undefined>;
  /** The live lease; undefined once it was settled, lost or reassigned. */
  readLease(
    lease: SwarmSecretLeaseRef,
  ): SwarmSecretLease | undefined | Promise<SwarmSecretLease | undefined>;
  /**
   * The stop epoch in force for a worker, or for the whole swarm when no worker is named. It changes
   * with every stop that covers the target (organization, swarm, squad, worker) and never repeats.
   */
  readStopEpoch(target: SwarmSecretStopTarget): number | Promise<number>;
}

/** Who a grant is for. */
export type SwarmSecretScope =
  | { readonly kind: "worker"; readonly workerId: string }
  | { readonly kind: "role"; readonly swarmId: string; readonly role: string };

/** What every grant names, whoever it is for. */
export interface SwarmSecretGrantTerms {
  /** The secret's key, which is also the variable the exec sees. */
  readonly key: string;
  /** Why, for the audit. */
  readonly reason: string;
  /** Ends the grant earlier than the lease does. Never extends it. */
  readonly ttlMs?: number;
}

/** A request to grant one key. A worker grant is bound to one lease the worker holds. */
export type SwarmSecretGrant = SwarmSecretGrantTerms &
  (
    | {
        readonly scope: Extract<SwarmSecretScope, { kind: "worker" }>;
        readonly lease: SwarmSecretLeaseRef;
      }
    | { readonly scope: Extract<SwarmSecretScope, { kind: "role" }> }
  );

/** A grant as recorded. It holds no value. */
export interface SwarmSecretRecordedGrant {
  readonly id: string;
  readonly key: string;
  readonly scope: SwarmSecretScope;
  readonly swarmId: string;
  /** The lease a worker grant is bound to. */
  readonly leaseId?: string;
  readonly reason: string;
  readonly grantedAtMs: number;
  /** End of the grant's own TTL. The lease deadline caps it at every decision. */
  readonly ttlExpiresAtMs?: number;
  /** Stop epoch at the grant: the worker's for a worker grant, the swarm's for a role grant. */
  readonly epoch: number;
}

/**
 * The worker a request acts for. The caller must have authenticated the worker first: the broker
 * checks these fields against the authority, it does not check a signature.
 */
export interface SwarmSecretAccess extends SwarmSecretWorkerRef {
  readonly enrollmentId: string;
  readonly leaseId: string;
  readonly fence: number;
}

/** Why a key was not released. */
export type SwarmSecretDenyReason =
  | "invalid_request"
  | "authority_unavailable"
  | "not_enrolled"
  | "worker_revoked"
  | "epoch_changed"
  | "lease_not_held"
  | "lease_lost"
  | "lease_expired"
  | "not_granted"
  | "expired"
  | "revoked"
  | "exec_replayed"
  | "no_value"
  | "source_error";

/** Whether a worker may use a key now, and until when. */
export type SwarmSecretDecision =
  | {
      readonly allowed: true;
      readonly grantId: string;
      readonly scopeKind: SwarmSecretScope["kind"];
      readonly expiresAtMs: number;
    }
  | { readonly allowed: false; readonly reason: SwarmSecretDenyReason };

/**
 * The part of the broker a model relay needs: it says whether a worker holds a grant (a worker with a
 * `worker` grant for a provider key bills that provider directly) and cannot reach a value. It never
 * rejects, changes nothing and writes no audit entry.
 */
export interface SwarmSecretCheck {
  checkSecret(access: SwarmSecretAccess, key: string): Promise<SwarmSecretDecision>;
}

/** One refused key. */
export interface SwarmSecretDenial {
  readonly key: string;
  readonly reason: SwarmSecretDenyReason;
}

/** One exec and the keys it needs. */
export interface SwarmSecretExecRequest {
  /** Names the exec. It is good for one pull per lease. */
  readonly execId: string;
  readonly keys: readonly string[];
}

/** The secrets of one exec, usable until the callback that received them settles. */
export interface SwarmExecSecrets {
  readonly names: readonly string[];
  /** Access ends here unless the lease is renewed. */
  readonly expiresAtMs: number;
  /** Aborts when access is revoked: end the exec. */
  readonly signal: AbortSignal;
  /**
   * The values, once, for `execWithSensitiveEnv`. Access is checked again here. The array is emptied
   * when the callback settles.
   */
  take(): Promise<readonly SandboxSensitiveEnvironmentVariable[]>;
}

/** One audit entry. It holds keys and decisions, never a value. */
export interface SwarmSecretAuditEntry {
  readonly at: string;
  readonly kind: "grant" | "revoke" | "release" | "deny";
  readonly key: string;
  readonly swarmId: string;
  readonly workerId?: string;
  readonly role?: string;
  readonly leaseId?: string;
  readonly execId?: string;
  readonly grantId?: string;
  readonly reason?: string;
}

/** What {@link SwarmSecretBroker.revalidate} did. */
export interface SwarmSecretRevalidation {
  readonly revokedGrants: number;
  readonly abortedExecs: number;
  /** Grants and execs left alone because the authority did not answer. Pulls are denied meanwhile. */
  readonly unchecked: number;
}

/** Settings of {@link createSwarmSecretBroker}. */
export interface SwarmSecretBrokerOptions {
  readonly source: SecretSource;
  readonly authority: SwarmSecretAuthority;
  /** Receives every audit entry. When it throws, nothing is granted or released. */
  readonly auditSink?: (entry: SwarmSecretAuditEntry) => void;
  /** Epoch milliseconds. Default `Date.now`. */
  readonly clock?: () => number;
  readonly idFactory?: () => string;
}

/** Grants secrets to swarm workers and releases them for one exec at a time. */
export interface SwarmSecretBroker extends SwarmSecretCheck {
  /** Record a grant. A worker grant needs an enrolled worker that holds the named lease. */
  grant(grant: SwarmSecretGrant): Promise<SwarmSecretRecordedGrant>;
  /** Revoke one grant. False when it is unknown or already revoked. */
  revoke(grantId: string): boolean;
  /**
   * A worker was stopped: its grants end, and it gets nothing until it enrolls again. This holds as
   * soon as the call is made. Await it before the worker may enroll again: it then notes which
   * enrollment was stopped.
   */
  revokeWorker(worker: SwarmSecretWorkerRef): Promise<void>;
  /** A lease was lost, settled or reassigned: its grants end, and it gets nothing more. */
  revokeLease(lease: SwarmSecretLeaseRef): void;
  /**
   * Check every grant and running exec against the authority. Call it right after a stop epoch
   * changed, and on the hub's lease sweep: new pulls are denied without it, running execs are only
   * aborted by it.
   */
  revalidate(): Promise<SwarmSecretRevalidation>;
  /**
   * Release `request.keys` to one exec. All keys or none: a refusal throws `denied` before `run`
   * starts. What `run` returns must be plain data; it and any error are redacted.
   */
  withExecSecrets<T>(
    access: SwarmSecretAccess,
    request: SwarmSecretExecRequest,
    run: (secrets: SwarmExecSecrets) => Promise<T> | T,
  ): Promise<T>;
  /** Grants that were not revoked. */
  listGrants(): readonly SwarmSecretRecordedGrant[];
  /** The latest audit entries, oldest first. `auditSink` receives all of them. */
  audit(): readonly SwarmSecretAuditEntry[];
}

/** Codes of {@link SwarmSecretBrokerError}. */
export type SwarmSecretBrokerErrorCode =
  | "invalid_options"
  | "invalid_grant"
  | "invalid_request"
  | "denied"
  | "secrets_closed"
  | "exec_failed"
  | "audit_unavailable";

/** The one error the broker throws. It never holds a value or the error it replaces. */
export class SwarmSecretBrokerError extends Error {
  readonly code: SwarmSecretBrokerErrorCode;
  /** The refused keys of a `denied` error. */
  readonly denials: readonly SwarmSecretDenial[];
  constructor(
    code: SwarmSecretBrokerErrorCode,
    message: string,
    denials: readonly SwarmSecretDenial[] = [],
  ) {
    super(message);
    this.name = "SwarmSecretBrokerError";
    this.code = code;
    this.denials = denials;
  }
}

const KEY = /^[A-Z_][A-Z0-9_]{0,127}$/u;
const CONTROL_CHARACTER = /\p{Cc}/u;
const MAX_ID_CHARS = 512;
const MAX_KEYS_PER_EXEC = 128;
const MAX_AUDIT_ENTRIES = 10_000;

/** Stands for "every enrollment": the stopped worker's enrollment could not be read. */
const ANY_ENROLLMENT = Symbol("any enrollment");

interface Standing {
  readonly role: string;
  readonly workerEpoch: number;
  readonly swarmEpoch: number;
  readonly leaseExpiresAtMs: number;
}

/** What the authority said about one request, and when it was asked. Null marks an unusable answer. */
interface Facts {
  readonly askedAtMs: number;
  readonly enrollment: SwarmSecretEnrollment | undefined | null;
  readonly lease: SwarmSecretLease | undefined | null;
  readonly workerEpoch: number | null;
  readonly swarmEpoch: number | null;
}

interface StoppedWorker {
  readonly worker: SwarmSecretWorkerRef;
  readonly enrollmentId: string | typeof ANY_ENROLLMENT;
}

interface OpenExec {
  readonly access: SwarmSecretAccess;
  readonly keys: readonly string[];
  readonly grantIds: readonly string[];
  readonly abort: AbortController;
}

type GrantBinding =
  | {
      readonly scope: Extract<SwarmSecretScope, { kind: "worker" }>;
      readonly swarmId: string;
      readonly leaseId: string;
      readonly facts: Facts;
    }
  | {
      readonly scope: Extract<SwarmSecretScope, { kind: "role" }>;
      readonly swarmId: string;
      readonly epoch: number | null;
    };

type KeyDecisions =
  | {
      readonly ok: true;
      readonly releases: readonly { readonly key: string; readonly grantId: string }[];
      readonly expiresAtMs: number;
    }
  | { readonly ok: false; readonly denials: readonly SwarmSecretDenial[] };

/** Create a {@link SwarmSecretBroker}. */
export function createSwarmSecretBroker(options: SwarmSecretBrokerOptions): SwarmSecretBroker {
  return new SwarmSecretBrokerImpl(options);
}

class SwarmSecretBrokerImpl implements SwarmSecretBroker {
  private readonly source: SecretSource;
  private readonly authority: AuthorityReader;
  private readonly auditSink: SwarmSecretBrokerOptions["auditSink"];
  private readonly clock: () => number;
  private readonly idFactory: () => string;
  private readonly grants = new Map<string, SwarmSecretRecordedGrant>();
  /** Grant ids by who they are for and which key, so a decision never walks the whole swarm. */
  private readonly grantsByTarget = new Map<string, Set<string>>();
  private readonly revokedGrants = new Set<string>();
  /** Stopped workers, with the enrollment the stop ended. */
  private readonly stoppedWorkers = new Map<string, StoppedWorker>();
  private readonly lostLeases = new Map<string, SwarmSecretLeaseRef>();
  private readonly spentExecs = new Map<
    string,
    { readonly lease: SwarmSecretLeaseRef; readonly execIds: Set<string> }
  >();
  private readonly openExecs = new Set<OpenExec>();
  private readonly auditLog: SwarmSecretAuditEntry[] = [];

  constructor(options: SwarmSecretBrokerOptions) {
    const source = ownField(options, "source");
    const authority = ownField(options, "authority");
    if (source === undefined || typeof source.get !== "function") {
      throw new SwarmSecretBrokerError(
        "invalid_options",
        "A secret source with get() is required.",
      );
    }
    if (
      authority === undefined ||
      typeof authority.readEnrollment !== "function" ||
      typeof authority.readLease !== "function" ||
      typeof authority.readStopEpoch !== "function"
    ) {
      throw new SwarmSecretBrokerError("invalid_options", "A swarm secret authority is required.");
    }
    this.source = source;
    this.authority = new AuthorityReader(authority);
    this.auditSink = ownField(options, "auditSink");
    this.clock = ownField(options, "clock") ?? Date.now;
    this.idFactory = ownField(options, "idFactory") ?? (() => createId("swarm-secret-grant"));
  }

  async grant(input: SwarmSecretGrant): Promise<SwarmSecretRecordedGrant> {
    const key = ownField(input, "key");
    const reason = ownField(input, "reason");
    const ttlMs = ownField(input, "ttlMs");
    if (!isKey(key)) {
      throw new SwarmSecretBrokerError(
        "invalid_grant",
        "A grant key must be an upper-case environment variable name that is not reserved.",
      );
    }
    if (typeof reason !== "string" || reason.trim().length === 0) {
      throw new SwarmSecretBrokerError("invalid_grant", "A grant needs a reason.");
    }
    if (ttlMs !== undefined && !(Number.isFinite(ttlMs) && ttlMs > 0)) {
      throw new SwarmSecretBrokerError("invalid_grant", "ttlMs must be a positive number.");
    }
    const binding = await this.readBinding(input);
    // No await from here on: a stop either comes before the check in bind() or finds the grant.
    const grantedAtMs = this.clock();
    const recorded: SwarmSecretRecordedGrant = Object.freeze({
      id: this.idFactory(),
      key,
      reason,
      grantedAtMs,
      ...(ttlMs === undefined ? {} : { ttlExpiresAtMs: grantedAtMs + ttlMs }),
      ...this.bind(binding),
    });
    if (this.grants.has(recorded.id)) {
      throw new SwarmSecretBrokerError("invalid_grant", "The grant id is already in use.");
    }
    this.record([this.grantEntry("grant", recorded, reason)]);
    this.grants.set(recorded.id, recorded);
    const target = targetOf(recorded);
    const siblings = this.grantsByTarget.get(target) ?? new Set<string>();
    this.grantsByTarget.set(target, siblings.add(recorded.id));
    return recorded;
  }

  async checkSecret(access: SwarmSecretAccess, key: string): Promise<SwarmSecretDecision> {
    const worker = readAccess(access);
    if (worker === undefined || !isKey(key)) return { allowed: false, reason: "invalid_request" };
    const facts = await this.readFacts(worker);
    const now = this.clock();
    const standing = this.standingOf(worker, facts, now);
    return typeof standing === "string"
      ? { allowed: false, reason: standing }
      : this.decide(worker, standing, key, now);
  }

  revoke(grantId: string): boolean {
    const grant = this.grants.get(grantId);
    if (grant === undefined || this.revokedGrants.has(grantId)) return false;
    this.revokedGrants.add(grantId);
    this.abortExecs((exec) => exec.grantIds.includes(grantId));
    this.record([this.grantEntry("revoke", grant, "revoked")]);
    return true;
  }

  async revokeWorker(input: SwarmSecretWorkerRef): Promise<void> {
    const swarmId = requiredId(ownField(input, "swarmId"), "swarmId");
    const workerId = requiredId(ownField(input, "workerId"), "workerId");
    const key = keyOf(swarmId, workerId);
    const stop: StoppedWorker = { worker: { swarmId, workerId }, enrollmentId: ANY_ENROLLMENT };
    this.stoppedWorkers.set(key, stop);
    this.abortExecs(({ access }) => access.swarmId === swarmId && access.workerId === workerId);
    try {
      this.endGrants(
        ({ scope, swarmId: grantSwarm }) =>
          scope.kind === "worker" && grantSwarm === swarmId && scope.workerId === workerId,
        "worker_revoked",
      );
    } finally {
      await this.settleStop(key, stop);
    }
  }

  revokeLease(input: SwarmSecretLeaseRef): void {
    const swarmId = requiredId(ownField(input, "swarmId"), "swarmId");
    const leaseId = requiredId(ownField(input, "leaseId"), "leaseId");
    const key = keyOf(swarmId, leaseId);
    this.lostLeases.set(key, { swarmId, leaseId });
    this.spentExecs.delete(key);
    this.abortExecs(({ access }) => access.swarmId === swarmId && access.leaseId === leaseId);
    this.endGrants((grant) => grant.swarmId === swarmId && grant.leaseId === leaseId, "lease_lost");
  }

  async revalidate(): Promise<SwarmSecretRevalidation> {
    const authority = this.authority.remembering();
    const [ends, execs] = await Promise.all([
      Promise.all(
        [...this.grants.values()].map(async ({ id }) => ({
          id,
          reason: await this.endOf(id, authority),
        })),
      ),
      Promise.all(
        [...this.openExecs].map(async (exec) => ({
          exec,
          facts: await this.readFacts(exec.access, authority),
        })),
      ),
      ...[...this.stoppedWorkers].map(([key, stop]) => this.settleStop(key, stop, authority)),
      ...[...this.lostLeases].map(async ([key, lease]) => {
        if ((await authority.lease(lease)) === undefined) this.lostLeases.delete(key);
      }),
      ...[...this.spentExecs].map(async ([key, { lease }]) => {
        if ((await authority.lease(lease)) === undefined) this.spentExecs.delete(key);
      }),
    ]);

    let unchecked = 0;
    const refused = new Set<OpenExec>();
    for (const { exec, facts } of execs) {
      const decisions = this.decideAll(exec.access, facts, exec.keys, facts.askedAtMs);
      if (decisions.ok) continue;
      if (decisions.denials.some(({ reason }) => reason !== "authority_unavailable")) {
        refused.add(exec);
      } else unchecked += 1;
    }
    const entries: SwarmSecretAuditEntry[] = [];
    for (const { id, reason } of ends) {
      if (reason === "authority_unavailable") unchecked += 1;
      else if (reason !== undefined) entries.push(...this.dropGrant(id, reason));
    }
    const abortedExecs = this.abortExecs(
      (exec) => refused.has(exec) || exec.grantIds.some((grantId) => !this.grants.has(grantId)),
    );
    this.record(entries);
    return { revokedGrants: entries.length, abortedExecs, unchecked };
  }

  async withExecSecrets<T>(
    accessInput: SwarmSecretAccess,
    request: SwarmSecretExecRequest,
    run: (secrets: SwarmExecSecrets) => Promise<T> | T,
  ): Promise<T> {
    const access = readAccess(accessInput);
    const execId = ownField(request, "execId");
    const keys = readKeys(ownField(request, "keys"));
    if (access === undefined || !isId(execId) || keys === undefined) {
      throw new SwarmSecretBrokerError(
        "invalid_request",
        `A pull needs a worker, a lease, an exec id and 1 to ${MAX_KEYS_PER_EXEC} valid keys.`,
      );
    }
    const facts = await this.readFacts(access);
    // No await until the exec is open: from then on, a revocation finds it and aborts it.
    const first = this.decideAll(access, facts, keys);
    if (!first.ok) throw this.refuse(access, execId, first.denials);
    if (!this.spendExec(access, execId)) {
      throw this.refuse(access, execId, denyAll(keys, "exec_replayed"));
    }

    const exec: OpenExec = {
      access,
      keys,
      grantIds: first.releases.map(({ grantId }) => grantId),
      abort: new AbortController(),
    };
    const variables: SandboxSensitiveEnvironmentVariable[] = [];
    let closed = false;
    this.openExecs.add(exec);
    try {
      const unread = await this.readValues(keys, variables);
      const factsAfterRead = await this.readFacts(access);
      const again = this.decideAll(access, factsAfterRead, keys);
      if (!again.ok) throw this.refuse(access, execId, again.denials);
      if (exec.abort.signal.aborted) {
        throw this.refuse(access, execId, denyAll(keys, "revoked"));
      }
      if (unread.length > 0) throw this.refuse(access, execId, unread);
      this.record(
        again.releases.map(({ key, grantId }) => ({
          ...this.accessEntry("release", access, execId, key),
          grantId,
        })),
      );

      const redaction = redactionFor(variables);
      let taken = false;
      const secrets: SwarmExecSecrets = {
        names: keys,
        expiresAtMs: again.expiresAtMs,
        signal: exec.abort.signal,
        take: async () => {
          if (closed || taken) throw secretsClosed();
          taken = true;
          const factsAtTake = await this.readFacts(access);
          if (closed) throw secretsClosed();
          const now = this.decideAll(access, factsAtTake, keys);
          if (!now.ok) throw this.refuse(access, execId, now.denials);
          if (exec.abort.signal.aborted) {
            throw this.refuse(access, execId, denyAll(keys, "revoked"));
          }
          return variables;
        },
      };
      try {
        return redactSensitiveProjection(await run(secrets), redaction);
      } catch (error) {
        throw execFailure(error, redaction);
      }
    } finally {
      closed = true;
      variables.length = 0;
      this.openExecs.delete(exec);
    }
  }

  listGrants(): readonly SwarmSecretRecordedGrant[] {
    return [...this.grants.values()].filter(({ id }) => !this.revokedGrants.has(id));
  }

  audit(): readonly SwarmSecretAuditEntry[] {
    return [...this.auditLog];
  }

  /** Check a new grant's scope and ask the authority what it needs to know about it. */
  private async readBinding(input: SwarmSecretGrant): Promise<GrantBinding> {
    const scope: unknown = ownField(input, "scope");
    const field = (holder: unknown, name: string): string => {
      const value = isRecord(holder) ? ownField(holder, name) : undefined;
      if (!isId(value)) {
        throw new SwarmSecretBrokerError("invalid_grant", `The grant needs a valid ${name}.`);
      }
      return value;
    };
    const kind = isRecord(scope) ? ownField(scope, "kind") : undefined;
    if (kind === "role") {
      const swarmId = field(scope, "swarmId");
      const role = field(scope, "role");
      return {
        scope: Object.freeze({ kind, swarmId, role }),
        swarmId,
        epoch: await this.authority.stopEpoch({ swarmId }),
      };
    }
    if (kind === "worker") {
      const workerId = field(scope, "workerId");
      const lease: unknown = ownField(input, "lease");
      const swarmId = field(lease, "swarmId");
      const leaseId = field(lease, "leaseId");
      return {
        scope: Object.freeze({ kind, workerId }),
        swarmId,
        leaseId,
        facts: await this.readFacts({ swarmId, workerId, leaseId }),
      };
    }
    throw new SwarmSecretBrokerError("invalid_grant", "A grant scope is a worker or a role.");
  }

  /** The part of a new grant its scope decides, once the scope is known to hold. */
  private bind(
    binding: GrantBinding,
  ): Pick<SwarmSecretRecordedGrant, "scope" | "swarmId" | "leaseId" | "epoch"> {
    const { swarmId, scope } = binding;
    if (!("facts" in binding)) {
      if (binding.epoch === null) {
        throw new SwarmSecretBrokerError("invalid_grant", "The swarm's stop epoch is not known.");
      }
      return { scope, swarmId, epoch: binding.epoch };
    }
    const { facts, leaseId } = binding;
    const standing = this.standingOf(
      {
        swarmId,
        leaseId,
        workerId: binding.scope.workerId,
        enrollmentId: facts.enrollment?.enrollmentId ?? "",
        fence: facts.lease?.fence ?? 0,
      },
      facts,
      this.clock(),
    );
    if (typeof standing === "string") {
      throw new SwarmSecretBrokerError(
        "invalid_grant",
        `The worker is not enrolled with a live lease of that id (${standing}).`,
      );
    }
    return { scope, swarmId, leaseId, epoch: standing.workerEpoch };
  }

  private async readFacts(
    { swarmId, workerId, leaseId }: SwarmSecretWorkerRef & SwarmSecretLeaseRef,
    authority = this.authority,
  ): Promise<Facts> {
    const askedAtMs = this.clock();
    const [enrollment, lease, workerEpoch, swarmEpoch] = await Promise.all([
      authority.enrollment({ swarmId, workerId }),
      authority.lease({ swarmId, leaseId }),
      authority.stopEpoch({ swarmId, workerId }),
      authority.stopEpoch({ swarmId }),
    ]);
    return { askedAtMs, enrollment, lease, workerEpoch, swarmEpoch };
  }

  /** Whether this worker may ask for secrets at all: enrolled, not stopped, and holding this lease. */
  private standingOf(
    access: SwarmSecretAccess,
    { enrollment, lease, workerEpoch, swarmEpoch }: Facts,
    now: number,
  ): Standing | SwarmSecretDenyReason {
    const { swarmId, workerId, enrollmentId, leaseId, fence } = access;
    const stopped = this.stoppedWorkers.get(keyOf(swarmId, workerId))?.enrollmentId;
    if (stopped === ANY_ENROLLMENT || stopped === enrollmentId) return "worker_revoked";
    if (this.lostLeases.has(keyOf(swarmId, leaseId))) return "lease_lost";
    if (enrollment === null || lease === null || workerEpoch === null || swarmEpoch === null) {
      return "authority_unavailable";
    }
    if (enrollment === undefined || enrollment.enrollmentId !== enrollmentId) return "not_enrolled";
    if (enrollment.epoch !== workerEpoch) return "epoch_changed";
    if (lease === undefined || lease.workerId !== workerId || lease.fence !== fence) {
      return "lease_not_held";
    }
    if (!(now < lease.expiresAtMs)) return "lease_expired";
    return {
      role: enrollment.role,
      workerEpoch,
      swarmEpoch,
      leaseExpiresAtMs: lease.expiresAtMs,
    };
  }

  /** The decision for one key. A worker grant is preferred over a role grant. */
  private decide(
    access: SwarmSecretAccess,
    standing: Standing,
    key: string,
    now: number,
  ): SwarmSecretDecision {
    const { swarmId, workerId, leaseId } = access;
    let reason: SwarmSecretDenyReason = "not_granted";
    for (const target of [
      keyOf("worker", swarmId, workerId, leaseId, key),
      keyOf("role", swarmId, standing.role, key),
    ]) {
      for (const grantId of this.grantsByTarget.get(target) ?? []) {
        const grant = this.grants.get(grantId);
        if (grant === undefined) continue;
        const epoch = grant.scope.kind === "worker" ? standing.workerEpoch : standing.swarmEpoch;
        if (this.revokedGrants.has(grantId) || grant.epoch !== epoch) {
          if (reason === "not_granted") reason = "revoked";
          continue;
        }
        const expiresAtMs = Math.min(
          grant.ttlExpiresAtMs ?? standing.leaseExpiresAtMs,
          standing.leaseExpiresAtMs,
        );
        if (now < expiresAtMs) {
          return { allowed: true, grantId, scopeKind: grant.scope.kind, expiresAtMs };
        }
        reason = "expired";
      }
    }
    return { allowed: false, reason };
  }

  private decideAll(
    access: SwarmSecretAccess,
    facts: Facts,
    keys: readonly string[],
    now = this.clock(),
  ): KeyDecisions {
    const standing = this.standingOf(access, facts, now);
    if (typeof standing === "string") return { ok: false, denials: denyAll(keys, standing) };
    const releases: { key: string; grantId: string }[] = [];
    const denials: SwarmSecretDenial[] = [];
    let expiresAtMs = standing.leaseExpiresAtMs;
    for (const key of keys) {
      const decision = this.decide(access, standing, key, now);
      if (decision.allowed) {
        releases.push({ key, grantId: decision.grantId });
        expiresAtMs = Math.min(expiresAtMs, decision.expiresAtMs);
      } else {
        denials.push({ key, reason: decision.reason });
      }
    }
    return denials.length > 0 ? { ok: false, denials } : { ok: true, releases, expiresAtMs };
  }

  /** Audit a refusal and build its error. */
  private refuse(
    access: SwarmSecretAccess,
    execId: string,
    denials: readonly SwarmSecretDenial[],
  ): SwarmSecretBrokerError {
    this.record(
      denials.map(({ key, reason }) => ({
        ...this.accessEntry("deny", access, execId, key),
        reason,
      })),
    );
    const listed = denials.map(({ key, reason }) => `${key} (${reason})`).join(", ");
    return new SwarmSecretBrokerError("denied", `Swarm secrets denied: ${listed}.`, denials);
  }

  /** Read every value into `variables`. The source's own error is dropped: it may quote the value. */
  private async readValues(
    keys: readonly string[],
    variables: SandboxSensitiveEnvironmentVariable[],
  ): Promise<SwarmSecretDenial[]> {
    const denials: SwarmSecretDenial[] = [];
    for (const key of keys) {
      try {
        const value = await this.source.get(key);
        if (typeof value === "string" && value.length > 0 && !value.includes("\0")) {
          variables.push({ name: key, value });
        } else {
          denials.push({ key, reason: "no_value" });
        }
      } catch {
        denials.push({ key, reason: "source_error" });
      }
    }
    return denials;
  }

  /** True the first time this lease uses this exec id. */
  private spendExec({ swarmId, leaseId }: SwarmSecretAccess, execId: string): boolean {
    const key = keyOf(swarmId, leaseId);
    const spent = this.spentExecs.get(key) ?? {
      lease: { swarmId, leaseId },
      execIds: new Set<string>(),
    };
    if (spent.execIds.has(execId)) return false;
    spent.execIds.add(execId);
    this.spentExecs.set(key, spent);
    return true;
  }

  /** Why a recorded grant no longer holds; undefined while it does. */
  private async endOf(
    grantId: string,
    authority: AuthorityReader,
  ): Promise<SwarmSecretDenyReason | undefined> {
    const grant = this.grants.get(grantId);
    if (grant === undefined) return undefined;
    // Judged at the time of asking, so a lease renewed while the answer travels is not called expired.
    const now = this.clock();
    const { swarmId, leaseId, scope } = grant;
    if (this.revokedGrants.has(grantId)) return "revoked";
    if (!(now < (grant.ttlExpiresAtMs ?? Infinity))) return "expired";
    const target = scope.kind === "worker" ? { swarmId, workerId: scope.workerId } : { swarmId };
    const epoch = await authority.stopEpoch(target);
    if (epoch === null) return "authority_unavailable";
    if (epoch !== grant.epoch) return "epoch_changed";
    if (leaseId === undefined || scope.kind !== "worker") return undefined;
    const lease = await authority.lease({ swarmId, leaseId });
    if (lease === null) return "authority_unavailable";
    if (lease === undefined || lease.workerId !== scope.workerId) return "lease_lost";
    return now < lease.expiresAtMs ? undefined : "lease_expired";
  }

  private endGrants(
    matches: (grant: SwarmSecretRecordedGrant) => boolean,
    reason: SwarmSecretDenyReason,
  ): void {
    const entries: SwarmSecretAuditEntry[] = [];
    for (const grant of [...this.grants.values()]) {
      if (matches(grant)) entries.push(...this.dropGrant(grant.id, reason));
    }
    this.record(entries);
  }

  /** Forget a grant that can never hold again. Returns its audit entry unless it was revoked before. */
  private dropGrant(grantId: string, reason: SwarmSecretDenyReason): SwarmSecretAuditEntry[] {
    const grant = this.grants.get(grantId);
    if (grant === undefined) return [];
    const target = targetOf(grant);
    const siblings = this.grantsByTarget.get(target);
    siblings?.delete(grantId);
    if (siblings?.size === 0) this.grantsByTarget.delete(target);
    this.grants.delete(grantId);
    return this.revokedGrants.delete(grantId) ? [] : [this.grantEntry("revoke", grant, reason)];
  }

  private abortExecs(matches: (exec: OpenExec) => boolean): number {
    let aborted = 0;
    for (const exec of [...this.openExecs]) {
      if (exec.abort.signal.aborted || !matches(exec)) continue;
      aborted += 1;
      exec.abort.abort(new SwarmSecretBrokerError("denied", "Access to the secrets was revoked."));
    }
    return aborted;
  }

  /**
   * Pin a stop to the enrollment it ended, so the worker can come back by enrolling again, and forget
   * it once that enrollment is gone or replaced. While the authority gives no answer it covers all.
   */
  private async settleStop(
    key: string,
    stop: StoppedWorker,
    authority = this.authority,
  ): Promise<void> {
    const current = await authority.enrollment(stop.worker);
    if (current === null || this.stoppedWorkers.get(key) !== stop) return;
    if (current !== undefined && stop.enrollmentId === ANY_ENROLLMENT) {
      this.stoppedWorkers.set(key, { worker: stop.worker, enrollmentId: current.enrollmentId });
    } else if (current?.enrollmentId !== stop.enrollmentId) {
      this.stoppedWorkers.delete(key);
    }
  }

  /**
   * Hand entries to the sink, then keep them. A grant or release the sink did not take is not kept,
   * because the throw stops it; a revoke or denial has already happened and is.
   */
  private record(entries: readonly SwarmSecretAuditEntry[]): void {
    let failed = false;
    for (const entry of entries.map((item) => Object.freeze(item))) {
      try {
        this.auditSink?.(entry);
      } catch {
        failed = true;
        if (entry.kind === "grant" || entry.kind === "release") continue;
      }
      this.auditLog.push(entry);
    }
    if (this.auditLog.length > MAX_AUDIT_ENTRIES) {
      this.auditLog.splice(0, this.auditLog.length - MAX_AUDIT_ENTRIES);
    }
    if (failed) {
      throw new SwarmSecretBrokerError(
        "audit_unavailable",
        "The secret audit could not be written.",
      );
    }
  }

  private grantEntry(
    kind: "grant" | "revoke",
    grant: SwarmSecretRecordedGrant,
    reason: string,
  ): SwarmSecretAuditEntry {
    const { scope, swarmId, leaseId, key, id } = grant;
    return {
      at: this.timestamp(),
      kind,
      key,
      swarmId,
      ...(scope.kind === "worker" ? { workerId: scope.workerId } : { role: scope.role }),
      ...(leaseId === undefined ? {} : { leaseId }),
      grantId: id,
      reason,
    };
  }

  private accessEntry(
    kind: "release" | "deny",
    { swarmId, workerId, leaseId }: SwarmSecretAccess,
    execId: string,
    key: string,
  ): SwarmSecretAuditEntry {
    return { at: this.timestamp(), kind, key, swarmId, workerId, leaseId, execId };
  }

  private timestamp(): string {
    return new Date(this.clock()).toISOString();
  }
}

/**
 * Reads the authority and checks what comes back: undefined when there is no such record, null when
 * the answer cannot be used (it failed, is malformed, or names something else).
 */
class AuthorityReader {
  constructor(
    private readonly source: SwarmSecretAuthority,
    private readonly answers?: Map<string, Promise<unknown>>,
  ) {}

  /** A reader that asks each question once, for one sweep over many grants. */
  remembering(): AuthorityReader {
    return new AuthorityReader(this.source, new Map());
  }

  async enrollment(
    worker: SwarmSecretWorkerRef,
  ): Promise<SwarmSecretEnrollment | undefined | null> {
    const { swarmId, workerId } = worker;
    const found = await this.ask(keyOf("enrollment", swarmId, workerId), () =>
      this.source.readEnrollment({ swarmId, workerId }),
    );
    if (found === undefined) return undefined;
    if (!isRecord(found)) return null;
    const role = ownField(found, "role");
    const enrollmentId = ownField(found, "enrollmentId");
    const epoch = ownField(found, "epoch");
    return ownField(found, "swarmId") === swarmId &&
      ownField(found, "workerId") === workerId &&
      isId(role) &&
      isId(enrollmentId) &&
      isEpoch(epoch)
      ? { swarmId, workerId, role, enrollmentId, epoch }
      : null;
  }

  async lease(ref: SwarmSecretLeaseRef): Promise<SwarmSecretLease | undefined | null> {
    const { swarmId, leaseId } = ref;
    const found = await this.ask(keyOf("lease", swarmId, leaseId), () =>
      this.source.readLease({ swarmId, leaseId }),
    );
    if (found === undefined) return undefined;
    if (!isRecord(found)) return null;
    const workerId = ownField(found, "workerId");
    const fence = ownField(found, "fence");
    const expiresAtMs = ownField(found, "expiresAtMs");
    return ownField(found, "swarmId") === swarmId &&
      ownField(found, "leaseId") === leaseId &&
      isId(workerId) &&
      isFence(fence) &&
      typeof expiresAtMs === "number" &&
      Number.isFinite(expiresAtMs)
      ? { swarmId, leaseId, workerId, fence, expiresAtMs }
      : null;
  }

  async stopEpoch(target: SwarmSecretStopTarget): Promise<number | null> {
    const key = keyOf("epoch", target.swarmId, ownField(target, "workerId") ?? "");
    const epoch = await this.ask(key, () => this.source.readStopEpoch(target));
    return isEpoch(epoch) ? epoch : null;
  }

  private ask(key: string, question: () => unknown): Promise<unknown> {
    const answer = this.answers?.get(key) ?? this.askOnce(question);
    this.answers?.set(key, answer);
    return answer;
  }

  private async askOnce(question: () => unknown): Promise<unknown> {
    try {
      return await question();
    } catch {
      return null;
    }
  }
}

/** A key for maps and sets. An id holds no control character, so no two lists of ids share one. */
function keyOf(...parts: readonly string[]): string {
  return parts.join("\u0000");
}

function targetOf({ scope, swarmId, leaseId, key }: SwarmSecretRecordedGrant): string {
  return scope.kind === "worker"
    ? keyOf("worker", swarmId, scope.workerId, leaseId ?? "", key)
    : keyOf("role", swarmId, scope.role, key);
}

function secretsClosed(): SwarmSecretBrokerError {
  return new SwarmSecretBrokerError(
    "secrets_closed",
    "The secrets of this exec were already taken, or the exec has ended.",
  );
}

function denyAll(keys: readonly string[], reason: SwarmSecretDenyReason): SwarmSecretDenial[] {
  return keys.map((key) => ({ key, reason }));
}

function isRecord(value: unknown): value is object {
  return value !== null && typeof value === "object";
}

function isId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= MAX_ID_CHARS &&
    !regExpTest(CONTROL_CHARACTER, value)
  );
}

function requiredId(value: unknown, field: string): string {
  if (isId(value)) return value;
  throw new SwarmSecretBrokerError("invalid_request", `A valid ${field} is required.`);
}

function isKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    regExpTest(KEY, value) &&
    !isReservedSensitiveEnvironmentName(value)
  );
}

function isEpoch(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isFence(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

/** A copy of the caller's access, so a change made while a value is read has no effect. */
function readAccess(input: unknown): SwarmSecretAccess | undefined {
  if (!isRecord(input)) return undefined;
  const swarmId = ownField(input, "swarmId");
  const workerId = ownField(input, "workerId");
  const enrollmentId = ownField(input, "enrollmentId");
  const leaseId = ownField(input, "leaseId");
  const fence = ownField(input, "fence");
  return isId(swarmId) && isId(workerId) && isId(enrollmentId) && isId(leaseId) && isFence(fence)
    ? { swarmId, workerId, enrollmentId, leaseId, fence }
    : undefined;
}

function readKeys(input: unknown): readonly string[] | undefined {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_KEYS_PER_EXEC) {
    return undefined;
  }
  const keys = [...new Set<unknown>(input)];
  return keys.every(isKey) ? Object.freeze(keys) : undefined;
}

/** Redaction for the raw values and their JSON and percent-encoded spellings, longest first. */
function redactionFor(
  variables: readonly SandboxSensitiveEnvironmentVariable[],
): ValidatedSensitiveEnvironment {
  const spellings = new Set(variables.flatMap(({ value }) => secretValueSpellingsOf(value)));
  return {
    entries: [],
    names: variables.map(({ name }) => name),
    valuesForRedaction: [...spellings].sort((left, right) => right.length - left.length),
    maxValueBytes: 0,
  };
}

/** A new error with a redacted message. The original is dropped: any of its fields may hold a value. */
function execFailure(
  error: unknown,
  redaction: ValidatedSensitiveEnvironment,
): SwarmSecretBrokerError {
  if (error instanceof SwarmSecretBrokerError) {
    return new SwarmSecretBrokerError(
      error.code,
      redactSensitiveText(error.message, redaction),
      redactSensitiveProjection(error.denials, redaction),
    );
  }
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : "no error detail";
  return new SwarmSecretBrokerError(
    "exec_failed",
    `The exec that held swarm secrets failed (${redactSensitiveText(detail, redaction)}).`,
  );
}
