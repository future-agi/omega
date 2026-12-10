/**
 * @module harness-os/managed-sandbox/service-intent
 *
 * The durable SERVICE INTENT: what long-running service a managed sandbox is MEANT to be
 * running, independent of whether any live provider process currently backs it. A provider's
 * {@link SandboxServiceHost} keeps service state IN-MEMORY and per-workspace, so it forgets
 * every service the instant a workspace is released (hibernate) or a process restarts. The
 * managed layer owns durability: it records the caller's declared intent ({id, command, argv,
 * ports, env allowlist, healthPath, secretKeys}) here so hibernate can mark it `suspended` and
 * resume can FAITHFULLY re-start it on a fresh workspace, fail-closed per service.
 *
 * WHY append-only, folded last-write-wins per tenant/(sandboxId, serviceId): a service's status
 * (running -> suspended -> running / exited) is a sequence of transitions that MUST survive a
 * hard kill at any instant, so each mutation appends the full current intent (synchronous,
 * crash-safe) and boot folds the log by composite key - one pass, torn final line tolerated.
 * This is the exact idiom the sibling {@link ManagedSandboxRegistry} uses; it is operational
 * state (the current desk's services), not tamper-evident evidence.
 */
import path from "node:path";
import { appendJsonlSync, readJsonlSync, repairJsonlTailSync } from "../runtime/persistence.js";
import type { ServicePortSpec } from "../../harness-os-sandbox.js";
import {
  isManagedSandboxIdentifier,
  managedSandboxIdentityKey,
  managedSandboxRecordTenantId,
  managedSandboxTenantId
} from "./identity.js";
import { isIsoTimestamp, isNonNegativeFinite } from "./state-validation.js";
import { ManagedSandboxError } from "./types.js";

/** Protocol stamp on a persisted {@link ManagedServiceIntent}. */
export const OMEGA_MANAGED_SANDBOX_SERVICE_PROTOCOL = "omega-managed-sandbox-service/v0" as const;

/** The intent file name under the component's root dir. */
export const MANAGED_SANDBOX_SERVICE_INTENT_FILE = "service-intents.jsonl";

/**
 * The durable status of a service INTENT (the managed layer's own notion, distinct from the
 * provider's live {@link ServiceStatus}).
 * - `running`:   the managed layer last (re)started it and it became reachable; a live provider
 *                process is expected to back it while the sandbox is active.
 * - `suspended`: hibernate parked it - the workspace is gone, the intent survives to be resumed.
 * - `stopped`:   the operator stopped it (or destroy tore it down); it is NOT auto-restarted.
 * - `exited`:    a resume tried to re-start it and FAILED (`detail` carries the reason); recorded,
 *                never silently dropped, so the failure is inspectable.
 */
export type ManagedServiceIntentStatus = "running" | "suspended" | "stopped" | "exited";

/**
 * One service intent for a managed sandbox, keyed by (`sandboxId`, `serviceId`).
 * The `secretKeys` field contains names for the broker to resolve on resume.
 * Other fields, including `env` and `argv`, are stored as supplied.
 */
export interface ManagedServiceIntent {
  readonly protocol: typeof OMEGA_MANAGED_SANDBOX_SERVICE_PROTOCOL;
  /** Durable tenant namespace. Absent only on legacy intents, which belong to `local`. */
  readonly tenantId?: string;
  readonly sandboxId: string;
  readonly serviceId: string;
  readonly command: string;
  readonly argv: readonly string[];
  readonly ports: readonly ServicePortSpec[];
  /** Explicit env allowlist (key=value) forwarded to the service. */
  readonly env?: Readonly<Record<string, string>>;
  /** Named host keys forwarded to the service. */
  readonly envPassthrough?: readonly string[];
  /** Secret key NAMES re-resolved through the broker on each (re)start (never a value). */
  readonly secretKeys?: readonly string[];
  /** Workspace-relative working directory. */
  readonly cwd?: string;
  readonly healthPath?: string;
  readonly readinessTimeoutMs?: number;
  readonly maxLogBytes?: number;
  readonly status: ManagedServiceIntentStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Epoch ms the current running period began; present while `running` (drives wall-time metering). */
  readonly runningSinceMs?: number;
  /** ISO time the current running period began. */
  readonly startedAt?: string;
  /** ISO time it left `running` (suspend/stop/exit). */
  readonly stoppedAt?: string;
  /** Human detail, e.g. the restart failure reason recorded when `status === "exited"`. */
  readonly detail?: string;
}

/** An append-only, (sandboxId, serviceId)-keyed store of service intents, durable when file-backed. */
export interface ManagedServiceIntentRegistry {
  /** Tenant namespace exposed by this intent registry. */
  readonly tenantId: string;
  /** Insert or replace the intent for its key (persisting synchronously when file-backed). */
  upsert(intent: ManagedServiceIntent): void;
  /** The current intent for a key, or undefined. */
  get(sandboxId: string, serviceId: string): ManagedServiceIntent | undefined;
  /** Every current intent for a sandbox, sorted by serviceId for stable enumeration. */
  listForSandbox(sandboxId: string): readonly ManagedServiceIntent[];
}

/** Options for {@link createManagedServiceIntentRegistry}. */
export interface ManagedServiceIntentRegistryOptions {
  /** Directory OWNED by the managed sandbox component. Absent = pure in-memory (fixture). */
  readonly rootDir?: string;
  readonly tenantId?: string;
}

/** The collision-free composite key for the fold map. */
function intentKey(sandboxId: string, serviceId: string): string {
  return managedSandboxIdentityKey(sandboxId, serviceId);
}

