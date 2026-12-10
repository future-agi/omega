import {
  isOmegaRuntimeAdapterInvocationRecord,
  isOmegaRuntimeAdapterLifecycleRecord,
  isOmegaRuntimeAdapterManifestRecord,
  isOmegaRuntimeAdapterReadinessRecord,
  type OmegaRuntimeAdapterInvocationRecord,
  type OmegaRuntimeAdapterLifecycleRecord,
  type OmegaRuntimeAdapterManifestRecord,
  type OmegaRuntimeAdapterReadinessRecord,
  type OmegaRuntimeAdapterRegistry
} from "./runtime-adapters.js";
import { parseOmegaProofReceipt } from "./proof-receipts.js";
import type { OmegaProofReceiptRecord, OmegaProofReceiptStore } from "./proof-receipt-store.js";
import type { JsonObject } from "./types.js";

export type OmegaRuntimeAdapterAdmissionSourceKind =
  | "workflow-runtime-provider-kit"
  | "workflow-runtime-conformance-report"
  | "runtime-adapter-registry-payload";

export interface OmegaRuntimeAdapterAdmissionRegistryPayload {
  readonly manifests: readonly OmegaRuntimeAdapterManifestRecord[];
  readonly readiness: readonly OmegaRuntimeAdapterReadinessRecord[];
  readonly lifecycle: readonly OmegaRuntimeAdapterLifecycleRecord[];
  readonly invocations: readonly OmegaRuntimeAdapterInvocationRecord[];
}

export interface OmegaRuntimeAdapterAdmissionInput {
  readonly sourceKind: OmegaRuntimeAdapterAdmissionSourceKind;
  readonly adapterId?: string;
  readonly providerId?: string;
  readonly status?: string;
  readonly ready?: boolean;
  readonly checkedAt?: string;
  readonly registryPayload: OmegaRuntimeAdapterAdmissionRegistryPayload;
  readonly releaseEvidence?: JsonObject;
  readonly proofReceipt?: unknown;
  readonly summary?: JsonObject;
}

/**
 * Outputs a caller intends to produce from an admission. Every one of them is
 * checked BEFORE the first registry write, so a failed admission leaves no
 * partially populated destination behind: an admission is one commit or none.
 */
export interface OmegaRuntimeAdapterAdmissionRequirements {
  /** The input must carry releaseEvidence (the caller asked to write it out). */
  readonly releaseEvidence?: boolean;
  /** The input must carry a parseable proofReceipt. */
  readonly proofReceipt?: boolean;
}

export class OmegaRuntimeAdapterAdmissionRequirementError extends Error {
  readonly missing: readonly string[];

  constructor(missing: readonly string[]) {
    super(missing.length === 1
      ? `Runtime adapter admission input does not contain ${missing[0]}.`
      : `Runtime adapter admission input does not contain ${missing.join(", ")}.`);
    this.name = "OmegaRuntimeAdapterAdmissionRequirementError";
    this.missing = missing;
  }
}

/** Names every requested output the admission input cannot satisfy. Pure. */
export function checkOmegaRuntimeAdapterAdmissionRequirements(
  admission: OmegaRuntimeAdapterAdmissionInput,
  requirements: OmegaRuntimeAdapterAdmissionRequirements = {}
): string[] {
  const missing: string[] = [];
  if (requirements.releaseEvidence === true && admission.releaseEvidence === undefined) {
    missing.push("releaseEvidence");
  }
  if (requirements.proofReceipt === true && admission.proofReceipt === undefined) {
    missing.push("proofReceipt");
  }
  return missing;
}

export function assertOmegaRuntimeAdapterAdmissionRequirements(
  admission: OmegaRuntimeAdapterAdmissionInput,
  requirements: OmegaRuntimeAdapterAdmissionRequirements = {}
): void {
  const missing = checkOmegaRuntimeAdapterAdmissionRequirements(admission, requirements);
  if (missing.length > 0) {
    throw new OmegaRuntimeAdapterAdmissionRequirementError(missing);
  }
}

