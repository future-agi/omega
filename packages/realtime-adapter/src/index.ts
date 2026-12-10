import {
  createOmegaEvidenceProofReceipt,
  createRealtimeTransportBindingFromAdapterObjects,
  evaluateOmegaSecretLeasePolicy,
  InMemoryRealtimeEventSink,
  OmegaRealtimeSession,
  resolveOmegaSecretReference
} from "@omega/core";
import type {
  AgentReleaseEvidence,
  AgentSpec,
  JsonObject,
  OmegaEvidenceProofReceipt,
  OmegaPortableTraceReplayExecutorContext,
  OmegaPortableTraceReplayRealtimeDriver,
  OmegaPortableTraceReplayRealtimeDriverRun,
  OmegaPortableTraceReplayRealtimeDriverRunInput,
  OmegaRuntime,
  OmegaSecretLeasePolicy,
  OmegaSecretLeasePolicyEvaluation,
  OmegaSecretProvider,
  OmegaSecretReference,
  OmegaSecretResolutionEvidence,
  OmegaSecretResolutionStatus,
  RealtimeAppendOptions,
  RealtimeCommitOptions,
  RealtimeEvent,
  RealtimeInput,
  RealtimeInterruptOptions,
  RealtimeRecordingMode,
  RealtimeRoomMediaKind,
  RealtimeServerDispatchMetadata,
  RealtimeServerJobMetadata,
  RealtimeTransportStatsRecordOptions,
  RealtimeTransportStatsSnapshot,
  RealtimeTransportAdapterObjectBindingOptions,
  RealtimeTransportBinding,
  RealtimeTransportCapabilities,
  RealtimeTransportDescriptor,
  RealtimeTransportInterruptResult,
  RealtimeTransportProtocol,
  RealtimeTransportRuntime,
  RealtimeTransportStatsPollResult,
  RealtimeTurnHandlingOptions,
  RealtimeTurnSignal
} from "@omega/core";
import { realtimeCapabilityEvidenceGates, realtimeCapabilityGatesNotRun, realtimeStoppedRunReason } from "./capability-evidence.js";
import type { OmegaRealtimeCapabilityProbes, OmegaRealtimeProtocolProbes } from "./capability-evidence.js";

export {
  createOmegaRealtimeDataChannelProbe,
  createOmegaRealtimeMediaFrameProbe,
  DEFAULT_OMEGA_REALTIME_CONFORMANCE_PROBE_TIMEOUT_MS,
  OMEGA_REALTIME_CAPABILITY_NAMES
} from "./capability-evidence.js";
export type {
  OmegaRealtimeCapabilityName,
  OmegaRealtimeCapabilityProbes,
  OmegaRealtimeConformanceProbe,
  OmegaRealtimeConformanceProbeContext,
  OmegaRealtimeConformanceProbeResult,
  OmegaRealtimeConformanceProbeTarget,
  OmegaRealtimeDataChannelProbeOptions,
  OmegaRealtimeMediaFrameProbeOptions,
  OmegaRealtimeProtocolProbes
} from "./capability-evidence.js";

export type OmegaRealtimeAdapterCredentialUse =
  | "api_key"
  | "api_secret"
  | "access_token"
  | "signing_secret"
  | "sip_username"
  | "sip_password"
  | "project_id"
  | "region"
  | "custom";

export type OmegaRealtimeAdapterReadinessStatus = "ready" | "review_required" | "blocked";

export interface OmegaRealtimeAdapterCredentialSpec {
  readonly id: string;
  readonly use: OmegaRealtimeAdapterCredentialUse;
  readonly reference: OmegaSecretReference;
  readonly required?: boolean;
  readonly metadata?: JsonObject;
}

export interface OmegaRealtimeAdapterConfig {
  readonly id: string;
  readonly name?: string;
  readonly provider?: string;
  readonly runtimes?: readonly RealtimeTransportRuntime[];
  readonly protocols?: readonly RealtimeTransportProtocol[];
  readonly capabilities?: Partial<RealtimeTransportCapabilities>;
  readonly credentials?: readonly OmegaRealtimeAdapterCredentialSpec[];
  readonly credentialLeasePolicy?: OmegaSecretLeasePolicy;
  readonly metadata?: JsonObject;
}

export interface OmegaRealtimeAdapterCredentialRecord {
  readonly id: string;
  readonly use: OmegaRealtimeAdapterCredentialUse;
  readonly required: boolean;
  readonly status: OmegaSecretResolutionStatus;
  readonly present: boolean;
  readonly evidence: OmegaSecretResolutionEvidence;
  readonly metadata?: JsonObject;
}