/**
 * Create a service intent registry. When `rootDir` is set, prior intents are reloaded from
 * `<rootDir>/service-intents.jsonl` (torn last line tolerated, folded last-write-wins per
 * (sandboxId, serviceId)) and each `upsert` is appended synchronously.
 */
export function createManagedServiceIntentRegistry(
  options: ManagedServiceIntentRegistryOptions = {}
): ManagedServiceIntentRegistry {
  const tenantId = managedSandboxTenantId(declaredManagedSandboxTenantId(options, "The managed service intent registry options")); // rule R
  const filePath =
    options.rootDir !== undefined ? path.join(options.rootDir, MANAGED_SANDBOX_SERVICE_INTENT_FILE) : undefined;
  const byKey = new Map<string, ManagedServiceIntent>(); const appendLatch = createJsonlAppendLatch();
  if (filePath !== undefined) {
    repairJsonlTailSync(filePath, { durable: true });
    const loaded = readJsonlSync<unknown>(filePath);
    if (loaded.skipped > 0) {
      throw new ManagedSandboxError("corrupt_state", `Managed-sandbox service intents ${filePath} contain malformed JSONL records.`);
    }
    for (const intent of loaded.records) {
      if (!isServiceIntent(intent)) {
        throw new ManagedSandboxError("corrupt_state", `Managed-sandbox service intents ${filePath} contain a malformed intent.`);
      }
      if (managedSandboxRecordTenantId(intent) === tenantId) {
        byKey.set(intentKey(intent.sandboxId, intent.serviceId), intent);
      }
    }
  }
  return {
    tenantId,
    upsert(intent: ManagedServiceIntent): void { appendLatch.assertWritable();
      if (!isServiceIntent(intent)) {
        throw new ManagedSandboxError("corrupt_state", "Refusing to persist a malformed managed-sandbox service intent.");
      }
      const intentTenantId = managedSandboxRecordTenantId(intent);
      if (intentTenantId !== tenantId) {
        throw new ManagedSandboxError(
          "tenant_mismatch",
          `Refusing to persist service '${intent.serviceId}' for tenant '${intentTenantId}' in tenant '${tenantId}'.`
        );
      }
      if (filePath !== undefined) {
        appendLatch.run(() => appendJsonlSync(filePath, intent, { durable: true }));
      }
      byKey.set(intentKey(intent.sandboxId, intent.serviceId), intent);
    },
    get(sandboxId: string, serviceId: string): ManagedServiceIntent | undefined {
      return byKey.get(intentKey(sandboxId, serviceId));
    },
    listForSandbox(sandboxId: string): readonly ManagedServiceIntent[] {
      return [...byKey.values()]
        .filter((intent) => intent.sandboxId === sandboxId)
        .sort((a, b) => (a.serviceId < b.serviceId ? -1 : a.serviceId > b.serviceId ? 1 : 0));
    }
  };
}

/** Defend the fold against a malformed line: an intent needs the two string keys + a string status. */
export function isServiceIntent(value: unknown): value is ManagedServiceIntent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const intent = value as Record<string, unknown>;
  return (
    intent.protocol === OMEGA_MANAGED_SANDBOX_SERVICE_PROTOCOL &&
    (ownField(intent, "tenantId") === undefined || isManagedSandboxIdentifier(ownField(intent, "tenantId"))) &&
    isManagedSandboxIdentifier(intent.sandboxId) &&
    isManagedSandboxIdentifier(intent.serviceId) &&
    typeof intent.command === "string" &&
    intent.command.trim().length > 0 &&
    Array.isArray(intent.argv) &&
    intent.argv.every((entry) => typeof entry === "string") &&
    isServicePortSpecs(intent.ports) &&
    optionalStringRecord(intent.env) &&
    optionalStringArray(intent.envPassthrough) &&
    optionalStringArray(intent.secretKeys) &&
    optionalString(intent.cwd) &&
    optionalString(intent.healthPath) &&
    optionalPositiveFinite(intent.readinessTimeoutMs) &&
    optionalPositiveFinite(intent.maxLogBytes) &&
    isIntentStatus(intent.status) &&
    isIsoTimestamp(intent.createdAt) &&
    isIsoTimestamp(intent.updatedAt) &&
    (intent.runningSinceMs === undefined || isNonNegativeFinite(intent.runningSinceMs)) &&
    (intent.startedAt === undefined || isIsoTimestamp(intent.startedAt)) &&
    (intent.stoppedAt === undefined || isIsoTimestamp(intent.stoppedAt)) &&
    optionalString(intent.detail) &&
    (intent.status === "running"
      ? intent.runningSinceMs !== undefined && intent.startedAt !== undefined && intent.stoppedAt === undefined
      : intent.runningSinceMs === undefined)
  );
}

function isIntentStatus(value: unknown): value is ManagedServiceIntentStatus {
  return value === "running" || value === "suspended" || value === "stopped" || value === "exited";
}

function isServicePortSpecs(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        !Array.isArray(entry) &&
        Number.isInteger((entry as Record<string, unknown>).containerPort) &&
        ((entry as Record<string, unknown>).containerPort as number) >= 1 &&
        ((entry as Record<string, unknown>).containerPort as number) <= 65_535 &&
        ((entry as Record<string, unknown>).protocol === undefined ||
          (entry as Record<string, unknown>).protocol === "tcp" ||
          (entry as Record<string, unknown>).protocol === "http")
    )
  );
}

function optionalStringRecord(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      Object.values(value).every((entry) => typeof entry === "string"))
  );
}

function optionalStringArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((entry) => typeof entry === "string"));
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function optionalPositiveFinite(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value) && value > 0);
}
import { ownField } from "../../own-fields.js";
import { declaredManagedSandboxTenantId } from "./declared-tenant.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { createJsonlAppendLatch } from "../runtime/jsonl-append-latch.js";
