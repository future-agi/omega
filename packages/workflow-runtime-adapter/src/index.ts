import {
  createOmegaEvidenceProofReceipt,
  createOmegaRuntimeAdapterLifecycle,
  createOmegaRuntimeAdapterManifest,
  createOmegaRuntimeAdapterReadiness,
  dispatchOmegaRuntimeAdapterBridge,
  evaluateOmegaSecretLeasePolicy,
  InMemoryOmegaRuntimeAdapterRegistry,
  omegaRuntimeAdapterInvocationRecordToJson,
  omegaRuntimeAdapterLifecycleRecordToJson,
  omegaRuntimeAdapterManifestRecordToJson,
  omegaRuntimeAdapterReadinessRecordToJson,
  parseOmegaRuntimeAdapterDocument,
  pollOmegaRuntimeAdapterInvocationStatus,
  validateOmegaRuntimeAdapterDocument,
  resolveOmegaSecretReference
} from "@omega/core";
import type {
  AgentReleaseEvidence,
  JsonObject,
  Modality,
  OmegaEvidenceProofReceipt,
  OmegaRuntimeAdapterBridgeDispatchOptions,
  OmegaRuntimeAdapterBridgeDispatchInput,
  OmegaRuntimeAdapterBridgeStatusPollOptions,
  OmegaRuntimeAdapterCapability,
  OmegaRuntimeAdapterCredentialBinding,
  OmegaRuntimeAdapterCredentialKind,
  OmegaRuntimeAdapterInvocation,
  OmegaRuntimeAdapterInvocationRecord,
  OmegaRuntimeAdapterInvocationStatus,
  OmegaRuntimeAdapterLifecycleRecord,
  OmegaRuntimeAdapterLifecycleStatus,
  OmegaRuntimeAdapterManifest,
  OmegaRuntimeAdapterManifestRecord,
  OmegaRuntimeAdapterProtocol,
  OmegaRuntimeAdapterReadinessRecord,
  OmegaRuntimeAdapterRegistry,
  OmegaRuntimeAdapterReadiness,
  OmegaRuntimeAdapterReadinessOptions,
  OmegaSecretLeasePolicy,
  OmegaSecretLeasePolicyEvaluation,
  OmegaSecretProvider,
  OmegaSecretReference,
  OmegaSecretResolutionEvidence,
  OmegaSecretResolutionStatus
} from "@omega/core";
import {
  workflowRuntimeRequestBoundaryGates,
  type OmegaWorkflowRuntimeAdapterConformanceRequestBoundaryOptions,
  type WorkflowRuntimeApprovalCheckRun
} from "./request-boundary-gates.js";

export type { OmegaWorkflowRuntimeAdapterConformanceRequestBoundaryOptions } from "./request-boundary-gates.js";

export type OmegaWorkflowRuntimeAdapterCredentialUse =
  | "bearer_token"
  | "api_key"
  | "header"
  | "signing_secret"
  | "custom";

export type OmegaWorkflowRuntimeAdapterReadinessStatus = "ready" | "review_required" | "blocked";

export interface OmegaWorkflowRuntimeAdapterCredentialSpec {
  readonly id: string;
  readonly reference: OmegaSecretReference;
  readonly use?: OmegaWorkflowRuntimeAdapterCredentialUse;
  readonly ref?: string;
  readonly secretRef?: string;
  readonly headerName?: string;
  readonly required?: boolean;
  readonly metadata?: JsonObject;
}

