import { subagentModelRefusalOf } from "./subagent-model-scope.js";

/**
 * The class of check that said no: a guard or policy check (`policy`), the deployment's key or setup (`setup`), a trust
 * decision (`trust`), a budget, rate or size limit (`limit`), an identity or credential check (`auth`), or the request's own
 * input (`input`). A failed workflow step records it as `metadata.refusal.kind`, and only for an error core created.
 */
export type RefusalKind = "policy" | "setup" | "trust" | "limit" | "auth" | "input";

/** The refusal kinds a workflow step records (the same set as {@link RefusalKind}). */
export type WorkflowRefusalKind = RefusalKind;

/**
 * Omega declining a request on purpose: the class of check, a stable code, the cause and the step that gets past it.
 * See `docs/public-docs/reference/refusals.md`.
 */
export interface RefusalEnvelope {
  /** The class of check that said no. */
  readonly kind: RefusalKind;
  /** Stable, documented, SCREAMING_SNAKE with an area prefix: `WORKFLOW_GUARDRAIL_BLOCKED`. */
  readonly code: string;
  /** One sentence: what was refused and why. Scrubbed of secret values and home paths. */
  readonly cause: string;
  /** One sentence: the action that gets past it (a command, a flag, a setting). Scrubbed like `cause`. */
  readonly next: string;
  /** Repo-relative docs path with an anchor, when one exists. */
  readonly docs?: string;
  /** True when the same request can succeed later without a change (a rate limit, a held lease). */
  readonly retryable?: boolean;
}

/**
 * A failed workflow step's (and a refused or failed run's) record of the refusal core raised: `metadata.refusal`. `kind` is
 * present on every record; the envelope fields are present when the refusing site supplied them.
 */
export type WorkflowRefusal = {
  readonly kind: WorkflowRefusalKind;
} & Partial<Omit<RefusalEnvelope, "kind">>;

const REFUSAL_KINDS: readonly string[] = ["policy", "setup", "trust", "limit", "auth", "input"];

/** True for one of the {@link RefusalKind} values. */
export function isRefusalKind(value: unknown): value is RefusalKind {
  return typeof value === "string" && REFUSAL_KINDS.includes(value);
}

// Module-private identity: only the core code that creates a refusal error registers it here. A class, `name`, `code` or
// message can be copied by a tool or connector; membership in this map cannot, so it is the provenance the step catch reads.
const coreRefusals = new WeakMap<object, WorkflowRefusal>();

/**
 * @internal Marks an error core itself created for a refusal, and returns it. Not called for an error a tool or provider
 * gave. `refusal` is a kind, or a record with the envelope fields.
 */
export function markCoreRefusal<T>(error: T, refusal: WorkflowRefusalKind | WorkflowRefusal): T {
  const record = readRefusalRecord(typeof refusal === "string" ? { kind: refusal } : refusal);
  if (typeof error === "object" && error !== null && record !== undefined) coreRefusals.set(error, Object.freeze(record));
  return error;
}

/** @internal The refusal kind core recorded for this error object, or undefined for any other value. */
export function coreRefusalKind(error: unknown): WorkflowRefusalKind | undefined {
  return coreRefusalRecord(error)?.kind;
}

/** @internal The refusal record core registered for this error object (kind plus any envelope fields), or undefined. */
export function coreRefusalRecord(error: unknown): WorkflowRefusal | undefined {
  return typeof error === "object" && error !== null ? coreRefusals.get(error) : undefined;
}

/** @internal Drops the mark from an error that left core's control: a tool's own error a step raises is not core's refusal. */
export function forgetCoreRefusal<T>(error: T): T {
  if (typeof error === "object" && error !== null) coreRefusals.delete(error);
  return error;
}

/** @internal The `metadata.refusal` value for a branded error (its kind and envelope fields), or undefined. */
export function coreRefusalMetadata(error: unknown): { readonly refusal: WorkflowRefusal } | undefined {
  const refusal = coreRefusalRecord(error);
  return refusal === undefined ? undefined : { refusal: { ...refusal } };
}

/**
 * @internal The refusal kind core recorded on a step's `metadata.refusal` (own fields only). Read only from step records core
 * built (a run's own steps, a child run's steps, a checkpoint's steps), never from a tool's output.
 */
export function recordedRefusalKind(metadata: unknown): WorkflowRefusalKind | undefined {
  return recordedRefusal(metadata)?.kind;
}

/**
 * @internal The refusal record core wrote on a step's or run's `metadata.refusal` (own data fields only, each field in its
 * exact type; a field of the wrong type is dropped, an unknown kind drops the record). Read only from records core built.
 */
export function recordedRefusal(metadata: unknown): WorkflowRefusal | undefined {
  return readRefusalRecord(ownDataField(metadata, "refusal"));
}

/** @internal A refusal record read from a value in its exact shape (own data fields), or undefined. */
export function readRefusalRecord(value: unknown): WorkflowRefusal | undefined {
  const kind = ownDataField(value, "kind");
  if (!isRefusalKind(kind)) return undefined;
  const code = ownDataField(value, "code"), cause = ownDataField(value, "cause"), next = ownDataField(value, "next");
  const docs = ownDataField(value, "docs"), retryable = ownDataField(value, "retryable");
  return {
    kind,
    ...(typeof code === "string" ? { code } : {}),
    ...(typeof cause === "string" ? { cause } : {}),
    ...(typeof next === "string" ? { next } : {}),
    ...(typeof docs === "string" ? { docs } : {}),
    ...(typeof retryable === "boolean" ? { retryable } : {})
  };
}

/** An own data property's value; undefined for a non-object, an inherited field or an accessor (no getter runs). */
function ownDataField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

/** @internal Core's failed agent step also records where to register a missing child provider. */
export function coreStepRefusalMetadata(error: unknown, agentStep: boolean) {
  const refusal = coreRefusalMetadata(error);
  const child = agentStep ? subagentModelRefusalOf(error) : undefined;
  return refusal !== undefined && child !== undefined ? { ...refusal, subagentModelFailure: { ...child } } : refusal;
}
