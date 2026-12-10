/**
 * @module harness-os/managed-sandbox/provider-support
 *
 * The managed layer's defence against its provider: every workspace handle and exec result a
 * provider returns is shape-checked before it is persisted or returned, a workspace that was
 * created but could not be committed is destroyed again, and managed-only exec affordances
 * (`secretKeys`) are resolved through the broker into the raw provider input. Moved out of
 * `./lifecycle.js` unchanged so the verbs beside it share one copy.
 */
import {
  type SandboxExecInput,
  type SandboxExecResult,
  type SandboxWorkspace,
  type SandboxWorkspaceSpec
} from "../../harness-os-sandbox.js";
import type { SecretBroker, SecretDenial } from "../../harness-os-sandbox-secrets.js";
import { markCoreRefusal } from "../../refusal-provenance.js";
import { isIsoTimestamp, isNonNegativeFinite } from "./state-validation.js";
import { ManagedSandboxError, type ManagedSandboxDeps, type ManagedSandboxExecInput, type ManagedStartServiceInput } from "./types.js";

/** Effective policy for broker/vault-backed managed credential requests. */
export type ManagedSandboxCredentialInjectionMode = "allow" | "refuse";

/** Fixed, value-free C-1 refusal: no credential names, values, input, or cause. */
export class ManagedSandboxCredentialInjectionRefusedError extends Error {
  readonly code = "managed_sandbox_credential_injection_refused" as const;

  constructor() {
    super("Managed sandbox broker credential injection is disabled.");
    this.name = "ManagedSandboxCredentialInjectionRefusedError";
  }
}

/**
 * Live, value-free policy status. Any non-empty OMEGA_CLOUD_ONLY value refuses,
 * even with explicit allow. No module-local activation state or broker reads.
 * Without an argument this reports the process policy; use the runtime's bound
 * accessor to include its captured explicit option. This is not an egress attestation.
 */
export function managedSandboxCredentialInjectionMode(
  configured: ManagedSandboxCredentialInjectionMode = "allow"
): ManagedSandboxCredentialInjectionMode {
  if (configured !== "allow" && configured !== "refuse") {
    throw new ManagedSandboxError("invalid_options", "Invalid managed sandbox credential injection mode.");
  }
  return configured === "refuse" || Boolean(process.env.OMEGA_CLOUD_ONLY) ? "refuse" : "allow";
}

/** Called only for non-empty normalized credential requests, never for user-owned env alone. */
export function assertManagedSandboxCredentialInjectionAllowed(
  configured: ManagedSandboxCredentialInjectionMode
): void {
  if (managedSandboxCredentialInjectionMode(configured) === "refuse") {
    throw markCoreRefusal(new ManagedSandboxCredentialInjectionRefusedError(), "setup");
  }
}

/**
 * Resolve managed-only exec affordances into the raw provider input. Secret values
 * enter only here, for one command, after the broker records allow/deny decisions.
 */
export async function resolveManagedExecInput(
  workspace: SandboxWorkspace,
  input: ManagedSandboxExecInput,
  broker: SecretBroker | undefined,
  credentialInjection: ManagedSandboxCredentialInjectionMode = "allow"
): Promise<SandboxExecInput> {
  const request = managedRequestFields(input, "The exec input", "invalid_options"); // before the broker or the provider sees it
  const secretKeys = dedupeSecretKeys(request.secretKeys ?? []), { secretKeys: _secretKeys, env: _env, envPassthrough: _passthrough, ...rest } = input;
  const baseInput: SandboxExecInput = { ...rest, ...request.environment }; // an env a class or base object holds included
  if (secretKeys.length === 0) {
    return baseInput;
  }
  // Refuse the request before any broker/vault read; never fall back to baseInput.env.
  assertManagedSandboxCredentialInjectionAllowed(credentialInjection);
  if (broker === undefined) {
    throw new ManagedSandboxError(
      "secret_broker_unavailable",
      "Managed sandbox exec requested secretKeys, but no secret broker is configured."
    );
  }

  const injection = await broker.resolveInjection(workspace, secretKeys).finally(() => {
    // Recheck before inspecting results or exposing a broker error after a policy change.
    assertManagedSandboxCredentialInjectionAllowed(credentialInjection);
  });
  if (injection.denied.length > 0) {
    throw new ManagedSandboxError(
      "secret_denied",
      `Managed sandbox secret injection denied: ${formatSecretDenials(injection.denied)}.`
    );
  }

  return {
    ...baseInput,
    env: {
      ...(request.environment.env ?? {}),
      ...injection.env
    }
  };
}

