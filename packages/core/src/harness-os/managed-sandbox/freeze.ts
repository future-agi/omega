/**
 * @module harness-os/managed-sandbox/freeze
 *
 * The `frozen` state (sandbox plan W0-CORE): a live sandbox whose processes are frozen in memory by
 * its provider. CPU drops to zero, memory and processes are kept, and the same workspace is thawed
 * later. Hibernate is the other way to park a sandbox: it drops memory and processes, keeps only the
 * files and frees the workspace.
 *
 * Core does not know how to freeze anything. A provider opts in with {@link SandboxWorkspaceFreezer}
 * (for a container, `docker pause` and `docker unpause`, which drive the cgroup freezer); without it
 * `freeze` refuses with `freeze_unsupported` and no record is ever `frozen`.
 *
 * ORDERING, so every crash window refuses work instead of hanging it:
 * - freeze writes the durable `frozen` record FIRST, then asks the provider. A crash in between leaves
 *   a running process behind a `frozen` record: work is refused, and `unfreeze` (idempotent in the
 *   provider) puts it right. A provider refusal is undone: the provider is asked to thaw, and only
 *   once that succeeds does the record go back to `active`.
 * - unfreeze asks the provider FIRST, then writes `active`. A crash in between leaves a thawed process
 *   behind a `frozen` record, which again only refuses work.
 *
 * `recover` after a restart uses {@link reconcileRecoveredFreeze} so the provider's freeze state
 * matches the state it is about to persist: a binding that was frozen is frozen again (a dockerd with
 * live-restore usually kept it frozen; the call is idempotent), and a binding that was active is
 * thawed in case a crash left it frozen mid-operation.
 */
import type { SandboxProvider, SandboxWorkspace } from "../../harness-os-sandbox.js";
import { providerErrorMessage } from "./provider-support.js";
import type { ManagedSandboxRegistry } from "./registry.js";
import { laterIso, notActiveError, requireIsoTimestamp, withState } from "./record-support.js";
import { ManagedSandboxError, type ManagedSandboxRecord } from "./types.js";

/**
 * Optional provider capability: freeze and thaw every process of a workspace's runtime in memory.
 * Both calls MUST be idempotent (freezing a frozen workspace and thawing a running one resolve), and
 * must resolve only once the state is reached. The provider reads the state from the host, never
 * from code inside the sandbox.
 */
export interface SandboxWorkspaceFreezer {
  readonly supportsWorkspaceFreeze: true;
  freezeWorkspace(workspace: SandboxWorkspace): Promise<void>;
  unfreezeWorkspace(workspace: SandboxWorkspace): Promise<void>;
}

/** Narrow a provider to the explicit freeze capability. */
export function supportsWorkspaceFreeze(provider: unknown): provider is SandboxProvider & SandboxWorkspaceFreezer {
  const candidate = provider as Partial<SandboxWorkspaceFreezer> | null;
  return (
    candidate !== null &&
    typeof candidate === "object" &&
    candidate.supportsWorkspaceFreeze === true &&
    typeof candidate.freezeWorkspace === "function" &&
    typeof candidate.unfreezeWorkspace === "function"
  );
}

/** The primitives the freeze verbs compose (owned by the lifecycle factory). */
export interface FreezeLifecycleDeps {
  readonly provider: SandboxProvider;
  readonly registry: ManagedSandboxRegistry;
  readonly nowIso: () => string;
  /** Look up a record in this tenant or throw `not_found` / `tenant_mismatch`. */
  readonly requireRecord: (id: string) => ManagedSandboxRecord;
  /** Run under the per-sandbox fence, so a freeze never interleaves with an exec or a hibernate. */
  readonly runFenced: <T>(id: string, operation: () => Promise<T>) => Promise<T>;
}