export interface OmegaRuntimeAdapterAdmissionSaveOptions {
  readonly source?: string;
  /** Validated before any write; nothing is persisted when a requirement is unmet. */
  readonly require?: OmegaRuntimeAdapterAdmissionRequirements;
  readonly tags?: readonly string[];
  readonly manifestSource?: string;
  readonly readinessSource?: string;
  readonly lifecycleSource?: string;
  readonly invocationSource?: string;
  readonly proofStore?: OmegaProofReceiptStore;
  readonly proofRecordId?: string;
  readonly proofSource?: string;
  readonly proofTags?: readonly string[];
  readonly proofMetadata?: JsonObject;
}

export interface OmegaRuntimeAdapterAdmissionSaveResult {
  readonly action: "runtime-adapter.admit";
  readonly admission: OmegaRuntimeAdapterAdmissionInput;
  readonly adapterId?: string;
  readonly providerId?: string;
  readonly sourceKind: OmegaRuntimeAdapterAdmissionSourceKind;
  readonly status?: string;
  readonly ready?: boolean;
  readonly checkedAt?: string;
  readonly manifests: readonly OmegaRuntimeAdapterManifestRecord[];
  readonly readiness: readonly OmegaRuntimeAdapterReadinessRecord[];
  readonly lifecycle: readonly OmegaRuntimeAdapterLifecycleRecord[];
  readonly invocations: readonly OmegaRuntimeAdapterInvocationRecord[];
  readonly counts: {
    readonly manifests: number;
    readonly readiness: number;
    readonly lifecycle: number;
    readonly invocations: number;
  };
  readonly proofRecord?: OmegaProofReceiptRecord;
  readonly releaseEvidence?: JsonObject;
  readonly summary?: JsonObject;
}

export function parseOmegaRuntimeAdapterAdmission(value: unknown): OmegaRuntimeAdapterAdmissionInput {
  if (!isJsonObject(value)) {
    throw new Error("Runtime adapter admission input must be a JSON object.");
  }
  if (value.protocol === "omega-workflow-runtime-provider-conformance-kit/v0") {
    const report = isJsonObject(value.report) ? value.report : undefined;
    if (report === undefined) {
      throw new Error("Workflow runtime provider kit result is missing report.");
    }
    return cleanObject({
      sourceKind: "workflow-runtime-provider-kit",
      adapterId: optionalString(value.adapterId),
      providerId: optionalString(value.providerId),
      status: optionalString(value.status),
      ready: typeof value.ready === "boolean" ? value.ready : undefined,
      checkedAt: optionalString(value.checkedAt),
      registryPayload: runtimeAdapterRegistryPayloadFromJson(report.registryPayload),
      releaseEvidence: isJsonObject(value.releaseEvidence) ? value.releaseEvidence : undefined,
      proofReceipt: value.proofReceipt,
      summary: isJsonObject(value.summary) ? value.summary : undefined
    }) as unknown as OmegaRuntimeAdapterAdmissionInput;
  }
  if (isJsonObject(value.report) && value.report.registryPayload !== undefined) {
    return cleanObject({
      sourceKind: "workflow-runtime-provider-kit",
      adapterId: optionalString(value.adapterId),
      providerId: optionalString(value.providerId),
      status: optionalString(value.status),
      ready: typeof value.ready === "boolean" ? value.ready : undefined,
      checkedAt: optionalString(value.checkedAt),
      registryPayload: runtimeAdapterRegistryPayloadFromJson(value.report.registryPayload),
      releaseEvidence: isJsonObject(value.releaseEvidence) ? value.releaseEvidence : undefined,
      proofReceipt: value.proofReceipt,
      summary: isJsonObject(value.summary) ? value.summary : undefined
    }) as unknown as OmegaRuntimeAdapterAdmissionInput;
  }
  if (value.registryPayload !== undefined) {
    return cleanObject({
      sourceKind: "workflow-runtime-conformance-report",
      adapterId: optionalString(value.adapterId),
      status: optionalString(value.status),
      checkedAt: optionalString(value.checkedAt),
      registryPayload: runtimeAdapterRegistryPayloadFromJson(value.registryPayload),
      summary: isJsonObject(value.summary) ? value.summary : undefined
    }) as unknown as OmegaRuntimeAdapterAdmissionInput;
  }
  return {
    sourceKind: "runtime-adapter-registry-payload",
    registryPayload: runtimeAdapterRegistryPayloadFromJson(value)
  };
}