export function dedupeSecretKeys(keys: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of keys) {
    const normalized = key.trim();
    if (normalized.length === 0 || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function formatSecretDenials(denied: readonly SecretDenial[]): string {
  return denied.map((entry) => `${entry.key}:${entry.reason}`).join(", ");
}

export function requireProviderWorkspace(value: SandboxWorkspace, providerKind: string): SandboxWorkspace {
  if (
    value === null ||
    typeof value !== "object" ||
    typeof value.id !== "string" ||
    value.id.trim().length === 0 ||
    typeof value.rootDir !== "string" ||
    value.rootDir.trim().length === 0 ||
    typeof value.providerId !== "string" ||
    value.providerId.trim().length === 0 ||
    !isIsoTimestamp(value.createdAt) ||
    (value.label !== undefined && typeof value.label !== "string") ||
    (value.recoveryToken !== undefined &&
      (typeof value.recoveryToken !== "string" || !/^[0-9a-f]{64}$/.test(value.recoveryToken)))
  ) {
    throw new ManagedSandboxError("provider_invalid", `Provider '${providerKind}' returned a malformed workspace handle.`);
  }
  return value;
}

export async function createValidatedWorkspace(
  provider: ManagedSandboxDeps["provider"],
  spec: SandboxWorkspaceSpec
): Promise<SandboxWorkspace> {
  const candidate = await provider.createWorkspace(spec);
  try {
    return requireProviderWorkspace(candidate, provider.kind);
  } catch (error) {
    return cleanupUncommittedWorkspace(provider, candidate, error);
  }
}

export function requireProviderExecResult(value: SandboxExecResult, providerKind: string): SandboxExecResult {
  const allowedKeys = new Set([
    "exitCode",
    "stdout",
    "stderr",
    "durationMs",
    "timedOut",
    "truncated",
    "signal",
    "cancelled",
    "evidence",
    "ociLifecycle"
  ]);
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowedKeys.has(key)) ||
    !Number.isInteger(value.exitCode) ||
    typeof value.stdout !== "string" ||
    typeof value.stderr !== "string" ||
    !isNonNegativeFinite(value.durationMs) ||
    typeof value.timedOut !== "boolean" ||
    typeof value.truncated !== "boolean" ||
    (value.signal !== undefined && typeof value.signal !== "string") ||
    (value.cancelled !== undefined && typeof value.cancelled !== "boolean") ||
    !isProviderExecEvidence(value)
  ) {
    throw new ManagedSandboxError("provider_invalid", `Provider '${providerKind}' returned a malformed exec result.`);
  }
  return value;
}

