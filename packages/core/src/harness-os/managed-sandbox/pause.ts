/**
 * @module harness-os/managed-sandbox/pause
 *
 * The `paused` state (fisbx-corepause, memory-pause prerequisite 1): the provider stops everything
 * running for a sandbox WITHOUT releasing its workspace. The same workspace id, the same rootDir and
 * every byte on its disk stay bound to the record; nothing is captured and nothing is queued for
 * cleanup. `resume` (and `ensureActive`) then make that SAME workspace runnable again: the same
 * generation, the same identity a caller keys on.
 *
 * The three ways to park a sandbox, side by side:
 * - `frozen` keeps memory, processes and the workspace (a cgroup freeze).
 * - `paused` keeps the workspace only: processes stop and their memory is gone, the disk stays.
 * - `hibernated` keeps a snapshot only: the workspace is released and resume builds a fresh one.
 *
 * Core does not know how to pause anything. A provider opts in with {@link SandboxWorkspacePauser}
 * (the local provider stops the workspace's services; the container provider `stop`s its service
 * containers and keeps them, then `start`s them on resume). Without it `pause` refuses with
 * `pause_unsupported` and no record is ever `paused`, so the caller hibernates instead.
 *
 * ORDERING, so every crash window refuses work instead of losing it:
 * - pause writes the durable `paused` record FIRST and suspends the service intents, then asks the
 *   provider. A crash in between leaves a running workspace behind a `paused` record: work is
 *   refused, and `resume` (idempotent in the provider) puts it right. A provider refusal is undone:
 *   the provider is asked to resume, and only once that succeeds does the record go back to `active`.
 * - resume asks the provider FIRST, then writes `active`, then restarts the suspended services. A
 *   crash in between leaves a runnable workspace behind a `paused` record, which again only refuses
 *   work.
 *
 * A paused binding is fenced to `recovery_required` on restart like an active one (it keeps
 * `pausedAt`), and `recover` lands it back in `paused`.
 */
import { ownField } from "../../own-fields.js";
import { supportsWorkspacePause, type SandboxProvider, type SandboxWorkspace, type SandboxWorkspacePauser } from "../../harness-os-sandbox.js";
import { providerErrorMessage } from "./provider-support.js";
import type { ManagedSandboxRegistry } from "./registry.js";
import type { ManagedServiceController } from "./service-controller.js";
import { laterIso, notActiveError, requireIsoTimestamp, withState } from "./record-support.js";
import { ManagedSandboxError, type ManagedSandboxRecord } from "./types.js";

/** The primitives the pause verbs compose (owned by the lifecycle factory). */
export interface PauseLifecycleDeps {
  readonly provider: SandboxProvider;
  readonly registry: ManagedSandboxRegistry;
  readonly services: Pick<ManagedServiceController, "suspendAllForHibernate" | "resumeAfterPause">;
  readonly nowIso: () => string;
  /** Look up a record in this tenant or throw `not_found` / `tenant_mismatch`. */
  readonly requireRecord: (id: string) => ManagedSandboxRecord;
  /** Run under the per-sandbox fence, so a pause never interleaves with an exec or a hibernate. */
  readonly runFenced: <T>(id: string, operation: () => Promise<T>) => Promise<T>;
}

/** The pause verbs. */
export interface PauseLifecycle {
  /** Whether the bound provider can pause (else callers hibernate). */
  readonly supported: boolean;
  /** Pause an active sandbox (fenced). Idempotent on a paused one. */
  pause(id: string): Promise<ManagedSandboxRecord>;
  /**
   * Resume a paused sandbox in place. The CALLER holds the per-sandbox fence (the lifecycle's
   * `resume` routes a paused record here from inside its own fence). `at` stamps the activity clock.
   */
  resumeInFence(record: ManagedSandboxRecord, at?: string): Promise<ManagedSandboxRecord>;
}

