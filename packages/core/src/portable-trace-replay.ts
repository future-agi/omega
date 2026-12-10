/**
 * Portable trace replay: run the same agent interaction over several transports (for example HTTP,
 * WebSocket and a realtime room) and prove that each produced the same interaction trace.
 *
 * Each case pairs a transport binding with an `execute` function that returns the trace it produced.
 * `runOmegaPortableTraceReplay` runs every case, compares the traces by their semantic fingerprints
 * under one wire contract, and returns a run with an equality proof receipt. Cases can replay recorded
 * realtime events or runtime adapter invocations, or drive a live source.
 */

import type { AgentEndpoint, AgentReference, InteractionTrace } from "./agent-communication.js";
import { createInteractionTraceFromRealtimeEvents } from "./agent-interaction-adapters.js";
import type { OmegaEvidenceProofReceipt } from "./proof-receipts.js";
import type { RealtimeEvent } from "./realtime.js";
import {
  createInteractionTraceFromRuntimeAdapterInvocation,
  dispatchOmegaRuntimeAdapterBridge,
  type OmegaRuntimeAdapterBridgeDispatchInput,
  type OmegaRuntimeAdapterBridgeDispatchOptions,
  type OmegaRuntimeAdapterBridgeDispatchResult,
  type OmegaRuntimeAdapterInvocation,
  type OmegaRuntimeAdapterInvocationRecord,
  type OmegaRuntimeAdapterInvocationRecordCreateInput,
  type OmegaRuntimeAdapterInvocationRecordFilter,
  type OmegaRuntimeAdapterInvocationStatus,
  type OmegaRuntimeAdapterManifest,
  type OmegaRuntimeAdapterRegistry
} from "./runtime-adapters.js";
import {
  createOmegaPortableConformanceMatrix,
  createOmegaPortableTraceEqualityProofReceipt,
  omegaPortableFingerprint,
  omegaPortableProofReceiptFingerprint,
  omegaPortableSemanticTraceFingerprint,
  type OmegaEncodingCodecDescriptor,
  type OmegaPortableConformanceMatrix,
  type OmegaTransportBinding,
  type OmegaWireContract
} from "./transport-common.js";
import type { JsonObject, JsonValue } from "./types.js";

/** Protocol id stamped on every replay run. */
export const OMEGA_PORTABLE_TRACE_REPLAY_PROTOCOL = "omega-portable-trace-replay/v0" as const;

/**
 * A run's verdict: `failed` when a case failed or the traces differ, `warning` when the equality
 * receipt warned or was skipped, `passed` otherwise.
 */
export type OmegaPortableTraceReplayStatus = "passed" | "warning" | "failed";
/** A case's verdict: `passed` when its `execute` returned a trace, `failed` when it threw. */
export type OmegaPortableTraceReplayCaseStatus = "passed" | "failed";

/** What a case's `execute` receives. */
export interface OmegaPortableTraceReplayExecutorContext {
  /** The case being run. */
  readonly caseId: string;
  /** The wire contract every case must honor. */
  readonly wireContract: OmegaWireContract;
  /** This case's transport binding. */
  readonly transportBinding: OmegaTransportBinding;
  /** The conformance matrix for the whole run. */
  readonly matrix: OmegaPortableConformanceMatrix;
  /** The release being checked, when given. */
  readonly releaseId?: string;
  /** The case's metadata. */
  readonly metadata?: JsonObject;
}

/** What a case's `execute` returns. */
export interface OmegaPortableTraceReplayCaseExecution {
  /** The interaction trace the transport produced. Compared across cases by semantic fingerprint. */
  readonly trace: InteractionTrace;
  /**
   * The case's own proof receipt, compared across cases when the run requires proof receipt equality.
   */
  readonly proofReceipt?: OmegaEvidenceProofReceipt;
  /** Evidence references, added to the case's own. */
  readonly evidenceRefs?: readonly string[];
  /** Metadata, merged over the case's own. */
  readonly metadata?: JsonObject;
}

/** One replay case: a transport binding and how to produce its trace. */
export interface OmegaPortableTraceReplayCaseSpec {
  /** Case id. */
  readonly id: string;
  /** The transport this case runs over. */
  readonly transportBinding: OmegaTransportBinding;
  /** Evidence references for the case. */
  readonly evidenceRefs?: readonly string[];
  /** Free-form JSON passed to `execute`. */
  readonly metadata?: JsonObject;
  /** Runs the case and returns its trace. A throw marks the case `failed` and the run continues. */
  execute(context: OmegaPortableTraceReplayExecutorContext): Promise<OmegaPortableTraceReplayCaseExecution>;
}

/** The outcome of one replay case. */
export interface OmegaPortableTraceReplayCaseResult {
  /** Case id. */
  readonly id: string;
  /** The case's verdict. */
  readonly status: OmegaPortableTraceReplayCaseStatus;
  /** The transport binding's id. */
  readonly transportBindingId: string;
  /** The transport's family. */
  readonly transportFamily: string;
  /** The transport's protocol. */
  readonly transportProtocol: string;
  /** The produced trace's id. */
  readonly traceId?: string;
  /** The case receipt's subject id. */
  readonly proofReceiptId?: string;
  /** The case receipt's status. */
  readonly proofReceiptStatus?: string;
  /**
   * Fingerprint of the trace's meaning, ignoring transport details. Equal fingerprints mean equal
   * traces.
   */
  readonly semanticTraceFingerprint?: string;
  /** Fingerprint of the case's proof receipt. */
  readonly proofReceiptFingerprint?: string;
  /** Evidence references. */
  readonly evidenceRefs: readonly string[];
  /** The error message, for a failed case. */
  readonly error?: string;
  /** Merged metadata. */
  readonly metadata?: JsonObject;
}