export function isProviderExecEvidence(value: SandboxExecResult): boolean {
  const evidence = value.evidence as unknown;
  if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) {
    return false;
  }
  const candidate = evidence as Record<string, unknown>;
  if (
    !Array.isArray(candidate.command) ||
    candidate.command.length === 0 ||
    !candidate.command.every((part) => typeof part === "string") ||
    (candidate.cwd !== undefined && typeof candidate.cwd !== "string") ||
    (candidate.exitCode !== undefined && candidate.exitCode !== value.exitCode) ||
    (candidate.durationMs !== undefined && candidate.durationMs !== value.durationMs) ||
    (candidate.stdoutRef !== undefined && typeof candidate.stdoutRef !== "string") ||
    (candidate.stderrRef !== undefined && typeof candidate.stderrRef !== "string")
  ) {
    return false;
  }
  if (candidate.metadata === undefined) {
    return true;
  }
  if (typeof candidate.metadata !== "object" || candidate.metadata === null || Array.isArray(candidate.metadata)) {
    return false;
  }
  const metadata = candidate.metadata as Record<string, unknown>;
  if (
    (metadata.timedOut !== undefined && metadata.timedOut !== value.timedOut) ||
    (metadata.truncated !== undefined && metadata.truncated !== value.truncated)
  ) {
    return false;
  }
  const stdoutBytes = metadata.stdoutBytes;
  const stderrBytes = metadata.stderrBytes;
  if (stdoutBytes === undefined && stderrBytes === undefined) {
    return true;
  }
  return (
    Number.isSafeInteger(stdoutBytes) &&
    (stdoutBytes as number) >= 0 &&
    Number.isSafeInteger(stderrBytes) &&
    (stderrBytes as number) >= 0 &&
    Number.isSafeInteger((stdoutBytes as number) + (stderrBytes as number))
  );
}

export async function cleanupUncommittedWorkspace(
  provider: ManagedSandboxDeps["provider"],
  workspace: SandboxWorkspace,
  originalError: unknown
): Promise<never> {
  try {
    await provider.destroyWorkspace(workspace);
  } catch (cleanupError) {
    const detail = providerErrorMessage(cleanupError);
    throw new ManagedSandboxError(
      "cleanup_failed",
      `State persistence failed and provider '${provider.kind}' also refused cleanup: ${detail}`,
      { cause: originalError, detail }
    );
  }
  throw originalError;
}

export function providerErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A managed exec or service request's `secretKeys`, `env` and `envPassthrough`, as {@link managedRequestFields} reads them. */
export interface ManagedRequestFields {
  /** The caller's secret names (an array's own elements, a hole skipped), or `undefined` when it set none or `null`. */
  readonly secretKeys: readonly string[] | undefined;
  /** `env` and `envPassthrough` as {@link restrictingEnvironmentRequest} reads them, in an object with no prototype. */
  readonly environment: OwnEnvironmentRequest;
}

/**
 * The fields of a managed exec or service request that decide what the broker and the provider get, read before anything
 * else uses the request. `env` and `envPassthrough` are read by the rule the providers' service starts use
 * ({@link restrictingEnvironmentRequest}): a field, a map entry or a list element that only `Object.prototype` holds is
 * absent, and a request that is a Proxy answering either field only through its traps is refused with `code`, naming the
 * field and never its value. `secretKeys` is read as `ownField` reads it, so a list only `Object.prototype` holds is none:
 * it never reaches the broker and never refuses the call. The provider input and a service's durable intent are built
 * from this result. Before, `input.secretKeys` was a plain read, the `{ ...base.env }` merge copied an `env` only
 * `Object.prototype` held into the provider input, and the `{ ...input }` copy dropped an `env` a class or base object held.
 */
export function managedRequestFields(
  input: ManagedSandboxExecInput | ManagedStartServiceInput,
  holder: string,
  code: "invalid_options" | "service_invalid"
): ManagedRequestFields {
  const environment = restrictingEnvironmentRequest(input, holder, (message) => new ManagedSandboxError(code, message));
  const secretKeys = ownField(input, "secretKeys");
  return { secretKeys: secretKeys === undefined || secretKeys === null ? undefined : ownListItems(secretKeys), environment };
}

// PPOLL-SANDBOX-c: imports are hoisted; these sit here so the change leaves every earlier line where it was.
import { ownField } from "../../own-fields.js";
import { ownListItems, restrictingEnvironmentRequest, type OwnEnvironmentRequest } from "../../sandbox-request.js";