/** The freeze verbs, plus the predicate the idle sweep uses to treat a transition as busy. */
export interface FreezeLifecycle {
  freeze(id: string): Promise<ManagedSandboxRecord>;
  /** Thaw; `at` stamps the activity clock (the caller's real interaction instant), else the clock. */
  unfreeze(id: string, at?: string): Promise<ManagedSandboxRecord>;
  /** True while a freeze or unfreeze of this id is queued or running. */
  isTransitioning(id: string): boolean;
}

export function createFreezeLifecycle(deps: FreezeLifecycleDeps): FreezeLifecycle {
  const { provider, registry, nowIso, requireRecord, runFenced } = deps;
  const transitions = new Map<string, number>();

  // Counted from the call, before the fence's first await, so a sweep in the same tick sees it.
  const tracked = (id: string, operation: () => Promise<ManagedSandboxRecord>): Promise<ManagedSandboxRecord> => {
    transitions.set(id, (transitions.get(id) ?? 0) + 1);
    const done = (): void => {
      const left = (transitions.get(id) ?? 1) - 1;
      if (left <= 0) transitions.delete(id);
      else transitions.set(id, left);
    };
    let promise: Promise<ManagedSandboxRecord>;
    try {
      promise = runFenced(id, operation);
    } catch (error) {
      done();
      throw error;
    }
    return promise.finally(done);
  };

  const requireFreezer = (record: ManagedSandboxRecord): SandboxProvider & SandboxWorkspaceFreezer => {
    if (!supportsWorkspaceFreeze(provider)) {
      throw new ManagedSandboxError(
        "freeze_unsupported",
        `Provider '${provider.kind}' cannot freeze sandbox '${record.id}' in memory.`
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

  const freezeOnce = async (id: string): Promise<ManagedSandboxRecord> => {
    const record = requireRecord(id);
    if (record.state === "frozen") {
      return record;
    }
    if (record.state !== "active" || record.workspace === undefined) {
      throw notActiveError(record, "freeze it");
    }
    const freezer = requireFreezer(record);
    const at = requireIsoTimestamp(nowIso(), "freeze timestamp");
    const workspace = record.workspace;
    const frozen = withState(record, "frozen", {
      updatedAt: laterIso(record.updatedAt, at),
      snapshotRef: record.snapshotRef,
      workspace,
      pendingCleanup: undefined,
      cleanupError: undefined,
      frozenAt: at
    });
    registry.upsert(frozen);
    try {
      await freezer.freezeWorkspace(workspace);
    } catch (error) {
      const detail = providerErrorMessage(error);
      throw await undoFailedFreeze(id, frozen, workspace, freezer, error, detail);
    }
    return frozen;
  };

  /** A refused freeze: thaw (in case it half-happened), then reopen the record; else stay frozen. */
  const undoFailedFreeze = async (
    id: string,
    frozen: ManagedSandboxRecord,
    workspace: SandboxWorkspace,
    freezer: SandboxWorkspaceFreezer,
    cause: unknown,
    detail: string
  ): Promise<ManagedSandboxError> => {
    const message = `Provider '${provider.kind}' refused to freeze sandbox '${id}': ${detail}`;
    try {
      await freezer.unfreezeWorkspace(workspace);
    } catch (thawError) {
      // Could not prove it is running: the record stays frozen, so no exec can hang on it.
      return new ManagedSandboxError("freeze_failed", `${message} It could not be thawed either, so it stays frozen.`, {
        cause: new AggregateError([cause, thawError]),
        detail
      });
    }
    try {
      const latest = registry.get(id);
      if (unchanged(latest, frozen, "frozen") && latest !== undefined) {
        registry.upsert(
          withState(latest, "active", {
            updatedAt: laterIso(latest.updatedAt, nowIso()),
            snapshotRef: latest.snapshotRef,
            workspace: latest.workspace,
            pendingCleanup: undefined,
            cleanupError: undefined
          })
        );
      }
    } catch (stateError) {
      return new ManagedSandboxError("freeze_failed", `${message} The record stays frozen.`, {
        cause: new AggregateError([cause, stateError]),
        detail
      });
    }
    return new ManagedSandboxError("freeze_failed", message, { cause, detail });
  };

  const unfreezeOnce = async (id: string, at?: string): Promise<ManagedSandboxRecord> => {
    const record = requireRecord(id);
    if (record.state === "active" && record.workspace !== undefined) {
      return record;
    }
    if (record.state !== "frozen" || record.workspace === undefined) {
      throw new ManagedSandboxError(
        record.state === "recovery_required" ? "recovery_required" : "not_active",
        `Managed sandbox '${record.id}' is '${record.state}', not frozen; cannot unfreeze it.`
      );
    }
    const freezer = requireFreezer(record);
    try {
      await freezer.unfreezeWorkspace(record.workspace);
    } catch (error) {
      const detail = providerErrorMessage(error);
      throw new ManagedSandboxError(
        "freeze_failed",
        `Provider '${provider.kind}' refused to unfreeze sandbox '${id}'; it stays frozen: ${detail}`,
        { cause: error, detail }
      );
    }
    const latest = requireRecord(id);
    if (!unchanged(latest, record, "frozen")) {
      throw new ManagedSandboxError("not_active", `Sandbox '${id}' changed while it was being unfrozen.`);
    }
    const ts = laterIso(latest.updatedAt, requireIsoTimestamp(at ?? nowIso(), "unfreeze timestamp"));
    const thawed = withState(latest, "active", {
      updatedAt: ts,
      snapshotRef: latest.snapshotRef,
      workspace: latest.workspace,
      pendingCleanup: undefined,
      cleanupError: undefined,
      lastActivityAt: laterIso(latest.lastActivityAt ?? latest.createdAt, ts)
    });
    registry.upsert(thawed);
    return thawed;
  };

  return {
    freeze: (id) => tracked(id, () => freezeOnce(id)),
    unfreeze: (id, at) => tracked(id, () => unfreezeOnce(id, at)),
    isTransitioning: (id) => (transitions.get(id) ?? 0) > 0
  };
}

/**
 * Before `recover` re-adopts a binding, refuse early when the binding was frozen but this provider
 * cannot freeze: it could not hold the promise the `frozen` record makes, nor ever thaw it.
 */
export function assertRecoverableFreeze(provider: SandboxProvider, record: ManagedSandboxRecord): void {
  if (ownField(record, "frozenAt") !== undefined && !supportsWorkspaceFreeze(provider)) { // as the record holds it
    throw new ManagedSandboxError(
      "recovery_unsupported",
      `Sandbox '${record.id}' was frozen when the process stopped, and provider '${provider.kind}' cannot freeze.`
    );
  }
}

/**
 * Make the provider's freeze state match the state `recover` is about to persist, BEFORE it is
 * persisted: frozen for a binding that was frozen, thawed for one that was active (a crash during a
 * short host-side freeze can leave it frozen). A provider without the capability has nothing to
 * reconcile for an active binding. A refusal throws `recovery_failed` and nothing is persisted.
 */
export async function reconcileRecoveredFreeze(
  provider: SandboxProvider,
  workspace: SandboxWorkspace,
  record: ManagedSandboxRecord
): Promise<void> {
  if (!supportsWorkspaceFreeze(provider)) {
    assertRecoverableFreeze(provider, record);
    return;
  }
  const frozen = ownField(record, "frozenAt") !== undefined; // a replayed record that was active has none
  try {
    await (frozen ? provider.freezeWorkspace(workspace) : provider.unfreezeWorkspace(workspace));
  } catch (error) {
    throw new ManagedSandboxError(
      "recovery_failed",
      `Provider '${provider.kind}' could not ${frozen ? "re-freeze" : "thaw"} sandbox '${record.id}' during recovery: ${providerErrorMessage(error)}`,
      { cause: error }
    );
  }
}

// PPOLL-SANDBOX-c: imports are hoisted; this one sits here so the change leaves every earlier line where it was.
import { ownField } from "../../own-fields.js";