/** The result of `runOmegaPortableTraceReplay`. */
export interface OmegaPortableTraceReplayRun {
  /** Always `OMEGA_PORTABLE_TRACE_REPLAY_PROTOCOL`. */
  readonly protocol: typeof OMEGA_PORTABLE_TRACE_REPLAY_PROTOCOL;
  /** Run id. Derived from the wire contract, matrix and case results unless given. */
  readonly id: string;
  /** The run's verdict. */
  readonly status: OmegaPortableTraceReplayStatus;
  /** The run's timestamp. */
  readonly generatedAt: string;
  /** The wire contract's id. */
  readonly wireContractId: string;
  /** The conformance matrix's id. */
  readonly matrixId: string;
  /** The release checked, when given. */
  readonly releaseId?: string;
  /** Number of cases. */
  readonly requiredCases: number;
  /** Cases whose `execute` returned a trace. */
  readonly passedCases: number;
  /** Cases whose `execute` threw. */
  readonly failedCases: number;
  /** One result per case. */
  readonly cases: readonly OmegaPortableTraceReplayCaseResult[];
  /** The conformance matrix. */
  readonly matrix: OmegaPortableConformanceMatrix;
  /** Proof receipt of the trace equality check across cases. */
  readonly equalityReceipt: OmegaEvidenceProofReceipt;
  /** Fingerprint of the run. */
  readonly fingerprint: string;
  /** Evidence references from the matrix, the cases and the equality receipt. */
  readonly evidenceRefs: readonly string[];
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/** Input to `runOmegaPortableTraceReplay`. */
export interface RunOmegaPortableTraceReplayInput {
  /** The wire contract every case must honor. Required. */
  readonly wireContract: OmegaWireContract;
  /** The cases to run, one per transport. */
  readonly cases: readonly OmegaPortableTraceReplayCaseSpec[];
  /** Encoding codecs, used when the matrix is built from the cases. */
  readonly codecs?: readonly OmegaEncodingCodecDescriptor[];
  /**
   * A prebuilt conformance matrix. Built from the wire contract, the cases' bindings and `codecs` when
   * absent.
   */
  readonly matrix?: OmegaPortableConformanceMatrix;
  /** The release being checked. */
  readonly releaseId?: string;
  /**
   * Timestamp for the run and its receipts. Defaults to the Unix epoch (`1970-01-01T00:00:00.000Z`), so
   * repeated runs of the same cases are identical.
   */
  readonly generatedAt?: string;
  /** Run id. Derived from the inputs and results when absent. */
  readonly id?: string;
  /**
   * Require the cases to cover at least two transport families; with only one, the equality check
   * fails.
   *
   * @default true
   */
  readonly requireCrossFamily?: boolean;
  /**
   * Also require the cases' own proof receipts to be equal. When false, that comparison is skipped.
   *
   * @default false
   */
  readonly requireProofReceiptEquality?: boolean;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

export interface RunOmegaPortableTraceReplayFromArtifactSpecOptions {
  readonly id?: string;
  readonly releaseId?: string;
  readonly generatedAt?: string;
  readonly requireCrossFamily?: boolean;
  readonly requireProofReceiptEquality?: boolean;
  readonly metadata?: JsonObject;
  readonly liveSources?: OmegaPortableTraceReplayLiveSources;
  readonly liveDrivers?: OmegaPortableTraceReplayLiveDrivers;
  readonly runtimeAdapterDispatchOptions?: OmegaRuntimeAdapterBridgeDispatchOptions;
}

export interface OmegaPortableTraceReplayRealtimeEventSource {
  list(sessionId?: string): Promise<RealtimeEvent[]>;
}

export interface OmegaPortableTraceReplayRuntimeInvocationSource {
  getInvocation(id: string): Promise<OmegaRuntimeAdapterInvocationRecord | undefined>;
  listInvocations?(filter?: OmegaRuntimeAdapterInvocationRecordFilter): Promise<OmegaRuntimeAdapterInvocationRecord[]>;
  saveInvocation?(input: OmegaRuntimeAdapterInvocationRecordCreateInput | OmegaRuntimeAdapterInvocationRecord): Promise<OmegaRuntimeAdapterInvocationRecord>;
}

export interface OmegaPortableTraceReplayLiveSources {
  readonly realtimeEvents?: OmegaPortableTraceReplayRealtimeEventSource;
  readonly runtimeInvocations?: OmegaPortableTraceReplayRuntimeInvocationSource;
}

export interface OmegaPortableTraceReplayLiveDrivers {
  readonly runtimeAdapterDispatch?: OmegaPortableTraceReplayRuntimeAdapterDispatchDriver;
}

export interface OmegaPortableTraceReplayRealtimeDriverRunInput {
  readonly sessionId: string;
  readonly wireContract: OmegaWireContract;
  readonly transportBinding: OmegaTransportBinding;
  readonly input?: JsonObject;
  readonly metadata?: JsonObject;
}

export interface OmegaPortableTraceReplayRealtimeDriverRun {
  readonly events: readonly RealtimeEvent[];
  readonly proofReceipt?: OmegaEvidenceProofReceipt;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaPortableTraceReplayRealtimeDriver {
  readonly id: string;
  readonly evidenceRefs?: readonly string[];
  run(
    input: OmegaPortableTraceReplayRealtimeDriverRunInput,
    context: OmegaPortableTraceReplayExecutorContext
  ): Promise<OmegaPortableTraceReplayRealtimeDriverRun>;
}

export interface OmegaPortableTraceReplayRuntimeAdapterDispatchDriver {
  readonly id?: string;
  readonly evidenceRefs?: readonly string[];
  dispatch(
    manifest: OmegaRuntimeAdapterManifest,
    input: OmegaRuntimeAdapterBridgeDispatchInput,
    options: OmegaRuntimeAdapterBridgeDispatchOptions,
    context: OmegaPortableTraceReplayExecutorContext
  ): Promise<OmegaRuntimeAdapterBridgeDispatchResult>;
}

export interface CreateOmegaPortableTraceReplayCaseInput {
  readonly id: string;
  readonly transportBinding: OmegaTransportBinding;
  readonly trace: InteractionTrace;
  readonly proofReceipt?: OmegaEvidenceProofReceipt;
  readonly evidenceRefs?: readonly string[];
  readonly executionEvidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
  readonly executionMetadata?: JsonObject;
}

export interface CreateOmegaPortableTraceReplayCaseFromRealtimeEventsInput
  extends Omit<CreateOmegaPortableTraceReplayCaseInput, "trace"> {
  readonly events: readonly RealtimeEvent[];
  readonly sessionEndpoint: AgentReference | AgentEndpoint;
  readonly agentEndpoint: AgentReference | AgentEndpoint;
  readonly endpoints?: readonly AgentEndpoint[];
  readonly traceId?: string;
}

export interface CreateOmegaPortableTraceReplayCaseFromRuntimeAdapterInvocationInput
  extends Omit<CreateOmegaPortableTraceReplayCaseInput, "trace"> {
  readonly invocation: OmegaRuntimeAdapterInvocation;
  readonly local: AgentReference | AgentEndpoint;
  readonly remote: AgentReference | AgentEndpoint;
  readonly traceId?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
}

export interface CreateOmegaPortableTraceReplayCaseFromLiveRealtimeEventsInput
  extends Omit<CreateOmegaPortableTraceReplayCaseFromRealtimeEventsInput, "events"> {
  readonly eventSource: OmegaPortableTraceReplayRealtimeEventSource;
  readonly sessionId: string;
  readonly minEvents?: number;
}

export interface CreateOmegaPortableTraceReplayCaseFromLiveRuntimeAdapterInvocationInput
  extends Omit<CreateOmegaPortableTraceReplayCaseFromRuntimeAdapterInvocationInput, "invocation"> {
  readonly invocationSource: OmegaPortableTraceReplayRuntimeInvocationSource;
  readonly invocationId: string;
  readonly allowedStatuses?: readonly OmegaRuntimeAdapterInvocationStatus[];
}

export interface CreateOmegaPortableTraceReplayCaseFromRealtimeDriverInput
  extends Omit<CreateOmegaPortableTraceReplayCaseFromRealtimeEventsInput, "events"> {
  readonly driver: OmegaPortableTraceReplayRealtimeDriver;
  readonly sessionId: string;
  readonly driverInput?: JsonObject;
  readonly minEvents?: number;
}

export interface CreateOmegaPortableTraceReplayCaseFromRuntimeAdapterDispatchInput
  extends Omit<CreateOmegaPortableTraceReplayCaseFromRuntimeAdapterInvocationInput, "invocation"> {
  readonly manifest: OmegaRuntimeAdapterManifest;
  readonly dispatchInput: OmegaRuntimeAdapterBridgeDispatchInput;
  readonly dispatchOptions?: OmegaRuntimeAdapterBridgeDispatchOptions;
  readonly driver?: OmegaPortableTraceReplayRuntimeAdapterDispatchDriver;
  readonly invocationRegistry?: Pick<OmegaRuntimeAdapterRegistry, "saveInvocation">;
  readonly invocationRecordSource?: string;
  readonly invocationRecordTags?: readonly string[];
  readonly allowedStatuses?: readonly OmegaRuntimeAdapterInvocationStatus[];
}

/**
 * Builds a replay case from a transport binding and an `execute` function.
 *
 * @param input - The case id, binding, `execute` and optional evidence and metadata.
 * @returns The case.
 */
export function createOmegaPortableTraceReplayCase(
  input: CreateOmegaPortableTraceReplayCaseInput
): OmegaPortableTraceReplayCaseSpec {
  return {
    id: input.id,
    transportBinding: input.transportBinding,
    ...(input.evidenceRefs !== undefined ? { evidenceRefs: input.evidenceRefs } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    async execute() {
      return {
        trace: input.trace,
        ...(input.proofReceipt !== undefined ? { proofReceipt: input.proofReceipt } : {}),
        ...(input.executionEvidenceRefs !== undefined ? { evidenceRefs: input.executionEvidenceRefs } : {}),
        ...(input.executionMetadata !== undefined ? { metadata: input.executionMetadata } : {})
      };
    }
  };
}

/**
 * Builds a replay case that turns recorded realtime events into an interaction trace.
 *
 * @param input - The case id, binding and events.
 * @returns The case.
 */
export function createOmegaPortableTraceReplayCaseFromRealtimeEvents(
  input: CreateOmegaPortableTraceReplayCaseFromRealtimeEventsInput
): OmegaPortableTraceReplayCaseSpec {
  const executionMetadata = mergeMetadata(input.executionMetadata, {
    replaySource: "realtime_events",
    eventCount: input.events.length
  });
  const trace = createInteractionTraceFromRealtimeEvents(input.events, {
    sessionEndpoint: input.sessionEndpoint,
    agentEndpoint: input.agentEndpoint,
    ...(input.endpoints !== undefined ? { endpoints: input.endpoints } : {}),
    ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
    metadata: cleanObject({
      replaySource: "realtime_events",
      replayCaseId: input.id,
      eventCount: input.events.length,
      ...(input.metadata ?? {})
    })
  });
  return createOmegaPortableTraceReplayCase({
    id: input.id,
    transportBinding: input.transportBinding,
    trace,
    ...(input.proofReceipt !== undefined ? { proofReceipt: input.proofReceipt } : {}),
    ...(input.evidenceRefs !== undefined ? { evidenceRefs: input.evidenceRefs } : {}),
    ...(input.executionEvidenceRefs !== undefined ? { executionEvidenceRefs: input.executionEvidenceRefs } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    ...(executionMetadata !== undefined ? { executionMetadata } : {})
  });
}

/**
 * Builds a replay case from a recorded runtime adapter invocation.
 *
 * @param input - The case id, binding and invocation.
 * @returns The case.
 */
export function createOmegaPortableTraceReplayCaseFromRuntimeAdapterInvocation(
  input: CreateOmegaPortableTraceReplayCaseFromRuntimeAdapterInvocationInput
): OmegaPortableTraceReplayCaseSpec {
  const executionMetadata = mergeMetadata(input.executionMetadata, {
    replaySource: "runtime_adapter_invocation",
    invocationId: input.invocation.id,
    adapterId: input.invocation.adapterId
  });
  const trace = createInteractionTraceFromRuntimeAdapterInvocation(input.invocation, {
    local: input.local,
    remote: input.remote,
    ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
    ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
    ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : {}),
    metadata: cleanObject({
      replaySource: "runtime_adapter_invocation",
      replayCaseId: input.id,
      invocationId: input.invocation.id,
      adapterId: input.invocation.adapterId,
      ...(input.metadata ?? {})
    })
  });
  return createOmegaPortableTraceReplayCase({
    id: input.id,
    transportBinding: input.transportBinding,
    trace,
    ...(input.proofReceipt !== undefined ? { proofReceipt: input.proofReceipt } : {}),
    ...(input.evidenceRefs !== undefined ? { evidenceRefs: input.evidenceRefs } : {}),
    ...(input.executionEvidenceRefs !== undefined ? { executionEvidenceRefs: input.executionEvidenceRefs } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    ...(executionMetadata !== undefined ? { executionMetadata } : {})
  });
}

/**
 * Builds a replay case that reads a realtime session's events from a live event source when it runs.
 *
 * @param input - The case id, binding, session id and event source.
 * @returns The case.
 */
export function createOmegaPortableTraceReplayCaseFromLiveRealtimeEvents(
  input: CreateOmegaPortableTraceReplayCaseFromLiveRealtimeEventsInput
): OmegaPortableTraceReplayCaseSpec {
  const evidenceRefs = uniqueStrings([
    ...(input.evidenceRefs ?? []),
    `realtime-session:${input.sessionId}`
  ]);
  const metadata = mergeMetadata(input.metadata, {
    liveReplay: true,
    liveSource: "realtime_event_store",
    sessionId: input.sessionId
  });
  return {
    id: input.id,
    transportBinding: input.transportBinding,
    evidenceRefs,
    ...(metadata !== undefined ? { metadata } : {}),
    async execute(context) {
      const events = stableRealtimeEvents(await input.eventSource.list(input.sessionId));
      const minEvents = input.minEvents ?? 1;
      if (events.length < minEvents) {
        throw new Error(`Realtime session ${input.sessionId} produced ${events.length} event(s); expected at least ${minEvents}.`);
      }
      const executionMetadata = mergeMetadata(input.executionMetadata, {
        liveReplay: true,
        liveSource: "realtime_event_store",
        sessionId: input.sessionId
      });
      const materialized = createOmegaPortableTraceReplayCaseFromRealtimeEvents({
        id: input.id,
        transportBinding: input.transportBinding,
        events,
        sessionEndpoint: input.sessionEndpoint,
        agentEndpoint: input.agentEndpoint,
        ...(input.endpoints !== undefined ? { endpoints: input.endpoints } : {}),
        ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
        ...(input.proofReceipt !== undefined ? { proofReceipt: input.proofReceipt } : {}),
        evidenceRefs,
        executionEvidenceRefs: uniqueStrings([
          ...(input.executionEvidenceRefs ?? []),
          `realtime-session:${input.sessionId}:events`
        ]),
        ...(metadata !== undefined ? { metadata } : {}),
        ...(executionMetadata !== undefined ? { executionMetadata } : {})
      });
      return materialized.execute(context);
    }
  };
}

/**
 * Builds a replay case that reads a runtime adapter invocation from a live source when it runs.
 *
 * @param input - The case id, binding, invocation id and source.
 * @returns The case.
 */
export function createOmegaPortableTraceReplayCaseFromLiveRuntimeAdapterInvocation(
  input: CreateOmegaPortableTraceReplayCaseFromLiveRuntimeAdapterInvocationInput
): OmegaPortableTraceReplayCaseSpec {
  const evidenceRefs = uniqueStrings([
    ...(input.evidenceRefs ?? []),
    `runtime-adapter-invocation:${input.invocationId}`
  ]);
  const metadata = mergeMetadata(input.metadata, {
    liveReplay: true,
    liveSource: "runtime_adapter_invocation_store",
    invocationId: input.invocationId
  });
  return {
    id: input.id,
    transportBinding: input.transportBinding,
    evidenceRefs,
    ...(metadata !== undefined ? { metadata } : {}),
    async execute(context) {
      const record = await input.invocationSource.getInvocation(input.invocationId);
      if (record === undefined) {
        throw new Error(`Runtime adapter invocation ${input.invocationId} was not found.`);
      }
      const allowedStatuses = input.allowedStatuses ?? ["succeeded"];
      if (!allowedStatuses.includes(record.invocation.status)) {
        throw new Error(
          `Runtime adapter invocation ${input.invocationId} has status ${record.invocation.status}; expected ${allowedStatuses.join(", ")}.`
        );
      }
      const materializedEvidenceRefs = uniqueStrings([
        ...evidenceRefs,
        record.id,
        ...(record.invocation.traceRefs ?? [])
      ]);
      const executionMetadata = mergeMetadata(input.executionMetadata, {
        liveReplay: true,
        liveSource: "runtime_adapter_invocation_store",
        invocationRecordId: record.id,
        ...(record.source !== undefined ? { invocationSource: record.source } : {})
      });
      const materialized = createOmegaPortableTraceReplayCaseFromRuntimeAdapterInvocation({
        id: input.id,
        transportBinding: input.transportBinding,
        invocation: record.invocation,
        local: input.local,
        remote: input.remote,
        ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
        ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
        ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : {}),
        ...(input.proofReceipt !== undefined ? { proofReceipt: input.proofReceipt } : {}),
        evidenceRefs: materializedEvidenceRefs,
        executionEvidenceRefs: uniqueStrings([
          ...(input.executionEvidenceRefs ?? []),
          record.id,
          ...(record.invocation.traceRefs ?? [])
        ]),
        ...(metadata !== undefined ? { metadata } : {}),
        ...(executionMetadata !== undefined ? { executionMetadata } : {})
      });
      return materialized.execute(context);
    }
  };
}

/**
 * Builds a replay case that runs a realtime driver and replays the events it produced.
 *
 * @param input - The case id, binding and driver.
 * @returns The case.
 */
export function createOmegaPortableTraceReplayCaseFromRealtimeDriver(
  input: CreateOmegaPortableTraceReplayCaseFromRealtimeDriverInput
): OmegaPortableTraceReplayCaseSpec {
  const evidenceRefs = uniqueStrings([
    ...(input.evidenceRefs ?? []),
    ...(input.driver.evidenceRefs ?? []),
    `portable-live-driver:${input.driver.id}`,
    `realtime-session:${input.sessionId}`
  ]);
  const metadata = mergeMetadata(input.metadata, {
    liveReplay: true,
    liveSource: "realtime_driver",
    driverId: input.driver.id,
    sessionId: input.sessionId
  });
  return {
    id: input.id,
    transportBinding: input.transportBinding,
    evidenceRefs,
    ...(metadata !== undefined ? { metadata } : {}),
    async execute(context) {
      const driven = await input.driver.run({
        sessionId: input.sessionId,
        wireContract: context.wireContract,
        transportBinding: input.transportBinding,
        ...(input.driverInput !== undefined ? { input: input.driverInput } : {}),
        ...(input.executionMetadata !== undefined ? { metadata: input.executionMetadata } : {})
      }, context);
      const events = stableRealtimeEvents(driven.events);
      const minEvents = input.minEvents ?? 1;
      if (events.length < minEvents) {
        throw new Error(`Realtime driver ${input.driver.id} produced ${events.length} event(s); expected at least ${minEvents}.`);
      }
      const materializedMetadata = mergeMetadata(metadata, driven.metadata);
      const executionMetadata = mergeMetadata(input.executionMetadata, mergeMetadata(driven.metadata, {
        liveReplay: true,
        liveSource: "realtime_driver",
        driverId: input.driver.id,
        sessionId: input.sessionId,
        eventCount: events.length
      }));
      const proofReceipt = driven.proofReceipt ?? input.proofReceipt;
      const materialized = createOmegaPortableTraceReplayCaseFromRealtimeEvents({
        id: input.id,
        transportBinding: input.transportBinding,
        events,
        sessionEndpoint: input.sessionEndpoint,
        agentEndpoint: input.agentEndpoint,
        ...(input.endpoints !== undefined ? { endpoints: input.endpoints } : {}),
        ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
        ...(proofReceipt !== undefined ? { proofReceipt } : {}),
        evidenceRefs,
        executionEvidenceRefs: uniqueStrings([
          ...(input.executionEvidenceRefs ?? []),
          ...(driven.evidenceRefs ?? []),
          `realtime-session:${input.sessionId}:events`
        ]),
        ...(materializedMetadata !== undefined ? { metadata: materializedMetadata } : {}),
        ...(executionMetadata !== undefined ? { executionMetadata } : {})
      });
      return materialized.execute(context);
    }
  };
}

/**
 * Builds a replay case that dispatches through a runtime adapter bridge and replays the resulting
 * invocation.
 *
 * @param input - The case id, binding, adapter manifest and dispatch input.
 * @returns The case.
 */
export function createOmegaPortableTraceReplayCaseFromRuntimeAdapterDispatch(
  input: CreateOmegaPortableTraceReplayCaseFromRuntimeAdapterDispatchInput
): OmegaPortableTraceReplayCaseSpec {
  const driverId = input.driver?.id ?? "runtime-adapter-bridge";
  const evidenceRefs = uniqueStrings([
    ...(input.evidenceRefs ?? []),
    ...(input.manifest.evidenceRefs ?? []),
    ...(input.driver?.evidenceRefs ?? []),
    `portable-live-driver:${driverId}`,
    `runtime-adapter:${input.manifest.id}`,
    ...(input.dispatchInput.id !== undefined ? [`runtime-adapter-invocation:${input.dispatchInput.id}`] : [])
  ]);
  const metadata = mergeMetadata(input.metadata, {
    liveReplay: true,
    liveSource: "runtime_adapter_dispatch_driver",
    driverId,
    adapterId: input.manifest.id
  });
  return {
    id: input.id,
    transportBinding: input.transportBinding,
    evidenceRefs,
    ...(metadata !== undefined ? { metadata } : {}),
    async execute(context) {
      const dispatch = input.driver !== undefined
        ? await input.driver.dispatch(input.manifest, input.dispatchInput, input.dispatchOptions ?? {}, context)
        : await dispatchOmegaRuntimeAdapterBridge(input.manifest, input.dispatchInput, input.dispatchOptions);
      const allowedStatuses = input.allowedStatuses ?? ["succeeded"];
      if (!allowedStatuses.includes(dispatch.invocation.status)) {
        throw new Error(
          `Runtime adapter dispatch ${dispatch.invocation.id} has status ${dispatch.invocation.status}; expected ${allowedStatuses.join(", ")}.`
        );
      }
      const record = input.invocationRegistry !== undefined
        ? await input.invocationRegistry.saveInvocation({
          invocation: dispatch.invocation,
          source: input.invocationRecordSource ?? "portable-trace-replay-runtime-dispatch",
          tags: uniqueStrings([
            "portable-replay",
            input.id,
            input.transportBinding.id,
            ...(input.invocationRecordTags ?? [])
          ]),
          metadata: cleanObject({
            replayCaseId: input.id,
            transportBindingId: input.transportBinding.id,
            driverId,
            adapterId: input.manifest.id
          })
        })
        : undefined;
      const materializedEvidenceRefs = uniqueStrings([
        ...evidenceRefs,
        `runtime-adapter-invocation:${dispatch.invocation.id}`,
        ...(record !== undefined ? [record.id] : []),
        ...(dispatch.invocation.traceRefs ?? []),
        ...(dispatch.invocation.artifactRefs ?? [])
      ]);
      const executionMetadata = mergeMetadata(input.executionMetadata, {
        liveReplay: true,
        liveSource: "runtime_adapter_dispatch_driver",
        driverId,
        adapterId: input.manifest.id,
        invocationId: dispatch.invocation.id,
        ...(record !== undefined ? { invocationRecordId: record.id } : {}),
        dispatchRequest: dispatch.request,
        dispatchResponse: dispatch.response
      });
      const materialized = createOmegaPortableTraceReplayCaseFromRuntimeAdapterInvocation({
        id: input.id,
        transportBinding: input.transportBinding,
        invocation: dispatch.invocation,
        local: input.local,
        remote: input.remote,
        ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
        ...(input.startedAt !== undefined || dispatch.invocation.startedAt !== undefined
          ? { startedAt: input.startedAt ?? dispatch.invocation.startedAt }
          : {}),
        ...(input.completedAt !== undefined || dispatch.invocation.completedAt !== undefined
          ? { completedAt: input.completedAt ?? dispatch.invocation.completedAt }
          : {}),
        ...(input.proofReceipt !== undefined ? { proofReceipt: input.proofReceipt } : {}),
        evidenceRefs: materializedEvidenceRefs,
        executionEvidenceRefs: uniqueStrings([
          ...(input.executionEvidenceRefs ?? []),
          ...(record !== undefined ? [record.id] : []),
          ...(dispatch.invocation.traceRefs ?? []),
          ...(dispatch.invocation.artifactRefs ?? [])
        ]),
        ...(metadata !== undefined ? { metadata } : {}),
        ...(executionMetadata !== undefined ? { executionMetadata } : {})
      });
      return materialized.execute(context);
    }
  };
}

/**
 * Runs a replay described by a JSON artifact (wire contract, codecs, matrix and cases), resolving live
 * cases through the given sources and drivers.
 *
 * @param spec - The replay artifact.
 * @param options - Id, release, timestamp, equality requirements, and live sources and drivers.
 * @returns The run.
 * @throws Error - When the artifact is malformed.
 */
export async function runOmegaPortableTraceReplayFromArtifactSpec(
  spec: JsonObject,
  options: RunOmegaPortableTraceReplayFromArtifactSpecOptions = {}
): Promise<OmegaPortableTraceReplayRun> {
  const codecs = jsonObjectArrayField(spec, "codecs", "spec.codecs") as readonly OmegaEncodingCodecDescriptor[] | undefined;
  const matrix = jsonOptionalObjectField(spec, "matrix", "spec.matrix") as OmegaPortableConformanceMatrix | undefined;
  const id = options.id ?? jsonStringValue(spec.id);
  const releaseId = options.releaseId ?? jsonStringValue(spec.releaseId);
  const generatedAt = options.generatedAt ?? jsonStringValue(spec.generatedAt);
  const requireCrossFamily = options.requireCrossFamily ?? jsonBooleanValue(spec.requireCrossFamily);
  const requireProofReceiptEquality = options.requireProofReceiptEquality ?? jsonBooleanValue(spec.requireProofReceiptEquality);
  const metadata = options.metadata ?? jsonOptionalObject(spec.metadata, "spec.metadata");
  return runOmegaPortableTraceReplay({
    wireContract: jsonObjectField(spec, "wireContract", "spec.wireContract") as unknown as OmegaWireContract,
    cases: createOmegaPortableTraceReplayCasesFromArtifactSpec(
      spec,
      options.liveSources,
      options.liveDrivers,
      options.runtimeAdapterDispatchOptions
    ),
    ...(codecs !== undefined ? { codecs } : {}),
    ...(matrix !== undefined ? { matrix } : {}),
    ...(id !== undefined ? { id } : {}),
    ...(releaseId !== undefined ? { releaseId } : {}),
    ...(generatedAt !== undefined ? { generatedAt } : {}),
    ...(requireCrossFamily !== undefined ? { requireCrossFamily } : {}),
    ...(requireProofReceiptEquality !== undefined ? { requireProofReceiptEquality } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  });
}

/**
 * Builds the replay cases a JSON artifact describes.
 *
 * @param spec - The replay artifact.
 * @param liveSources - Sources for live realtime events and runtime invocations.
 * @param liveDrivers - Drivers for live dispatch.
 * @param runtimeAdapterDispatchOptions - Options passed to runtime adapter dispatch.
 * @returns The cases.
 * @throws Error - When the artifact's cases are malformed.
 */
export function createOmegaPortableTraceReplayCasesFromArtifactSpec(
  spec: JsonObject,
  liveSources: OmegaPortableTraceReplayLiveSources = {},
  liveDrivers: OmegaPortableTraceReplayLiveDrivers = {},
  runtimeAdapterDispatchOptions?: OmegaRuntimeAdapterBridgeDispatchOptions
): readonly OmegaPortableTraceReplayCaseSpec[] {
  const cases = spec.cases;
  if (!Array.isArray(cases)) {
    throw new Error("spec.cases must be an array.");
  }
  return cases.map((value, index) => {
    const item = jsonObject(value, `spec.cases[${index}]`);
    const execution = jsonOptionalObject(item.execution, `spec.cases[${index}].execution`);
    const proofReceipt = jsonOptionalObject(
      item.proofReceipt ?? execution?.proofReceipt,
      `spec.cases[${index}].proofReceipt`
    );
    const evidenceRefs = jsonStringArray(item.evidenceRefs, `spec.cases[${index}].evidenceRefs`);
    const executionEvidenceRefs = jsonStringArray(execution?.evidenceRefs, `spec.cases[${index}].execution.evidenceRefs`);
    const metadata = jsonOptionalObject(item.metadata, `spec.cases[${index}].metadata`);
    const executionMetadata = jsonOptionalObject(execution?.metadata, `spec.cases[${index}].execution.metadata`);
    const traceId = jsonStringValue(item.traceId) ?? jsonStringValue(execution?.traceId);
    const startedAt = jsonStringValue(item.startedAt) ?? jsonStringValue(execution?.startedAt);
    const completedAt = jsonStringValue(item.completedAt) ?? jsonStringValue(execution?.completedAt);
    const common = {
      id: jsonStringValue(item.id) ?? `portable-replay-case-${index + 1}`,
      transportBinding: jsonObjectField(
        item,
        "transportBinding",
        `spec.cases[${index}].transportBinding`
      ) as unknown as OmegaTransportBinding,
      ...(proofReceipt !== undefined ? { proofReceipt: proofReceipt as unknown as OmegaEvidenceProofReceipt } : {}),
      ...(evidenceRefs !== undefined ? { evidenceRefs } : {}),
      ...(executionEvidenceRefs !== undefined ? { executionEvidenceRefs } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      ...(executionMetadata !== undefined ? { executionMetadata } : {})
    };
    const trace = item.trace ?? execution?.trace;
    if (trace !== undefined) {
      return createOmegaPortableTraceReplayCase({
        ...common,
        trace: jsonObject(trace, `spec.cases[${index}].trace`) as unknown as InteractionTrace
      });
    }
    const realtimeEvents = item.realtimeEvents ?? execution?.realtimeEvents;
    if (realtimeEvents !== undefined) {
      return createOmegaPortableTraceReplayCaseFromRealtimeEvents({
        ...common,
        events: jsonObjectArray(realtimeEvents, `spec.cases[${index}].realtimeEvents`) as unknown as readonly RealtimeEvent[],
        sessionEndpoint: jsonObjectField(item, "sessionEndpoint", `spec.cases[${index}].sessionEndpoint`) as unknown as AgentReference | AgentEndpoint,
        agentEndpoint: jsonObjectField(item, "agentEndpoint", `spec.cases[${index}].agentEndpoint`) as unknown as AgentReference | AgentEndpoint,
        ...(item.endpoints !== undefined
          ? { endpoints: jsonObjectArray(item.endpoints, `spec.cases[${index}].endpoints`) as unknown as readonly AgentEndpoint[] }
          : {}),
        ...(traceId !== undefined ? { traceId } : {})
      });
    }
    const invocation = item.runtimeAdapterInvocation ?? item.invocation ?? execution?.runtimeAdapterInvocation ?? execution?.invocation;
    if (invocation !== undefined) {
      return createOmegaPortableTraceReplayCaseFromRuntimeAdapterInvocation({
        ...common,
        invocation: jsonObject(invocation, `spec.cases[${index}].runtimeAdapterInvocation`) as unknown as OmegaRuntimeAdapterInvocation,
        local: jsonObjectField(item, "localEndpoint", `spec.cases[${index}].localEndpoint`) as unknown as AgentReference | AgentEndpoint,
        remote: jsonObjectField(item, "remoteEndpoint", `spec.cases[${index}].remoteEndpoint`) as unknown as AgentReference | AgentEndpoint,
        ...(traceId !== undefined ? { traceId } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(completedAt !== undefined ? { completedAt } : {})
      });
    }
    const runtimeAdapterDispatch = item.runtimeAdapterDispatch ?? item.runtimeDispatch ?? execution?.runtimeAdapterDispatch ?? execution?.runtimeDispatch;
    if (runtimeAdapterDispatch !== undefined) {
      const dispatch = jsonObject(runtimeAdapterDispatch, `spec.cases[${index}].runtimeAdapterDispatch`);
      const dispatchInput = dispatch.dispatchInput ?? dispatch.input ?? item.dispatchInput;
      if (dispatchInput === undefined) {
        throw new Error(`spec.cases[${index}].runtimeAdapterDispatch.input must be an object.`);
      }
      const dispatchOptions = mergeRuntimeAdapterDispatchOptions(
        runtimeAdapterDispatchOptions,
        runtimeAdapterDispatchOptionsFromJson(
          dispatch.options ?? dispatch.dispatchOptions ?? item.dispatchOptions,
          `spec.cases[${index}].runtimeAdapterDispatch.options`
        )
      );
      const allowedStatuses = jsonStringArray(
        dispatch.allowedStatuses ?? item.allowedStatuses,
        `spec.cases[${index}].runtimeAdapterDispatch.allowedStatuses`
      ) as readonly OmegaRuntimeAdapterInvocationStatus[] | undefined;
      const invocationRecordTags = jsonStringArray(
        dispatch.invocationRecordTags ?? item.invocationRecordTags,
        `spec.cases[${index}].runtimeAdapterDispatch.invocationRecordTags`
      );
      const invocationRegistry = runtimeInvocationRegistry(liveSources.runtimeInvocations);
      const invocationRecordSource = jsonStringValue(dispatch.invocationRecordSource ?? item.invocationRecordSource);
      return createOmegaPortableTraceReplayCaseFromRuntimeAdapterDispatch({
        ...common,
        manifest: jsonObject(
          dispatch.manifest ?? dispatch.runtimeAdapterManifest ?? item.runtimeAdapterManifest ?? item.manifest,
          `spec.cases[${index}].runtimeAdapterDispatch.manifest`
        ) as unknown as OmegaRuntimeAdapterManifest,
        dispatchInput: jsonObject(dispatchInput, `spec.cases[${index}].runtimeAdapterDispatch.input`) as unknown as OmegaRuntimeAdapterBridgeDispatchInput,
        ...(dispatchOptions !== undefined ? { dispatchOptions } : {}),
        ...(liveDrivers.runtimeAdapterDispatch !== undefined ? { driver: liveDrivers.runtimeAdapterDispatch } : {}),
        ...(invocationRegistry !== undefined ? { invocationRegistry } : {}),
        ...(invocationRecordSource !== undefined ? { invocationRecordSource } : {}),
        ...(invocationRecordTags !== undefined ? { invocationRecordTags } : {}),
        ...(allowedStatuses !== undefined ? { allowedStatuses } : {}),
        local: jsonObjectField(item, "localEndpoint", `spec.cases[${index}].localEndpoint`) as unknown as AgentReference | AgentEndpoint,
        remote: jsonObjectField(item, "remoteEndpoint", `spec.cases[${index}].remoteEndpoint`) as unknown as AgentReference | AgentEndpoint,
        ...(traceId !== undefined ? { traceId } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(completedAt !== undefined ? { completedAt } : {})
      });
    }
    const realtimeSessionId = jsonStringValue(item.realtimeSessionId) ?? jsonStringValue(execution?.realtimeSessionId);
    if (realtimeSessionId !== undefined) {
      if (liveSources.realtimeEvents === undefined) {
        throw new Error(`spec.cases[${index}].realtimeSessionId requires liveSources.realtimeEvents.`);
      }
      return createOmegaPortableTraceReplayCaseFromLiveRealtimeEvents({
        ...common,
        eventSource: liveSources.realtimeEvents,
        sessionId: realtimeSessionId,
        sessionEndpoint: jsonObjectField(item, "sessionEndpoint", `spec.cases[${index}].sessionEndpoint`) as unknown as AgentReference | AgentEndpoint,
        agentEndpoint: jsonObjectField(item, "agentEndpoint", `spec.cases[${index}].agentEndpoint`) as unknown as AgentReference | AgentEndpoint,
        ...(item.endpoints !== undefined
          ? { endpoints: jsonObjectArray(item.endpoints, `spec.cases[${index}].endpoints`) as unknown as readonly AgentEndpoint[] }
          : {}),
        ...(traceId !== undefined ? { traceId } : {})
      });
    }
    const runtimeAdapterInvocationId = jsonStringValue(item.runtimeAdapterInvocationId)
      ?? jsonStringValue(item.invocationId)
      ?? jsonStringValue(execution?.runtimeAdapterInvocationId)
      ?? jsonStringValue(execution?.invocationId);
    if (runtimeAdapterInvocationId !== undefined) {
      if (liveSources.runtimeInvocations === undefined) {
        throw new Error(`spec.cases[${index}].runtimeAdapterInvocationId requires liveSources.runtimeInvocations.`);
      }
      return createOmegaPortableTraceReplayCaseFromLiveRuntimeAdapterInvocation({
        ...common,
        invocationSource: liveSources.runtimeInvocations,
        invocationId: runtimeAdapterInvocationId,
        local: jsonObjectField(item, "localEndpoint", `spec.cases[${index}].localEndpoint`) as unknown as AgentReference | AgentEndpoint,
        remote: jsonObjectField(item, "remoteEndpoint", `spec.cases[${index}].remoteEndpoint`) as unknown as AgentReference | AgentEndpoint,
        ...(traceId !== undefined ? { traceId } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(completedAt !== undefined ? { completedAt } : {})
      });
    }
    throw new Error(`spec.cases[${index}] must include trace, realtimeEvents, runtimeAdapterInvocation, runtimeAdapterDispatch, realtimeSessionId, or runtimeAdapterInvocationId.`);
  });
}

/**
 * Runs every case, one after another, and checks that they produced the same interaction trace.
 *
 * A case that throws is recorded as `failed`; the others still run. The traces that were produced are
 * compared by semantic fingerprint in an equality proof receipt.
 *
 * @param input - The wire contract and the cases.
 * @returns The run. `status` is `failed` when any case failed or the traces differ.
 */
export async function runOmegaPortableTraceReplay(
  input: RunOmegaPortableTraceReplayInput
): Promise<OmegaPortableTraceReplayRun> {
  const generatedAt = input.generatedAt ?? new Date(0).toISOString();
  const matrix = input.matrix ?? createOmegaPortableConformanceMatrix({
    wireContract: input.wireContract,
    transportBindings: input.cases.map((item) => item.transportBinding),
    ...(input.codecs !== undefined ? { codecs: input.codecs } : {}),
    generatedAt,
    evidenceRefs: input.cases.flatMap((item) => item.evidenceRefs ?? [])
  });
  const results: OmegaPortableTraceReplayCaseResult[] = [];
  const traceCases: {
    id: string;
    transportBinding: OmegaTransportBinding;
    trace: InteractionTrace;
    proofReceipt?: OmegaEvidenceProofReceipt;
    evidenceRefs?: readonly string[];
    metadata?: JsonObject;
  }[] = [];

  for (const item of input.cases) {
    try {
      const execution = await item.execute({
        caseId: item.id,
        wireContract: input.wireContract,
        transportBinding: item.transportBinding,
        matrix,
        ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
        ...(item.metadata !== undefined ? { metadata: item.metadata } : {})
      });
      const evidenceRefs = uniqueStrings([
        ...(item.evidenceRefs ?? []),
        ...(execution.evidenceRefs ?? [])
      ]);
      const metadata = mergeMetadata(item.metadata, execution.metadata);
      traceCases.push({
        id: item.id,
        transportBinding: item.transportBinding,
        trace: execution.trace,
        ...(execution.proofReceipt !== undefined ? { proofReceipt: execution.proofReceipt } : {}),
        evidenceRefs,
        ...(metadata !== undefined ? { metadata } : {})
      });
      results.push(cleanObject({
        id: item.id,
        status: "passed",
        transportBindingId: item.transportBinding.id,
        transportFamily: item.transportBinding.family,
        transportProtocol: item.transportBinding.transportProtocol,
        traceId: execution.trace.id,
        proofReceiptId: execution.proofReceipt?.subject.id,
        proofReceiptStatus: execution.proofReceipt?.status,
        semanticTraceFingerprint: omegaPortableSemanticTraceFingerprint(execution.trace),
        proofReceiptFingerprint: execution.proofReceipt !== undefined
          ? omegaPortableProofReceiptFingerprint(execution.proofReceipt)
          : undefined,
        evidenceRefs,
        metadata
      }) as unknown as OmegaPortableTraceReplayCaseResult);
    } catch (error) {
      results.push(cleanObject({
        id: item.id,
        status: "failed",
        transportBindingId: item.transportBinding.id,
        transportFamily: item.transportBinding.family,
        transportProtocol: item.transportBinding.transportProtocol,
        evidenceRefs: uniqueStrings(item.evidenceRefs ?? []),
        error: errorMessage(error),
        metadata: item.metadata
      }) as unknown as OmegaPortableTraceReplayCaseResult);
    }
  }

  const equalityReceipt = createOmegaPortableTraceEqualityProofReceipt({
    wireContract: input.wireContract,
    matrix,
    ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
    cases: traceCases,
    ...(input.requireCrossFamily !== undefined ? { requireCrossFamily: input.requireCrossFamily } : {}),
    ...(input.requireProofReceiptEquality !== undefined ? { requireProofReceiptEquality: input.requireProofReceiptEquality } : {}),
    generatedAt,
    metadata: cleanObject({
      source: OMEGA_PORTABLE_TRACE_REPLAY_PROTOCOL,
      replayCaseCount: input.cases.length,
      failedCaseIds: results.filter((item) => item.status === "failed").map((item) => item.id)
    })
  });
  const failedCases = results.filter((item) => item.status === "failed").length;
  const passedCases = results.length - failedCases;
  const status: OmegaPortableTraceReplayStatus = failedCases > 0 || equalityReceipt.status === "failed"
    ? "failed"
    : equalityReceipt.status === "warning" || equalityReceipt.status === "skipped" ? "warning" : "passed";
  const id = input.id ?? `omega_pcl_replay_${omegaPortableFingerprint({
    wireContract: input.wireContract.fingerprint,
    matrix: matrix.fingerprint,
    cases: results.map((item) => ({
      id: item.id,
      status: item.status,
      transportBindingId: item.transportBindingId,
      semanticTraceFingerprint: item.semanticTraceFingerprint,
      proofReceiptFingerprint: item.proofReceiptFingerprint,
      error: item.error
    }))
  }).slice(0, 16)}`;
  const evidenceRefs = uniqueStrings([
    ...matrix.evidenceRefs,
    ...results.flatMap((item) => item.evidenceRefs),
    ...readReceiptEvidenceRefs(equalityReceipt)
  ]);
  const base = cleanObject({
    protocol: OMEGA_PORTABLE_TRACE_REPLAY_PROTOCOL,
    id,
    status,
    generatedAt,
    wireContractId: input.wireContract.id,
    matrixId: matrix.id,
    releaseId: input.releaseId,
    requiredCases: input.cases.length,
    passedCases,
    failedCases,
    cases: results,
    matrix,
    equalityReceipt,
    evidenceRefs,
    metadata: input.metadata
  }) as unknown as Omit<OmegaPortableTraceReplayRun, "fingerprint">;
  return {
    ...base,
    fingerprint: omegaPortableFingerprint(base)
  };
}

function readReceiptEvidenceRefs(receipt: OmegaEvidenceProofReceipt): string[] {
  const refs = receipt.evidenceRefs;
  if (refs === undefined) {
    return [];
  }
  return uniqueStrings(Object.values(refs).flatMap((items) => [...items]));
}

function mergeMetadata(left: JsonObject | undefined, right: JsonObject | undefined): JsonObject | undefined {
  if (left === undefined && right === undefined) {
    return undefined;
  }
  return cleanObject({
    ...(left ?? {}),
    ...(right ?? {})
  });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed === "" || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    output.push(trimmed);
  }
  return output;
}

function stableRealtimeEvents(events: readonly RealtimeEvent[]): RealtimeEvent[] {
  return events
    .map((event, index) => ({ event, index }))
    .sort((left, right) => {
      const timestamp = left.event.timestamp.localeCompare(right.event.timestamp);
      return timestamp !== 0 ? timestamp : left.index - right.index;
    })
    .map((item) => item.event);
}

function runtimeInvocationRegistry(
  source: OmegaPortableTraceReplayRuntimeInvocationSource | undefined
): Pick<OmegaRuntimeAdapterRegistry, "saveInvocation"> | undefined {
  return source?.saveInvocation !== undefined ? { saveInvocation: source.saveInvocation.bind(source) } : undefined;
}

function runtimeAdapterDispatchOptionsFromJson(
  value: JsonValue | undefined,
  label: string
): OmegaRuntimeAdapterBridgeDispatchOptions | undefined {
  if (value === undefined) {
    return undefined;
  }
  const item = jsonObject(value, label);
  const endpoint = jsonStringValue(item.endpoint);
  const headers = jsonStringMap(item.headers, `${label}.headers`);
  const timeoutMs = jsonNumberValue(item.timeoutMs ?? item.timeout_ms);
  return {
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {})
  };
}

function mergeRuntimeAdapterDispatchOptions(
  base: OmegaRuntimeAdapterBridgeDispatchOptions | undefined,
  override: OmegaRuntimeAdapterBridgeDispatchOptions | undefined
): OmegaRuntimeAdapterBridgeDispatchOptions | undefined {
  if (base === undefined) {
    return override;
  }
  if (override === undefined) {
    return base;
  }
  return {
    ...base,
    ...override,
    headers: {
      ...(base.headers ?? {}),
      ...(override.headers ?? {})
    }
  };
}

function jsonObjectField(value: JsonObject, key: string, label: string): JsonObject {
  return jsonObject(value[key], label);
}

function jsonOptionalObjectField(value: JsonObject, key: string, label: string): JsonObject | undefined {
  return jsonOptionalObject(value[key], label);
}

function jsonObjectArrayField(value: JsonObject, key: string, label: string): readonly JsonObject[] | undefined {
  if (value[key] === undefined) {
    return undefined;
  }
  return jsonObjectArray(value[key], label);
}

function jsonObjectArray(value: unknown, label: string): readonly JsonObject[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array.`);
  }
  return value.map((item, index) => jsonObject(item, `${label}[${index}]`));
}

function jsonObject(value: unknown, label: string): JsonObject {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as JsonObject;
  }
  throw new Error(`${label} must be an object.`);
}

function jsonOptionalObject(value: unknown, label: string): JsonObject | undefined {
  if (value === undefined) {
    return undefined;
  }
  return jsonObject(value, label);
}

function jsonStringArray(value: JsonValue | undefined, label: string): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const items = Array.isArray(value) ? value : undefined;
  if (items === undefined || items.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be an array of strings.`);
  }
  return items.map((item) => String(item));
}

function jsonBooleanValue(value: JsonValue | undefined): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function jsonStringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function jsonNumberValue(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function jsonStringMap(value: JsonValue | undefined, label: string): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  const item = jsonObject(value, label);
  const output: Record<string, string> = {};
  for (const [key, entry] of Object.entries(item)) {
    if (typeof entry !== "string") {
      throw new Error(`${label}.${key} must be a string.`);
    }
    output[key] = entry;
  }
  return output;
}

function cleanObject<T extends Record<string, unknown>>(value: T): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      output[key] = stableJson(item);
    }
  }
  return output as JsonObject;
}

function stableJson(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(stableJson);
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => [key, stableJson((value as Record<string, unknown>)[key])] as const)
      .filter(([, item]) => item !== null);
    return Object.fromEntries(entries) as JsonObject;
  }
  if (value === undefined) {
    return null;
  }
  return String(value);
}