export interface OmegaRealtimeAdapterCredentialResolution {
  readonly adapterId: string;
  readonly status: OmegaRealtimeAdapterReadinessStatus;
  readonly values: Readonly<Record<string, string>>;
  readonly records: readonly OmegaRealtimeAdapterCredentialRecord[];
  readonly evidence: readonly OmegaSecretResolutionEvidence[];
  readonly leaseEvaluation: OmegaSecretLeasePolicyEvaluation;
  readonly requiredCredentialIds: readonly string[];
  readonly optionalMissingCredentialIds: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRealtimeAdapterBindingOptions
  extends Omit<RealtimeTransportAdapterObjectBindingOptions, "metadata"> {
  readonly credentialResolution?: OmegaRealtimeAdapterCredentialResolution;
  readonly metadata?: JsonObject;
}

export interface OmegaRealtimeProviderAdapter {
  readonly id: string;
  readonly descriptor: RealtimeTransportDescriptor;
  readonly credentials: readonly OmegaRealtimeAdapterCredentialSpec[];
  resolveCredentials(
    provider: OmegaSecretProvider,
    options?: OmegaRealtimeAdapterCredentialResolutionOptions
  ): Promise<OmegaRealtimeAdapterCredentialResolution>;
  createBinding(options: OmegaRealtimeAdapterBindingOptions): RealtimeTransportBinding;
}

export interface OmegaRealtimeAdapterCredentialResolutionOptions {
  readonly resolvedAt?: string;
  readonly evaluatedAt?: string;
}

/**
 * `unverified`: a declared capability or protocol that no probe exercised. It is never `passed`, and a
 * run with one is `unverified` (or `failed`), so it is not ready.
 */
export type OmegaRealtimeAdapterConformanceGateStatus = "passed" | "warning" | "failed" | "skipped" | "unverified";
/** `failed` beats `unverified`, which beats `warning`; only `passed` is ready. */
export type OmegaRealtimeAdapterConformanceStatus = "passed" | "warning" | "unverified" | "failed";

export interface OmegaRealtimeAdapterConformanceGate {
  readonly id: string;
  readonly label: string;
  readonly status: OmegaRealtimeAdapterConformanceGateStatus;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRealtimeAdapterConformanceStatsOptions {
  readonly minSamples?: number;
}

export interface OmegaRealtimeAdapterConformanceInterruptOptions {
  readonly reason?: string;
  readonly expectedSinkIds?: readonly string[];
}

export interface OmegaRealtimeAdapterConformanceOptions {
  readonly descriptor: RealtimeTransportDescriptor;
  readonly credentialResolution?: OmegaRealtimeAdapterCredentialResolution;
  readonly binding?: RealtimeTransportBinding;
  /**
   * The protocols the descriptor must list. Without it the descriptor is held to `webrtc`, `sip` and `data-channel`;
   * one that lists fewer is held to the protocols its capability flags imply (`browserClient` means `webrtc` or
   * `websocket`, `telephony` means `sip` or `pstn`). The gate fails when a capability the descriptor sets itself lacks its transport, and
   * warns when the capability is true only by the adapter's default, or when none of the three is declared. Pass `[]`
   * to require none.
   */
  readonly requiredProtocols?: readonly RealtimeTransportProtocol[];
  /**
   * The runtimes the descriptor must list. `runtime_coverage` compares this list with the descriptor's
   * own `runtimes` and nothing more: no probe runs for a runtime, so a declared runtime is a claim the
   * kit does not exercise. Without it the descriptor is held to `browser`, `server` and `telephony`; one that
   * lists fewer is held to the runtimes its capability flags imply (`browserClient` means `browser`, `telephony`
   * means `telephony`, `serverWorkers` means `server`). The gate fails when a capability the descriptor sets itself lacks its runtime, and
   * warns when the capability is true only by the adapter's default, or when none of the three is declared. Pass `[]`
   * to require none.
   */
  readonly requiredRuntimes?: readonly RealtimeTransportRuntime[];
  readonly requiredCapabilities?: readonly (keyof RealtimeTransportCapabilities)[];
  readonly requireReadyCredentials?: boolean;
  /**
   * The fewest media sources of `requiredMediaKind` the binding must carry (`media_sources`). A run with
   * no binding fails `media_sources` when this is above 0. A run whose `media_sources` fails stops there:
   * it polls no stats, sends no interrupt and runs no probe, and every probe gate says so in `metadata.stoppedAt`. @default 0
   */
  readonly requiredMediaSources?: number;
  /**
   * Which of the binding's media sources `requiredMediaSources` counts: `"audio"` or `"video"` counts
   * the sources of that kind (a source's own `kind`, else its track's), `"any"` counts every source.
   * @default "any"
   */
  readonly requiredMediaKind?: RealtimeRoomMediaKind | "any";
  readonly requiredStatsPollers?: number;
  readonly requiredInterruptSinks?: number;
  readonly stats?: false | OmegaRealtimeAdapterConformanceStatsOptions;
  readonly interrupt?: false | OmegaRealtimeAdapterConformanceInterruptOptions;
  readonly forbiddenSubstrings?: readonly string[];
  /**
   * Executable evidence for each capability the descriptor declares `true`, keyed by capability. Each
   * declared capability gets a `capability_probe:<name>` gate: `passed` when its probe returns `ok: true`,
   * `failed` when it returns `ok: false`, throws or times out, and `unverified` when there is no probe.
   * Without a probe, `interruptionSignals` takes the run's own `interrupt_propagation` gate: passed when
   * the interrupt reached the binding's sinks, failed when it did not or threw (including a binding with
   * no interrupt sink while `requiredInterruptSinks` is above 0), and `unverified` when that gate was
   * skipped (`interrupt: false`, or no sink and none required).
   */
  readonly capabilityProbes?: OmegaRealtimeCapabilityProbes;
  /** The same for each protocol the descriptor lists: a `protocol_probe:<name>` gate per protocol. */
  readonly protocolProbes?: OmegaRealtimeProtocolProbes;
  /**
   * How long one probe may run before its gate fails, in milliseconds. A value that is not a positive
   * number means the default. @default 10000
   */
  readonly probeTimeoutMs?: number;
  readonly checkedAt?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRealtimeAdapterConformanceBindingEvidence {
  readonly mediaSourceCount: number;
  readonly statsPollerCount: number;
  readonly interruptSinkCount: number;
  readonly subscriptionCount: number;
  readonly metadata?: JsonObject;
}

export interface OmegaRealtimeAdapterConformanceReport {
  readonly id: string;
  readonly adapterId: string;
  readonly status: OmegaRealtimeAdapterConformanceStatus;
  readonly checkedAt: string;
  readonly descriptor: RealtimeTransportDescriptor;
  readonly credentialResolution?: OmegaRealtimeAdapterCredentialResolution;
  readonly binding?: OmegaRealtimeAdapterConformanceBindingEvidence;
  readonly stats?: readonly RealtimeTransportStatsPollResult[];
  readonly interrupt?: RealtimeTransportInterruptResult;
  readonly gates: readonly OmegaRealtimeAdapterConformanceGate[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRealtimeAdapterConformanceReleaseEvidenceOptions {
  readonly id?: string;
  readonly uri?: string;
  readonly fingerprint?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRealtimeAdapterConformanceProofReceiptOptions {
  readonly surface?: string;
  readonly generatedAt?: string;
  readonly metadata?: JsonObject;
  readonly evidenceRefs?: Readonly<Record<string, readonly string[]>>;
}

export const OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL = "omega-realtime-provider-conformance-kit/v0" as const;

export interface OmegaRealtimeProviderConformanceKitBindingFactoryInput {
  readonly provider: OmegaRealtimeProviderAdapter;
  readonly credentialResolution?: OmegaRealtimeAdapterCredentialResolution | undefined;
}

export interface OmegaRealtimeProviderConformanceKitOptions
  extends Omit<OmegaRealtimeAdapterConformanceOptions, "descriptor" | "credentialResolution" | "binding" | "metadata"> {
  readonly provider: OmegaRealtimeProviderAdapter;
  readonly secretProvider?: OmegaSecretProvider | undefined;
  readonly credentialResolution?: OmegaRealtimeAdapterCredentialResolution | undefined;
  readonly credentialOptions?: OmegaRealtimeAdapterCredentialResolutionOptions | undefined;
  readonly binding?: RealtimeTransportBinding | undefined;
  /** Builds the run's binding when there is no `binding`. When the run ends, whether it passed, failed or threw, the kit calls `stop()` on the binding it built, which ends the media subscriptions the binding started; a `binding` you pass keeps running. */
  readonly bindingFactory?: (input: OmegaRealtimeProviderConformanceKitBindingFactoryInput) =>
    Promise<RealtimeTransportBinding> | RealtimeTransportBinding;
  readonly releaseEvidence?: OmegaRealtimeAdapterConformanceReleaseEvidenceOptions | undefined;
  readonly proofReceipt?: OmegaRealtimeAdapterConformanceProofReceiptOptions | undefined;
  readonly packageId?: string | undefined;
  readonly adapterFamily?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface OmegaRealtimeProviderConformanceKitResult {
  readonly protocol: typeof OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL;
  readonly adapterId: string;
  readonly providerId: string;
  readonly checkedAt: string;
  readonly status: OmegaRealtimeAdapterConformanceStatus;
  readonly ready: boolean;
  readonly credentialStatus?: OmegaRealtimeAdapterReadinessStatus | undefined;
  readonly report: OmegaRealtimeAdapterConformanceReport;
  readonly releaseEvidence: AgentReleaseEvidence;
  readonly proofReceipt: OmegaEvidenceProofReceipt;
  readonly summary: JsonObject;
  readonly metadata?: JsonObject | undefined;
}

export const OMEGA_REALTIME_SESSION_PORTABLE_REPLAY_DRIVER_PROTOCOL = "omega-realtime-session-portable-replay-driver/v0" as const;

export type OmegaRealtimePortableReplayStepKind =
  | "start"
  | "append_input"
  | "turn_signal"
  | "transport_stats"
  | "commit_turn"
  | "interrupt"
  | "clear_input"
  | "close";

export interface OmegaRealtimePortableReplayInput {
  readonly input: RealtimeInput;
  readonly source?: RealtimeAppendOptions["source"];
  readonly metadata?: JsonObject;
  readonly commit?: boolean;
  readonly commitMetadata?: JsonObject;
}

export interface OmegaRealtimePortableReplayStartStep {
  readonly kind: "start";
}

export interface OmegaRealtimePortableReplayAppendInputStep extends OmegaRealtimePortableReplayInput {
  readonly kind: "append_input";
}

export interface OmegaRealtimePortableReplayTurnSignalStep {
  readonly kind: "turn_signal";
  readonly signal: RealtimeTurnSignal;
}

export interface OmegaRealtimePortableReplayTransportStatsStep {
  readonly kind: "transport_stats";
  readonly stats: RealtimeTransportStatsSnapshot | readonly RealtimeTransportStatsSnapshot[];
  readonly source?: RealtimeTransportStatsRecordOptions["source"];
  readonly metadata?: JsonObject;
}

export interface OmegaRealtimePortableReplayCommitTurnStep {
  readonly kind: "commit_turn";
  readonly metadata?: JsonObject;
}

export interface OmegaRealtimePortableReplayInterruptStep extends RealtimeInterruptOptions {
  readonly kind: "interrupt";
}

export interface OmegaRealtimePortableReplayClearInputStep {
  readonly kind: "clear_input";
  readonly reason?: string;
}

export interface OmegaRealtimePortableReplayCloseStep {
  readonly kind: "close";
  readonly reason?: string;
}

export type OmegaRealtimePortableReplayStep =
  | OmegaRealtimePortableReplayStartStep
  | OmegaRealtimePortableReplayAppendInputStep
  | OmegaRealtimePortableReplayTurnSignalStep
  | OmegaRealtimePortableReplayTransportStatsStep
  | OmegaRealtimePortableReplayCommitTurnStep
  | OmegaRealtimePortableReplayInterruptStep
  | OmegaRealtimePortableReplayClearInputStep
  | OmegaRealtimePortableReplayCloseStep;

export interface OmegaRealtimeSessionPortableReplayDriverOptions {
  readonly id?: string;
  readonly agent: AgentSpec;
  readonly runtime?: OmegaRuntime;
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly metadata?: JsonObject;
  readonly transport?: RealtimeTransportDescriptor;
  readonly dispatch?: RealtimeServerDispatchMetadata;
  readonly job?: RealtimeServerJobMetadata;
  readonly transportStats?: readonly RealtimeTransportStatsSnapshot[];
  readonly turnHandling?: RealtimeTurnHandlingOptions;
  readonly recordingMode?: RealtimeRecordingMode;
  readonly inputs?: readonly OmegaRealtimePortableReplayInput[];
  readonly steps?: readonly OmegaRealtimePortableReplayStep[];
  readonly autoStart?: boolean;
  readonly commitAfterEachInput?: boolean;
  readonly closeOnComplete?: boolean;
  readonly closeReason?: string;
  readonly evidenceRefs?: readonly string[];
  readonly defaultAppendSource?: RealtimeAppendOptions["source"];
  readonly defaultAppendMetadata?: JsonObject;
  readonly defaultCommitMetadata?: JsonObject;
  readonly proofReceipt?: {
    readonly surface?: string;
    readonly generatedAt?: string;
    readonly metadata?: JsonObject;
  };
}

const DEFAULT_REALTIME_ADAPTER_CAPABILITIES: RealtimeTransportCapabilities = {
  audio: true,
  video: true,
  text: true,
  data: true,
  duplex: true,
  browserClient: true,
  serverWorkers: true,
  telephony: true,
  recording: true,
  ingress: true,
  egress: true,
  handoff: true,
  interruptionSignals: true
};

const DEFAULT_REALTIME_ADAPTER_RUNTIMES: readonly RealtimeTransportRuntime[] = ["browser", "server", "telephony"];
const DEFAULT_REALTIME_ADAPTER_PROTOCOLS: readonly RealtimeTransportProtocol[] = ["webrtc", "sip", "data-channel"];
/** What every realtime provider must carry, web or phone: no `video`, which a phone line has none of. */
const DEFAULT_REALTIME_CONFORMANCE_CAPABILITIES: readonly (keyof RealtimeTransportCapabilities)[] = [
  "audio", "text", "data", "duplex", "interruptionSignals"
];
/**
 * A credential value of this many characters or more is matched anywhere in a string. A shorter one is matched
 * where it stands as a whole token: not preceded or followed by a letter, digit or underscore. A plain substring
 * match of a one- or two-character value would rewrite ordinary words ("passed" -> "pa[redacted]ed"),
 * including gate statuses, which then fail proof-receipt validation.
 */
const MIN_SUBSTRING_REDACTION_LENGTH = 8;
/**
 * A value of fewer characters than this (one or two) is too short to prove anything: it is still redacted from
 * provider-supplied strings, but the `no_secret_values` gate reports `warning`, never `failed`, because of it.
 * A value of this many characters up to MIN_SUBSTRING_REDACTION_LENGTH - 1 fails the gate on a whole-token match.
 */
const MIN_GATE_FAILING_SECRET_LENGTH = 3;
/** Report fields the kit makes itself: a gate's status enum, report and gate ids, gate labels. A short value never rewrites them. */
const REALTIME_SHORT_SECRET_EXEMPT_KEYS: ReadonlySet<string> = new Set(["status", "id", "label"]);
/**
 * Gate `metadata` keys whose strings the kit writes itself (protocol, runtime and capability names, probe target
 * and source, requirement source, stop point, lease status). Provider- or run-supplied gate metadata (sink ids,
 * credential ids, probe `evidence`) is not listed, so a short value is still scanned in it.
 */
const REALTIME_KIT_GATE_METADATA_KEYS: ReadonlySet<string> = new Set([
  "requiredProtocols", "observedProtocols", "missingProtocols", "requiredRuntimes", "observedRuntimes", "missingRuntimes",
  "requiredCapabilities", "missingCapabilities", "requirementSource", "kind", "target", "name", "source", "stoppedAt",
  "verification", "leaseStatus", "status", "missing"
]);

/**
 * True when the kit itself wrote the string at `path` (object keys from the report root, array indexes left out):
 * ids, labels and statuses; the report `summary` and each gate's `summary`; the kit-authored gate metadata keys above;
 * and `metadata.conformanceKitProtocol`. These are not scanned for values shorter than MIN_SUBSTRING_REDACTION_LENGTH.
 */
function isRealtimeKitAuthored(path: readonly string[]): boolean {
  const last = path[path.length - 1];
  if (last !== undefined && REALTIME_SHORT_SECRET_EXEMPT_KEYS.has(last)) return true;
  const joined = path.join(".");
  if (joined === "summary" || joined === "gates.summary" || joined === "metadata.conformanceKitProtocol") return true;
  return path[0] === "gates" && path[1] === "metadata" && path.length >= 3 && REALTIME_KIT_GATE_METADATA_KEYS.has(path[2]!);
}

function isRealtimeWordCharacter(code: number | undefined): boolean {
  return code !== undefined && ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95);
}

/** The start of the first place `secret` stands in `text` at or after `from`: anywhere for a long value, as a whole token for a short one. -1 when none. */
function findRealtimeSecret(text: string, secret: string, from: number): number {
  let at = text.indexOf(secret, from);
  if (secret.length >= MIN_SUBSTRING_REDACTION_LENGTH) return at;
  while (at >= 0) {
    if (!isRealtimeWordCharacter(text.charCodeAt(at - 1) || undefined) && !isRealtimeWordCharacter(text.charCodeAt(at + secret.length) || undefined)) return at;
    at = text.indexOf(secret, at + 1);
  }
  return -1;
}

/** `text` with each credential value replaced: long ones anywhere, short ones as whole tokens, longest first. `include: "long"` skips short ones. */
function redactRealtimeSecretText(text: string, secrets: readonly string[], include: "all" | "long"): string {
  const ordered = [...new Set(secrets.filter((item) => item.length > 0 && (include === "all" || item.length >= MIN_SUBSTRING_REDACTION_LENGTH)))]
    .sort((left, right) => right.length - left.length);
  let redacted = text;
  for (const secret of ordered) {
    let out = "";
    let from = 0;
    for (let at = findRealtimeSecret(redacted, secret, 0); at >= 0; at = findRealtimeSecret(redacted, secret, from)) {
      out += redacted.slice(from, at) + "[redacted]";
      from = at + secret.length;
    }
    redacted = from === 0 ? redacted : out + redacted.slice(from);
  }
  return redacted;
}

export function createOmegaRealtimeProviderAdapter(config: OmegaRealtimeAdapterConfig): OmegaRealtimeProviderAdapter {
  const descriptor = createOmegaRealtimeAdapterDescriptor(config);
  const credentials = [...(config.credentials ?? [])];
  return {
    id: config.id,
    descriptor,
    credentials,
    resolveCredentials(provider, options) {
      return resolveOmegaRealtimeAdapterCredentials(config, provider, options);
    },
    createBinding(options) {
      return createOmegaRealtimeAdapterBinding(config, options);
    }
  };
}

export function createOmegaRealtimeAdapterDescriptor(config: OmegaRealtimeAdapterConfig): RealtimeTransportDescriptor {
  const capabilities = {
    ...DEFAULT_REALTIME_ADAPTER_CAPABILITIES,
    ...(config.capabilities ?? {})
  };
  return {
    id: config.id,
    name: config.name ?? config.id,
    provider: config.provider ?? "omega-realtime-adapter",
    runtimes: [...(config.runtimes ?? DEFAULT_REALTIME_ADAPTER_RUNTIMES)],
    protocols: [...(config.protocols ?? DEFAULT_REALTIME_ADAPTER_PROTOCOLS)],
    capabilities,
    ...(requiredCredentialNames(config).length ? { requiredEnv: requiredCredentialNames(config) } : {}),
    metadata: adapterDescriptorMetadata(config)
  };
}

export async function resolveOmegaRealtimeAdapterCredentials(
  config: OmegaRealtimeAdapterConfig,
  provider: OmegaSecretProvider,
  options: OmegaRealtimeAdapterCredentialResolutionOptions = {}
): Promise<OmegaRealtimeAdapterCredentialResolution> {
  const records: OmegaRealtimeAdapterCredentialRecord[] = [];
  const values: Record<string, string> = {};
  for (const credential of config.credentials ?? []) {
    const resolution = await resolveOmegaSecretReference(provider, credential.reference, {
      ...(options.resolvedAt !== undefined ? { resolvedAt: options.resolvedAt } : {})
    });
    if (resolution.value !== undefined) {
      values[credential.id] = resolution.value;
    }
    records.push({
      id: credential.id,
      use: credential.use,
      required: credential.required !== false,
      status: resolution.evidence.status,
      present: resolution.value !== undefined,
      evidence: resolution.evidence,
      ...(credential.metadata !== undefined ? { metadata: credential.metadata } : {})
    });
  }

  const requiredRecords = records.filter((record) => record.required);
  const optionalMissing = records
    .filter((record) => !record.required && record.status !== "resolved")
    .map((record) => record.id);
  const leaseEvidence = [
    ...requiredRecords.map((record) => record.evidence),
    ...records.filter((record) => !record.required && record.status === "resolved").map((record) => record.evidence)
  ];
  const leaseEvaluation = evaluateOmegaSecretLeasePolicy(leaseEvidence, {
    ...(config.credentialLeasePolicy ?? {}),
    metadata: mergeJsonObjects(config.credentialLeasePolicy?.metadata, {
      adapterId: config.id,
      optionalMissingCredentialIds: optionalMissing
    })
  }, {
    ...(options.evaluatedAt !== undefined ? { evaluatedAt: options.evaluatedAt } : {})
  });
  const requiredMissing = requiredRecords.filter((record) => record.status !== "resolved");
  const status = requiredMissing.length > 0 || leaseEvaluation.status === "blocked"
    ? "blocked"
    : optionalMissing.length > 0 || leaseEvaluation.status === "review_required"
      ? "review_required"
      : "ready";
  return {
    adapterId: config.id,
    status,
    values,
    records,
    evidence: records.map((record) => record.evidence),
    leaseEvaluation,
    requiredCredentialIds: requiredRecords.map((record) => record.id),
    optionalMissingCredentialIds: optionalMissing,
    summary: realtimeAdapterCredentialSummary(config.id, status, records.length, requiredMissing.length, optionalMissing.length),
    metadata: adapterCredentialResolutionMetadata(config, records, optionalMissing)
  };
}

export function createOmegaRealtimeAdapterBinding(
  config: OmegaRealtimeAdapterConfig,
  options: OmegaRealtimeAdapterBindingOptions
): RealtimeTransportBinding {
  const metadata = mergeJsonObjects(
    realtimeAdapterBindingMetadata(config, options.credentialResolution),
    config.metadata,
    options.metadata
  );
  return createRealtimeTransportBindingFromAdapterObjects({
    adapter: options.adapter,
    ...(options.peer !== undefined ? { peer: options.peer } : {}),
    ...(options.call !== undefined ? { call: options.call } : {}),
    ...(options.tracks !== undefined ? { tracks: options.tracks } : {}),
    ...(options.frameSources !== undefined ? { frameSources: options.frameSources } : {}),
    ...(options.statsPollers !== undefined ? { statsPollers: options.statsPollers } : {}),
    ...(options.interruptControllers !== undefined ? {
      interruptControllers: options.interruptControllers.map((controller) => ({
        ...(controller.id !== undefined ? { id: controller.id } : {}),
        ...(controller.peer !== undefined ? { peer: controller.peer } : {}),
        ...(controller.call !== undefined ? { call: controller.call } : {}),
        metadata: mergeJsonObjects(metadata, controller.metadata),
        interrupt: controller.interrupt.bind(controller)
      }))
    } : {}),
    ...(options.autoStartMedia !== undefined ? { autoStartMedia: options.autoStartMedia } : {}),
    metadata
  });
}

export function createOmegaRealtimeSessionPortableReplayDriver(
  options: OmegaRealtimeSessionPortableReplayDriverOptions
): OmegaPortableTraceReplayRealtimeDriver {
  const driverId = options.id ?? `omega_realtime_session_portable_driver_${options.agent.id}`;
  const driverEvidenceRefs = uniqueStrings([
    ...(options.evidenceRefs ?? []),
    `realtime-driver:${driverId}`,
    `agent:${options.agent.id}`,
    ...(options.transport !== undefined ? [`realtime-transport:${options.transport.id}`] : [])
  ]);
  return {
    id: driverId,
    evidenceRefs: driverEvidenceRefs,
    async run(
      input: OmegaPortableTraceReplayRealtimeDriverRunInput,
      context: OmegaPortableTraceReplayExecutorContext
    ): Promise<OmegaPortableTraceReplayRealtimeDriverRun> {
      return runOmegaRealtimeSessionPortableReplayDriver(driverId, driverEvidenceRefs, options, input, context);
    }
  };
}

export async function runOmegaRealtimeAdapterConformance(
  options: OmegaRealtimeAdapterConformanceOptions
): Promise<OmegaRealtimeAdapterConformanceReport> {
  const checkedAt = options.checkedAt ?? new Date().toISOString();
  const descriptor = options.descriptor;
  const gates: OmegaRealtimeAdapterConformanceGate[] = [];
  const secretSubstrings = realtimeConformanceForbiddenSubstrings(
    options.credentialResolution,
    options.forbiddenSubstrings ?? []
  );
  // Gate summaries are the kit's wording and are not scanned for short values, so text a provider supplied
  // (a thrown error, a probe's summary) is redacted before it goes into one.
  const providerText = (text: string) => redactRealtimeSecretText(text, secretSubstrings, "all");
  gates.push(realtimeDescriptorGate(descriptor));
  // Without explicit requirements a descriptor is held to the room's full transport set. One that declares
  // less (a web-only or phone-only provider) is held to the transports its own capability flags imply
  // (`requirementSource: "capabilities"`), and fails when it declares a capability without them.
  gates.push(realtimeProtocolGate(descriptor, options.requiredProtocols));
  gates.push(realtimeRuntimeGate(descriptor, options.requiredRuntimes));
  gates.push(realtimeCapabilitiesGate(descriptor, options.requiredCapabilities ?? DEFAULT_REALTIME_CONFORMANCE_CAPABILITIES));
  gates.push(realtimeCredentialGate(descriptor, options.credentialResolution, options.requireReadyCredentials ?? false));
  const credentialEvidence = options.credentialResolution !== undefined
    ? redactedRealtimeCredentialResolution(options.credentialResolution)
    : undefined;

  const bindingEvidence = options.binding !== undefined ? realtimeBindingEvidence(options.binding) : undefined;
  if (options.binding === undefined) {
    gates.push({
      id: "binding_present",
      label: "Binding",
      status: "skipped",
      summary: "Realtime binding evidence was not provided."
    });
    // A required media source cannot be in a binding that is not there: that fails, as a required
    // stats poller does, instead of leaving the requirement unchecked.
    if ((options.requiredMediaSources ?? 0) > 0) {
      gates.push(realtimeMissingBindingMediaGate(options.requiredMediaSources ?? 0, options.requiredMediaKind ?? "any"));
    }
  } else {
    gates.push(realtimeBindingGate(bindingEvidence!));
    gates.push(realtimeMediaSourcesGate(options.binding, options.requiredMediaSources ?? 0, options.requiredMediaKind ?? "any"));
    gates.push(realtimeCountGate("stats_pollers", "Stats Pollers", bindingEvidence!.statsPollerCount, options.requiredStatsPollers ?? 0));
    gates.push(realtimeCountGate("interrupt_sinks", "Interrupt Sinks", bindingEvidence!.interruptSinkCount, options.requiredInterruptSinks ?? 0));
  }
  // Without a media source it requires, the run stops here, before it serves: no stats poll, no interrupt
  // and no probe, so a SIP probe places no call.
  const stoppedAt = gates.some((gate) => gate.id === "media_sources" && gate.status === "failed") ? "media_sources" : undefined;

  let statsEvidence: readonly RealtimeTransportStatsPollResult[] | undefined;
  if (options.stats === false) {
    gates.push({
      id: "transport_stats",
      label: "Transport Stats",
      status: "skipped",
      summary: "Realtime transport stats polling was skipped by conformance options."
    });
  } else if (options.binding === undefined || options.binding.statsPollers.length === 0) {
    gates.push({
      id: "transport_stats",
      label: "Transport Stats",
      status: (options.requiredStatsPollers ?? 0) > 0 ? "failed" : "skipped",
      summary: "Realtime transport stats evidence was not available."
    });
  } else if (stoppedAt !== undefined) {
    gates.push(realtimeNotRunGate("transport_stats", "Transport Stats", stoppedAt));
  } else {
    let pollError: unknown;
    try {
      statsEvidence = await options.binding.pollTransportStats();
    } catch (error) {
      pollError = error;
    }
    if (statsEvidence === undefined) {
      // A poller that throws is a failed gate in the report, not a crashed run.
      gates.push({
        id: "transport_stats",
        label: "Transport Stats",
        status: "failed",
        summary: `Realtime transport stats polling threw: ${providerText(errorText(pollError))}.`
      });
    }
  }
  if (statsEvidence !== undefined) {
    const sampleCount = statsEvidence.reduce((sum, result) => sum + result.sampleCount, 0);
    const minSamples = (options.stats === false ? undefined : options.stats?.minSamples) ?? 1;
    gates.push({
      id: "transport_stats",
      label: "Transport Stats",
      status: sampleCount >= minSamples ? "passed" : "failed",
      summary: sampleCount >= minSamples
        ? `Realtime transport stats produced ${sampleCount} sample(s).`
        : `Realtime transport stats produced ${sampleCount} sample(s), expected at least ${minSamples}.`,
      metadata: {
        sampleCount,
        minSamples,
        pollerCount: statsEvidence.length
      }
    });
  }

  let interruptEvidence: RealtimeTransportInterruptResult | undefined;
  if (options.interrupt === false) {
    gates.push({
      id: "interrupt_propagation",
      label: "Interrupt Propagation",
      status: "skipped",
      summary: "Realtime interrupt propagation was skipped by conformance options."
    });
  } else if (options.binding === undefined || options.binding.interruptSinks.length === 0) {
    gates.push({
      id: "interrupt_propagation",
      label: "Interrupt Propagation",
      status: (options.requiredInterruptSinks ?? 0) > 0 ? "failed" : "skipped",
      summary: "Realtime interrupt sink evidence was not available."
    });
  } else if (stoppedAt !== undefined) {
    gates.push(realtimeNotRunGate("interrupt_propagation", "Interrupt Propagation", stoppedAt));
  } else {
    try {
      interruptEvidence = await options.binding.interrupt({
        source: "transport",
        reason: options.interrupt?.reason ?? "realtime-conformance"
      });
      gates.push(realtimeInterruptGate(interruptEvidence, options.interrupt?.expectedSinkIds));
    } catch (error) {
      gates.push({
        id: "interrupt_propagation",
        label: "Interrupt Propagation",
        status: "failed",
        summary: `Realtime interrupt threw: ${providerText(errorText(error))}.`
      });
    }
  }

  // A declaration is a claim, not evidence: each declared capability and protocol earns its own gate
  // from a probe that runs now, or stays `unverified`, as it does in a stopped run.
  gates.push(...(stoppedAt !== undefined ? realtimeCapabilityGatesNotRun(descriptor, stoppedAt) : await realtimeCapabilityEvidenceGates({
    descriptor,
    binding: options.binding,
    capabilityProbes: options.capabilityProbes,
    protocolProbes: options.protocolProbes,
    probeTimeoutMs: options.probeTimeoutMs,
    redactText: providerText,
    interruptGate: gates.find((gate) => gate.id === "interrupt_propagation")
  })));

  const preSecretReport = compact({
    id: `realtime_adapter_conformance_${descriptor.id}`,
    adapterId: descriptor.id,
    status: realtimeConformanceStatus(gates),
    checkedAt,
    descriptor,
    credentialResolution: credentialEvidence,
    binding: bindingEvidence,
    stats: statsEvidence,
    interrupt: interruptEvidence,
    gates,
    summary: realtimeConformanceSummary(descriptor.id, realtimeConformanceStatus(gates)),
    metadata: options.metadata
  } as Record<string, unknown>);
  gates.push(noSecretRealtimeConformanceGate(preSecretReport, secretSubstrings));
  const status = realtimeConformanceStatus(gates);
  const report = compact({
    ...preSecretReport,
    status,
    gates,
    summary: realtimeConformanceSummary(descriptor.id, status)
  } as Record<string, unknown>);
  return redactRealtimeConformanceSecrets(report, secretSubstrings) as unknown as OmegaRealtimeAdapterConformanceReport;
}

export function omegaRealtimeAdapterConformanceReportToReleaseEvidence(
  report: OmegaRealtimeAdapterConformanceReport,
  options: OmegaRealtimeAdapterConformanceReleaseEvidenceOptions = {}
): AgentReleaseEvidence {
  const failedGates = report.gates.filter((gate) => gate.status === "failed");
  const warningGates = report.gates.filter((gate) => gate.status === "warning");
  const skippedGates = report.gates.filter((gate) => gate.status === "skipped");
  return compact({
    id: options.id ?? report.id,
    kind: "realtime_provider_conformance",
    status: report.status,
    passed: report.status === "passed",
    score: realtimeConformanceScore(report.status),
    fingerprint: options.fingerprint ?? omegaEvidenceDigest(report),
    uri: options.uri,
    summary: report.summary,
    metadata: mergeJsonObjects(realtimeConformanceReleaseMetadata(report, failedGates.length, warningGates.length, skippedGates.length), options.metadata)
  } as Record<string, unknown>) as unknown as AgentReleaseEvidence;
}

export function omegaRealtimeAdapterConformanceReportToProofReceipt(
  report: OmegaRealtimeAdapterConformanceReport,
  options: OmegaRealtimeAdapterConformanceProofReceiptOptions = {}
): OmegaEvidenceProofReceipt {
  return createOmegaEvidenceProofReceipt({
    surface: options.surface ?? "realtime-provider-conformance",
    generatedAt: options.generatedAt ?? report.checkedAt,
    // The receipt says what the report says: a warning report is not a passed receipt, and an
    // unverified one is failed (a receipt has no unverified status), so it never reads as ready.
    status: report.status === "unverified" ? "failed" : report.status,
    subject: {
      kind: "realtime_provider_conformance",
      id: report.adapterId,
      ref: report.id,
      metadata: {
        providerId: report.descriptor.provider,
        protocols: [...report.descriptor.protocols],
        runtimes: [...report.descriptor.runtimes]
      }
    },
    checks: report.gates.map((gate) => ({
      id: gate.id,
      status: gate.status === "unverified" ? "failed" : gate.status,
      assertions: [gate.summary],
      summary: gate.label,
      ...(gate.status === "unverified"
        ? { metadata: mergeJsonObjects(gate.metadata, { verification: "unverified" }) }
        : gate.metadata !== undefined ? { metadata: gate.metadata } : {})
    })),
    ...(options.evidenceRefs !== undefined ? { evidenceRefs: options.evidenceRefs } : {}),
    metrics: realtimeConformanceReleaseMetadata(
      report,
      report.gates.filter((gate) => gate.status === "failed").length,
      report.gates.filter((gate) => gate.status === "warning").length,
      report.gates.filter((gate) => gate.status === "skipped").length
    ),
    metadata: mergeJsonObjects(report.metadata, options.metadata)
  });
}

export async function runOmegaRealtimeProviderConformanceKit(
  options: OmegaRealtimeProviderConformanceKitOptions
): Promise<OmegaRealtimeProviderConformanceKitResult> {
  const {
    provider,
    secretProvider,
    credentialResolution: providedCredentialResolution,
    credentialOptions,
    binding: providedBinding,
    bindingFactory,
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
  // A binding the kit builds is the kit's to stop when the run ends; a binding passed in is the caller's.
  const builtBinding = providedBinding === undefined && bindingFactory !== undefined
    ? await bindingFactory({ provider, credentialResolution })
    : undefined;
  const binding = providedBinding ?? builtBinding;
  const packageId = providedPackageId ?? jsonMetadataString(provider.descriptor.metadata, "concreteProviderPackage");
  const adapterFamily = providedAdapterFamily ?? jsonMetadataString(provider.descriptor.metadata, "adapterFamily");
  const report = await realtimeKitRunThenStopBuiltBinding(builtBinding, () => realtimeConformanceForbiddenSubstrings(credentialResolution, conformanceOptions.forbiddenSubstrings ?? []), () => runOmegaRealtimeAdapterConformance({
    ...conformanceOptions,
    descriptor: provider.descriptor,
    ...(credentialResolution !== undefined ? { credentialResolution } : {}),
    ...(binding !== undefined ? { binding } : {}),
    metadata: mergeJsonObjects(provider.descriptor.metadata, metadata, {
      conformanceKitProtocol: OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
      ...(packageId !== undefined ? { concreteProviderPackage: packageId } : {}),
      ...(adapterFamily !== undefined ? { adapterFamily } : {})
    })
  }));
  const releaseEvidence = omegaRealtimeAdapterConformanceReportToReleaseEvidence(report, releaseEvidenceOptions);
  const proofReceipt = omegaRealtimeAdapterConformanceReportToProofReceipt(report, proofReceiptOptions);
  const failedGates = report.gates.filter((gate) => gate.status === "failed").length;
  const warningGates = report.gates.filter((gate) => gate.status === "warning").length;
  const skippedGates = report.gates.filter((gate) => gate.status === "skipped").length;
  const summary = compact({
    protocol: OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
    adapterId: report.adapterId,
    providerId: report.descriptor.provider,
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
    unverifiedGates: report.gates.filter((gate) => gate.status === "unverified").length,
    unverifiedGateIds: report.gates.filter((gate) => gate.status === "unverified").map((gate) => gate.id),
    mediaSources: report.binding?.mediaSourceCount, ...realtimeKitMediaRequirement(conformanceOptions.requiredMediaSources),
    statsPollers: report.binding?.statsPollerCount,
    interruptSinks: report.binding?.interruptSinkCount,
    statsSamples: realtimeConformanceStatsSampleCount(report),
    releaseEvidenceId: releaseEvidence.id,
    proofReceiptSubject: proofReceipt.subject.kind,
    noSecretGate: report.gates.find((gate) => gate.id === "no_secret_values")?.status
  } as Record<string, unknown>) as unknown as JsonObject;
  return compact({
    protocol: OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
    adapterId: report.adapterId,
    providerId: report.descriptor.provider,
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
  } as Record<string, unknown>) as unknown as OmegaRealtimeProviderConformanceKitResult;
}

async function runOmegaRealtimeSessionPortableReplayDriver(
  driverId: string,
  driverEvidenceRefs: readonly string[],
  options: OmegaRealtimeSessionPortableReplayDriverOptions,
  input: OmegaPortableTraceReplayRealtimeDriverRunInput,
  context: OmegaPortableTraceReplayExecutorContext
): Promise<OmegaPortableTraceReplayRealtimeDriverRun> {
  const eventStore = new InMemoryRealtimeEventSink();
  const steps = realtimePortableReplaySteps(options);
  const session = new OmegaRealtimeSession({
    agent: options.agent,
    sessionId: input.sessionId,
    eventSink: eventStore,
    ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
    ...(options.userId !== undefined ? { userId: options.userId } : {}),
    ...(options.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
    metadata: mergeJsonObjects(options.metadata, input.metadata, {
      portableReplayDriver: {
        protocol: OMEGA_REALTIME_SESSION_PORTABLE_REPLAY_DRIVER_PROTOCOL,
        driverId,
        caseId: context.caseId,
        wireContractId: input.wireContract.id,
        transportBindingId: input.transportBinding.id,
        transportFamily: input.transportBinding.family,
        transportProtocol: input.transportBinding.transportProtocol
      }
    }),
    ...(options.transport !== undefined ? { transport: options.transport } : {}),
    ...(options.dispatch !== undefined ? { dispatch: options.dispatch } : {}),
    ...(options.job !== undefined ? { job: options.job } : {}),
    ...(options.transportStats !== undefined ? { transportStats: options.transportStats } : {}),
    ...(options.turnHandling !== undefined ? { turnHandling: options.turnHandling } : {}),
    ...(options.recordingMode !== undefined ? { recordingMode: options.recordingMode } : {})
  });

  if (options.autoStart ?? true) {
    await session.start();
  }

  const stepResults = await runRealtimePortableReplaySteps(session, steps, options);
  let closed = stepResults.closed;
  if (!closed && (options.closeOnComplete ?? true)) {
    await session.close(options.closeReason ?? "portable-replay-driver-complete");
    closed = true;
  }

  const events = await eventStore.list(input.sessionId);
  const eventKinds = uniqueStrings(events.map((event) => event.kind));
  const evidenceRefs = uniqueStrings([
    ...driverEvidenceRefs,
    `realtime-session:${input.sessionId}`,
    `portable-replay-case:${context.caseId}`,
    `wire-contract:${input.wireContract.id}`,
    `transport-binding:${input.transportBinding.id}`,
    ...(options.transport !== undefined ? [`realtime-transport:${options.transport.id}`] : [])
  ]);
  const metadata = compact({
    protocol: OMEGA_REALTIME_SESSION_PORTABLE_REPLAY_DRIVER_PROTOCOL,
    driverId,
    sessionId: input.sessionId,
    caseId: context.caseId,
    wireContractId: input.wireContract.id,
    transportBindingId: input.transportBinding.id,
    transportFamily: input.transportBinding.family,
    transportProtocol: input.transportBinding.transportProtocol,
    stepCount: steps.length,
    eventCount: events.length,
    eventKinds,
    committedTurnCount: stepResults.committedTurnCount,
    interruptedCount: stepResults.interruptedCount,
    transportStatsStepCount: stepResults.transportStatsStepCount,
    closed
  } as Record<string, unknown>) as JsonObject;
  return {
    events,
    proofReceipt: omegaRealtimeSessionPortableReplayDriverProofReceipt({
      driverId,
      options,
      input,
      context,
      events,
      evidenceRefs,
      metadata
    }),
    evidenceRefs,
    metadata
  };
}

async function runRealtimePortableReplaySteps(
  session: OmegaRealtimeSession,
  steps: readonly OmegaRealtimePortableReplayStep[],
  options: OmegaRealtimeSessionPortableReplayDriverOptions
): Promise<{
  readonly committedTurnCount: number;
  readonly interruptedCount: number;
  readonly transportStatsStepCount: number;
  readonly closed: boolean;
}> {
  let committedTurnCount = 0;
  let interruptedCount = 0;
  let transportStatsStepCount = 0;
  let closed = false;
  for (const step of steps) {
    if (closed) {
      throw new Error(`Realtime portable replay step ${step.kind} cannot run after the session is closed.`);
    }
    switch (step.kind) {
      case "start":
        await session.start();
        break;
      case "append_input": {
        const appendMetadata = optionalMergeJsonObjects(options.defaultAppendMetadata, step.metadata);
        await session.appendInput(step.input, {
          source: step.source ?? options.defaultAppendSource ?? "user",
          ...(appendMetadata !== undefined ? { metadata: appendMetadata } : {})
        });
        if (step.commit ?? false) {
          const commitMetadata = optionalMergeJsonObjects(options.defaultCommitMetadata, step.commitMetadata);
          await session.commitTurn({
            ...(commitMetadata !== undefined ? { metadata: commitMetadata } : {})
          });
          committedTurnCount += 1;
        }
        break;
      }
      case "turn_signal": {
        const observation = await session.observeTurnSignal(step.signal);
        if (observation.result !== undefined) {
          committedTurnCount += 1;
        }
        break;
      }
      case "transport_stats":
        await session.recordTransportStats(step.stats, {
          source: step.source ?? "transport",
          ...(step.metadata !== undefined ? { metadata: step.metadata } : {})
        });
        transportStatsStepCount += 1;
        break;
      case "commit_turn": {
        const commitMetadata = optionalMergeJsonObjects(options.defaultCommitMetadata, step.metadata);
        await session.commitTurn({
          ...(commitMetadata !== undefined ? { metadata: commitMetadata } : {})
        });
        committedTurnCount += 1;
        break;
      }
      case "interrupt": {
        const interruptOptions = compact({
          source: step.source,
          reason: step.reason,
          probability: step.probability,
          atOffsetMs: step.atOffsetMs,
          metadata: step.metadata
        } as Record<string, unknown>) as RealtimeInterruptOptions;
        await session.interrupt(interruptOptions);
        interruptedCount += 1;
        break;
      }
      case "clear_input":
        await session.clearInput(step.reason);
        break;
      case "close":
        await session.close(step.reason);
        closed = true;
        break;
    }
  }
  return {
    committedTurnCount,
    interruptedCount,
    transportStatsStepCount,
    closed
  };
}

function realtimePortableReplaySteps(
  options: OmegaRealtimeSessionPortableReplayDriverOptions
): readonly OmegaRealtimePortableReplayStep[] {
  if (options.steps !== undefined) {
    return [...options.steps];
  }
  return (options.inputs ?? []).map((input) => ({
    kind: "append_input",
    input: input.input,
    source: input.source,
    metadata: input.metadata,
    commit: input.commit ?? options.commitAfterEachInput ?? true,
    commitMetadata: input.commitMetadata
  } as OmegaRealtimePortableReplayAppendInputStep));
}

function omegaRealtimeSessionPortableReplayDriverProofReceipt(input: {
  readonly driverId: string;
  readonly options: OmegaRealtimeSessionPortableReplayDriverOptions;
  readonly input: OmegaPortableTraceReplayRealtimeDriverRunInput;
  readonly context: OmegaPortableTraceReplayExecutorContext;
  readonly events: readonly RealtimeEvent[];
  readonly evidenceRefs: readonly string[];
  readonly metadata: JsonObject;
}): OmegaEvidenceProofReceipt {
  const hasEvents = input.events.length > 0;
  const hasPortableContext = input.input.wireContract.id.trim() !== "" && input.input.transportBinding.id.trim() !== "";
  return createOmegaEvidenceProofReceipt({
    surface: input.options.proofReceipt?.surface ?? "realtime-session-portable-replay-driver",
    ...(input.options.proofReceipt?.generatedAt !== undefined ? { generatedAt: input.options.proofReceipt.generatedAt } : {}),
    subject: {
      kind: "realtime_portable_replay_driver_run",
      id: input.driverId,
      ref: input.input.sessionId,
      metadata: {
        protocol: OMEGA_REALTIME_SESSION_PORTABLE_REPLAY_DRIVER_PROTOCOL,
        agentId: input.options.agent.id,
        wireContractId: input.input.wireContract.id
      }
    },
    checks: [
      {
        id: "realtime_events_recorded",
        status: hasEvents ? "passed" : "failed",
        assertions: [
          hasEvents
            ? `Realtime session ${input.input.sessionId} recorded ${input.events.length} event(s).`
            : `Realtime session ${input.input.sessionId} did not record any events.`
        ],
        metadata: {
          eventCount: input.events.length,
          eventKinds: uniqueStrings(input.events.map((event) => event.kind))
        }
      },
      {
        id: "portable_context_bound",
        status: hasPortableContext ? "passed" : "failed",
        assertions: [
          hasPortableContext
            ? `Driver ${input.driverId} ran against a portable replay context.`
            : `Driver ${input.driverId} did not receive a complete portable replay context.`
        ],
        metadata: {
          caseId: input.context.caseId,
          wireContractId: input.input.wireContract.id,
          transportBindingId: input.input.transportBinding.id
        }
      }
    ],
    evidenceRefs: {
      driver: input.evidenceRefs,
      session: [`realtime-session:${input.input.sessionId}`],
      events: input.events.map((event) => event.id)
    },
    metrics: {
      eventCount: input.events.length,
      messageEventCount: input.events.filter((event) => event.kind !== "realtime.session.started" && event.kind !== "realtime.session.closed").length
    },
    metadata: mergeJsonObjects(input.metadata, input.options.proofReceipt?.metadata)
  });
}

function adapterDescriptorMetadata(config: OmegaRealtimeAdapterConfig): JsonObject {
  return mergeJsonObjects(config.metadata, {
    adapterId: config.id,
    credentialIds: (config.credentials ?? []).map((credential) => credential.id),
    requiredCredentialIds: (config.credentials ?? [])
      .filter((credential) => credential.required !== false)
      .map((credential) => credential.id),
    // The capabilities the caller named; the rest are the adapter's defaults (all true). Coverage gates fail only
    // on what the caller claimed.
    explicitCapabilities: Object.keys(config.capabilities ?? {})
  });
}

function realtimeConformanceReleaseMetadata(
  report: OmegaRealtimeAdapterConformanceReport,
  failedGates: number,
  warningGates: number,
  skippedGates: number
): JsonObject {
  const failedGateIds = report.gates.filter((gate) => gate.status === "failed").map((gate) => gate.id);
  const warningGateIds = report.gates.filter((gate) => gate.status === "warning").map((gate) => gate.id);
  const skippedGateIds = report.gates.filter((gate) => gate.status === "skipped").map((gate) => gate.id);
  const unverifiedGateIds = report.gates.filter((gate) => gate.status === "unverified").map((gate) => gate.id);
  const probed = (prefix: string, status: OmegaRealtimeAdapterConformanceGateStatus) => report.gates
    .filter((gate) => gate.id.startsWith(prefix) && gate.status === status)
    .map((gate) => gate.id.slice(prefix.length));
  const gateFindings = report.gates
    .filter((gate) => gate.status !== "passed")
    .map((gate) => ({
      id: gate.id,
      label: gate.label,
      status: gate.status,
      summary: gate.summary
    }));
  return compact({
    adapterId: report.adapterId,
    providerId: report.descriptor.provider,
    descriptorId: report.descriptor.id,
    protocols: [...report.descriptor.protocols],
    runtimes: [...report.descriptor.runtimes],
    capabilities: Object.entries(report.descriptor.capabilities)
      .filter(([, enabled]) => enabled === true)
      .map(([capability]) => capability),
    checkedAt: report.checkedAt,
    credentialStatus: report.credentialResolution?.status,
    credentialIds: report.credentialResolution?.records.map((record) => record.id),
    gates: report.gates.length,
    passedGates: report.gates.filter((gate) => gate.status === "passed").length,
    failedGates,
    warningGates,
    skippedGates,
    unverifiedGates: unverifiedGateIds.length,
    failedGateIds,
    warningGateIds,
    skippedGateIds,
    unverifiedGateIds,
    verifiedCapabilities: probed("capability_probe:", "passed"),
    unverifiedCapabilities: probed("capability_probe:", "unverified"),
    verifiedProtocols: probed("protocol_probe:", "passed"),
    unverifiedProtocols: probed("protocol_probe:", "unverified"),
    gateFindings: gateFindings.length > 0 ? gateFindings : undefined,
    mediaSources: report.binding?.mediaSourceCount,
    statsPollers: report.binding?.statsPollerCount,
    interruptSinks: report.binding?.interruptSinkCount,
    subscriptions: report.binding?.subscriptionCount,
    statsSamples: realtimeConformanceStatsSampleCount(report),
    interruptPropagatedSinks: report.interrupt?.propagatedSinkIds.length,
    conformanceReportId: report.id,
    package: report.metadata?.concreteProviderPackage,
    adapterFamily: report.metadata?.adapterFamily
  } as Record<string, unknown>) as unknown as JsonObject;
}

function realtimeConformanceStatsSampleCount(report: OmegaRealtimeAdapterConformanceReport): number {
  return report.stats?.reduce((sum, result) => sum + result.sampleCount, 0) ?? 0;
}

function adapterCredentialResolutionMetadata(
  config: OmegaRealtimeAdapterConfig,
  records: readonly OmegaRealtimeAdapterCredentialRecord[],
  optionalMissingCredentialIds: readonly string[]
): JsonObject {
  return mergeJsonObjects(config.metadata, {
    adapterId: config.id,
    credentialIds: records.map((record) => record.id),
    resolvedCredentialIds: records.filter((record) => record.present).map((record) => record.id),
    optionalMissingCredentialIds: [...optionalMissingCredentialIds]
  });
}

function realtimeAdapterBindingMetadata(
  config: OmegaRealtimeAdapterConfig,
  credentialResolution: OmegaRealtimeAdapterCredentialResolution | undefined
): JsonObject {
  return mergeJsonObjects(config.metadata, {
    adapter: {
      id: config.id,
      provider: config.provider ?? "omega-realtime-adapter",
      credentialStatus: credentialResolution?.status ?? "not_resolved",
      credentialIds: (config.credentials ?? []).map((credential) => credential.id),
      resolvedCredentialIds: credentialResolution?.records.filter((record) => record.present).map((record) => record.id) ?? [],
      protocols: [...(config.protocols ?? DEFAULT_REALTIME_ADAPTER_PROTOCOLS)],
      runtimes: [...(config.runtimes ?? DEFAULT_REALTIME_ADAPTER_RUNTIMES)]
    }
  });
}

function requiredCredentialNames(config: OmegaRealtimeAdapterConfig): string[] {
  return (config.credentials ?? [])
    .filter((credential) => credential.required !== false)
    .map((credential) => credential.reference.name);
}

function realtimeAdapterCredentialSummary(
  adapterId: string,
  status: OmegaRealtimeAdapterReadinessStatus,
  checked: number,
  requiredMissing: number,
  optionalMissing: number
): string {
  if (checked === 0) {
    return `Realtime adapter ${adapterId} has no configured credential references.`;
  }
  if (status === "blocked") {
    return `Realtime adapter ${adapterId} is blocked by ${requiredMissing} required credential issue(s).`;
  }
  if (status === "review_required") {
    return `Realtime adapter ${adapterId} resolved required credentials with ${optionalMissing} optional credential issue(s).`;
  }
  return `Realtime adapter ${adapterId} resolved ${checked} credential reference(s).`;
}

function mergeJsonObjects(...values: readonly (JsonObject | undefined)[]): JsonObject {
  const merged: Record<string, unknown> = {};
  for (const value of values) {
    if (value !== undefined) {
      Object.assign(merged, value);
    }
  }
  return JSON.parse(JSON.stringify(merged)) as JsonObject;
}

function optionalMergeJsonObjects(...values: readonly (JsonObject | undefined)[]): JsonObject | undefined {
  return values.some((value) => value !== undefined) ? mergeJsonObjects(...values) : undefined;
}

function jsonMetadataString(value: JsonObject | undefined, key: string): string | undefined {
  const item = value?.[key];
  return typeof item === "string" ? item : undefined;
}

function realtimeDescriptorGate(descriptor: RealtimeTransportDescriptor): OmegaRealtimeAdapterConformanceGate {
  const missing: string[] = [];
  if (!descriptor.id.trim()) missing.push("id");
  if (!descriptor.name.trim()) missing.push("name");
  if (!descriptor.provider.trim()) missing.push("provider");
  if (descriptor.protocols.length === 0) missing.push("protocols");
  if (descriptor.runtimes.length === 0) missing.push("runtimes");
  return compact({
    id: "descriptor_shape",
    label: "Descriptor",
    status: missing.length === 0 ? "passed" : "failed",
    summary: missing.length === 0
      ? `Realtime adapter descriptor ${descriptor.id} has identity, provider, protocols, and runtimes.`
      : `Realtime adapter descriptor ${descriptor.id || "unknown"} is missing ${missing.join(", ")}.`,
    metadata: missing.length > 0 ? { missing } : undefined
  } as Record<string, unknown>) as unknown as OmegaRealtimeAdapterConformanceGate;
}

/**
 * The transports a descriptor's own capability flags imply, for the coverage gates when the caller passes no
 * requirements and the descriptor lists less than the room's full set: `browserClient` means the `browser` runtime and
 * `webrtc` or `websocket`, `telephony` means the `telephony` runtime and `sip` or `pstn`, `serverWorkers` means the
 * `server` runtime. No `data` group: a phone line's data rides SIP. A flag counts as claimed when the caller named it
 * (`metadata.explicitCapabilities`, or any descriptor built without that list); a flag that is true only because the
 * adapter defaults it is inherited.
 */
function realtimeCapabilityImpliedRequirements(descriptor: RealtimeTransportDescriptor): {
  readonly runtimes: RealtimeTransportRuntime[];
  readonly protocolGroups: RealtimeTransportProtocol[][];
  readonly implied: string[];
  readonly claimed: string[];
  readonly groupFlags: string[];
} {
  const runtimes: RealtimeTransportRuntime[] = [];
  const protocolGroups: RealtimeTransportProtocol[][] = [];
  const implied: string[] = [];
  const claimed: string[] = [];
  const groupFlags: string[] = [];
  const named = descriptor.metadata?.explicitCapabilities;
  const isClaimed = (flag: string): boolean => !Array.isArray(named) || named.includes(flag);
  const add = (flag: string, runtime: RealtimeTransportRuntime, group?: RealtimeTransportProtocol[]): void => {
    runtimes.push(runtime);
    if (group !== undefined) { protocolGroups.push(group); groupFlags.push(flag); }
    implied.push(flag);
    if (isClaimed(flag)) claimed.push(flag);
  };
  if (descriptor.capabilities.browserClient === true) add("browserClient", "browser", ["webrtc", "websocket"]);
  if (descriptor.capabilities.telephony === true) add("telephony", "telephony", ["sip", "pstn"]);
  if (descriptor.capabilities.serverWorkers === true) add("serverWorkers", "server");
  return { runtimes, protocolGroups, implied, claimed, groupFlags };
}

const NO_IMPLIED_TRANSPORT = "declares no browserClient, serverWorkers or telephony capability, so no transport set is implied";

function realtimeProtocolGate(
  descriptor: RealtimeTransportDescriptor,
  explicitProtocols: readonly RealtimeTransportProtocol[] | undefined
): OmegaRealtimeAdapterConformanceGate {
  const explicit = explicitProtocols !== undefined;
  const requiredProtocols = explicitProtocols ?? DEFAULT_REALTIME_ADAPTER_PROTOCOLS;
  const missing = requiredProtocols.filter((protocol) => !descriptor.protocols.includes(protocol));
  if (!explicit && missing.length > 0) {
    // Short of the room's set with no requirements: held to what its own capability flags imply. A flag the caller
    // named fails the gate; a flag that is true only by the adapter's default, or no flag at all, is a warning.
    const { protocolGroups, implied, claimed, groupFlags } = realtimeCapabilityImpliedRequirements(descriptor);
    const missingIndexes = protocolGroups.flatMap((group, index) => (group.some((protocol) => descriptor.protocols.includes(protocol)) ? [] : [index]));
    const missingGroups = missingIndexes.map((index) => protocolGroups[index]!);
    const failedFlags = missingIndexes.map((index) => groupFlags[index]!).filter((flag) => claimed.includes(flag));
    const inheritedFlags = missingIndexes.map((index) => groupFlags[index]!).filter((flag) => !claimed.includes(flag));
    const status = failedFlags.length > 0 ? "failed" : implied.length === 0 || inheritedFlags.length > 0 ? "warning" : "passed";
    return {
      id: "protocol_coverage",
      label: "Protocol Coverage",
      status,
      summary: implied.length === 0
        ? `Realtime adapter descriptor ${NO_IMPLIED_TRANSPORT}. Pass requiredProtocols: [] to require none, or the protocols to require.`
        : failedFlags.length > 0
        ? `Descriptor declares ${failedFlags.join(", ")} but none of ${missingGroups.map((group) => group.join(", ")).join("; ")}. Declare one, set the capability false, or pass requiredProtocols.`
        : inheritedFlags.length > 0
        ? `Descriptor inherits ${inheritedFlags.join(", ")}: true by default but declares none of ${missingGroups.map((group) => group.join(", ")).join("; ")}. Set the capability false, add a transport, or pass requiredProtocols.`
        : "Realtime adapter covers the protocols its declared capabilities imply.",
      metadata: {
        requiredProtocolGroups: protocolGroups.map((group) => [...group]),
        observedProtocols: [...descriptor.protocols],
        missingProtocols: missingGroups.map((group) => group.join("|")),
        requirementSource: "capabilities"
      }
    };
  }
  return {
    id: "protocol_coverage",
    label: "Protocol Coverage",
    status: missing.length === 0 ? "passed" : "failed",
    summary: missing.length === 0
      ? `Realtime adapter covers ${explicit ? "required" : "the default"} protocols.`
      : `Realtime adapter is missing required protocol(s): ${missing.join(", ")}.`,
    metadata: {
      requiredProtocols: [...requiredProtocols],
      observedProtocols: [...descriptor.protocols],
      missingProtocols: missing,
      requirementSource: explicit ? "options" : "default"
    }
  };
}

function realtimeRuntimeGate(
  descriptor: RealtimeTransportDescriptor,
  explicitRuntimes: readonly RealtimeTransportRuntime[] | undefined
): OmegaRealtimeAdapterConformanceGate {
  const explicit = explicitRuntimes !== undefined;
  const defaultMissing = DEFAULT_REALTIME_ADAPTER_RUNTIMES.filter((runtime) => !descriptor.runtimes.includes(runtime));
  // Short of the room's set with no requirements: held to what its own capability flags imply (a flag the caller
  // named fails; one that is true only by default, or no flag at all, warns).
  const capabilityBased = !explicit && defaultMissing.length > 0;
  const { runtimes: implied, implied: flags, claimed } = capabilityBased
    ? realtimeCapabilityImpliedRequirements(descriptor)
    : { runtimes: [] as RealtimeTransportRuntime[], implied: [] as string[], claimed: [] as string[] };
  const requiredRuntimes = explicitRuntimes ?? (capabilityBased ? implied : DEFAULT_REALTIME_ADAPTER_RUNTIMES);
  const missing = requiredRuntimes.filter((runtime) => !descriptor.runtimes.includes(runtime));
  const flagOf = (runtime: RealtimeTransportRuntime): string => (runtime === "browser" ? "browserClient" : runtime === "telephony" ? "telephony" : "serverWorkers");
  const failedFlags = capabilityBased ? missing.map(flagOf).filter((flag) => claimed.includes(flag)) : [];
  const inheritedFlags = capabilityBased ? missing.map(flagOf).filter((flag) => !claimed.includes(flag)) : [];
  const noImplied = capabilityBased && flags.length === 0;
  const status = capabilityBased
    ? failedFlags.length > 0 ? "failed" : noImplied || inheritedFlags.length > 0 ? "warning" : "passed"
    : missing.length === 0 ? "passed" : "failed";
  return {
    id: "runtime_coverage",
    label: "Runtime Coverage",
    status,
    summary: noImplied
      ? `Realtime adapter descriptor ${NO_IMPLIED_TRANSPORT}. Pass requiredRuntimes: [] to require none, or the runtimes to require.`
      : missing.length === 0
      ? `Realtime adapter covers ${explicit ? "required runtimes" : capabilityBased ? "the runtimes its declared capabilities imply" : "the default runtimes"}.`
      : failedFlags.length > 0
      ? `Descriptor declares ${failedFlags.join(", ")} but not the runtime(s) ${missing.join(", ")}. Declare them, set the capability false, or pass requiredRuntimes.`
      : capabilityBased
      ? `Descriptor inherits ${inheritedFlags.join(", ")}: true by default but not the runtime(s) ${missing.join(", ")}. Set the capability false, declare the runtime, or pass requiredRuntimes.`
      : `Realtime adapter is missing required runtime(s): ${missing.join(", ")}.`,
    metadata: {
      requiredRuntimes: [...requiredRuntimes],
      observedRuntimes: [...descriptor.runtimes],
      missingRuntimes: missing,
      requirementSource: explicit ? "options" : capabilityBased ? "capabilities" : "default"
    }
  };
}

function realtimeCapabilitiesGate(
  descriptor: RealtimeTransportDescriptor,
  requiredCapabilities: readonly (keyof RealtimeTransportCapabilities)[]
): OmegaRealtimeAdapterConformanceGate {
  const missing = requiredCapabilities.filter((capability) => descriptor.capabilities[capability] !== true);
  return {
    id: "capability_coverage",
    label: "Capability Coverage",
    status: missing.length === 0 ? "passed" : "failed",
    summary: missing.length === 0
      ? "Realtime adapter covers required multimodal capabilities."
      : `Realtime adapter is missing required capability flag(s): ${missing.join(", ")}.`,
    metadata: {
      requiredCapabilities: [...requiredCapabilities],
      missingCapabilities: missing
    }
  };
}

function realtimeCredentialGate(
  descriptor: RealtimeTransportDescriptor,
  resolution: OmegaRealtimeAdapterCredentialResolution | undefined,
  requireReady: boolean
): OmegaRealtimeAdapterConformanceGate {
  const requiredEnv = descriptor.requiredEnv ?? [];
  if (requiredEnv.length === 0 && resolution === undefined) {
    return {
      id: "credential_readiness",
      label: "Credential Readiness",
      status: "passed",
      summary: "Realtime adapter descriptor has no required credential references."
    };
  }
  if (resolution === undefined) {
    return {
      id: "credential_readiness",
      label: "Credential Readiness",
      status: "failed",
      summary: "Realtime adapter conformance requires credential resolution evidence."
    };
  }
  const requiredRecords = resolution.records.filter((record) => record.required);
  const requiredRecordIds = requiredRecords.map((record) => record.id);
  const missingDeclaredRequiredCredentialIds = requiredRecordIds.filter((id) => !resolution.requiredCredentialIds.includes(id));
  const declaredRequiredWithoutRecord = resolution.requiredCredentialIds.filter((id) => !requiredRecordIds.includes(id));
  const requiredRecordEnvNames = new Set(requiredRecords.map((record) => record.evidence.name));
  const missingRequiredEnv = requiredEnv.filter((name) => !requiredRecordEnvNames.has(name));
  const unresolvedRequiredCredentialIds = requiredRecords
    .filter((record) => record.status !== "resolved" || !record.present || record.evidence.status !== "resolved")
    .map((record) => record.id);
  const evidenceProblems = compact({
    adapterIdMismatch: resolution.adapterId !== descriptor.id ? { expected: descriptor.id, observed: resolution.adapterId } : undefined,
    missingRequiredEnv: missingRequiredEnv.length > 0 ? missingRequiredEnv : undefined,
    unresolvedRequiredCredentialIds: unresolvedRequiredCredentialIds.length > 0 ? unresolvedRequiredCredentialIds : undefined,
    missingDeclaredRequiredCredentialIds: missingDeclaredRequiredCredentialIds.length > 0 ? missingDeclaredRequiredCredentialIds : undefined,
    declaredRequiredWithoutRecord: declaredRequiredWithoutRecord.length > 0 ? declaredRequiredWithoutRecord : undefined,
    leaseStatus: resolution.leaseEvaluation.status
  } as Record<string, unknown>) as JsonObject;
  const hasEvidenceProblems = Object.keys(evidenceProblems)
    .some((key) => key !== "leaseStatus")
    || resolution.leaseEvaluation.status === "blocked";
  if (!hasEvidenceProblems && (resolution.status === "ready" || (!requireReady && resolution.status === "review_required"))) {
    return {
      id: "credential_readiness",
      label: "Credential Readiness",
      status: resolution.status === "ready" ? "passed" : "warning",
      summary: resolution.summary,
      metadata: {
        status: resolution.status,
        requiredCredentialIds: [...resolution.requiredCredentialIds],
        optionalMissingCredentialIds: [...resolution.optionalMissingCredentialIds],
        leaseStatus: resolution.leaseEvaluation.status
      }
    };
  }
  return {
    id: "credential_readiness",
    label: "Credential Readiness",
    status: "failed",
    summary: hasEvidenceProblems
      ? `Realtime adapter credential evidence is invalid for ${descriptor.id}.`
      : resolution.summary,
    metadata: {
      status: resolution.status,
      requiredCredentialIds: [...resolution.requiredCredentialIds],
      optionalMissingCredentialIds: [...resolution.optionalMissingCredentialIds],
      ...evidenceProblems
    }
  };
}

function realtimeBindingEvidence(binding: RealtimeTransportBinding): OmegaRealtimeAdapterConformanceBindingEvidence {
  return compact({
    mediaSourceCount: binding.mediaSources.length,
    statsPollerCount: binding.statsPollers.length,
    interruptSinkCount: binding.interruptSinks.length,
    subscriptionCount: binding.mediaSubscriptions.length,
    metadata: binding.metadata
  } as Record<string, unknown>) as unknown as OmegaRealtimeAdapterConformanceBindingEvidence;
}

function redactedRealtimeCredentialResolution(
  resolution: OmegaRealtimeAdapterCredentialResolution
): OmegaRealtimeAdapterCredentialResolution {
  return {
    ...resolution,
    values: {}
  };
}

function realtimeBindingGate(evidence: OmegaRealtimeAdapterConformanceBindingEvidence): OmegaRealtimeAdapterConformanceGate {
  return {
    id: "binding_present",
    label: "Binding",
    status: "passed",
    summary: "Realtime adapter binding is present and inspectable.",
    metadata: {
      mediaSourceCount: evidence.mediaSourceCount,
      statsPollerCount: evidence.statsPollerCount,
      interruptSinkCount: evidence.interruptSinkCount,
      subscriptionCount: evidence.subscriptionCount
    }
  };
}

function realtimeCountGate(
  id: string,
  label: string,
  observed: number,
  required: number
): OmegaRealtimeAdapterConformanceGate {
  return {
    id,
    label,
    status: observed >= required ? "passed" : "failed",
    summary: observed >= required
      ? `${label} count ${observed} satisfies required count ${required}.`
      : `${label} count ${observed} is below required count ${required}.`,
    metadata: { observed, required }
  };
}

/** `media_sources`: the binding's sources of `kind` (all of them for `"any"`) against the required count. */
function realtimeMediaSourcesGate(
  binding: RealtimeTransportBinding,
  required: number,
  kind: RealtimeRoomMediaKind | "any"
): OmegaRealtimeAdapterConformanceGate {
  const total = binding.mediaSources.length;
  const observed = kind === "any"
    ? total
    : binding.mediaSources.filter((source) => (source.kind ?? source.track?.kind) === kind).length;
  const label = kind === "any" ? "Media Sources" : `${kind === "audio" ? "Audio" : "Video"} media source`;
  return {
    id: "media_sources",
    label: "Media Sources",
    status: observed >= required ? "passed" : "failed",
    summary: observed >= required
      ? `${label} count ${observed} satisfies required count ${required}.`
      : `${label} count ${observed} is below required count ${required}${kind === "any" ? "" : ` (${total} media source(s) of any kind)`}. ${realtimeMediaSourceRemedy(kind)}`,
    metadata: kind === "any" ? { observed, required } : { observed, required, kind, mediaSourceCount: total }
  };
}

/** `media_sources` when the run has no binding but a media source is required. */
function realtimeMissingBindingMediaGate(
  required: number,
  kind: RealtimeRoomMediaKind | "any"
): OmegaRealtimeAdapterConformanceGate {
  return {
    id: "media_sources",
    label: "Media Sources",
    status: "failed",
    summary: `No binding was passed, so there is no ${kind === "any" ? "" : `${kind} `}media source (${required} required). ${realtimeMediaSourceRemedy(kind)}`,
    metadata: { observed: 0, required, kind, mediaSourceCount: 0, binding: false }
  };
}

/** How to supply the media source a `media_sources` gate wants: the sentence its failure ends with. */
function realtimeMediaSourceRemedy(kind: RealtimeRoomMediaKind | "any"): string {
  const what = kind === "any" ? "a track or frame source" : `a track or frame source of kind "${kind}"`;
  return `Bind ${what} (the binding's tracks or frameSources, such as the caller's ${kind === "video" ? "camera" : "microphone"} track), or pass requiredMediaSources: 0 for a binding with no media.`;
}

function realtimeInterruptGate(
  result: RealtimeTransportInterruptResult,
  expectedSinkIds: readonly string[] | undefined
): OmegaRealtimeAdapterConformanceGate {
  const missing = (expectedSinkIds ?? []).filter((id) => !result.propagatedSinkIds.includes(id));
  const status = missing.length === 0 && result.propagatedSinkIds.length > 0 ? "passed" : "failed";
  return {
    id: "interrupt_propagation",
    label: "Interrupt Propagation",
    status,
    summary: status === "passed"
      ? `Realtime interrupt propagated to ${result.propagatedSinkIds.length} sink(s).`
      : "Realtime interrupt propagation did not reach the expected sink evidence.",
    metadata: compact({
      propagatedSinkIds: [...result.propagatedSinkIds],
      expectedSinkIds: expectedSinkIds !== undefined ? [...expectedSinkIds] : undefined,
      missingSinkIds: missing
    } as Record<string, unknown>) as JsonObject
  };
}

function noSecretRealtimeConformanceGate(
  report: Record<string, unknown>,
  forbiddenSubstrings: readonly string[]
): OmegaRealtimeAdapterConformanceGate {
  if (forbiddenSubstrings.length === 0) {
    return {
      id: "no_secret_values",
      label: "Configured secret checks",
      status: "passed",
      summary: "No credential values or forbidden secret substrings were available for this realtime conformance run."
    };
  }
  const serialized = JSON.stringify(report);
  const strings = [...collectRealtimeReportStrings(report)];
  const shortValueCount = forbiddenSubstrings.filter((item) => item.length < MIN_SUBSTRING_REDACTION_LENGTH).length;
  const tinyValues = forbiddenSubstrings.filter((item) => item.length > 0 && item.length < MIN_GATE_FAILING_SECRET_LENGTH);
  const found = (item: string) => item.length >= MIN_SUBSTRING_REDACTION_LENGTH
    ? serialized.includes(item)
    : strings.some((text) => findRealtimeSecret(text, item, 0) >= 0);
  const matchCount = forbiddenSubstrings.filter((item) => item.length >= MIN_GATE_FAILING_SECRET_LENGTH && found(item)).length;
  const tinyMatchCount = tinyValues.filter(found).length;
  const tinyLengths = [...new Set(tinyValues.map((item) => item.length))].sort((left, right) => left - right);
  const tinyNote = tinyValues.length > 0
    ? `${tinyValues.length} configured value(s) of ${tinyLengths.join(" or ")} character${tinyLengths.length === 1 && tinyLengths[0] === 1 ? "" : "s"} are too short to prove absence, so this gate warns instead of passing (${tinyMatchCount} found in provider text and redacted)`
    : undefined;
  const status = matchCount > 0 ? "failed" : tinyValues.length > 0 ? "warning" : "passed";
  return {
    id: "no_secret_values",
    label: "Configured secret checks",
    status,
    summary: matchCount > 0
      ? `Realtime conformance evidence contains ${matchCount} configured forbidden secret substring(s).${tinyNote !== undefined ? ` Also, ${tinyNote}.` : ""}`
      : tinyNote !== undefined
      ? `Realtime conformance evidence does not contain configured forbidden secret substrings of ${MIN_GATE_FAILING_SECRET_LENGTH} or more characters; ${tinyNote}.`
      : shortValueCount > 0
      ? `Realtime conformance evidence does not contain configured forbidden secret substrings; ${shortValueCount} value(s) shorter than ${MIN_SUBSTRING_REDACTION_LENGTH} characters were matched as whole tokens.`
      : "Realtime conformance evidence does not contain configured forbidden secret substrings.",
    metadata: {
      checkedSubstringCount: forbiddenSubstrings.length,
      matchCount,
      ...(shortValueCount > 0 ? { shortValueCount } : {}),
      ...(tinyValues.length > 0 ? { tinyValueCount: tinyValues.length, tinyMatchCount } : {})
    }
  };
}

function realtimeConformanceForbiddenSubstrings(
  resolution: OmegaRealtimeAdapterCredentialResolution | undefined,
  configured: readonly string[]
): readonly string[] {
  return [...new Set([
    ...configured,
    ...realtimeConformanceSecretCredentialValues(resolution)
  ].filter((item) => typeof item === "string" && item.length > 0))];
}

function realtimeConformanceSecretCredentialValues(
  resolution: OmegaRealtimeAdapterCredentialResolution | undefined
): readonly string[] {
  if (resolution === undefined) {
    return [];
  }
  return resolution.records
    .filter((record) => realtimeCredentialUseIsSecret(record.use))
    .map((record) => resolution.values[record.id])
    .filter((value): value is string => typeof value === "string" && value.length > 0);
}

function realtimeCredentialUseIsSecret(use: OmegaRealtimeAdapterCredentialUse): boolean {
  switch (use) {
    case "api_key":
    case "api_secret":
    case "access_token":
    case "signing_secret":
    case "sip_password":
    case "custom":
      return true;
    case "sip_username":
    case "project_id":
    case "region":
      return false;
  }
}

/** Every string the provider or run supplied, for token matching of credential values too short to search as substrings. Kit-authored strings are left out. */
function collectRealtimeReportStrings(value: unknown, into: Set<string> = new Set(), path: readonly string[] = []): Set<string> {
  if (typeof value === "string") {
    if (!isRealtimeKitAuthored(path)) into.add(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectRealtimeReportStrings(item, into, path);
  } else if (value !== null && typeof value === "object") {
    for (const [itemKey, item] of Object.entries(value)) collectRealtimeReportStrings(item, into, [...path, itemKey]);
  }
  return into;
}

/**
 * Redact credential values from the report. A value of at least MIN_SUBSTRING_REDACTION_LENGTH characters
 * is replaced wherever it appears; a shorter one wherever it stands as a whole token in a provider- or
 * run-supplied string, and never in a string the kit wrote (see isRealtimeKitAuthored). A gate's `status` is an
 * enum, never a secret, and is never rewritten.
 */
function redactRealtimeConformanceSecrets(value: unknown, forbiddenSubstrings: readonly string[], path: readonly string[] = []): unknown {
  const filtered = forbiddenSubstrings.filter((item) => item.length > 0);
  if (filtered.length === 0 || path[path.length - 1] === "status") {
    return value;
  }
  if (typeof value === "string") {
    return redactRealtimeSecretText(value, filtered, isRealtimeKitAuthored(path) ? "long" : "all");
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactRealtimeConformanceSecrets(item, filtered, path));
  }
  if (value !== null && typeof value === "object") {
    const redacted: Record<string, unknown> = {};
    for (const [itemKey, item] of Object.entries(value)) {
      redacted[itemKey] = redactRealtimeConformanceSecrets(item, filtered, [...path, itemKey]);
    }
    return redacted;
  }
  return value;
}

function realtimeConformanceStatus(
  gates: readonly OmegaRealtimeAdapterConformanceGate[]
): OmegaRealtimeAdapterConformanceStatus {
  if (gates.some((gate) => gate.status === "failed")) {
    return "failed";
  }
  if (gates.some((gate) => gate.status === "unverified")) {
    return "unverified";
  }
  if (gates.some((gate) => gate.status === "warning" || gate.status === "skipped")) {
    return "warning";
  }
  return "passed";
}

function realtimeConformanceSummary(
  adapterId: string,
  status: OmegaRealtimeAdapterConformanceStatus
): string {
  if (status === "passed") {
    return `Realtime adapter ${adapterId} passed conformance.`;
  }
  if (status === "warning") {
    return `Realtime adapter ${adapterId} passed with warnings.`;
  }
  if (status === "unverified") {
    return `Realtime adapter ${adapterId} is not verified: a declared capability or protocol has no probe.`;
  }
  return `Realtime adapter ${adapterId} failed conformance.`;
}

/**
 * Release evidence score per status: 1 passed, 0.75 warning, 0 unverified, 0 failed. An unverified run
 * scores like a failed one, since nothing showed its declarations work, but keeps its own status label.
 */
function realtimeConformanceScore(status: OmegaRealtimeAdapterConformanceStatus): number {
  switch (status) {
    case "passed":
      return 1;
    case "warning":
      return 0.75;
    case "unverified":
    case "failed":
      return 0;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

/** A gate the run did not reach because it stopped at `stoppedAt`: skipped, with the reason. */
function realtimeNotRunGate(id: string, label: string, stoppedAt: string): OmegaRealtimeAdapterConformanceGate {
  return { id, label, status: "skipped", summary: `Not run: ${realtimeStoppedRunReason(stoppedAt)}`, metadata: { stoppedAt } };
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

/**
 * Runs a kit's conformance, then stops the binding the kit built through `bindingFactory`, whether the
 * run passed, failed, stopped at `media_sources` or threw. A binding starts its
 * media subscriptions when it is built, so none may outlive the run. When the run threw, its error is
 * the one thrown. When only `stop()` threw, the kit throws an error that says so, since a subscription
 * may still be live, with the run's secret values redacted. `secretSubstrings` is read only then, so a
 * malformed input fails inside the run, after which the binding is still stopped.
 */
async function realtimeKitRunThenStopBuiltBinding<T>(
  built: RealtimeTransportBinding | undefined,
  secretSubstrings: () => readonly string[],
  run: () => Promise<T>
): Promise<T> {
  const stop = () => {
    if (built !== undefined && typeof built.stop === "function") built.stop();
  };
  let result: T;
  try {
    result = await run();
  } catch (error) {
    try {
      stop();
    } catch {
      // The run's own error is the one to report.
    }
    throw error;
  }
  try {
    stop();
  } catch (error) {
    let secrets: readonly string[] | undefined;
    try {
      secrets = secretSubstrings();
    } catch {
      secrets = undefined;
    }
    const cause = secrets === undefined ? "" : `: ${redactRealtimeConformanceSecrets(errorText(error), secrets) as string}`;
    throw new Error(`The conformance kit stopped the binding its bindingFactory built, and stop() threw${cause}. A media subscription may still be live.`);
  }
  return result;
}

/**
 * The kit summary's media requirement: `requiredMediaSources`, 0 when the run required none, and
 * `mediaRequirementSource`, `"default"` when the options left `requiredMediaSources` out (lead ruling
 * 227 (a)). The kit CLI reads both to say when no media source was required.
 */
function realtimeKitMediaRequirement(required: number | undefined): JsonObject {
  return {
    requiredMediaSources: required !== undefined && required > 0 ? required : 0,
    mediaRequirementSource: required === undefined ? "default" : "options"
  };
}

// Known issue #80: the default release evidence fingerprint is the sha256 of the report's canonical JSON. Imported
// last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { omegaEvidenceDigest } from "@omega/core";