export function createPauseLifecycle(deps: PauseLifecycleDeps): PauseLifecycle {
  const { provider, registry, services, nowIso, requireRecord, runFenced } = deps;

  const requirePauser = (record: ManagedSandboxRecord): SandboxProvider & SandboxWorkspacePauser => {
    if (!supportsWorkspacePause(provider)) {
      throw new ManagedSandboxError(
        "pause_unsupported",
        `Provider '${provider.kind}' cannot pause sandbox '${record.id}' while keeping its workspace; hibernate it instead.`
      );
    }
    return provider;
  };

  /** The record is still the one this transition started from (same binding, same generation). */
  const unchanged = (latest: ManagedSandboxRecord | undefined, from: ManagedSandboxRecord, state: string): boolean =>
    latest !== undefined &&
    latest.state === state &&
    latest.workspace?.id === from.workspace?.id &&
    latest.generation === from.generation;

  const pauseOnce = async (id: string): Promise<ManagedSandboxRecord> => {
    const record = requireRecord(id);
    if (record.state === "paused") {
      return record;
    }
    if (record.state !== "active" || record.workspace === undefined) {
      throw notActiveError(record, "pause it");
    }
    const pauser = requirePauser(record);
    const at = requireIsoTimestamp(nowIso(), "pause timestamp");
    const workspace = record.workspace;
    const paused = withState(record, "paused", {
      updatedAt: laterIso(record.updatedAt, at),
      snapshotRef: record.snapshotRef,
      workspace,
      pendingCleanup: undefined,
      cleanupError: undefined,
      pausedAt: at
    });
    registry.upsert(paused);
    // Running services stop with the pause: charge their running period and mark them suspended, so
    // resume restarts them (or adopts the ones the provider kept and started again).
    services.suspendAllForHibernate(paused);
    try {
      await pauser.pause(workspace);
    } catch (error) {
      throw await undoFailedPause(id, paused, workspace, pauser, error);
    }
    return paused;
  };

  /** A refused pause: resume (in case it half-happened), then reopen the record; else stay paused. */
  const undoFailedPause = async (
    id: string,
    paused: ManagedSandboxRecord,
    workspace: SandboxWorkspace,
    pauser: SandboxWorkspacePauser,
    cause: unknown
  ): Promise<ManagedSandboxError> => {
    const detail = providerErrorMessage(cause);
    const message = `Provider '${provider.kind}' refused to pause sandbox '${id}': ${detail}`;
    try {
      requireSameWorkspace(await pauser.resumePaused(workspace), workspace, id);
    } catch (resumeError) {
      // Could not prove it is runnable: the record stays paused, so no work reaches it.
      return new ManagedSandboxError("pause_failed", `${message} It could not be resumed either, so it stays paused.`, {
        cause: new AggregateError([cause, resumeError]),
        detail
      });
    }
    let reopened: ManagedSandboxRecord | undefined;
    try {
      const latest = registry.get(id);
      if (unchanged(latest, paused, "paused") && latest !== undefined) {
        const next = withState(latest, "active", {
          updatedAt: laterIso(latest.updatedAt, nowIso()),
          snapshotRef: latest.snapshotRef,
          workspace: latest.workspace,
          pendingCleanup: undefined,
          cleanupError: undefined
        });
        registry.upsert(next);
        reopened = next;
      }
    } catch (stateError) {
      return new ManagedSandboxError("pause_failed", `${message} The record stays paused.`, {
        cause: new AggregateError([cause, stateError]),
        detail
      });
    }
    if (reopened !== undefined) {
      try {
        await services.resumeAfterPause(reopened);
      } catch (serviceError) {
        // The record IS active again; only restoring its services failed.
        return new ManagedSandboxError(
          "pause_failed",
          `${message} The sandbox is active again, but its services could not all be restored.`,
          { cause: new AggregateError([cause, serviceError]), detail }
        );
      }
    }
    return new ManagedSandboxError("pause_failed", message, { cause, detail });
  };

  const resumeInFence = async (record: ManagedSandboxRecord, at?: string): Promise<ManagedSandboxRecord> => {
    if (record.state !== "paused" || record.workspace === undefined) {
      throw new ManagedSandboxError("not_hibernated", `Managed sandbox '${record.id}' is '${record.state}', not paused.`);
    }
    if (record.providerKind !== provider.kind) {
      throw new ManagedSandboxError(
        "pause_failed",
        `Provider '${provider.kind}' cannot resume a sandbox paused by '${record.providerKind}'; it stays paused.`
      );
    }
    const pauser = requirePauser(record);
    let resumed: SandboxWorkspace;
    try {
      resumed = await pauser.resumePaused(record.workspace);
    } catch (error) {
      const detail = providerErrorMessage(error);
      throw new ManagedSandboxError(
        "pause_failed",
        `Provider '${provider.kind}' refused to resume sandbox '${record.id}'; it stays paused: ${detail}`,
        { cause: error, detail }
      );
    }
    requireSameWorkspace(resumed, record.workspace, record.id);
    const latest = requireRecord(record.id);
    if (!unchanged(latest, record, "paused")) {
      throw new ManagedSandboxError("not_active", `Sandbox '${record.id}' changed while it was being resumed.`);
    }
    const ts = laterIso(latest.updatedAt, requireIsoTimestamp(at ?? nowIso(), "resume timestamp"));
    const next = withState(latest, "active", {
      updatedAt: ts,
      snapshotRef: latest.snapshotRef,
      workspace: resumed,
      pendingCleanup: undefined,
      cleanupError: undefined,
      lastActivityAt: laterIso(latest.lastActivityAt ?? latest.createdAt, ts)
    });
    registry.upsert(next);
    await services.resumeAfterPause(next);
    return next;
  };

  return {
    supported: supportsWorkspacePause(provider),
    pause: (id) => runFenced(id, () => pauseOnce(id)),
    resumeInFence
  };
}

/**
 * The provider must hand back the SAME workspace: same id, same rootDir, same creation instant.
 * Anything else would silently rebind the sandbox to another disk, which is what pause exists to
 * prevent. Throws `provider_invalid` and the record stays paused.
 */
function requireSameWorkspace(resumed: unknown, workspace: SandboxWorkspace, id: string): SandboxWorkspace {
  const candidate = resumed as Partial<SandboxWorkspace> | null | undefined;
  if (
    candidate === null ||
    typeof candidate !== "object" ||
    candidate.id !== workspace.id ||
    candidate.rootDir !== workspace.rootDir ||
    candidate.createdAt !== workspace.createdAt ||
    candidate.providerId !== workspace.providerId
  ) {
    throw new ManagedSandboxError(
      "provider_invalid",
      `Provider returned a different workspace when resuming paused sandbox '${id}'; it stays paused.`
    );
  }
  return candidate as SandboxWorkspace;
}

/**
 * Before `recover` re-adopts a binding, refuse early when the binding was paused but this provider
 * cannot pause: it could never resume it in place.
 */
export function assertRecoverablePause(provider: SandboxProvider, record: ManagedSandboxRecord): void {
  if (ownField(record, "pausedAt") !== undefined && !supportsWorkspacePause(provider)) { // as the record holds it
    throw new ManagedSandboxError(
      "recovery_unsupported",
      `Sandbox '${record.id}' was paused when the process stopped, and provider '${provider.kind}' cannot pause.`
    );
  }
}
