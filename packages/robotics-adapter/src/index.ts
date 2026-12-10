import {
  createOmegaEvidenceProofReceipt,
  createOmegaTransportBindingFromRoboticsDescriptor,
  redactSecretsInJsonValue
} from "@omega/core";
import type {
  AgentReleaseEvidence,
  JsonObject,
  JsonValue,
  Modality,
  OmegaEvidenceProofReceipt,
  OmegaRoboticsTransportDescriptorProjectionInput,
  OmegaTransportBinding,
  OmegaTransportCapability
} from "@omega/core";
import { roboticsCapabilityEvidenceGates } from "./capability-evidence.js";
import type { OmegaRoboticsCapabilityProbes, OmegaRoboticsProtocolProbes } from "./capability-evidence.js";

export {
  DEFAULT_OMEGA_ROBOTICS_CONFORMANCE_PROBE_TIMEOUT_MS,
  OMEGA_ROBOTICS_CAPABILITY_NAMES,
  OMEGA_ROBOTICS_MOTION_CAPABILITIES
} from "./capability-evidence.js";
export type {
  OmegaRoboticsCapabilityName,
  OmegaRoboticsCapabilityProbes,
  OmegaRoboticsConformanceProbe,
  OmegaRoboticsConformanceProbeContext,
  OmegaRoboticsConformanceProbeResult,
  OmegaRoboticsConformanceProbeTarget,
  OmegaRoboticsProtocolProbes
} from "./capability-evidence.js";

export const OMEGA_ROBOTICS_ADAPTER_KIT_PROTOCOL = "omega-robotics-adapter-kit/v0" as const;

/**
 * `unverified`: a declared capability or protocol that no probe exercised (the smoke step does not count).
 * It is never `passed`, and a run with one is `unverified` (or `failed`), so it is not ready.
 */
export type OmegaRoboticsAdapterConformanceGateStatus = "passed" | "warning" | "failed" | "skipped" | "unverified";
/** `failed` beats `unverified`, which beats `warning`; only `passed` is ready. */
export type OmegaRoboticsAdapterConformanceStatus = "passed" | "warning" | "unverified" | "failed";

export type OmegaRoboticsProbeKind = "sensor" | "service" | "action" | "emergency_stop";

export interface OmegaRoboticsAdapterCapabilityFlags {
  readonly sensorStream?: boolean;
  readonly actuatorCommand?: boolean;
  readonly serviceCall?: boolean;
  readonly actionGoal?: boolean;
  readonly telemetry?: boolean;
  readonly binaryFrames?: boolean;
  readonly multimodalInput?: boolean;
  readonly multimodalOutput?: boolean;
  readonly duplex?: boolean;
  readonly interrupt?: boolean;
  readonly emergencyStop?: boolean;
  readonly orderedDelivery?: boolean;
  readonly auth?: boolean;
  readonly sandbox?: boolean;
  readonly safetyEnvelope?: boolean;
  readonly proofReceipt?: boolean;
  readonly traceExport?: boolean;
}

