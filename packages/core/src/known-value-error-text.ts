import { AsyncLocalStorage } from "node:async_hooks";
import {
  maskKnownCredentialValues, knownSecretValueAdmissionsNow, isProviderMaskRefusal,
  maskKnownSecretSpellings, secretValueSpellings, type KnownSecretValueAdmission
} from "./provider-secret-mask.js";
import { REDACTED_PLACEHOLDER } from "./secret-redaction.js";
import type { ToolResult } from "./types.js";

/** Values are already admitted, with their original floor's provenance; never register them again. */
export interface KnownValueErrorSnapshot {
  readonly admitted: readonly KnownSecretValueAdmission[];
  readonly complete: boolean;
}
interface KnownValueErrorScope {
  snapshot: KnownValueErrorSnapshot;
  readonly parent: KnownValueErrorScope | undefined;
}
const knownValueErrorScope = new AsyncLocalStorage<KnownValueErrorScope>();

function captureKnownValueErrorSnapshot(): KnownValueErrorSnapshot {
  try { return knownSecretValueAdmissionsNow(); }
  catch { return { admitted: [], complete: false }; }
}

/** Union entry/return snapshots and current admissions, without applying an admission floor twice. */
function knownValueErrorSnapshotNow(): KnownValueErrorSnapshot {
  const current = captureKnownValueErrorSnapshot();
  const admitted = [...current.admitted];
  let complete = current.complete;
  for (let scope = knownValueErrorScope.getStore(); scope !== undefined; scope = scope.parent) {
    admitted.push(...scope.snapshot.admitted);
    complete = complete && scope.snapshot.complete;
  }
  return { admitted, complete };
}

/**
 * The observer calls captureReturn synchronously in a finally around work(), before projection,
 * rejection handling or handing a Promise to its caller. Incompleteness is sticky for this call.
 * AsyncLocalStorage supplies the same retained snapshot to its later masking callbacks only;
 * no global registered source, credential-dependent marker, or cross-call cleanup is involved.
 */
export function withKnownValueErrorSnapshot<T>(work: (captureReturn: () => void) => T): T {
  const scope: KnownValueErrorScope = {
    snapshot: captureKnownValueErrorSnapshot(), parent: knownValueErrorScope.getStore()
  };
  const captureReturn = (): void => {
    const current = captureKnownValueErrorSnapshot();
    scope.snapshot = {
      admitted: [...scope.snapshot.admitted, ...current.admitted],
      complete: scope.snapshot.complete && current.complete
    };
  };
  return knownValueErrorScope.run(scope, () => work(captureReturn));
}

function maskErrorTextWithSnapshot(text: string): string {
  if (knownValueErrorScope.getStore() === undefined) return maskKnownCredentialValues(text);
  const snapshot = knownValueErrorSnapshotNow();
  const values = [...new Set(snapshot.admitted.map(({ value }) => value))];
  const spellings = secretValueSpellings(values);
  // Use the existing checked matcher even for the fixed marker: collisions still refuse closed.
  return maskKnownSecretSpellings(snapshot.complete ? text : REDACTED_PLACEHOLDER, spellings);
}

/** Render once, then mask known values before any failure adapter can retain the text. */
export function maskedErrorText(error: unknown): string {
  let text = "Tool failed with an error that could not be rendered.";
  try {
    let rendered: unknown;
    if (error instanceof Error) {
      rendered = error.message;
    } else if (
      error === null ||
      error === undefined ||
      typeof error === "string" ||
      typeof error === "number" ||
      typeof error === "boolean" ||
      typeof error === "bigint" ||
      typeof error === "symbol"
    ) {
      rendered = String(error);
    } else if (error instanceof Object) {
      // Only coerce host-realm objects; never invoke toString()/valueOf() on cross-realm vm objects.
      rendered = String(error);
    }
    if (typeof rendered === "string") text = rendered;
  } catch {
    // Neither a hostile message getter nor a throwing toString may replace the fixed fallback.
  }
  try {
    return maskErrorTextWithSnapshot(text);
  } catch {
    // A masker refusal must never recover by exposing the original text or the masking error.
    return "Tool failed; error details withheld.";
  }
}

/** Normalize only error text; retain all other result fields and never mutate the supplied result. */
export function maskedToolResult(result: ToolResult): ToolResult {
  const error = result.error;
  return error === undefined ? result : { ...result, error: maskedErrorText(error) };
}

/**
 * Model, step and stop-reason error text as Core puts it into a run event, a step record, a checkpoint or a stored
 * run: masked by `maskKnownCredentialValues`, as a tool error is, so an incomplete value source withholds the whole
 * text. A masker refusal (a marker collision) gives the refusal's own constant, value-free message in place of the
 * error text, the text the tool path stores for it. The thrown error a caller catches keeps its own message.
 */
export function maskedEventErrorText(text: string): string {
  try {
    return maskKnownCredentialValues(text);
  } catch (refusal) {
    return isProviderMaskRefusal(refusal) ? (refusal as Error).message : "Error details withheld.";
  }
}