export async function admitOmegaRuntimeAdapterAdmission(
  registry: OmegaRuntimeAdapterRegistry,
  input: OmegaRuntimeAdapterAdmissionInput | unknown,
  options: OmegaRuntimeAdapterAdmissionSaveOptions = {}
): Promise<OmegaRuntimeAdapterAdmissionSaveResult> {
  const admission = isOmegaRuntimeAdapterAdmissionInput(input)
    ? input
    : parseOmegaRuntimeAdapterAdmission(input);
  // Validate-before-write: every requested output is checked, and the proof
  // receipt is parsed, before a single record reaches the registry. Anything
  // that can fail must fail while the destination is still untouched.
  assertOmegaRuntimeAdapterAdmissionRequirements(admission, options.require ?? {});
  const proofReceipt = options.proofStore !== undefined && admission.proofReceipt !== undefined
    ? parseOmegaProofReceipt(admission.proofReceipt)
    : undefined;
  const source = options.source ?? "runtime-adapter-admit";
  const extraTags = options.tags ?? [];
  const baseTags = uniqueStrings([
    admission.sourceKind,
    "runtime-adapter-admission",
    ...(admission.adapterId !== undefined ? [admission.adapterId] : []),
    ...(admission.providerId !== undefined ? [admission.providerId] : []),
    ...extraTags
  ]);

  const manifestRecords: OmegaRuntimeAdapterManifestRecord[] = [];
  for (const record of admission.registryPayload.manifests) {
    manifestRecords.push(await registry.saveManifest({
      ...record,
      source: options.manifestSource ?? sourceForRuntimeAdapterAdmission(source, record.source),
      tags: uniqueStrings([...record.tags, ...baseTags, "manifest"])
    }));
  }

  const readinessRecords: OmegaRuntimeAdapterReadinessRecord[] = [];
  for (const record of admission.registryPayload.readiness) {
    readinessRecords.push(await registry.saveReadiness({
      ...record,
      source: options.readinessSource ?? sourceForRuntimeAdapterAdmission(source, record.source),
      tags: uniqueStrings([...record.tags, ...baseTags, "readiness"])
    }));
  }

  const lifecycleRecords: OmegaRuntimeAdapterLifecycleRecord[] = [];
  for (const record of admission.registryPayload.lifecycle) {
    lifecycleRecords.push(await registry.saveLifecycle({
      ...record,
      source: options.lifecycleSource ?? sourceForRuntimeAdapterAdmission(source, record.source),
      tags: uniqueStrings([...record.tags, ...baseTags, "lifecycle", record.status])
    }));
  }

  const invocationRecords: OmegaRuntimeAdapterInvocationRecord[] = [];
  for (const record of admission.registryPayload.invocations) {
    invocationRecords.push(await registry.saveInvocation({
      ...record,
      source: options.invocationSource ?? sourceForRuntimeAdapterAdmission(source, record.source),
      tags: uniqueStrings([...record.tags, ...baseTags, "invocation", record.operation, record.status])
    }));
  }

  const proofRecord = options.proofStore !== undefined && proofReceipt !== undefined
    ? await options.proofStore.save({
        ...(options.proofRecordId !== undefined ? { id: options.proofRecordId } : {}),
        receipt: proofReceipt,
        source: options.proofSource ?? source,
        tags: uniqueStrings([
          "runtime-adapter",
          "runtime-adapter-admission",
          "workflow-runtime-provider-conformance",
          ...(admission.adapterId !== undefined ? [admission.adapterId] : []),
          ...(admission.providerId !== undefined ? [admission.providerId] : []),
          ...extraTags,
          ...(options.proofTags ?? [])
        ]),
        metadata: cleanObject({
          source: "omega-runtime-adapter-admission",
          sourceKind: admission.sourceKind,
          adapterId: admission.adapterId,
          providerId: admission.providerId,
          releaseEvidenceId: jsonString(admission.releaseEvidence, "id"),
          ...(options.proofMetadata ?? {})
        })
      })
    : undefined;

  return cleanObject({
    action: "runtime-adapter.admit",
    admission,
    sourceKind: admission.sourceKind,
    adapterId: admission.adapterId ?? manifestRecords[0]?.adapterId,
    providerId: admission.providerId,
    status: admission.status,
    ready: admission.ready,
    checkedAt: admission.checkedAt,
    manifests: manifestRecords,
    readiness: readinessRecords,
    lifecycle: lifecycleRecords,
    invocations: invocationRecords,
    counts: {
      manifests: manifestRecords.length,
      readiness: readinessRecords.length,
      lifecycle: lifecycleRecords.length,
      invocations: invocationRecords.length
    },
    proofRecord,
    releaseEvidence: admission.releaseEvidence,
    summary: admission.summary
  }) as unknown as OmegaRuntimeAdapterAdmissionSaveResult;
}

