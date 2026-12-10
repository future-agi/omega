/**
 * @module harness-os/managed-sandbox/adopt
 *
 * Adoption of a pooled workspace (sandbox plan W0-CORE, section 2.1 item 12). A warm pool creates
 * workspaces (and their containers) BEFORE anyone asks, under a neutral identity: no tenant label, no
 * tenant id in the name, nothing of a tenant's inside. A claim hands one of them to one tenant, and
 * `ManagedSandbox.adopt` binds it to a new `active` record instead of minting a workspace.
 *
 * WHO PROVES WHAT
 * - The provider proves the handle is a neutral member of ITS pool and rebinds it to the tenant, through
 *   {@link SandboxPooledWorkspaceClaimer.claimPooledWorkspace}. The claim must be atomic: one pooled
 *   workspace is claimed at most once, ever, even by concurrent callers.
 * - Core refuses a handle that is already bound to a record of this tenant (or being claimed in this
 *   process), validates the claimed handle, refuses it too if it is bound (a pool that broke its
 *   contract), and persists the record.
 *
 * FAILURE RULES
 * - A REFUSED claim destroys nothing. The handle came from the caller and may not be a pool member at
 *   all (another tenant's live workspace, say), so deciding what to do with it is the pool's job; the
 *   pool's own rule is that a workspace whose claim failed is destroyed and never pooled again.
 * - Once a claim SUCCEEDED the workspace belongs to this tenant, so a malformed claimed handle or a
 *   failed record write destroys it, exactly as `allocate` destroys a workspace it could not commit.
 * - A claimed handle that is ALREADY bound to a record of this tenant is refused and NOT destroyed:
 *   destroying it would destroy the live sandbox that owns it. The check and the record write run with
 *   no await between them, so two adopts can never both bind one workspace.
 * - A crash between a successful claim and the record write leaves a tenant-owned workspace with no
 *   record. It is no longer neutral, so it is never pooled again; the provider's orphan cleanup
 *   reclaims it.
 */
import type { SandboxProvider, SandboxWorkspace } from "../../harness-os-sandbox.js";
import { managedSandboxId } from "./identity.js";
import { cleanupUncommittedWorkspace, providerErrorMessage, requireProviderWorkspace } from "./provider-support.js";
import type { ManagedSandboxRegistry } from "./registry.js";
import { buildRecord, requireIsoTimestamp } from "./record-support.js";
import { ManagedSandboxError, type AdoptManagedSandboxInput, type ManagedSandboxRecord } from "./types.js";

/** What Core asks of a claim: the tenant the workspace now belongs to, and the sandbox it becomes. */
export interface SandboxPooledClaimOptions {
  /** The tenant namespace, the same `ownershipScope` `createWorkspace` would have been given. */
  readonly ownershipScope: string;
  readonly sandboxId: string;
  readonly label?: string;
}

/**
 * Optional provider capability: hand one pre-created, tenant-neutral pooled workspace to a tenant.
 * The returned handle is the tenant-bound one (the provider may move the workspace into the tenant's
 * tree, so `rootDir`, `providerId` and `recoveryToken` may change). It MUST refuse any handle that is
 * not an unclaimed neutral member of this provider's pool, and MUST NOT destroy anything on refusal.
 */
export interface SandboxPooledWorkspaceClaimer {
  readonly supportsPooledWorkspaceClaim: true;
  claimPooledWorkspace(workspace: SandboxWorkspace, options: SandboxPooledClaimOptions): Promise<SandboxWorkspace>;
}

/** Narrow a provider to the explicit pooled-workspace claim capability. */
export function supportsPooledWorkspaceClaim(provider: unknown): provider is SandboxProvider & SandboxPooledWorkspaceClaimer {
  const candidate = provider as Partial<SandboxPooledWorkspaceClaimer> | null;
  return (
    candidate !== null &&
    typeof candidate === "object" &&
    candidate.supportsPooledWorkspaceClaim === true &&
    typeof candidate.claimPooledWorkspace === "function"
  );
}

/** The primitives adoption composes (owned by the lifecycle factory). */
export interface AdoptDeps {
  readonly provider: SandboxProvider;
  readonly registry: ManagedSandboxRegistry;
  readonly tenantId: string;
  readonly nowIso: () => string;
  readonly runFenced: <T>(id: string, operation: () => Promise<T>) => Promise<T>;
}