export interface OmegaRoboticsAdapterConfig {
  readonly id: string;
  readonly name?: string;
  readonly provider?: string;
  readonly robotId?: string;
  readonly runtime?: string;
  readonly runtimes?: readonly string[];
  readonly protocols?: readonly string[];
  readonly endpoint?: string;
  readonly sensorModalities?: readonly Modality[];
  readonly actuatorModalities?: readonly Modality[];
  readonly serviceModalities?: readonly Modality[];
  readonly capabilities?: OmegaRoboticsAdapterCapabilityFlags;
  readonly requiredEnv?: readonly string[];
  readonly requiredCredentialRefs?: readonly string[];
  readonly requiredSecretRefs?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaRoboticsSensorSample {
  readonly topicId?: string;
  readonly modality?: Modality;
  readonly payload: JsonObject;
  readonly binaryBytes?: number;
  readonly timestamp?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRoboticsSensorProbe {
  readonly id: string;
  readonly topic: string;
  readonly modality?: Modality;
  readonly binary?: boolean;
  readonly metadata?: JsonObject;
  read(): Promise<OmegaRoboticsSensorSample> | OmegaRoboticsSensorSample;
}

export interface OmegaRoboticsServiceProbe {
  readonly id: string;
  readonly service: string;
  readonly request?: JsonObject;
  readonly metadata?: JsonObject;
  call(request?: JsonObject): Promise<JsonObject> | JsonObject;
}

export interface OmegaRoboticsActionProbe {
  readonly id: string;
  readonly action: string;
  readonly goal?: JsonObject;
  readonly metadata?: JsonObject;
  sendGoal(goal?: JsonObject): Promise<JsonObject> | JsonObject;
}

export interface OmegaRoboticsEmergencyStopProbe {
  readonly id: string;
  readonly metadata?: JsonObject;
  stop(reason?: string): Promise<JsonObject | void> | JsonObject | void;
}

export interface OmegaRoboticsAdapterBindingOptions {
  readonly id?: string;
  readonly sensorProbes?: readonly OmegaRoboticsSensorProbe[];
  readonly serviceProbes?: readonly OmegaRoboticsServiceProbe[];
  readonly actionProbes?: readonly OmegaRoboticsActionProbe[];
  readonly emergencyStopProbes?: readonly OmegaRoboticsEmergencyStopProbe[];
  readonly supportedEncodings?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaRoboticsAdapterBinding {
  readonly id: string;
  readonly descriptor: OmegaRoboticsTransportDescriptorProjectionInput;
  readonly transportBinding: OmegaTransportBinding;
  readonly sensorProbes: readonly OmegaRoboticsSensorProbe[];
  readonly serviceProbes: readonly OmegaRoboticsServiceProbe[];
  readonly actionProbes: readonly OmegaRoboticsActionProbe[];
  readonly emergencyStopProbes: readonly OmegaRoboticsEmergencyStopProbe[];
  readonly metadata?: JsonObject;
}

export interface OmegaRoboticsProviderAdapter {
  readonly id: string;
  readonly descriptor: OmegaRoboticsTransportDescriptorProjectionInput;
  createBinding(options?: OmegaRoboticsAdapterBindingOptions): OmegaRoboticsAdapterBinding;
}

export interface OmegaRoboticsAdapterConformanceGate {
  readonly id: string;
  readonly label: string;
  readonly status: OmegaRoboticsAdapterConformanceGateStatus;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

/**
 * Which binding probes the conformance smoke EXECUTES. Each list is an allowlist of probe ids; an empty
 * list runs none. Probes are real calls on the binding: `actionProbeIds` sends each action goal and
 * `emergencyStopProbeIds` triggers each emergency stop.
 *
 * The default is READ-ONLY: an omitted sensor or service list runs every probe of that kind, but an
 * omitted action or emergency-stop list runs none unless `motion` is true. Narrow `serviceProbeIds` too
 * if a service has side effects.
 */
export interface OmegaRoboticsAdapterSmokeOptions {
  /** Sensor probes to read. Omitted ⇒ every sensor probe. */
  readonly sensorProbeIds?: readonly string[];
  /** Service probes to call. Omitted ⇒ every service probe. */
  readonly serviceProbeIds?: readonly string[];
  /**
   * Action probes whose goal is SENT. Omitted ⇒ none, or every action probe when `motion` is true;
   * `[]` ⇒ none.
   */
  readonly actionProbeIds?: readonly string[];
  /**
   * Emergency-stop probes that are TRIGGERED. Omitted ⇒ none, or every emergency-stop probe when
   * `motion` is true; `[]` ⇒ none.
   */
  readonly emergencyStopProbeIds?: readonly string[];
  /**
   * Run every action and emergency-stop probe the id lists do not narrow. On a live robot this moves
   * and stops it: set it only for a bench or simulated robot, or a supervised run.
   *
   * @default false
   */
  readonly motion?: boolean;
  /** Reason passed to each triggered emergency stop. Default "omega-robotics-conformance". */
  readonly emergencyStopReason?: string;
}

export interface OmegaRoboticsAdapterSmokeResult {
  readonly kind: OmegaRoboticsProbeKind;
  readonly probeId: string;
  readonly status: "passed" | "failed";
  readonly summary: string;
  readonly output?: JsonValue;
  readonly metadata?: JsonObject;
}

export interface OmegaRoboticsAdapterConformanceOptions {
  readonly descriptor: OmegaRoboticsTransportDescriptorProjectionInput;
  readonly binding?: OmegaRoboticsAdapterBinding;
  readonly transportBinding?: OmegaTransportBinding;
  readonly requiredProtocols?: readonly string[];
  readonly requiredCapabilities?: readonly OmegaTransportCapability[];
  /**
   * The modalities the robot must offer. `modality_coverage` compares this list with the descriptor's sensor,
   * actuator and service modalities, plus `event` if it declares sensorStream, telemetry, serviceCall,
   * actionGoal or actuatorCommand, and nothing more: no sample is read or sent to check a modality.
   * @default []
   */
  readonly requiredModalities?: readonly Modality[];
  readonly requireBinding?: boolean;
  readonly requiredSensorProbes?: number;
  readonly requiredServiceProbes?: number;
  readonly requiredActionProbes?: number;
  readonly requiredEmergencyStopProbes?: number;
  /**
   * The smoke step executes the binding's probes against whatever the binding talks to. Omitted (the
   * default) is read-only: every sensor read and service call, and no action goal or emergency stop;
   * the action and emergency-stop smoke gates are then "skipped", so the report is not "passed".
   * `{ motion: true }` also sends every action goal and triggers every emergency stop, which on a live
   * robot moves and stops it. `false` runs no probe, the capability and protocol probes included. An
   * explicit empty id list with a required count above 0 fails that smoke gate.
   */
  readonly smoke?: false | OmegaRoboticsAdapterSmokeOptions;
  /**
   * Strings (tokens, credentials) that must not appear in the report. Each is replaced by
   * `[redacted]`, and the `no_secret_values` gate fails when one appeared. Probe output is always
   * redacted by field name (`token`, `apiKey`, `password`, ...) and by known token shapes as well,
   * with or without this list.
   */
  readonly forbiddenSubstrings?: readonly string[];
  /**
   * Executable evidence for each capability flag the descriptor declares `true`. Each declared flag gets a
   * `capability_probe:<name>` gate: `passed` when its probe returns `ok: true`, `failed` when it returns
   * `ok: false`, throws or times out, and `unverified` with no probe. The smoke step is not evidence:
   * `sensorStream`, `serviceCall`, `actionGoal`, `actuatorCommand` and `emergencyStop` need a probe too,
   * even when the smoke gate of their kind passed. Only `proofReceipt` has a fallback without a probe:
   * converting the report to a receipt, which checks the kit's receipt, not the provider. Probes follow `smoke`:
   * `smoke: false` runs none, and the probes of `actuatorCommand`, `actionGoal`, `interrupt` and
   * `emergencyStop`, which can move the robot, run only with `smoke: { motion: true }`.
   */
  readonly capabilityProbes?: OmegaRoboticsCapabilityProbes;
  /**
   * The same for each protocol the descriptor lists, such as `ros2` or `dds`: a `protocol_probe:<name>`
   * gate each. They run unless `smoke` is false, so keep them read-only (read one topic).
   */
  readonly protocolProbes?: OmegaRoboticsProtocolProbes;
  /**
   * How long one probe may run before its gate fails, in milliseconds. A value that is not a positive
   * number means the default. @default 10000
   */
  readonly probeTimeoutMs?: number;
  readonly checkedAt?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRoboticsAdapterConformanceReport {
  readonly id: string;
  readonly adapterId: string;
  readonly status: OmegaRoboticsAdapterConformanceStatus;
  readonly checkedAt: string;
  readonly descriptor: OmegaRoboticsTransportDescriptorProjectionInput;
  readonly transportBinding: OmegaTransportBinding;
  readonly binding?: {
    readonly sensorProbeCount: number;
    readonly serviceProbeCount: number;
    readonly actionProbeCount: number;
    readonly emergencyStopProbeCount: number;
    readonly metadata?: JsonObject;
  };
  readonly smokeResults: readonly OmegaRoboticsAdapterSmokeResult[];
  readonly gates: readonly OmegaRoboticsAdapterConformanceGate[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRoboticsAdapterConformanceReleaseEvidenceOptions {
  readonly id?: string;
  readonly uri?: string;
  readonly fingerprint?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRoboticsAdapterConformanceProofReceiptOptions {
  readonly surface?: string;
  readonly generatedAt?: string;
  readonly metadata?: JsonObject;
  readonly evidenceRefs?: Readonly<Record<string, readonly string[]>>;
}

export interface OmegaRoboticsProviderConformanceKitOptions
  extends Omit<OmegaRoboticsAdapterConformanceOptions, "descriptor" | "binding" | "transportBinding" | "metadata"> {
  readonly provider: OmegaRoboticsProviderAdapter;
  readonly binding?: OmegaRoboticsAdapterBinding;
  readonly bindingFactory?: (
    provider: OmegaRoboticsProviderAdapter
  ) => Promise<OmegaRoboticsAdapterBinding> | OmegaRoboticsAdapterBinding;
  readonly releaseEvidence?: OmegaRoboticsAdapterConformanceReleaseEvidenceOptions;
  readonly proofReceipt?: OmegaRoboticsAdapterConformanceProofReceiptOptions;
  readonly packageId?: string;
  readonly adapterFamily?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRoboticsProviderConformanceKitResult {
  readonly protocol: typeof OMEGA_ROBOTICS_ADAPTER_KIT_PROTOCOL;
  readonly adapterId: string;
  readonly providerId: string;
  readonly checkedAt: string;
  readonly status: OmegaRoboticsAdapterConformanceStatus;
  readonly ready: boolean;
  readonly report: OmegaRoboticsAdapterConformanceReport;
  readonly releaseEvidence: AgentReleaseEvidence;
  readonly proofReceipt: OmegaEvidenceProofReceipt;
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

const DEFAULT_ROBOTICS_ADAPTER_CAPABILITIES: Required<OmegaRoboticsAdapterCapabilityFlags> = {
  sensorStream: false,
  actuatorCommand: false,
  serviceCall: false,
  actionGoal: false,
  telemetry: false,
  binaryFrames: false,
  multimodalInput: false,
  multimodalOutput: false,
  duplex: false,
  interrupt: false,
  emergencyStop: false,
  orderedDelivery: false,
  auth: false,
  sandbox: false,
  safetyEnvelope: false,
  proofReceipt: true,
  traceExport: true
};

export function createOmegaRoboticsProviderAdapter(config: OmegaRoboticsAdapterConfig): OmegaRoboticsProviderAdapter {
  const descriptor = createOmegaRoboticsAdapterDescriptor(config);
  return {
    id: descriptor.id,
    descriptor,
    createBinding(options = {}) {
      return createOmegaRoboticsAdapterBinding(config, options);
    }
  };
}

export function createOmegaRoboticsAdapterDescriptor(
  config: OmegaRoboticsAdapterConfig
): OmegaRoboticsTransportDescriptorProjectionInput {
  const capabilities = {
    ...DEFAULT_ROBOTICS_ADAPTER_CAPABILITIES,
    ...(config.capabilities ?? {})
  };
  return compact({
    id: config.id,
    name: config.name ?? config.id,
    provider: config.provider ?? "omega-robotics-adapter",
    robotId: config.robotId,
    runtime: config.runtime,
    runtimes: config.runtimes,
    protocols: config.protocols ?? ["custom"],
    endpoint: config.endpoint,
    sensorModalities: config.sensorModalities,
    actuatorModalities: config.actuatorModalities,
    serviceModalities: config.serviceModalities,
    capabilities,
    requiredEnv: config.requiredEnv,
    requiredCredentialRefs: config.requiredCredentialRefs,
    requiredSecretRefs: config.requiredSecretRefs,
    evidenceRefs: uniqueStrings([
      ...(config.evidenceRefs ?? []),
      `robotics-adapter:${config.id}`
    ]),
    metadata: mergeJsonObjects({
      adapterFamily: "robotics-provider",
      concreteProviderPackage: "@omega/robotics-adapter"
    }, config.metadata)
  } as Record<string, unknown>) as unknown as OmegaRoboticsTransportDescriptorProjectionInput;
}

export function createOmegaRoboticsAdapterBinding(
  config: OmegaRoboticsAdapterConfig,
  options: OmegaRoboticsAdapterBindingOptions = {}
): OmegaRoboticsAdapterBinding {
  const descriptor = createOmegaRoboticsAdapterDescriptor(config);
  const transportBinding = createOmegaTransportBindingFromRoboticsDescriptor(descriptor, {
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.supportedEncodings !== undefined ? { supportedEncodings: options.supportedEncodings } : {}),
    evidenceRefs: uniqueStrings([
      ...(descriptor.evidenceRefs ?? []),
      ...(options.evidenceRefs ?? [])
    ]),
    metadata: mergeJsonObjects(options.metadata, {
      roboticsBindingId: options.id ?? `${descriptor.id}.transport-binding`,
      sensorProbeCount: options.sensorProbes?.length ?? 0,
      serviceProbeCount: options.serviceProbes?.length ?? 0,
      actionProbeCount: options.actionProbes?.length ?? 0,
      emergencyStopProbeCount: options.emergencyStopProbes?.length ?? 0
    })
  });
  return compact({
    id: options.id ?? `${descriptor.id}.binding`,
    descriptor,
    transportBinding,
    sensorProbes: [...(options.sensorProbes ?? [])],
    serviceProbes: [...(options.serviceProbes ?? [])],
    actionProbes: [...(options.actionProbes ?? [])],
    emergencyStopProbes: [...(options.emergencyStopProbes ?? [])],
    metadata: options.metadata
  } as Record<string, unknown>) as unknown as OmegaRoboticsAdapterBinding;
}

export async function runOmegaRoboticsAdapterConformance(
  options: OmegaRoboticsAdapterConformanceOptions
): Promise<OmegaRoboticsAdapterConformanceReport> {
  const checkedAt = options.checkedAt ?? new Date().toISOString();
  const transportBinding = options.transportBinding ?? options.binding?.transportBinding ??
    createOmegaTransportBindingFromRoboticsDescriptor(options.descriptor);
  const gates: OmegaRoboticsAdapterConformanceGate[] = [
    roboticsDescriptorGate(options.descriptor),
    roboticsTransportBindingGate(options.descriptor, transportBinding),
    roboticsProtocolGate(options.descriptor, options.requiredProtocols ?? []),
    roboticsCapabilityGate(transportBinding, options.requiredCapabilities ?? []),
    roboticsModalityGate(transportBinding, options.requiredModalities ?? [])
  ];

  const bindingEvidence = options.binding !== undefined ? roboticsBindingEvidence(options.binding) : undefined;
  if (options.binding === undefined) {
    gates.push({
      id: "binding_present",
      label: "Binding",
      status: options.requireBinding ? "failed" : "skipped",
      summary: options.requireBinding
        ? "Robotics adapter conformance requires executable binding evidence."
        : "Robotics binding evidence was not provided."
    });
  } else {
    const evidence = roboticsBindingEvidence(options.binding);
    gates.push({
      id: "binding_present",
      label: "Binding",
      status: "passed",
      summary: "Robotics adapter binding is present and inspectable.",
      metadata: compact({ ...evidence } as Record<string, unknown>) as JsonObject
    });
    gates.push(roboticsCountGate("sensor_probe_count", "Sensor Probes", evidence.sensorProbeCount, options.requiredSensorProbes ?? 0));
    gates.push(roboticsCountGate("service_probe_count", "Service Probes", evidence.serviceProbeCount, options.requiredServiceProbes ?? 0));
    gates.push(roboticsCountGate("action_probe_count", "Action Probes", evidence.actionProbeCount, options.requiredActionProbes ?? 0));
    gates.push(roboticsCountGate(
      "emergency_stop_probe_count",
      "Emergency Stop Probes",
      evidence.emergencyStopProbeCount,
      options.requiredEmergencyStopProbes ?? 0
    ));
  }

  const smokeResults = options.smoke === false || options.binding === undefined
    ? []
    : await runOmegaRoboticsAdapterSmoke(options.binding, options.smoke ?? {});
  gates.push(roboticsSmokeGate(
    "sensor_smoke",
    "Sensor Smoke",
    smokeResults.filter((result) => result.kind === "sensor"),
    options.binding === undefined || options.smoke === false ? "skipped" : (options.requiredSensorProbes ?? 0) > 0 ? "failed" : "skipped"
  ));
  gates.push(roboticsSmokeGate(
    "service_smoke",
    "Service Smoke",
    smokeResults.filter((result) => result.kind === "service"),
    options.binding === undefined || options.smoke === false ? "skipped" : (options.requiredServiceProbes ?? 0) > 0 ? "failed" : "skipped"
  ));
  gates.push(roboticsSmokeGate(
    "action_smoke",
    "Action Smoke",
    smokeResults.filter((result) => result.kind === "action"),
    motionSmokeEmptyStatus(options, options.smoke === false ? undefined : options.smoke?.actionProbeIds, options.requiredActionProbes)
  ));
  gates.push(roboticsSmokeGate(
    "emergency_stop_smoke",
    "Emergency Stop Smoke",
    smokeResults.filter((result) => result.kind === "emergency_stop"),
    motionSmokeEmptyStatus(
      options,
      options.smoke === false ? undefined : options.smoke?.emergencyStopProbeIds,
      options.requiredEmergencyStopProbes
    )
  ));

  // A declaration is a claim, not evidence: each declared capability and protocol earns its own gate
  // from a probe the caller passed, or stays `unverified`. The smoke gates above are not
  // evidence for any flag.
  const provisionalReport = (): OmegaRoboticsAdapterConformanceReport => compact({
    id: `robotics_adapter_conformance_${options.descriptor.id}`,
    adapterId: options.descriptor.id,
    status: roboticsConformanceStatus(gates),
    checkedAt,
    descriptor: options.descriptor,
    transportBinding,
    smokeResults,
    gates: [...gates],
    summary: roboticsConformanceSummary(options.descriptor.id, roboticsConformanceStatus(gates))
  } as Record<string, unknown>) as unknown as OmegaRoboticsAdapterConformanceReport;
  gates.push(...await roboticsCapabilityEvidenceGates({
    descriptor: options.descriptor,
    binding: options.binding,
    capabilityProbes: options.capabilityProbes,
    protocolProbes: options.protocolProbes,
    probeTimeoutMs: options.probeTimeoutMs,
    smoke: options.smoke,
    buildProofReceipt: () => omegaRoboticsAdapterConformanceReportToProofReceipt(provisionalReport())
  }));

  const secretSubstrings = (options.forbiddenSubstrings ?? []).filter((item) => item.length > 0);
  const preSecretReport = compact({
    id: `robotics_adapter_conformance_${options.descriptor.id}`,
    adapterId: options.descriptor.id,
    status: roboticsConformanceStatus(gates),
    checkedAt,
    descriptor: options.descriptor,
    transportBinding,
    binding: bindingEvidence,
    smokeResults,
    gates,
    summary: roboticsConformanceSummary(options.descriptor.id, roboticsConformanceStatus(gates)),
    metadata: options.metadata
  } as Record<string, unknown>);
  gates.push(noSecretRoboticsConformanceGate(preSecretReport, secretSubstrings));
  const status = roboticsConformanceStatus(gates);
  const report = compact({
    ...preSecretReport,
    status,
    gates,
    summary: roboticsConformanceSummary(options.descriptor.id, status)
  } as Record<string, unknown>);
  return redactRoboticsConformanceSecrets(report, secretSubstrings) as unknown as OmegaRoboticsAdapterConformanceReport;
}

export function omegaRoboticsAdapterConformanceReportToReleaseEvidence(
  report: OmegaRoboticsAdapterConformanceReport,
  options: OmegaRoboticsAdapterConformanceReleaseEvidenceOptions = {}
): AgentReleaseEvidence {
  const failedGates = report.gates.filter((gate) => gate.status === "failed").length;
  const warningGates = report.gates.filter((gate) => gate.status === "warning").length;
  const skippedGates = report.gates.filter((gate) => gate.status === "skipped").length;
  return compact({
    id: options.id ?? report.id,
    kind: "robotics_provider_conformance",
    status: report.status,
    passed: report.status === "passed",
    score: roboticsConformanceScore(report.status),
    fingerprint: options.fingerprint ?? omegaEvidenceDigest(report),
    uri: options.uri,
    summary: report.summary,
    metadata: mergeJsonObjects(compact({
      ...roboticsEvidenceMetadata(report),
      adapterKind: "robotics",
      adapterId: report.adapterId,
      providerId: report.descriptor.provider,
      robotId: report.descriptor.robotId,
      package: jsonMetadataString(report.metadata, "concreteProviderPackage") ?? jsonMetadataString(report.descriptor.metadata, "concreteProviderPackage"),
      adapterFamily: jsonMetadataString(report.metadata, "adapterFamily") ?? jsonMetadataString(report.descriptor.metadata, "adapterFamily"),
      protocols: [...(report.descriptor.protocols ?? [])],
      transportBindingId: report.transportBinding.id,
      transportFamily: report.transportBinding.family,
      transportProtocol: report.transportBinding.transportProtocol,
      gates: report.gates.length,
      passedGates: report.gates.filter((gate) => gate.status === "passed").length,
      failedGates,
      warningGates,
      skippedGates,
      smokeResults: report.smokeResults.length,
      sensorProbes: report.binding?.sensorProbeCount,
      serviceProbes: report.binding?.serviceProbeCount,
      actionProbes: report.binding?.actionProbeCount,
      emergencyStopProbes: report.binding?.emergencyStopProbeCount
    } as Record<string, unknown>) as JsonObject, options.metadata)
  } as Record<string, unknown>) as unknown as AgentReleaseEvidence;
}

export function omegaRoboticsAdapterConformanceReportToProofReceipt(
  report: OmegaRoboticsAdapterConformanceReport,
  options: OmegaRoboticsAdapterConformanceProofReceiptOptions = {}
): OmegaEvidenceProofReceipt {
  return createOmegaEvidenceProofReceipt({
    surface: options.surface ?? "robotics-adapter-conformance",
    generatedAt: options.generatedAt ?? report.checkedAt,
    // The receipt says what the report says; an unverified report is a failed receipt (a receipt has no
    // unverified status), so it never reads as ready.
    status: report.status === "unverified" ? "failed" : report.status,
    subject: {
      kind: "robotics_provider_conformance",
      id: report.adapterId,
      ref: report.id,
      metadata: compact({
        providerId: report.descriptor.provider,
        robotId: report.descriptor.robotId,
        protocols: [...(report.descriptor.protocols ?? [])],
        transportBindingId: report.transportBinding.id
      } as Record<string, unknown>) as JsonObject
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
    metrics: compact({
      ...roboticsEvidenceMetadata(report),
      adapterId: report.adapterId,
      providerId: report.descriptor.provider,
      robotId: report.descriptor.robotId,
      status: report.status,
      gates: report.gates.length,
      passedGates: report.gates.filter((gate) => gate.status === "passed").length,
      failedGates: report.gates.filter((gate) => gate.status === "failed").length,
      warningGates: report.gates.filter((gate) => gate.status === "warning").length,
      skippedGates: report.gates.filter((gate) => gate.status === "skipped").length,
      smokeResults: report.smokeResults.length,
      sensorProbes: report.binding?.sensorProbeCount,
      serviceProbes: report.binding?.serviceProbeCount,
      actionProbes: report.binding?.actionProbeCount,
      emergencyStopProbes: report.binding?.emergencyStopProbeCount,
      transportFamily: report.transportBinding.family,
      transportProtocol: report.transportBinding.transportProtocol
    } as Record<string, unknown>) as JsonObject,
    metadata: mergeJsonObjects(report.metadata, options.metadata)
  });
}

export async function runOmegaRoboticsProviderConformanceKit(
  options: OmegaRoboticsProviderConformanceKitOptions
): Promise<OmegaRoboticsProviderConformanceKitResult> {
  const binding = options.binding ?? (
    options.bindingFactory !== undefined
      ? await options.bindingFactory(options.provider)
      : undefined
  );
  const report = await runOmegaRoboticsAdapterConformance({
    ...options,
    descriptor: options.provider.descriptor,
    ...(binding !== undefined ? { binding } : {}),
    metadata: mergeJsonObjects(options.provider.descriptor.metadata, options.metadata, compact({
      conformanceKitProtocol: OMEGA_ROBOTICS_ADAPTER_KIT_PROTOCOL,
      concreteProviderPackage: options.packageId ?? jsonMetadataString(options.provider.descriptor.metadata, "concreteProviderPackage"),
      adapterFamily: options.adapterFamily ?? jsonMetadataString(options.provider.descriptor.metadata, "adapterFamily")
    } as Record<string, unknown>) as JsonObject)
  });
  const releaseEvidence = omegaRoboticsAdapterConformanceReportToReleaseEvidence(report, options.releaseEvidence);
  const proofReceipt = omegaRoboticsAdapterConformanceReportToProofReceipt(report, options.proofReceipt);
  const summary = compact({
    protocol: OMEGA_ROBOTICS_ADAPTER_KIT_PROTOCOL,
    adapterId: report.adapterId,
    providerId: report.descriptor.provider,
    package: options.packageId ?? jsonMetadataString(report.descriptor.metadata, "concreteProviderPackage"),
    adapterFamily: options.adapterFamily ?? jsonMetadataString(report.descriptor.metadata, "adapterFamily"),
    status: report.status,
    ready: report.status === "passed",
    gates: report.gates.length,
    passedGates: report.gates.filter((gate) => gate.status === "passed").length,
    failedGates: report.gates.filter((gate) => gate.status === "failed").length,
    warningGates: report.gates.filter((gate) => gate.status === "warning").length,
    skippedGates: report.gates.filter((gate) => gate.status === "skipped").length,
    unverifiedGates: report.gates.filter((gate) => gate.status === "unverified").length,
    unverifiedGateIds: report.gates.filter((gate) => gate.status === "unverified").map((gate) => gate.id),
    sensorProbes: report.binding?.sensorProbeCount,
    serviceProbes: report.binding?.serviceProbeCount,
    actionProbes: report.binding?.actionProbeCount,
    emergencyStopProbes: report.binding?.emergencyStopProbeCount,
    smokeResults: report.smokeResults.length,
    releaseEvidenceId: releaseEvidence.id,
    proofReceiptSubject: proofReceipt.subject.kind,
    noSecretGate: report.gates.find((gate) => gate.id === "no_secret_values")?.status
  } as Record<string, unknown>) as JsonObject;
  return compact({
    protocol: OMEGA_ROBOTICS_ADAPTER_KIT_PROTOCOL,
    adapterId: report.adapterId,
    providerId: report.descriptor.provider ?? "omega-robotics-adapter",
    checkedAt: report.checkedAt,
    status: report.status,
    ready: report.status === "passed",
    report,
    releaseEvidence,
    proofReceipt,
    summary,
    metadata: mergeJsonObjects(options.metadata, compact({
      package: options.packageId,
      adapterFamily: options.adapterFamily
    } as Record<string, unknown>) as JsonObject)
  } as Record<string, unknown>) as unknown as OmegaRoboticsProviderConformanceKitResult;
}

async function runOmegaRoboticsAdapterSmoke(
  binding: OmegaRoboticsAdapterBinding,
  options: OmegaRoboticsAdapterSmokeOptions
): Promise<readonly OmegaRoboticsAdapterSmokeResult[]> {
  const sensorIds = new Set(options.sensorProbeIds ?? binding.sensorProbes.map((probe) => probe.id));
  const serviceIds = new Set(options.serviceProbeIds ?? binding.serviceProbes.map((probe) => probe.id));
  // Read-only by default: motion probes run only when listed or when `motion` is set.
  const motion = options.motion === true;
  const actionIds = new Set(options.actionProbeIds ?? (motion ? binding.actionProbes.map((probe) => probe.id) : []));
  const emergencyIds = new Set(
    options.emergencyStopProbeIds ?? (motion ? binding.emergencyStopProbes.map((probe) => probe.id) : [])
  );
  const results: OmegaRoboticsAdapterSmokeResult[] = [];
  for (const probe of binding.sensorProbes.filter((item) => sensorIds.has(item.id))) {
    results.push(await runProbe("sensor", probe.id, async () => {
      const sample = await probe.read();
      return compact({
        topicId: sample.topicId ?? probe.topic,
        modality: sample.modality ?? probe.modality,
        payload: sample.payload,
        binaryBytes: sample.binaryBytes,
        metadata: mergeJsonObjects(probe.metadata, sample.metadata)
      } as Record<string, unknown>) as JsonValue;
    }));
  }
  for (const probe of binding.serviceProbes.filter((item) => serviceIds.has(item.id))) {
    results.push(await runProbe("service", probe.id, async () => await probe.call(probe.request)));
  }
  for (const probe of binding.actionProbes.filter((item) => actionIds.has(item.id))) {
    results.push(await runProbe("action", probe.id, async () => await probe.sendGoal(probe.goal)));
  }
  for (const probe of binding.emergencyStopProbes.filter((item) => emergencyIds.has(item.id))) {
    results.push(await runProbe("emergency_stop", probe.id, async () => {
      const output = await probe.stop(options.emergencyStopReason ?? "omega-robotics-conformance");
      return output ?? { status: "ok" };
    }));
  }
  return results;
}

/**
 * The status of an action or emergency-stop smoke gate that ran nothing. A probe kind left out by the
 * read-only default is "skipped"; one narrowed to nothing by an explicit list fails when required.
 */
function motionSmokeEmptyStatus(
  options: OmegaRoboticsAdapterConformanceOptions,
  ids: readonly string[] | undefined,
  required: number | undefined
): OmegaRoboticsAdapterConformanceGateStatus {
  if (options.binding === undefined || options.smoke === false) return "skipped";
  if (ids === undefined && options.smoke?.motion !== true) return "skipped";
  return (required ?? 0) > 0 ? "failed" : "skipped";
}

async function runProbe(
  kind: OmegaRoboticsProbeKind,
  probeId: string,
  callback: () => Promise<JsonValue> | JsonValue
): Promise<OmegaRoboticsAdapterSmokeResult> {
  try {
    // Redacted before it is stored: a probe that echoes a credential must not put it in the report.
    const output = redactSecretsInJsonValue(await callback());
    return {
      kind,
      probeId,
      status: "passed",
      summary: `${kind} probe ${probeId} executed successfully.`,
      output
    };
  } catch (error) {
    return {
      kind,
      probeId,
      status: "failed",
      summary: `${kind} probe ${probeId} failed: ${formatError(error)}.`
    };
  }
}

function roboticsDescriptorGate(
  descriptor: OmegaRoboticsTransportDescriptorProjectionInput
): OmegaRoboticsAdapterConformanceGate {
  const missing = [
    ...(!descriptor.id.trim() ? ["id"] : []),
    ...(!((descriptor.provider ?? "").trim()) ? ["provider"] : []),
    ...((descriptor.protocols ?? []).length === 0 ? ["protocols"] : [])
  ];
  return compact({
    id: "descriptor_shape",
    label: "Descriptor",
    status: missing.length === 0 ? "passed" : "failed",
    summary: missing.length === 0
      ? `Robotics adapter descriptor ${descriptor.id} has identity, provider, and protocol evidence.`
      : `Robotics adapter descriptor ${descriptor.id || "unknown"} is missing ${missing.join(", ")}.`,
    metadata: missing.length > 0 ? { missing } : undefined
  } as Record<string, unknown>) as unknown as OmegaRoboticsAdapterConformanceGate;
}

function roboticsTransportBindingGate(
  descriptor: OmegaRoboticsTransportDescriptorProjectionInput,
  binding: OmegaTransportBinding
): OmegaRoboticsAdapterConformanceGate {
  const source = binding.metadata?.source;
  const descriptorId = binding.metadata?.descriptorId;
  const status = source === "robotics_transport_descriptor" && descriptorId === descriptor.id ? "passed" : "failed";
  return {
    id: "transport_binding_projection",
    label: "Transport Binding Projection",
    status,
    summary: status === "passed"
      ? `Robotics descriptor ${descriptor.id} projected into transport binding ${binding.id}.`
      : `Transport binding ${binding.id} is not traceably projected from robotics descriptor ${descriptor.id}.`,
    metadata: compact({
      bindingId: binding.id,
      family: binding.family,
      protocol: binding.transportProtocol,
      source: typeof source === "string" ? source : undefined,
      descriptorId: typeof descriptorId === "string" ? descriptorId : undefined
    } as Record<string, unknown>) as JsonObject
  };
}

function roboticsProtocolGate(
  descriptor: OmegaRoboticsTransportDescriptorProjectionInput,
  requiredProtocols: readonly string[]
): OmegaRoboticsAdapterConformanceGate {
  const observed = descriptor.protocols ?? [];
  const missing = requiredProtocols.filter((protocol) => !observed.includes(protocol));
  return {
    id: "protocol_coverage",
    label: "Protocol Coverage",
    status: missing.length === 0 ? "passed" : "failed",
    summary: missing.length === 0
      ? "Robotics adapter covers required transport protocols."
      : `Robotics adapter is missing required protocol(s): ${missing.join(", ")}.`,
    metadata: { requiredProtocols: [...requiredProtocols], observedProtocols: [...observed], missingProtocols: missing }
  };
}

function roboticsCapabilityGate(
  binding: OmegaTransportBinding,
  requiredCapabilities: readonly OmegaTransportCapability[]
): OmegaRoboticsAdapterConformanceGate {
  const missing = requiredCapabilities.filter((capability) => !binding.capabilities.includes(capability));
  return {
    id: "capability_coverage",
    label: "Capability Coverage",
    status: missing.length === 0 ? "passed" : "failed",
    summary: missing.length === 0
      ? "Robotics adapter covers required portable capabilities."
      : `Robotics adapter is missing required portable capability/capabilities: ${missing.join(", ")}.`,
    metadata: { requiredCapabilities: [...requiredCapabilities], observedCapabilities: [...binding.capabilities], missingCapabilities: missing }
  };
}

function roboticsModalityGate(
  binding: OmegaTransportBinding,
  requiredModalities: readonly Modality[]
): OmegaRoboticsAdapterConformanceGate {
  const missing = requiredModalities.filter((modality) => !binding.modalities.includes(modality));
  return {
    id: "modality_coverage",
    label: "Modality Coverage",
    status: missing.length === 0 ? "passed" : "failed",
    summary: missing.length === 0
      ? "Robotics adapter covers required modalities."
      : `Robotics adapter is missing required modality/modalities: ${missing.join(", ")}.`,
    metadata: { requiredModalities: [...requiredModalities], observedModalities: [...binding.modalities], missingModalities: missing }
  };
}

function roboticsBindingEvidence(binding: OmegaRoboticsAdapterBinding): NonNullable<OmegaRoboticsAdapterConformanceReport["binding"]> {
  return compact({
    sensorProbeCount: binding.sensorProbes.length,
    serviceProbeCount: binding.serviceProbes.length,
    actionProbeCount: binding.actionProbes.length,
    emergencyStopProbeCount: binding.emergencyStopProbes.length,
    metadata: binding.metadata
  } as Record<string, unknown>) as NonNullable<OmegaRoboticsAdapterConformanceReport["binding"]>;
}

function roboticsCountGate(
  id: string,
  label: string,
  observed: number,
  required: number
): OmegaRoboticsAdapterConformanceGate {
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

function roboticsSmokeGate(
  id: string,
  label: string,
  results: readonly OmegaRoboticsAdapterSmokeResult[],
  emptyStatus: OmegaRoboticsAdapterConformanceGateStatus
): OmegaRoboticsAdapterConformanceGate {
  if (results.length === 0) {
    return {
      id,
      label,
      status: emptyStatus,
      summary: `${label} produced no executable smoke evidence.`
    };
  }
  const failed = results.filter((result) => result.status === "failed");
  return {
    id,
    label,
    status: failed.length === 0 ? "passed" : "failed",
    summary: failed.length === 0
      ? `${label} executed ${results.length} probe(s).`
      : `${label} failed ${failed.length}/${results.length} probe(s).`,
    metadata: {
      probeIds: results.map((result) => result.probeId),
      failedProbeIds: failed.map((result) => result.probeId)
    }
  };
}

function noSecretRoboticsConformanceGate(
  report: Record<string, unknown>,
  forbiddenSubstrings: readonly string[]
): OmegaRoboticsAdapterConformanceGate {
  if (forbiddenSubstrings.length === 0) {
    return {
      id: "no_secret_values",
      label: "Configured secret checks",
      status: "passed",
      summary:
        "No forbidden secret substrings were configured; probe output was redacted by field name and known token " +
        "shapes only. List every token or credential a client can return in forbiddenSubstrings."
    };
  }
  const serialized = JSON.stringify(report);
  const matchCount = forbiddenSubstrings.filter((item) => serialized.includes(item)).length;
  return {
    id: "no_secret_values",
    label: "Configured secret checks",
    status: matchCount === 0 ? "passed" : "failed",
    summary: matchCount === 0
      ? "Robotics conformance evidence does not contain configured forbidden secret substrings."
      : `Robotics conformance evidence contains ${matchCount} configured forbidden secret substring(s).`,
    metadata: { checkedSubstringCount: forbiddenSubstrings.length, matchCount }
  };
}

function roboticsConformanceStatus(
  gates: readonly OmegaRoboticsAdapterConformanceGate[]
): OmegaRoboticsAdapterConformanceStatus {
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

function roboticsConformanceSummary(adapterId: string, status: OmegaRoboticsAdapterConformanceStatus): string {
  if (status === "passed") {
    return `Robotics adapter ${adapterId} passed conformance.`;
  }
  if (status === "warning") {
    return `Robotics adapter ${adapterId} passed with warnings.`;
  }
  if (status === "unverified") {
    return `Robotics adapter ${adapterId} is not verified: a declared capability or protocol has no probe.`;
  }
  return `Robotics adapter ${adapterId} failed conformance.`;
}

/**
 * Release evidence score per status: 1 passed, 0.75 warning, 0 unverified, 0 failed. An unverified run
 * scores like a failed one, since nothing showed its declarations work, but keeps its own status label.
 */
function roboticsConformanceScore(status: OmegaRoboticsAdapterConformanceStatus): number {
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

/** Which gates are unverified, and which declared capabilities and protocols were and were not verified. */
function roboticsEvidenceMetadata(report: OmegaRoboticsAdapterConformanceReport): JsonObject {
  const probed = (prefix: string, status: OmegaRoboticsAdapterConformanceGateStatus) => report.gates
    .filter((gate) => gate.id.startsWith(prefix) && gate.status === status)
    .map((gate) => gate.id.slice(prefix.length));
  const unverifiedGateIds = report.gates.filter((gate) => gate.status === "unverified").map((gate) => gate.id);
  return {
    unverifiedGates: unverifiedGateIds.length,
    unverifiedGateIds,
    verifiedCapabilities: probed("capability_probe:", "passed"),
    unverifiedCapabilities: probed("capability_probe:", "unverified"),
    verifiedProtocols: probed("protocol_probe:", "passed"),
    unverifiedProtocols: probed("protocol_probe:", "unverified")
  };
}

function redactRoboticsConformanceSecrets(value: unknown, forbiddenSubstrings: readonly string[]): unknown {
  const filtered = forbiddenSubstrings.filter((item) => item.length > 0);
  if (filtered.length === 0) {
    return value;
  }
  if (typeof value === "string") {
    return filtered.reduce((redacted, secret) => redacted.split(secret).join("[redacted]"), value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactRoboticsConformanceSecrets(item, filtered));
  }
  if (value !== null && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = redactRoboticsConformanceSecrets(item, filtered);
    }
    return output;
  }
  return value;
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

function jsonMetadataString(value: JsonObject | undefined, key: string): string | undefined {
  const item = value?.[key];
  return typeof item === "string" ? item : undefined;
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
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

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Known issue #80: the default release evidence fingerprint is the sha256 of the report's canonical JSON. Imported
// last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { omegaEvidenceDigest } from "@omega/core";