function runtimeAdapterRegistryPayloadFromJson(value: unknown): OmegaRuntimeAdapterAdmissionRegistryPayload {
  if (!isJsonObject(value)) {
    throw new Error("Runtime adapter registry payload must be a JSON object.");
  }
  const manifestValues: unknown[] | undefined = Array.isArray(value.manifests) ? value.manifests : undefined;
  const readinessValues: unknown[] | undefined = Array.isArray(value.readiness) ? value.readiness : undefined;
  const lifecycleValues: unknown[] = Array.isArray(value.lifecycle) ? value.lifecycle : [];
  const invocationValues: unknown[] = Array.isArray(value.invocations) ? value.invocations : [];
  if (manifestValues === undefined || manifestValues.length === 0) {
    throw new Error("Runtime adapter registry payload requires at least one manifest record.");
  }
  if (readinessValues === undefined) {
    throw new Error("Runtime adapter registry payload requires a readiness record array.");
  }
  const manifests = manifestValues.filter(isOmegaRuntimeAdapterManifestRecord);
  const readiness = readinessValues.filter(isOmegaRuntimeAdapterReadinessRecord);
  const lifecycle = lifecycleValues.filter(isOmegaRuntimeAdapterLifecycleRecord);
  const invocations = invocationValues.filter(isOmegaRuntimeAdapterInvocationRecord);
  if (manifests.length !== manifestValues.length) {
    throw new Error(`Runtime adapter registry payload has ${manifestValues.length - manifests.length} invalid manifest record(s).`);
  }
  if (readiness.length !== readinessValues.length) {
    throw new Error(`Runtime adapter registry payload has ${readinessValues.length - readiness.length} invalid readiness record(s).`);
  }
  if (lifecycle.length !== lifecycleValues.length) {
    throw new Error(`Runtime adapter registry payload has ${lifecycleValues.length - lifecycle.length} invalid lifecycle record(s).`);
  }
  if (invocations.length !== invocationValues.length) {
    throw new Error(`Runtime adapter registry payload has ${invocationValues.length - invocations.length} invalid invocation record(s).`);
  }
  return { manifests, readiness, lifecycle, invocations };
}

function isOmegaRuntimeAdapterAdmissionInput(value: unknown): value is OmegaRuntimeAdapterAdmissionInput {
  return isJsonObject(value)
    && typeof value.sourceKind === "string"
    && isJsonObject(value.registryPayload)
    && Array.isArray(value.registryPayload.manifests)
    && Array.isArray(value.registryPayload.readiness)
    && Array.isArray(value.registryPayload.lifecycle)
    && Array.isArray(value.registryPayload.invocations);
}

function sourceForRuntimeAdapterAdmission(source: string, current: string | undefined): string {
  return current !== undefined && current.length > 0 ? current : source;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function jsonString(value: JsonObject | undefined, key: string): string | undefined {
  const item = value?.[key];
  return typeof item === "string" ? item : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}
