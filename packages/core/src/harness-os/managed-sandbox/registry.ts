/**
 * @module harness-os/managed-sandbox/registry
 *
 * The durable (tenant, name) -> record index for managed sandboxes. WHY append-only: a
 * managed sandbox's lifecycle (allocate -> exec -> hibernate -> resume -> destroy)
 * is a sequence of state transitions that MUST survive a hard kill at any instant,
 * so the registry is an append-only JSONL where each mutation writes the full,
 * current record for an id (synchronous, crash-safe - see `../runtime/persistence`).
 * On boot the tenant-scoped log is folded LAST-WRITE-WINS per id, so reload is one pass
 * and a torn final line (killed mid-append) is tolerated, never fatal.
 *
 * This is deliberately a whole-record log rather than a hash-chained ledger: the
 * registry is operational state (the current desk), not tamper-evident evidence -
 * the EVIDENCE lives in the content-addressed snapshot bundles the records point
 * at, which the {@link ArtifactFS} already hash-verifies on every read.
 */
import path from "node:path";
import { appendJsonlSync, readJsonlSync, repairJsonlTailSync } from "../runtime/persistence.js";
import { managedSandboxRecordTenantId, managedSandboxTenantId } from "./identity.js";
import { isManagedSandboxRecord, recordBelongsToTenant } from "./state-validation.js";
import { ManagedSandboxError, type ManagedSandboxRecord } from "./types.js";

/** The registry file name under the component's root dir. */
export const MANAGED_SANDBOX_REGISTRY_FILE = "registry.jsonl";

/** An append-only, id-keyed store of managed sandbox records, durable when file-backed. */
export interface ManagedSandboxRegistry {
  /** Tenant namespace exposed by this registry instance. */
  readonly tenantId: string;
  /** Insert or replace the record for its id (persisting synchronously when file-backed). */
  upsert(record: ManagedSandboxRecord): void;
  /** The current record for an id, or undefined. */
  get(id: string): ManagedSandboxRecord | undefined;
  /** Every current record, sorted by id for stable enumeration. */
  list(): readonly ManagedSandboxRecord[];
}

/** Options for {@link createManagedSandboxRegistry}. */
export interface ManagedSandboxRegistryOptions {
  /** Directory OWNED by the managed sandbox component. Absent = pure in-memory (fixture). */
  readonly rootDir?: string;
  /** Tenant namespace to expose. Legacy unstamped rows belong only to `local`. */
  readonly tenantId?: string;
}

/**
 * Create a managed sandbox registry. When `rootDir` is set, prior records are
 * reloaded from `<rootDir>/registry.jsonl` (torn last line tolerated, folded
 * last-write-wins per id) and each `upsert` is appended synchronously.
 */
export function createManagedSandboxRegistry(
  options: ManagedSandboxRegistryOptions = {}
): ManagedSandboxRegistry {
  const tenantId = managedSandboxTenantId(declaredManagedSandboxTenantId(options, "The managed sandbox registry options")); // rule R
  const filePath =
    options.rootDir !== undefined ? path.join(options.rootDir, MANAGED_SANDBOX_REGISTRY_FILE) : undefined;
  const byId = new Map<string, ManagedSandboxRecord>(); const appendLatch = createJsonlAppendLatch();
  if (filePath !== undefined) {
    repairJsonlTailSync(filePath, { durable: true });
    const loaded = readJsonlSync<unknown>(filePath);
    if (loaded.skipped > 0) {
      throw new ManagedSandboxError("corrupt_state", `Managed-sandbox registry ${filePath} contains malformed JSONL records.`);
    }
    // Fold the append log: a later line for the same id supersedes an earlier one.
    for (const record of loaded.records) {
      if (!isManagedSandboxRecord(record)) {
        throw new ManagedSandboxError("corrupt_state", `Managed-sandbox registry ${filePath} contains a malformed record.`);
      }
      if (recordBelongsToTenant(record, tenantId)) {
        byId.set(record.id, record);
      }
    }
  }
  return {
    tenantId,
    upsert(record: ManagedSandboxRecord): void { appendLatch.assertWritable();
      if (!isManagedSandboxRecord(record)) {
        throw new ManagedSandboxError("corrupt_state", "Refusing to persist a malformed managed-sandbox record.");
      }
      if (managedSandboxRecordTenantId(record) !== tenantId) {
        throw new ManagedSandboxError(
          "tenant_mismatch",
          `Refusing to persist sandbox '${record.id}' for tenant '${managedSandboxRecordTenantId(record)}' in tenant '${tenantId}'.`
        );
      }
      if (filePath !== undefined) {
        appendLatch.run(() => appendJsonlSync(filePath, record, { durable: true }));
      }
      byId.set(record.id, record);
    },
    get(id: string): ManagedSandboxRecord | undefined {
      return byId.get(id);
    },
    list(): readonly ManagedSandboxRecord[] {
      return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
  };
}
import { declaredManagedSandboxTenantId } from "./declared-tenant.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { createJsonlAppendLatch } from "../runtime/jsonl-append-latch.js";