export interface OmegaWorkflowRuntimeAdapterConfig {
  readonly id: string;
  readonly name?: string;
  readonly provider?: string;
  readonly version?: string;
  readonly endpoint?: string;
  readonly statusEndpoint?: string;
  readonly runtimeProtocols?: readonly OmegaRuntimeAdapterProtocol[];
  readonly modalities?: readonly Modality[];
  readonly capabilities?: readonly OmegaRuntimeAdapterCapability[];
  readonly credentials?: readonly OmegaWorkflowRuntimeAdapterCredentialSpec[];
  readonly credentialLeasePolicy?: OmegaSecretLeasePolicy;
  readonly policyRefs?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly tags?: readonly string[];
  readonly rollbackRef?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaWorkflowRuntimeAdapterCredentialRecord {
  readonly id: string;
  readonly ref: string;
  readonly secretRef: string;
  readonly use: OmegaWorkflowRuntimeAdapterCredentialUse;
  readonly required: boolean;
  readonly status: OmegaSecretResolutionStatus;
  readonly present: boolean;
  readonly evidence: OmegaSecretResolutionEvidence;
  readonly metadata?: JsonObject;
}

export interface OmegaWorkflowRuntimeAdapterCredentialResolution {
  readonly adapterId: string;
  readonly status: OmegaWorkflowRuntimeAdapterReadinessStatus;
  readonly values: Readonly<Record<string, string>>;
  readonly records: readonly OmegaWorkflowRuntimeAdapterCredentialRecord[];
  readonly evidence: readonly OmegaSecretResolutionEvidence[];
  readonly leaseEvaluation: OmegaSecretLeasePolicyEvaluation;
  readonly resolvedCredentialRefs: readonly string[];
  readonly resolvedSecretRefs: readonly string[];
  readonly requiredCredentialRefs: readonly string[];
  readonly requiredSecretRefs: readonly string[];
  readonly optionalMissingCredentialRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaWorkflowRuntimeAdapterCredentialResolutionOptions {
  readonly resolvedAt?: string;
  readonly evaluatedAt?: string;
}

export interface OmegaWorkflowRuntimeAdapterReadinessHelperOptions
  extends Omit<OmegaRuntimeAdapterReadinessOptions, "resolvedCredentialRefs" | "resolvedSecretRefs" | "requiredCapabilities" | "requiredProtocols" | "requiredEvidenceRefs" | "rollbackRef"> {
  readonly credentialResolution?: OmegaWorkflowRuntimeAdapterCredentialResolution;
  readonly resolvedCredentialRefs?: readonly string[];
  readonly resolvedSecretRefs?: readonly string[];
  readonly requiredCapabilities?: readonly OmegaRuntimeAdapterCapability[];
  readonly requiredProtocols?: readonly OmegaRuntimeAdapterProtocol[];
  readonly requiredEvidenceRefs?: readonly string[];
  readonly rollbackRef?: string;
}

export interface OmegaWorkflowRuntimeProviderAdapter {
  readonly id: string;
  readonly manifest: OmegaRuntimeAdapterManifest;
  readonly credentials: readonly OmegaWorkflowRuntimeAdapterCredentialSpec[];
  resolveCredentials(
    provider: OmegaSecretProvider,
    options?: OmegaWorkflowRuntimeAdapterCredentialResolutionOptions
  ): Promise<OmegaWorkflowRuntimeAdapterCredentialResolution>;
  createReadiness(options?: OmegaWorkflowRuntimeAdapterReadinessHelperOptions): OmegaRuntimeAdapterReadiness;
}

export type OmegaWorkflowRuntimeAdapterConformanceGateStatus = "passed" | "warning" | "failed" | "skipped";
export type OmegaWorkflowRuntimeAdapterConformanceStatus = "passed" | "warning" | "failed";

export interface OmegaWorkflowRuntimeAdapterConformanceGate {
  readonly id: string;
  readonly label: string;
  readonly status: OmegaWorkflowRuntimeAdapterConformanceGateStatus;
  readonly summary: string;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaWorkflowRuntimeAdapterConformanceDispatchOptions {
  readonly id?: string;
  readonly operation?: OmegaRuntimeAdapterCapability;
  readonly objective?: string;
  readonly parentInvocationId?: string;
  readonly rootInvocationId?: string;
  readonly childInvocationRefs?: readonly string[];
  readonly conversationId?: string;
  readonly input?: OmegaRuntimeAdapterBridgeDispatchInput["input"];
  readonly expectedEvidence?: readonly string[];
  readonly expectedStatus?: OmegaRuntimeAdapterInvocationStatus | readonly OmegaRuntimeAdapterInvocationStatus[];
  readonly metadata?: JsonObject;
  readonly endpoint?: OmegaRuntimeAdapterBridgeDispatchOptions["endpoint"];
  readonly fetch?: OmegaRuntimeAdapterBridgeDispatchOptions["fetch"];
  readonly headers?: OmegaRuntimeAdapterBridgeDispatchOptions["headers"];
  readonly credentialProvider?: OmegaRuntimeAdapterBridgeDispatchOptions["credentialProvider"];
  readonly credentialBindings?: OmegaRuntimeAdapterBridgeDispatchOptions["credentialBindings"];
  readonly timeoutMs?: OmegaRuntimeAdapterBridgeDispatchOptions["timeoutMs"];
  readonly now?: OmegaRuntimeAdapterBridgeDispatchOptions["now"];
}

export interface OmegaWorkflowRuntimeAdapterConformancePollOptions {
  readonly expectedStatus?: OmegaRuntimeAdapterInvocationStatus | readonly OmegaRuntimeAdapterInvocationStatus[];
  readonly endpoint?: OmegaRuntimeAdapterBridgeStatusPollOptions["endpoint"];
  readonly fetch?: OmegaRuntimeAdapterBridgeStatusPollOptions["fetch"];
  readonly headers?: OmegaRuntimeAdapterBridgeStatusPollOptions["headers"];
  readonly credentialProvider?: OmegaRuntimeAdapterBridgeStatusPollOptions["credentialProvider"];
  readonly credentialBindings?: OmegaRuntimeAdapterBridgeStatusPollOptions["credentialBindings"];
  readonly method?: OmegaRuntimeAdapterBridgeStatusPollOptions["method"];
  readonly timeoutMs?: OmegaRuntimeAdapterBridgeStatusPollOptions["timeoutMs"];
  readonly now?: OmegaRuntimeAdapterBridgeStatusPollOptions["now"];
}

export interface OmegaWorkflowRuntimeAdapterConformanceResumeOptions {
  readonly id?: string;
  readonly operation?: OmegaRuntimeAdapterCapability;
  readonly objective?: string;
  readonly parentInvocationId?: string;
  readonly rootInvocationId?: string;
  readonly childInvocationRefs?: readonly string[];
  readonly conversationId?: string;
  readonly input?: OmegaRuntimeAdapterBridgeDispatchInput["input"];
  readonly expectedEvidence?: readonly string[];
  readonly expectedStatus?: OmegaRuntimeAdapterInvocationStatus | readonly OmegaRuntimeAdapterInvocationStatus[];
  readonly previousInvocationId?: string;
  readonly checkpointId?: string;
  readonly metadata?: JsonObject;
  /**
   * Called after the `resume_source_waiting` gate passes and before the resume is sent, with the
   * waiting invocation the resume continues, its id and the checkpoint id. Use it to answer the wait
   * through the engine's own call, such as the graph provider's `approve`. It adds the
   * `resume_prepared` gate; when it throws, that gate fails and no resume is sent.
   */
  readonly beforeResume?: (source: OmegaWorkflowRuntimeAdapterConformanceResumeSource) => Promise<void> | void;
  readonly endpoint?: OmegaRuntimeAdapterBridgeDispatchOptions["endpoint"];
  readonly fetch?: OmegaRuntimeAdapterBridgeDispatchOptions["fetch"];
  readonly headers?: OmegaRuntimeAdapterBridgeDispatchOptions["headers"];
  readonly credentialProvider?: OmegaRuntimeAdapterBridgeDispatchOptions["credentialProvider"];
  readonly credentialBindings?: OmegaRuntimeAdapterBridgeDispatchOptions["credentialBindings"];
  readonly timeoutMs?: OmegaRuntimeAdapterBridgeDispatchOptions["timeoutMs"];
  readonly now?: OmegaRuntimeAdapterBridgeDispatchOptions["now"];
}

/** What `beforeResume` receives: the waiting invocation the resume continues, and the ids the resume will send. */
export interface OmegaWorkflowRuntimeAdapterConformanceResumeSource {
  /** The waiting invocation: the status poll's when there was one, else the dispatch's. */
  readonly invocation: OmegaRuntimeAdapterInvocation;
  /** The invocation the resume names as its previous invocation. */
  readonly previousInvocationId: string;
  /** The checkpoint the resume continues, when one was found. */
  readonly checkpointId?: string;
}

export interface OmegaWorkflowRuntimeAdapterConformanceOptions {
  readonly manifest: OmegaRuntimeAdapterManifest;
  readonly readiness?: OmegaRuntimeAdapterReadiness;
  readonly readinessOptions?: OmegaRuntimeAdapterReadinessOptions;
  readonly registry?: OmegaRuntimeAdapterRegistry;
  readonly source?: string;
  readonly tags?: readonly string[];
  readonly lifecycleStatus?: OmegaRuntimeAdapterLifecycleStatus;
  readonly reviewerId?: string;
  readonly reason?: string;
  readonly evidenceRefs?: readonly string[];
  readonly policyRefs?: readonly string[];
  readonly rollbackRef?: string;
  readonly checkedAt?: string;
  readonly dispatch?: false | OmegaWorkflowRuntimeAdapterConformanceDispatchOptions;
  readonly poll?: false | OmegaWorkflowRuntimeAdapterConformancePollOptions;
  readonly resume?: false | OmegaWorkflowRuntimeAdapterConformanceResumeOptions;
  readonly resumePoll?: false | OmegaWorkflowRuntimeAdapterConformancePollOptions;
  /**
   * Headers sent on every call: dispatch, poll, resume and resume poll. A call's own `headers` are
   * merged over them. Pass a provider's `headers` here so each call carries its bearer token.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Check that the engine refuses what a web page or another local process could send it: a request
   * with no credential (job and status), a body not declared JSON, a browser origin, a foreign `Host`,
   * a body over the cap, and, when `resume` is set, an approval decision in invocation metadata, on a run
   * of its own that waits at an approval. Each is one `request_boundary_*` gate, after an authenticated
   * control request. Default: not checked, and no such gates are added.
   */
  readonly requestBoundary?: boolean | OmegaWorkflowRuntimeAdapterConformanceRequestBoundaryOptions;
  readonly forbiddenSubstrings?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaWorkflowRuntimeAdapterConformanceRegistryPayload {
  readonly version: 1;
  readonly manifests: readonly OmegaRuntimeAdapterManifestRecord[];
  readonly readiness: readonly OmegaRuntimeAdapterReadinessRecord[];
  readonly lifecycle: readonly OmegaRuntimeAdapterLifecycleRecord[];
  readonly invocations?: readonly OmegaRuntimeAdapterInvocationRecord[];
}

export interface OmegaWorkflowRuntimeAdapterConformanceInvocationEvidence {
  readonly record: OmegaRuntimeAdapterInvocationRecord;
  readonly request: JsonObject;
  readonly response: JsonObject;
}

export interface OmegaWorkflowRuntimeAdapterConformanceReport {
  readonly id: string;
  readonly adapterId: string;
  readonly status: OmegaWorkflowRuntimeAdapterConformanceStatus;
  readonly checkedAt: string;
  readonly manifest: OmegaRuntimeAdapterManifestRecord;
  readonly readiness: OmegaRuntimeAdapterReadinessRecord;
  readonly lifecycle: OmegaRuntimeAdapterLifecycleRecord;
  readonly invocation?: OmegaWorkflowRuntimeAdapterConformanceInvocationEvidence;
  readonly poll?: OmegaWorkflowRuntimeAdapterConformanceInvocationEvidence;
  readonly resume?: OmegaWorkflowRuntimeAdapterConformanceInvocationEvidence;
  readonly resumePoll?: OmegaWorkflowRuntimeAdapterConformanceInvocationEvidence;
  readonly registryPayload: OmegaWorkflowRuntimeAdapterConformanceRegistryPayload;
  readonly registryPayloadValidated: boolean;
  readonly gates: readonly OmegaWorkflowRuntimeAdapterConformanceGate[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaWorkflowRuntimeAdapterConformanceReleaseEvidenceOptions {
  readonly id?: string;
  readonly uri?: string;
  readonly fingerprint?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaWorkflowRuntimeAdapterConformanceProofReceiptOptions {
  readonly surface?: string;
  readonly generatedAt?: string;
  readonly metadata?: JsonObject;
  readonly evidenceRefs?: Readonly<Record<string, readonly string[]>>;
}

export const OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL = "omega-workflow-runtime-provider-conformance-kit/v0" as const;

export interface OmegaWorkflowRuntimeProviderConformanceKitOptions
  extends Omit<OmegaWorkflowRuntimeAdapterConformanceOptions, "manifest" | "readiness" | "metadata"> {
  readonly provider: OmegaWorkflowRuntimeProviderAdapter;
  readonly secretProvider?: OmegaSecretProvider;
  readonly credentialResolution?: OmegaWorkflowRuntimeAdapterCredentialResolution;
  readonly credentialOptions?: OmegaWorkflowRuntimeAdapterCredentialResolutionOptions;
  readonly releaseEvidence?: OmegaWorkflowRuntimeAdapterConformanceReleaseEvidenceOptions;
  readonly proofReceipt?: OmegaWorkflowRuntimeAdapterConformanceProofReceiptOptions;
  readonly packageId?: string;
  readonly adapterFamily?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaWorkflowRuntimeProviderConformanceKitResult {
  readonly protocol: typeof OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL;
  readonly adapterId: string;
  readonly providerId: string;
  readonly checkedAt: string;
  readonly status: OmegaWorkflowRuntimeAdapterConformanceStatus;
  readonly ready: boolean;
  readonly credentialStatus?: OmegaWorkflowRuntimeAdapterReadinessStatus;
  readonly report: OmegaWorkflowRuntimeAdapterConformanceReport;
  readonly releaseEvidence: AgentReleaseEvidence;
  readonly proofReceipt: OmegaEvidenceProofReceipt;
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

const DEFAULT_WORKFLOW_RUNTIME_PROTOCOLS: readonly OmegaRuntimeAdapterProtocol[] = ["omega", "a2a", "webhook"];
const DEFAULT_WORKFLOW_RUNTIME_MODALITIES: readonly Modality[] = ["text", "event", "file"];
const DEFAULT_WORKFLOW_RUNTIME_CAPABILITIES: readonly OmegaRuntimeAdapterCapability[] = [
  "workflow_run",
  "workflow_resume",
  "checkpoint",
  "context_lease",
  "trace_export",
  "eval_export",
  "secret_binding",
  "rollback"
];
const DEFAULT_WORKFLOW_REQUIRED_CAPABILITIES: readonly OmegaRuntimeAdapterCapability[] = [
  "workflow_run",
  "checkpoint",
  "trace_export",
  "eval_export",
  "rollback"
];
const DEFAULT_WORKFLOW_REQUIRED_PROTOCOLS: readonly OmegaRuntimeAdapterProtocol[] = ["a2a", "webhook"];

export function createOmegaWorkflowRuntimeProviderAdapter(
  config: OmegaWorkflowRuntimeAdapterConfig
): OmegaWorkflowRuntimeProviderAdapter {
  const manifest = createOmegaWorkflowRuntimeAdapterManifest(config);
  const credentials = [...(config.credentials ?? [])];
  return {
    id: manifest.id,
    manifest,
    credentials,
    resolveCredentials(provider, options) {
      return resolveOmegaWorkflowRuntimeAdapterCredentials(config, provider, options);
    },
    createReadiness(options) {
      return createOmegaWorkflowRuntimeAdapterReadiness(config, options);
    }
  };
}

export function createOmegaWorkflowRuntimeAdapterManifest(
  config: OmegaWorkflowRuntimeAdapterConfig
): OmegaRuntimeAdapterManifest {
  const credentialBindings = createOmegaWorkflowRuntimeCredentialBindings(config.credentials ?? []);
  return createOmegaRuntimeAdapterManifest(compact({
    id: config.id,
    name: config.name,
    kind: "workflow_runtime",
    summary: `Workflow runtime adapter for ${config.name ?? config.id}.`,
    adapterFamily: config.provider ?? "workflow-runtime",
    version: config.version,
    endpoint: config.endpoint,
    statusEndpoint: config.statusEndpoint,
    runtimeProtocols: config.runtimeProtocols ?? DEFAULT_WORKFLOW_RUNTIME_PROTOCOLS,
    modalities: config.modalities ?? DEFAULT_WORKFLOW_RUNTIME_MODALITIES,
    capabilities: config.capabilities ?? DEFAULT_WORKFLOW_RUNTIME_CAPABILITIES,
    credentialBindings,
    requiredCredentialRefs: credentialBindings.filter((binding) => binding.required !== false).map((binding) => binding.ref),
    requiredSecretRefs: createOmegaWorkflowRuntimeRequiredSecretRefs(config.credentials ?? []),
    policyRefs: config.policyRefs ?? ["policy:workflow-runtime-adapter-promotion"],
    evidenceRefs: config.evidenceRefs ?? [],
    tags: ["workflow-runtime", ...(config.tags ?? [])],
    metadata: compact({
      provider: config.provider ?? "workflow-runtime",
      providerPackageBoundary: "workflow runtime packages translate external execution into Omega runtime-adapter receipts",
      rollbackRef: config.rollbackRef,
      ...(config.metadata ?? {})
    } as Record<string, unknown>) as JsonObject
  } as Record<string, unknown>) as unknown as Parameters<typeof createOmegaRuntimeAdapterManifest>[0]);
}

export async function runOmegaWorkflowRuntimeAdapterConformance(
  options: OmegaWorkflowRuntimeAdapterConformanceOptions
): Promise<OmegaWorkflowRuntimeAdapterConformanceReport> {
  const checkedAt = options.checkedAt ?? new Date().toISOString();
  const manifest = options.manifest;
  const registry = options.registry ?? new InMemoryOmegaRuntimeAdapterRegistry();
  const source = options.source ?? "workflow-runtime-conformance";
  const baseTags = uniqueStrings(["workflow-runtime", "conformance", ...(options.tags ?? [])]);
  const gates: OmegaWorkflowRuntimeAdapterConformanceGate[] = [];

  const manifestValidation = validateOmegaRuntimeAdapterDocument(manifest);
  gates.push(compact({
    id: "manifest_schema",
    label: "Manifest Schema",
    status: manifestValidation.ok ? "passed" : "failed",
    summary: manifestValidation.ok
      ? `Workflow runtime manifest ${manifest.id} matches the Omega runtime-adapter schema.`
      : `Workflow runtime manifest ${manifest.id} has ${manifestValidation.issues.length} schema issue(s).`,
    metadata: manifestValidation.ok ? undefined : { issueCount: manifestValidation.issues.length }
  } as Record<string, unknown>) as unknown as OmegaWorkflowRuntimeAdapterConformanceGate);

  const manifestRecord = await registry.saveManifest({
    manifest,
    source,
    tags: baseTags
  });
  const readiness = options.readiness ?? createOmegaRuntimeAdapterReadiness(manifest, compact({
    checkedAt,
    requiredCapabilities: options.readinessOptions?.requiredCapabilities ?? DEFAULT_WORKFLOW_REQUIRED_CAPABILITIES,
    requiredModalities: options.readinessOptions?.requiredModalities,
    requiredProtocols: options.readinessOptions?.requiredProtocols ?? DEFAULT_WORKFLOW_REQUIRED_PROTOCOLS,
    resolvedCredentialRefs: options.readinessOptions?.resolvedCredentialRefs,
    resolvedSecretRefs: options.readinessOptions?.resolvedSecretRefs,
    requiredEvidenceRefs: options.readinessOptions?.requiredEvidenceRefs ?? options.evidenceRefs ?? manifest.evidenceRefs,
    resolvedEvidenceRefs: options.readinessOptions?.resolvedEvidenceRefs ?? options.evidenceRefs ?? manifest.evidenceRefs,
    rollbackRef: options.readinessOptions?.rollbackRef ?? options.rollbackRef,
    metadata: compact({
      conformance: "workflow-runtime",
      ...(options.readinessOptions?.metadata ?? {})
    } as Record<string, unknown>) as JsonObject
  } as Record<string, unknown>) as unknown as OmegaRuntimeAdapterReadinessOptions);
  const readinessRecord = await registry.saveReadiness({
    readiness,
    source,
    tags: [...baseTags, "readiness"]
  });
  gates.push(workflowRuntimeReadinessGate(readiness));

  const lifecycleStatus = options.lifecycleStatus ?? (readiness.ready ? "promoted" : "rejected");
  const lifecycleEvidenceRefs = uniqueStrings([
    ...manifest.evidenceRefs,
    ...readiness.resolvedEvidenceRefs,
    ...(options.evidenceRefs ?? [])
  ]);
  const lifecycle = createOmegaRuntimeAdapterLifecycle(compact({
    adapterId: manifest.id,
    status: lifecycleStatus,
    reviewedAt: checkedAt,
    reviewerId: options.reviewerId ?? "workflow-runtime-conformance",
    reason: options.reason ?? (readiness.ready
      ? "Workflow runtime provider passed conformance readiness checks."
      : "Workflow runtime provider did not pass conformance readiness checks."),
    readinessRef: readinessRecord.id,
    evidenceRefs: lifecycleEvidenceRefs,
    policyRefs: options.policyRefs ?? manifest.policyRefs,
    rollbackRef: options.rollbackRef ?? readiness.rollbackRef,
    metadata: compact({
      conformance: "workflow-runtime",
      source,
      ...(options.metadata ?? {})
    } as Record<string, unknown>) as JsonObject
  } as Record<string, unknown>) as unknown as Parameters<typeof createOmegaRuntimeAdapterLifecycle>[0]);
  const lifecycleRecord = await registry.saveLifecycle({
    lifecycle,
    source,
    tags: [...baseTags, "lifecycle", lifecycle.status]
  });
  gates.push(workflowRuntimeLifecycleGate(lifecycle.status));

  let invocationEvidence: OmegaWorkflowRuntimeAdapterConformanceInvocationEvidence | undefined;
  let pollEvidence: OmegaWorkflowRuntimeAdapterConformanceInvocationEvidence | undefined;
  let resumeEvidence: OmegaWorkflowRuntimeAdapterConformanceInvocationEvidence | undefined;
  let resumePollEvidence: OmegaWorkflowRuntimeAdapterConformanceInvocationEvidence | undefined;
  let dispatchInvocation: OmegaRuntimeAdapterInvocation | undefined;
  let resumeSourceInvocation: OmegaRuntimeAdapterInvocation | undefined;
  const dispatchOptions = options.dispatch === false ? undefined : options.dispatch;
  const pollOptions = options.poll === false ? undefined : options.poll;
  const resumeRequested = options.resume !== undefined && options.resume !== false;
  const resumeCanUsePollSource = resumeRequested && options.poll !== false && (manifest.statusEndpoint !== undefined || pollOptions?.endpoint !== undefined);
  const dispatchExpectedStatus = expectedInvocationStatuses(
    dispatchOptions?.expectedStatus,
    resumeRequested
      ? resumeCanUsePollSource
        ? ["waiting", "running", "accepted"]
        : ["waiting"]
      : ["succeeded"]
  );

  if (options.dispatch === false) {
    gates.push({
      id: "invocation_succeeded",
      label: "Invocation",
      status: "skipped",
      summary: "Workflow runtime dispatch was skipped by conformance options."
    });
  } else if (manifest.endpoint === undefined && options.dispatch?.endpoint === undefined) {
    gates.push({
      id: "invocation_succeeded",
      label: "Invocation",
      status: "failed",
      summary: `Workflow runtime adapter ${manifest.id} does not expose an invocation endpoint.`
    });
  } else {
    const dispatch = await dispatchOmegaRuntimeAdapterBridge(
      manifest,
      compact({
        id: options.dispatch?.id,
        operation: options.dispatch?.operation ?? defaultWorkflowRuntimeOperation(manifest.capabilities),
        objective: options.dispatch?.objective ?? `Run workflow runtime conformance for ${manifest.id}.`,
        parentInvocationId: options.dispatch?.parentInvocationId,
        rootInvocationId: options.dispatch?.rootInvocationId,
        childInvocationRefs: options.dispatch?.childInvocationRefs,
        conversationId: options.dispatch?.conversationId,
        input: options.dispatch?.input,
        expectedEvidence: options.dispatch?.expectedEvidence ?? options.evidenceRefs ?? manifest.evidenceRefs,
        metadata: compact({
          conformance: "workflow-runtime",
          ...(options.dispatch?.metadata ?? {})
        } as Record<string, unknown>) as JsonObject
      } as Record<string, unknown>) as unknown as OmegaRuntimeAdapterBridgeDispatchInput,
      compact({
        endpoint: options.dispatch?.endpoint,
        fetch: options.dispatch?.fetch,
        headers: mergedHeaders(options.headers, options.dispatch?.headers),
        credentialProvider: options.dispatch?.credentialProvider,
        credentialBindings: options.dispatch?.credentialBindings,
        timeoutMs: options.dispatch?.timeoutMs,
        now: options.dispatch?.now
      } as Record<string, unknown>) as unknown as OmegaRuntimeAdapterBridgeDispatchOptions
    );
    dispatchInvocation = dispatch.invocation;
    resumeSourceInvocation = dispatch.invocation;
    const invocationRecord = await registry.saveInvocation({
      invocation: dispatch.invocation,
      source,
      tags: [...baseTags, "dispatch", dispatch.invocation.status]
    });
    invocationEvidence = {
      record: omegaRuntimeAdapterInvocationRecordToJson(invocationRecord),
      request: dispatch.request,
      response: dispatch.response
    };
    gates.push(workflowRuntimeInvocationGate("invocation_succeeded", "Invocation", dispatch.invocation.status, dispatchExpectedStatus));

    if (options.poll === false) {
      gates.push({
        id: "status_poll_succeeded",
        label: "Status Poll",
        status: "skipped",
        summary: "Workflow runtime status polling was skipped by conformance options."
      });
    } else if (manifest.statusEndpoint === undefined && options.poll?.endpoint === undefined) {
      gates.push({
        id: "status_poll_succeeded",
        label: "Status Poll",
        status: "skipped",
        summary: `Workflow runtime adapter ${manifest.id} does not expose a status endpoint.`
      });
    } else {
      const pollExpectedStatus = expectedInvocationStatuses(pollOptions?.expectedStatus, resumeRequested ? ["waiting"] : dispatchExpectedStatus);
      const poll = await pollOmegaRuntimeAdapterInvocationStatus(
        manifest,
        dispatch.invocation,
        compact({
          endpoint: options.poll?.endpoint,
          fetch: options.poll?.fetch ?? options.dispatch?.fetch,
          headers: mergedHeaders(options.headers, options.poll?.headers),
          credentialProvider: options.poll?.credentialProvider ?? options.dispatch?.credentialProvider,
          credentialBindings: options.poll?.credentialBindings ?? options.dispatch?.credentialBindings,
          method: options.poll?.method,
          timeoutMs: options.poll?.timeoutMs,
          now: options.poll?.now
        } as Record<string, unknown>) as unknown as OmegaRuntimeAdapterBridgeStatusPollOptions
      );
      const pollRecord = await registry.saveInvocation({
        invocation: poll.invocation,
        source,
        tags: [...baseTags, "status-poll", poll.invocation.status]
      });
      resumeSourceInvocation = poll.invocation.status === "waiting" || checkpointIdFromInvocation(poll.invocation) !== undefined
        ? poll.invocation
        : resumeSourceInvocation;
      pollEvidence = {
        record: omegaRuntimeAdapterInvocationRecordToJson(pollRecord),
        request: poll.request,
        response: poll.response
      };
      gates.push(workflowRuntimeInvocationGate("status_poll_succeeded", "Status Poll", poll.invocation.status, pollExpectedStatus));
    }
  }

  if (options.resume === false) {
    gates.push({
      id: "resume_succeeded",
      label: "Resume",
      status: "skipped",
      summary: "Workflow runtime resume was skipped by conformance options."
    });
  } else if (options.resume !== undefined) {
    if (dispatchInvocation === undefined || resumeSourceInvocation === undefined) {
      gates.push({
        id: "resume_source_waiting",
        label: "Resume Source",
        status: "failed",
        summary: "Workflow runtime resume conformance requires an initial dispatch invocation."
      });
      gates.push({
        id: "resume_succeeded",
        label: "Resume",
        status: "skipped",
        summary: "Workflow runtime resume was skipped because no source invocation exists."
      });
    } else if (!manifest.capabilities.includes("workflow_resume")) {
      gates.push({
        id: "resume_source_waiting",
        label: "Resume Source",
        status: "failed",
        summary: `Workflow runtime adapter ${manifest.id} does not declare workflow_resume capability.`
      });
      gates.push({
        id: "resume_succeeded",
        label: "Resume",
        status: "skipped",
        summary: "Workflow runtime resume was skipped because the capability is absent."
      });
    } else if (resumeSourceInvocation.status !== "waiting") {
      gates.push({
        id: "resume_source_waiting",
        label: "Resume Source",
        status: "failed",
        summary: `Workflow runtime resume conformance expected the source invocation to be waiting, but it was ${resumeSourceInvocation.status}.`
      });
      gates.push({
        id: "resume_succeeded",
        label: "Resume",
        status: "skipped",
        summary: "Workflow runtime resume was skipped because the source invocation was not waiting."
      });
    } else {
      gates.push({
        id: "resume_source_waiting",
        label: "Resume Source",
        status: "passed",
        summary: "Workflow runtime source invocation is waiting and can be resumed."
      });
      const metadataPreviousInvocationId = stringFromJsonObject(options.resume.metadata, "previousInvocationId");
      const metadataCheckpointId = stringFromJsonObject(options.resume.metadata, "checkpointId");
      const previousInvocationId = options.resume.previousInvocationId ?? metadataPreviousInvocationId ?? dispatchInvocation.id;
      const checkpointId = options.resume.checkpointId ?? metadataCheckpointId ?? checkpointIdFromInvocation(resumeSourceInvocation);
      const parentInvocationId = options.resume.parentInvocationId ?? previousInvocationId;
      const rootInvocationId = options.resume.rootInvocationId ?? resumeSourceInvocation.rootInvocationId ?? dispatchInvocation.rootInvocationId ?? dispatchInvocation.id;
      gates.push(checkpointId === undefined
        ? {
            id: "resume_checkpoint_evidence",
            label: "Checkpoint Evidence",
            status: "failed",
            summary: "Workflow runtime resume conformance could not find checkpoint evidence on the waiting source invocation."
          }
        : {
            id: "resume_checkpoint_evidence",
            label: "Checkpoint Evidence",
            status: "passed",
            summary: `Workflow runtime resume will use checkpoint ${checkpointId}.`,
            evidenceRefs: [`checkpoint:${checkpointId}`]
          });
      let prepared = true;
      if (options.resume.beforeResume !== undefined) {
        try {
          await options.resume.beforeResume(compact({
            invocation: resumeSourceInvocation,
            previousInvocationId,
            checkpointId
          } as Record<string, unknown>) as unknown as OmegaWorkflowRuntimeAdapterConformanceResumeSource);
          gates.push({
            id: "resume_prepared",
            label: "Resume Prepared",
            status: "passed",
            summary: "The beforeResume hook answered the wait before the resume was sent."
          });
        } catch (error) {
          prepared = false;
          gates.push({
            id: "resume_prepared",
            label: "Resume Prepared",
            status: "failed",
            summary: `The beforeResume hook failed, so no resume was sent: ${error instanceof Error ? error.message : String(error)}`
          });
          gates.push({
            id: "resume_succeeded",
            label: "Resume",
            status: "skipped",
            summary: "Workflow runtime resume was skipped because the beforeResume hook failed."
          });
        }
      }
      if (prepared) {
        const resume = await dispatchOmegaRuntimeAdapterBridge(
          manifest,
          compact({
            id: options.resume.id,
            operation: options.resume.operation ?? "workflow_resume",
            objective: options.resume.objective ?? `Resume workflow runtime conformance for ${manifest.id}.`,
            parentInvocationId,
            rootInvocationId,
            childInvocationRefs: options.resume.childInvocationRefs,
            conversationId: options.resume.conversationId ?? resumeSourceInvocation.conversationId,
            input: options.resume.input ?? resumeSourceInvocation.input,
            expectedEvidence: options.resume.expectedEvidence ?? options.evidenceRefs ?? manifest.evidenceRefs,
            metadata: compact({
              conformance: "workflow-runtime",
              resumeConformance: true,
              ...(options.resume.metadata ?? {}),
              previousInvocationId,
              checkpointId
            } as Record<string, unknown>) as JsonObject
          } as Record<string, unknown>) as unknown as OmegaRuntimeAdapterBridgeDispatchInput,
          compact({
            endpoint: options.resume.endpoint ?? dispatchOptions?.endpoint,
            fetch: options.resume.fetch ?? dispatchOptions?.fetch,
            headers: mergedHeaders(options.headers, options.resume.headers),
            credentialProvider: options.resume.credentialProvider ?? dispatchOptions?.credentialProvider,
            credentialBindings: options.resume.credentialBindings ?? dispatchOptions?.credentialBindings,
            timeoutMs: options.resume.timeoutMs,
            now: options.resume.now
          } as Record<string, unknown>) as unknown as OmegaRuntimeAdapterBridgeDispatchOptions
        );
        const resumeRecord = await registry.saveInvocation({
          invocation: resume.invocation,
          source,
          tags: [...baseTags, "resume", resume.invocation.status]
        });
        resumeEvidence = {
          record: omegaRuntimeAdapterInvocationRecordToJson(resumeRecord),
          request: resume.request,
          response: resume.response
        };
        gates.push(workflowRuntimeInvocationGate(
          "resume_succeeded",
          "Resume",
          resume.invocation.status,
          expectedInvocationStatuses(options.resume.expectedStatus, ["succeeded"])
        ));

        if (options.resumePoll === false) {
          gates.push({
            id: "resume_poll_succeeded",
            label: "Resume Status Poll",
            status: "skipped",
            summary: "Workflow runtime resume status polling was skipped by conformance options."
          });
        } else if (manifest.statusEndpoint === undefined && options.resumePoll?.endpoint === undefined) {
          gates.push({
            id: "resume_poll_succeeded",
            label: "Resume Status Poll",
            status: "skipped",
            summary: `Workflow runtime adapter ${manifest.id} does not expose a status endpoint for resume polling.`
          });
        } else {
          const resumePoll = await pollOmegaRuntimeAdapterInvocationStatus(
            manifest,
            resume.invocation,
            compact({
              endpoint: options.resumePoll?.endpoint ?? pollOptions?.endpoint,
              fetch: options.resumePoll?.fetch ?? options.resume.fetch ?? dispatchOptions?.fetch ?? pollOptions?.fetch,
              headers: mergedHeaders(options.headers, options.resumePoll?.headers),
              credentialProvider: options.resumePoll?.credentialProvider ?? options.resume.credentialProvider ?? dispatchOptions?.credentialProvider ?? pollOptions?.credentialProvider,
              credentialBindings: options.resumePoll?.credentialBindings ?? options.resume.credentialBindings ?? dispatchOptions?.credentialBindings ?? pollOptions?.credentialBindings,
              method: options.resumePoll?.method,
              timeoutMs: options.resumePoll?.timeoutMs,
              now: options.resumePoll?.now
            } as Record<string, unknown>) as unknown as OmegaRuntimeAdapterBridgeStatusPollOptions
          );
          const resumePollRecord = await registry.saveInvocation({
            invocation: resumePoll.invocation,
            source,
            tags: [...baseTags, "resume-status-poll", resumePoll.invocation.status]
          });
          resumePollEvidence = {
            record: omegaRuntimeAdapterInvocationRecordToJson(resumePollRecord),
            request: resumePoll.request,
            response: resumePoll.response
          };
          gates.push(workflowRuntimeInvocationGate(
            "resume_poll_succeeded",
            "Resume Status Poll",
            resumePoll.invocation.status,
            expectedInvocationStatuses(options.resumePoll?.expectedStatus, expectedInvocationStatuses(options.resume.expectedStatus, ["succeeded"]))
          ));
        }
      }
    }
  }

  if (options.requestBoundary !== undefined && options.requestBoundary !== false) {
    // The approvals check needs a run that waits at an approval: the job the resume checks dispatch.
    const approvalRun: WorkflowRuntimeApprovalCheckRun | undefined = options.resume !== undefined && options.resume !== false && options.dispatch !== false
      ? compact({
          operation: options.dispatch?.operation ?? defaultWorkflowRuntimeOperation(manifest.capabilities),
          objective: options.dispatch?.objective ?? `Run workflow runtime conformance for ${manifest.id}.`,
          input: options.dispatch?.input,
          expectedEvidence: options.dispatch?.expectedEvidence ?? options.evidenceRefs ?? manifest.evidenceRefs,
          metadata: options.dispatch?.metadata,
          resumeOperation: options.resume.operation ?? "workflow_resume",
          resumeInput: options.resume.input ?? options.dispatch?.input
        } as Record<string, unknown>) as unknown as WorkflowRuntimeApprovalCheckRun
      : undefined;
    gates.push(...await workflowRuntimeRequestBoundaryGates(
      manifest,
      options.requestBoundary === true ? {} : options.requestBoundary,
      options.headers,
      approvalRun
    ));
  }

  const invocationRecords = [
    invocationEvidence?.record,
    pollEvidence?.record,
    resumeEvidence?.record,
    resumePollEvidence?.record
  ].filter((record): record is OmegaRuntimeAdapterInvocationRecord => record !== undefined);
  const registryPayload = compact({
    version: 1,
    manifests: [omegaRuntimeAdapterManifestRecordToJson(manifestRecord)],
    readiness: [omegaRuntimeAdapterReadinessRecordToJson(readinessRecord)],
    lifecycle: [omegaRuntimeAdapterLifecycleRecordToJson(lifecycleRecord)],
    invocations: invocationRecords.length > 0 ? invocationRecords : undefined
  } as Record<string, unknown>) as unknown as OmegaWorkflowRuntimeAdapterConformanceRegistryPayload;
  let registryPayloadValidated = true;
  try {
    parseOmegaRuntimeAdapterDocument(registryPayload);
    gates.push({
      id: "registry_payload",
      label: "Registry Payload",
      status: "passed",
      summary: "Conformance registry payload is portable Omega runtime-adapter evidence."
    });
  } catch {
    registryPayloadValidated = false;
    gates.push({
      id: "registry_payload",
      label: "Registry Payload",
      status: "failed",
      summary: "Conformance registry payload failed Omega runtime-adapter validation."
    });
  }

  const preSecretReport = compact({
    id: `workflow_runtime_conformance_${manifest.id}`,
    adapterId: manifest.id,
    status: conformanceStatus(gates),
    checkedAt,
    manifest: omegaRuntimeAdapterManifestRecordToJson(manifestRecord),
    readiness: omegaRuntimeAdapterReadinessRecordToJson(readinessRecord),
    lifecycle: omegaRuntimeAdapterLifecycleRecordToJson(lifecycleRecord),
    invocation: invocationEvidence,
    poll: pollEvidence,
    resume: resumeEvidence,
    resumePoll: resumePollEvidence,
    registryPayload,
    registryPayloadValidated,
    gates,
    summary: workflowRuntimeConformanceSummary(manifest.id, conformanceStatus(gates)),
    metadata: options.metadata
  } as Record<string, unknown>);
  gates.push(noSecretConformanceGate(preSecretReport, options.forbiddenSubstrings ?? []));
  const status = conformanceStatus(gates);
  return compact({
    ...preSecretReport,
    status,
    gates,
    summary: workflowRuntimeConformanceSummary(manifest.id, status)
  } as Record<string, unknown>) as unknown as OmegaWorkflowRuntimeAdapterConformanceReport;
}

export function omegaWorkflowRuntimeAdapterConformanceReportToReleaseEvidence(
  report: OmegaWorkflowRuntimeAdapterConformanceReport,
  options: OmegaWorkflowRuntimeAdapterConformanceReleaseEvidenceOptions = {}
): AgentReleaseEvidence {
  const failedGates = report.gates.filter((gate) => gate.status === "failed");
  const warningGates = report.gates.filter((gate) => gate.status === "warning");
  const skippedGates = report.gates.filter((gate) => gate.status === "skipped");
  return compact({
    id: options.id ?? report.id,
    kind: "workflow_runtime_provider_conformance",
    status: report.status,
    passed: report.status === "passed",
    score: report.status === "passed" ? 1 : report.status === "warning" ? 0.75 : 0,
    fingerprint: options.fingerprint ?? omegaEvidenceDigest(report),
    uri: options.uri,
    summary: report.summary,
    metadata: mergeJsonObjects(
      workflowRuntimeConformanceReleaseMetadata(report, failedGates.length, warningGates.length, skippedGates.length),
      options.metadata
    )
  } as Record<string, unknown>) as unknown as AgentReleaseEvidence;
}

export function omegaWorkflowRuntimeAdapterConformanceReportToProofReceipt(
  report: OmegaWorkflowRuntimeAdapterConformanceReport,
  options: OmegaWorkflowRuntimeAdapterConformanceProofReceiptOptions = {}
): OmegaEvidenceProofReceipt {
  return createOmegaEvidenceProofReceipt({
    surface: options.surface ?? "workflow-runtime-provider-conformance",
    generatedAt: options.generatedAt ?? report.checkedAt,
    subject: {
      kind: "workflow_runtime_provider_conformance",
      id: report.adapterId,
      ref: report.id,
      metadata: {
        providerId: report.manifest.manifest.adapterFamily ?? report.adapterId,
        protocols: [...report.manifest.manifest.runtimeProtocols],
        modalities: [...report.manifest.manifest.modalities]
      }
    },
    checks: report.gates.map((gate) => ({
      id: gate.id,
      status: gate.status,
      assertions: [gate.summary],
      summary: gate.label,
      ...(gate.metadata !== undefined ? { metadata: gate.metadata } : {})
    })),
    ...(options.evidenceRefs !== undefined ? { evidenceRefs: options.evidenceRefs } : {}),
    metrics: workflowRuntimeConformanceReleaseMetadata(
      report,
      report.gates.filter((gate) => gate.status === "failed").length,
      report.gates.filter((gate) => gate.status === "warning").length,
      report.gates.filter((gate) => gate.status === "skipped").length
    ),
    metadata: mergeJsonObjects(report.metadata, options.metadata)
  });
}

export async function runOmegaWorkflowRuntimeProviderConformanceKit(
  options: OmegaWorkflowRuntimeProviderConformanceKitOptions
): Promise<OmegaWorkflowRuntimeProviderConformanceKitResult> {
  const {
    provider,
    secretProvider,
    credentialResolution: providedCredentialResolution,
    credentialOptions,
    releaseEvidence: releaseEvidenceOptions,
    proofReceipt: proofReceiptOptions,
    packageId: providedPackageId,
    adapterFamily: providedAdapterFamily,
    metadata,
    ...conformanceOptions
  } = options;
  const credentialResolution = providedCredentialResolution ?? (
    secretProvider !== undefined
      ? await provider.resolveCredentials(secretProvider, credentialOptions)
      : undefined
  );
  const packageId = providedPackageId ?? stringFromJsonObject(provider.manifest.metadata, "concreteProviderPackage");
  const adapterFamily = providedAdapterFamily ?? provider.manifest.adapterFamily ?? stringFromJsonObject(provider.manifest.metadata, "adapterFamily");
  const readiness = credentialResolution !== undefined
    ? provider.createReadiness({
        ...(conformanceOptions.readinessOptions ?? {}),
        credentialResolution
      })
    : undefined;
  const report = await runOmegaWorkflowRuntimeAdapterConformance(compact({
    ...conformanceOptions,
    manifest: provider.manifest,
    ...(readiness !== undefined ? { readiness } : {}),
    dispatch: workflowRuntimeConformanceDispatchWithProvider(conformanceOptions.dispatch, secretProvider),
    poll: workflowRuntimeConformancePollWithProvider(conformanceOptions.poll, secretProvider),
    resume: workflowRuntimeConformanceResumeWithProvider(conformanceOptions.resume, secretProvider),
    resumePoll: workflowRuntimeConformancePollWithProvider(conformanceOptions.resumePoll, secretProvider),
    metadata: mergeJsonObjects(provider.manifest.metadata, metadata, {
      conformanceKitProtocol: OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
      ...(packageId !== undefined ? { concreteProviderPackage: packageId } : {}),
      ...(adapterFamily !== undefined ? { adapterFamily } : {})
    })
  } as Record<string, unknown>) as unknown as OmegaWorkflowRuntimeAdapterConformanceOptions);
  const releaseEvidence = omegaWorkflowRuntimeAdapterConformanceReportToReleaseEvidence(report, releaseEvidenceOptions);
  const proofReceipt = omegaWorkflowRuntimeAdapterConformanceReportToProofReceipt(report, proofReceiptOptions);
  const failedGates = report.gates.filter((gate) => gate.status === "failed").length;
  const warningGates = report.gates.filter((gate) => gate.status === "warning").length;
  const skippedGates = report.gates.filter((gate) => gate.status === "skipped").length;
  const summary = compact({
    protocol: OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
    adapterId: report.adapterId,
    providerId: report.manifest.manifest.adapterFamily ?? report.adapterId,
    package: packageId,
    adapterFamily,
    status: report.status,
    ready: report.status === "passed",
    credentialStatus: credentialResolution?.status,
    gates: report.gates.length,
    passedGates: report.gates.filter((gate) => gate.status === "passed").length,
    failedGates,
    warningGates,
    skippedGates,
    registryPayloadValidated: report.registryPayloadValidated,
    invocationRecords: report.registryPayload.invocations?.length ?? 0,
    invocationStatus: report.invocation?.record.status,
    pollStatus: report.poll?.record.status,
    resumeStatus: report.resume?.record.status,
    resumePollStatus: report.resumePoll?.record.status,
    releaseEvidenceId: releaseEvidence.id,
    proofReceiptSubject: proofReceipt.subject.kind,
    noSecretGate: report.gates.find((gate) => gate.id === "no_secret_values")?.status
  } as Record<string, unknown>) as unknown as JsonObject;
  return compact({
    protocol: OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
    adapterId: report.adapterId,
    providerId: report.manifest.manifest.adapterFamily ?? report.adapterId,
    checkedAt: report.checkedAt,
    status: report.status,
    ready: report.status === "passed",
    credentialStatus: credentialResolution?.status,
    report,
    releaseEvidence,
    proofReceipt,
    summary,
    metadata: mergeJsonObjects(metadata, {
      ...(packageId !== undefined ? { package: packageId } : {}),
      ...(adapterFamily !== undefined ? { adapterFamily } : {})
    })
  } as Record<string, unknown>) as unknown as OmegaWorkflowRuntimeProviderConformanceKitResult;
}

export async function resolveOmegaWorkflowRuntimeAdapterCredentials(
  config: OmegaWorkflowRuntimeAdapterConfig,
  provider: OmegaSecretProvider,
  options: OmegaWorkflowRuntimeAdapterCredentialResolutionOptions = {}
): Promise<OmegaWorkflowRuntimeAdapterCredentialResolution> {
  const records: OmegaWorkflowRuntimeAdapterCredentialRecord[] = [];
  const values: Record<string, string> = {};
  for (const credential of config.credentials ?? []) {
    const ref = omegaWorkflowRuntimeCredentialRef(credential);
    const secretRef = omegaWorkflowRuntimeSecretRef(credential);
    const resolution = await resolveOmegaSecretReference(provider, credential.reference, {
      ...(options.resolvedAt !== undefined ? { resolvedAt: options.resolvedAt } : {})
    });
    if (resolution.value !== undefined) {
      values[credential.id] = resolution.value;
    }
    records.push(compact({
      id: credential.id,
      ref,
      secretRef,
      use: credential.use ?? "bearer_token",
      required: credential.required !== false,
      status: resolution.evidence.status,
      present: resolution.value !== undefined,
      evidence: resolution.evidence,
      metadata: credential.metadata
    }) as OmegaWorkflowRuntimeAdapterCredentialRecord);
  }

  const requiredRecords = records.filter((record) => record.required);
  const requiredMissing = requiredRecords.filter((record) => record.status !== "resolved");
  const optionalMissing = records
    .filter((record) => !record.required && record.status !== "resolved")
    .map((record) => record.ref);
  const leaseEvidence = [
    ...requiredRecords.map((record) => record.evidence),
    ...records.filter((record) => !record.required && record.status === "resolved").map((record) => record.evidence)
  ];
  const leaseEvaluation = evaluateOmegaSecretLeasePolicy(leaseEvidence, {
    ...(config.credentialLeasePolicy ?? {}),
    metadata: compact({
      adapterId: config.id,
      provider: config.provider,
      optionalMissingCredentialRefs: optionalMissing,
      ...(config.credentialLeasePolicy?.metadata ?? {})
    } as Record<string, unknown>) as JsonObject
  }, {
    ...(options.evaluatedAt !== undefined ? { evaluatedAt: options.evaluatedAt } : {})
  });
  const status: OmegaWorkflowRuntimeAdapterReadinessStatus = requiredMissing.length > 0 || leaseEvaluation.status === "blocked"
    ? "blocked"
    : optionalMissing.length > 0 || leaseEvaluation.status === "review_required"
      ? "review_required"
      : "ready";
  const resolvedRecords = records.filter((record) => record.status === "resolved");
  return {
    adapterId: config.id,
    status,
    values,
    records,
    evidence: records.map((record) => record.evidence),
    leaseEvaluation,
    resolvedCredentialRefs: resolvedRecords.map((record) => record.ref),
    resolvedSecretRefs: resolvedRecords.map((record) => record.secretRef),
    requiredCredentialRefs: requiredRecords.map((record) => record.ref),
    requiredSecretRefs: requiredRecords.map((record) => record.secretRef),
    optionalMissingCredentialRefs: optionalMissing,
    summary: omegaWorkflowRuntimeCredentialResolutionSummary(config.id, status, records.length, requiredMissing.length, optionalMissing.length),
    metadata: compact({
      provider: config.provider,
      resolvedCredentialCount: resolvedRecords.length,
      requiredCredentialCount: requiredRecords.length,
      optionalMissingCredentialRefs: optionalMissing
    } as Record<string, unknown>) as JsonObject
  };
}

export function createOmegaWorkflowRuntimeAdapterReadiness(
  config: OmegaWorkflowRuntimeAdapterConfig,
  options: OmegaWorkflowRuntimeAdapterReadinessHelperOptions = {}
): OmegaRuntimeAdapterReadiness {
  const manifest = createOmegaWorkflowRuntimeAdapterManifest(config);
  const credentialResolution = options.credentialResolution;
  return createOmegaRuntimeAdapterReadiness(manifest, compact({
    checkedAt: options.checkedAt,
    requiredCapabilities: options.requiredCapabilities ?? DEFAULT_WORKFLOW_REQUIRED_CAPABILITIES,
    requiredModalities: options.requiredModalities,
    requiredProtocols: options.requiredProtocols ?? DEFAULT_WORKFLOW_REQUIRED_PROTOCOLS,
    resolvedCredentialRefs: credentialResolution?.resolvedCredentialRefs ?? options.resolvedCredentialRefs ?? [],
    resolvedSecretRefs: credentialResolution?.resolvedSecretRefs ?? options.resolvedSecretRefs ?? [],
    requiredEvidenceRefs: options.requiredEvidenceRefs ?? config.evidenceRefs ?? [],
    resolvedEvidenceRefs: options.resolvedEvidenceRefs,
    rollbackRef: options.rollbackRef ?? config.rollbackRef,
    metadata: compact({
      provider: config.provider ?? "workflow-runtime",
      providerPackageBoundary: "workflow runtime readiness is expressed as Omega-owned adapter evidence",
      credentialResolutionStatus: credentialResolution?.status,
      secretLeasePolicyStatus: credentialResolution?.leaseEvaluation.status,
      ...(options.metadata ?? {})
    } as Record<string, unknown>) as JsonObject
  } as Record<string, unknown>) as unknown as OmegaRuntimeAdapterReadinessOptions);
}

export function createOmegaWorkflowRuntimeCredentialBindings(
  credentials: readonly OmegaWorkflowRuntimeAdapterCredentialSpec[]
): OmegaRuntimeAdapterCredentialBinding[] {
  return credentials.map((credential) => compact({
    id: credential.id,
    ref: omegaWorkflowRuntimeCredentialRef(credential),
    kind: omegaWorkflowRuntimeCredentialKind(credential),
    secretRef: credential.reference,
    headerName: credential.headerName,
    required: credential.required,
    metadata: credential.metadata
  }) as OmegaRuntimeAdapterCredentialBinding);
}

export function omegaWorkflowRuntimeCredentialRef(credential: OmegaWorkflowRuntimeAdapterCredentialSpec): string {
  return credential.ref ?? `credential:${credential.id}`;
}

export function omegaWorkflowRuntimeSecretRef(credential: OmegaWorkflowRuntimeAdapterCredentialSpec): string {
  if (credential.secretRef !== undefined) {
    return credential.secretRef;
  }
  const namespace = credential.reference.namespace ?? "workflow-runtime";
  return `secret:${namespace}:${credential.reference.name}`;
}

export function omegaWorkflowRuntimeCredentialKind(
  credential: OmegaWorkflowRuntimeAdapterCredentialSpec
): OmegaRuntimeAdapterCredentialKind {
  if (credential.use === "api_key") {
    return "api_key";
  }
  if (credential.use === "header" || credential.use === "signing_secret" || credential.use === "custom") {
    return "header";
  }
  return "bearer";
}

function createOmegaWorkflowRuntimeRequiredSecretRefs(
  credentials: readonly OmegaWorkflowRuntimeAdapterCredentialSpec[]
): string[] {
  return credentials
    .filter((credential) => credential.required !== false)
    .map((credential) => omegaWorkflowRuntimeSecretRef(credential));
}

function omegaWorkflowRuntimeCredentialResolutionSummary(
  adapterId: string,
  status: OmegaWorkflowRuntimeAdapterReadinessStatus,
  total: number,
  requiredMissing: number,
  optionalMissing: number
): string {
  if (status === "ready") {
    return `Workflow runtime adapter ${adapterId} resolved ${total} credential(s).`;
  }
  if (status === "review_required") {
    return `Workflow runtime adapter ${adapterId} needs review for ${optionalMissing} optional credential(s) or lease warning(s).`;
  }
  return `Workflow runtime adapter ${adapterId} is blocked by ${requiredMissing} missing required credential(s).`;
}

function workflowRuntimeReadinessGate(readiness: OmegaRuntimeAdapterReadiness): OmegaWorkflowRuntimeAdapterConformanceGate {
  if (readiness.ready) {
    return {
      id: "readiness_ready",
      label: "Readiness",
      status: "passed",
      summary: readiness.summary,
      evidenceRefs: readiness.resolvedEvidenceRefs
    };
  }
  return {
    id: "readiness_ready",
    label: "Readiness",
    status: readiness.status === "review_required" ? "warning" : "failed",
    summary: readiness.summary,
    evidenceRefs: readiness.resolvedEvidenceRefs,
    metadata: {
      findingCount: readiness.findings.length,
      missingCredentialRefs: [...readiness.missingCredentialRefs],
      missingSecretRefs: [...readiness.missingSecretRefs],
      missingEvidenceRefs: [...readiness.missingEvidenceRefs]
    }
  };
}

function workflowRuntimeLifecycleGate(
  status: OmegaRuntimeAdapterLifecycleStatus
): OmegaWorkflowRuntimeAdapterConformanceGate {
  if (status === "promoted") {
    return {
      id: "lifecycle_promoted",
      label: "Lifecycle",
      status: "passed",
      summary: "Workflow runtime provider lifecycle is promoted."
    };
  }
  if (status === "accepted" || status === "proposed") {
    return {
      id: "lifecycle_promoted",
      label: "Lifecycle",
      status: "warning",
      summary: `Workflow runtime provider lifecycle is ${status}, not promoted.`
    };
  }
  return {
    id: "lifecycle_promoted",
    label: "Lifecycle",
    status: "failed",
    summary: `Workflow runtime provider lifecycle is ${status}.`
  };
}

function workflowRuntimeInvocationGate(
  id: string,
  label: string,
  status: OmegaRuntimeAdapterInvocationStatus,
  expectedStatuses?: readonly OmegaRuntimeAdapterInvocationStatus[]
): OmegaWorkflowRuntimeAdapterConformanceGate {
  if (expectedStatuses !== undefined && expectedStatuses.length > 0) {
    if (expectedStatuses.includes(status)) {
      return {
        id,
        label,
        status: "passed",
        summary: `${label} returned expected runtime status ${status}.`,
        metadata: {
          expectedStatuses: [...expectedStatuses]
        }
      };
    }
    return {
      id,
      label,
      status: "failed",
      summary: `${label} returned runtime status ${status}; expected ${expectedStatuses.join(" or ")}.`,
      metadata: {
        expectedStatuses: [...expectedStatuses]
      }
    };
  }
  if (status === "succeeded") {
    return {
      id,
      label,
      status: "passed",
      summary: `${label} completed successfully.`
    };
  }
  if (status === "failed" || status === "cancelled" || status === "timed_out") {
    return {
      id,
      label,
      status: "failed",
      summary: `${label} ended with runtime status ${status}.`
    };
  }
  return {
    id,
    label,
    status: "warning",
    summary: `${label} returned non-terminal runtime status ${status}.`
  };
}

function noSecretConformanceGate(
  report: Record<string, unknown>,
  forbiddenSubstrings: readonly string[]
): OmegaWorkflowRuntimeAdapterConformanceGate {
  if (forbiddenSubstrings.length === 0) {
    return {
      id: "no_secret_values",
      label: "Configured secret checks",
      status: "passed",
      summary: "No forbidden secret substrings were configured for this conformance run."
    };
  }
  const serialized = JSON.stringify(report);
  const matchCount = forbiddenSubstrings.filter((item) => item.length > 0 && serialized.includes(item)).length;
  return {
    id: "no_secret_values",
    label: "Configured secret checks",
    status: matchCount === 0 ? "passed" : "failed",
    summary: matchCount === 0
      ? "Conformance evidence does not contain configured forbidden secret substrings."
      : `Conformance evidence contains ${matchCount} configured forbidden secret substring(s).`,
    metadata: {
      checkedSubstringCount: forbiddenSubstrings.length,
      matchCount
    }
  };
}

function defaultWorkflowRuntimeOperation(
  capabilities: readonly OmegaRuntimeAdapterCapability[]
): OmegaRuntimeAdapterCapability {
  return capabilities.includes("workflow_run") ? "workflow_run" : capabilities[0] ?? "workflow_run";
}

function expectedInvocationStatuses(
  value: OmegaRuntimeAdapterInvocationStatus | readonly OmegaRuntimeAdapterInvocationStatus[] | undefined,
  defaults: readonly OmegaRuntimeAdapterInvocationStatus[]
): readonly OmegaRuntimeAdapterInvocationStatus[] {
  if (value === undefined) {
    return defaults;
  }
  return typeof value === "string" ? [value] : [...value];
}

function checkpointIdFromInvocation(invocation: OmegaRuntimeAdapterInvocation): string | undefined {
  const responseMetadata = jsonObjectFromJsonObject(invocation.metadata, "responseMetadata");
  return normalizeCheckpointId(stringFromJsonObject(responseMetadata, "terminalCheckpointId")) ??
    normalizeCheckpointId(stringFromJsonObject(invocation.metadata, "terminalCheckpointId")) ??
    checkpointIdFromRefs(invocation.artifactRefs);
}

function checkpointIdFromRefs(refs: readonly string[] | undefined): string | undefined {
  for (const ref of refs ?? []) {
    if (ref.startsWith("checkpoint:") && ref.length > "checkpoint:".length) {
      return ref.slice("checkpoint:".length);
    }
  }
  return undefined;
}

function normalizeCheckpointId(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  return value.startsWith("checkpoint:") ? value.slice("checkpoint:".length) : value;
}

function stringFromJsonObject(value: JsonObject | undefined, key: string): string | undefined {
  const item = value?.[key];
  return typeof item === "string" ? item : undefined;
}

function jsonObjectFromJsonObject(value: JsonObject | undefined, key: string): JsonObject | undefined {
  const item = value?.[key];
  return typeof item === "object" && item !== null && !Array.isArray(item) ? item : undefined;
}

function conformanceStatus(
  gates: readonly OmegaWorkflowRuntimeAdapterConformanceGate[]
): OmegaWorkflowRuntimeAdapterConformanceStatus {
  if (gates.some((gate) => gate.status === "failed")) {
    return "failed";
  }
  if (gates.some((gate) => gate.status === "warning" || gate.status === "skipped")) {
    return "warning";
  }
  return "passed";
}

function workflowRuntimeConformanceSummary(
  adapterId: string,
  status: OmegaWorkflowRuntimeAdapterConformanceStatus
): string {
  if (status === "passed") {
    return `Workflow runtime provider ${adapterId} passed conformance.`;
  }
  if (status === "warning") {
    return `Workflow runtime provider ${adapterId} passed with warnings.`;
  }
  return `Workflow runtime provider ${adapterId} failed conformance.`;
}

function workflowRuntimeConformanceReleaseMetadata(
  report: OmegaWorkflowRuntimeAdapterConformanceReport,
  failedGates: number,
  warningGates: number,
  skippedGates: number
): JsonObject {
  const manifest = report.manifest.manifest;
  return compact({
    adapterId: report.adapterId,
    providerId: manifest.adapterFamily ?? report.adapterId,
    package: stringFromJsonObject(report.metadata, "concreteProviderPackage"),
    adapterFamily: stringFromJsonObject(report.metadata, "adapterFamily") ?? manifest.adapterFamily,
    protocols: [...manifest.runtimeProtocols],
    modalities: [...manifest.modalities],
    capabilities: [...manifest.capabilities],
    gates: report.gates.length,
    passedGates: report.gates.filter((gate) => gate.status === "passed").length,
    failedGates,
    warningGates,
    skippedGates,
    failedGateIds: report.gates.filter((gate) => gate.status === "failed").map((gate) => gate.id),
    warningGateIds: report.gates.filter((gate) => gate.status === "warning").map((gate) => gate.id),
    skippedGateIds: report.gates.filter((gate) => gate.status === "skipped").map((gate) => gate.id),
    gateFindings: report.gates
      .filter((gate) => gate.status !== "passed")
      .map((gate) => compact({
        id: gate.id,
        label: gate.label,
        status: gate.status,
        summary: gate.summary
      } as Record<string, unknown>)),
    registryPayloadValidated: report.registryPayloadValidated,
    registryPayloadManifests: report.registryPayload.manifests.length,
    registryPayloadReadiness: report.registryPayload.readiness.length,
    registryPayloadLifecycle: report.registryPayload.lifecycle.length,
    invocationRecords: report.registryPayload.invocations?.length ?? 0,
    invocationStatus: report.invocation?.record.status,
    pollStatus: report.poll?.record.status,
    resumeStatus: report.resume?.record.status,
    resumePollStatus: report.resumePoll?.record.status,
    readinessStatus: report.readiness.status,
    lifecycleStatus: report.lifecycle.status,
    noSecretGate: report.gates.find((gate) => gate.id === "no_secret_values")?.status
  } as Record<string, unknown>) as JsonObject;
}

function workflowRuntimeConformanceDispatchWithProvider(
  value: false | OmegaWorkflowRuntimeAdapterConformanceDispatchOptions | undefined,
  provider: OmegaSecretProvider | undefined
): false | OmegaWorkflowRuntimeAdapterConformanceDispatchOptions | undefined {
  if (value === false || value === undefined || provider === undefined || value.credentialProvider !== undefined) {
    return value;
  }
  return { ...value, credentialProvider: provider };
}

function workflowRuntimeConformancePollWithProvider(
  value: false | OmegaWorkflowRuntimeAdapterConformancePollOptions | undefined,
  provider: OmegaSecretProvider | undefined
): false | OmegaWorkflowRuntimeAdapterConformancePollOptions | undefined {
  if (value === false || value === undefined || provider === undefined || value.credentialProvider !== undefined) {
    return value;
  }
  return { ...value, credentialProvider: provider };
}

function workflowRuntimeConformanceResumeWithProvider(
  value: false | OmegaWorkflowRuntimeAdapterConformanceResumeOptions | undefined,
  provider: OmegaSecretProvider | undefined
): false | OmegaWorkflowRuntimeAdapterConformanceResumeOptions | undefined {
  if (value === false || value === undefined || provider === undefined || value.credentialProvider !== undefined) {
    return value;
  }
  return { ...value, credentialProvider: provider };
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter((value) => value.length > 0)));
}

function mergedHeaders(
  base: Readonly<Record<string, string>> | undefined,
  own: Readonly<Record<string, string>> | undefined
): Record<string, string> | undefined {
  return base === undefined && own === undefined ? undefined : { ...(base ?? {}), ...(own ?? {}) };
}

function mergeJsonObjects(...values: Array<JsonObject | undefined>): JsonObject {
  return compact(Object.assign({}, ...values.filter((value): value is JsonObject => value !== undefined)) as Record<string, unknown>) as JsonObject;
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

// Known issue #80: the default release evidence fingerprint is the sha256 of the report's canonical JSON. Imported
// last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { omegaEvidenceDigest } from "@omega/core";