/** Build the `adopt` verb. */
export function createAdopter(deps: AdoptDeps): (input: AdoptManagedSandboxInput) => Promise<ManagedSandboxRecord> {
  const { provider, registry, tenantId, nowIso, runFenced } = deps;
  // Handles mid-claim in this process, so two adopts of one handle under different ids cannot both pass.
  const claiming = new Set<string>();

  return async (input) => {
    const { id, label, pooled } = requireAdoptInput(input, provider.kind);
    return runFenced(id, async () => {
      const existing = registry.get(id);
      if (existing !== undefined) {
        throw new ManagedSandboxError("duplicate_id", `Managed sandbox '${id}' already exists in state '${existing.state}'; choose a new id.`);
      }
      if (!supportsPooledWorkspaceClaim(provider)) {
        throw new ManagedSandboxError("adoption_unsupported", `Provider '${provider.kind}' cannot hand over pooled workspaces.`);
      }
      if (claiming.has(pooled.id) || isBound(registry, pooled)) {
        throw new ManagedSandboxError("adoption_failed", `Workspace '${pooled.id}' is already bound or being claimed; it is not a pooled workspace.`);
      }
      claiming.add(pooled.id);
      try {
        let candidate: SandboxWorkspace;
        try {
          candidate = await provider.claimPooledWorkspace(pooled, {
            ownershipScope: tenantId,
            sandboxId: id,
            ...(label !== undefined ? { label } : {})
          });
        } catch (error) {
          const detail = providerErrorMessage(error);
          throw new ManagedSandboxError("adoption_failed", `Provider '${provider.kind}' refused to hand over workspace '${pooled.id}': ${detail}`, {
            cause: error,
            detail
          });
        }
        let workspace: SandboxWorkspace;
        try {
          workspace = requireProviderWorkspace(candidate, provider.kind);
        } catch (error) {
          return await cleanupUncommittedWorkspace(provider, candidate, error);
        }
        if (isBound(registry, workspace)) {
          throw new ManagedSandboxError(
            "adoption_failed",
            `Provider '${provider.kind}' handed over workspace '${workspace.id}', which another sandbox of this tenant already holds; nothing was bound or destroyed.`
          );
        }
        const ts = requireIsoTimestamp(nowIso(), "adoption timestamp");
        const record = buildRecord({
          tenantId,
          id,
          state: "active",
          providerKind: provider.kind,
          createdAt: ts,
          updatedAt: ts,
          generation: 1,
          label,
          snapshotRef: undefined,
          workspace,
          pendingCleanup: undefined,
          cleanupError: undefined,
          lastActivityAt: ts,
          hibernateCount: 0,
          resumeCount: 0,
          lastHibernatedAt: undefined,
          lastResumedAt: undefined,
          frozenAt: undefined
        });
        try {
          registry.upsert(record);
        } catch (error) {
          return await cleanupUncommittedWorkspace(provider, workspace, error);
        }
        return record;
      } finally {
        claiming.delete(pooled.id);
      }
    });
  };
}

function requireAdoptInput(
  input: AdoptManagedSandboxInput,
  providerKind: string
): { readonly id: string; readonly label: string | undefined; readonly pooled: SandboxWorkspace } {
  if (typeof input !== "object" || input === null) {
    throw new ManagedSandboxError("invalid_options", "adopt needs an input object.");
  }
  const id = managedSandboxId(input.id);
  if (input.label !== undefined && typeof input.label !== "string") {
    throw new ManagedSandboxError("invalid_options", "adopt.label must be a string.");
  }
  let pooled: SandboxWorkspace;
  try {
    pooled = requireProviderWorkspace(input.workspace, providerKind);
  } catch (error) {
    throw new ManagedSandboxError("invalid_options", "adopt.workspace is not a well-formed workspace handle.", { cause: error });
  }
  return { id, label: input.label, pooled };
}

/**
 * True when any record of this tenant holds the handle, live or awaiting cleanup. Each record's `workspace` and
 * `pendingCleanup` are read as it holds them: a hibernated or destroyed record has no `workspace`, so one only
 * `Object.prototype` held would refuse every adoption of that handle.
 */
function isBound(registry: ManagedSandboxRegistry, workspace: SandboxWorkspace): boolean {
  return registry
    .list()
    .some((record) =>
      [ownField(record, "workspace"), ownField(record, "pendingCleanup")].some(
        (bound) => bound !== undefined && (bound.id === workspace.id || bound.rootDir === workspace.rootDir)
      )
    );
}

// PPOLL-SANDBOX-c: imports are hoisted; this one sits here so the change leaves every earlier line where it was.
import { ownField } from "../../own-fields.js";
