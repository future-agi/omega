import type {
  JsonObject,
  JsonValue,
  Modality,
  OmegaTransportCapability
} from "@omega/core";
import {
  createOmegaRoboticsProviderAdapter,
  runOmegaRoboticsProviderConformanceKit,
  type OmegaRoboticsActionProbe,
  type OmegaRoboticsAdapterBinding,
  type OmegaRoboticsAdapterBindingOptions,
  type OmegaRoboticsAdapterCapabilityFlags,
  type OmegaRoboticsAdapterConfig,
  type OmegaRoboticsEmergencyStopProbe,
  type OmegaRoboticsProviderAdapter,
  type OmegaRoboticsProviderConformanceKitOptions,
  type OmegaRoboticsProviderConformanceKitResult,
  type OmegaRoboticsSensorProbe,
  type OmegaRoboticsSensorSample,
  type OmegaRoboticsServiceProbe
} from "@omega/robotics-adapter";

export const OMEGA_ROBOTICS_ROS2_PROVIDER_PACKAGE_ID = "@omega/robotics-ros2-provider" as const;
export const OMEGA_ROBOTICS_ROS2_PROVIDER_KIND = "ros2" as const;
export const OMEGA_ROBOTICS_ROS2_ADAPTER_FAMILY = "ros2" as const;

export interface OmegaRos2RoboticsProviderConfig {
  readonly id?: string;
  readonly name?: string;
  readonly provider?: string;
  readonly robotId?: string;
  readonly runtime?: string;
  readonly namespace?: string;
  readonly domainId?: string | number;
  readonly domainIdEnv?: string;
  readonly endpoint?: string;
  readonly protocols?: readonly string[];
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

export interface OmegaRos2SensorSubscription {
  readonly id: string;
  readonly topic: string;
  readonly modality?: Modality;
  readonly binary?: boolean;
  readonly metadata?: JsonObject;
  read(): Promise<OmegaRoboticsSensorSample> | OmegaRoboticsSensorSample;
}

export interface OmegaRos2ServiceClient {
  readonly id: string;
  readonly service: string;
  readonly request?: JsonObject;
  readonly metadata?: JsonObject;
  call(request?: JsonObject): Promise<JsonObject> | JsonObject;
}

export interface OmegaRos2ActionClient {
  readonly id: string;
  readonly action: string;
  readonly goal?: JsonObject;
  readonly metadata?: JsonObject;
  sendGoal(goal?: JsonObject): Promise<JsonObject> | JsonObject;
}

export interface OmegaRos2EmergencyStopClient {
  readonly id?: string;
  readonly service?: string;
  readonly topic?: string;
  readonly action?: string;
  readonly metadata?: JsonObject;
  stop(reason?: string): Promise<JsonObject | void> | JsonObject | void;
}

export interface OmegaRos2RoboticsBindingOptions {
  readonly id?: string;
  readonly sensorSubscriptions?: readonly OmegaRos2SensorSubscription[];
  readonly serviceClients?: readonly OmegaRos2ServiceClient[];
  readonly actionClients?: readonly OmegaRos2ActionClient[];
  readonly emergencyStopClients?: readonly OmegaRos2EmergencyStopClient[];
  readonly emergencyStop?: OmegaRos2EmergencyStopClient;
  readonly supportedEncodings?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaRos2RoboticsProvider {
  readonly id: string;
  readonly adapter: OmegaRoboticsProviderAdapter;
  createBinding(options?: OmegaRos2RoboticsBindingOptions): OmegaRoboticsAdapterBinding;
}

export interface OmegaRos2RoboticsProviderConformanceKitOptions extends Omit<
  OmegaRoboticsProviderConformanceKitOptions,
  "provider" | "binding" | "bindingFactory" | "requiredProtocols" | "requiredCapabilities" | "requiredModalities" | "packageId" | "adapterFamily" | "metadata"
>, OmegaRos2RoboticsProviderConfig {
  readonly binding?: OmegaRoboticsAdapterBinding;
  readonly bindingOptions?: OmegaRos2RoboticsBindingOptions;
  readonly requiredProtocols?: readonly string[];
  readonly requiredCapabilities?: readonly OmegaTransportCapability[];
  /**
   * The modalities the robot must offer, compared with its sensor, actuator and service modalities, plus `event`
   * for a declared sensor, telemetry, service, action or actuator flag (`modality_coverage`); no sample is read.
   * @default ["event", "video", "audio", "text"]
   */
  readonly requiredModalities?: readonly Modality[];
  readonly packageId?: string;
  readonly adapterFamily?: string;
  readonly metadata?: JsonObject;
}

const DEFAULT_ROS2_PROVIDER_ID = "omega-ros2-provider";
const DEFAULT_ROS2_RUNTIME = "ros2-node";
const DEFAULT_ROS2_PROTOCOLS = ["ros2", "dds"] as const;
const DEFAULT_ROS2_SENSOR_MODALITIES: readonly Modality[] = ["event", "video", "audio"];
const DEFAULT_ROS2_ACTUATOR_MODALITIES: readonly Modality[] = ["event"];
const DEFAULT_ROS2_SERVICE_MODALITIES: readonly Modality[] = ["event", "text"];
const DEFAULT_ROS2_CONFORMANCE_CAPABILITIES: readonly OmegaTransportCapability[] = [
  "agent_message",
  "agent_task",
  "tool_call",
  "streaming",
  "binary_frame",
  "multimodal_input",
  "multimodal_output",
  "interrupt",
  "auth_binding",
  "sandbox",
  "proof_receipt"
];
const DEFAULT_ROS2_CONFORMANCE_MODALITIES: readonly Modality[] = ["event", "video", "audio", "text"];

export function createOmegaRos2RoboticsProvider(config: OmegaRos2RoboticsProviderConfig = {}): OmegaRos2RoboticsProvider {
  const adapterConfig = createOmegaRos2RoboticsAdapterConfig(config);
  const adapter = createOmegaRoboticsProviderAdapter(adapterConfig);
  return {
    id: adapterConfig.id,
    adapter,
    createBinding(options = {}) {
      return createOmegaRos2RoboticsBinding(config, options);
    }
  };
}

export function createOmegaRos2RoboticsAdapterConfig(config: OmegaRos2RoboticsProviderConfig = {}): OmegaRoboticsAdapterConfig {
  const id = config.id ?? DEFAULT_ROS2_PROVIDER_ID;
  const domainIdEnv = config.domainIdEnv ?? "ROS_DOMAIN_ID";
  const namespace = config.namespace ?? "/";
  return {
    id,
    name: config.name ?? "Omega ROS2 provider",
    provider: config.provider ?? OMEGA_ROBOTICS_ROS2_PROVIDER_KIND,
    ...(config.robotId !== undefined ? { robotId: config.robotId } : {}),
    runtime: config.runtime ?? DEFAULT_ROS2_RUNTIME,
    protocols: [...(config.protocols ?? DEFAULT_ROS2_PROTOCOLS)],
    ...(config.endpoint !== undefined ? { endpoint: config.endpoint } : {}),
    sensorModalities: [...(config.sensorModalities ?? DEFAULT_ROS2_SENSOR_MODALITIES)],
    actuatorModalities: [...(config.actuatorModalities ?? DEFAULT_ROS2_ACTUATOR_MODALITIES)],
    serviceModalities: [...(config.serviceModalities ?? DEFAULT_ROS2_SERVICE_MODALITIES)],
    capabilities: {
      sensorStream: true,
      actuatorCommand: true,
      serviceCall: true,
      actionGoal: true,
      telemetry: true,
      binaryFrames: true,
      multimodalInput: true,
      multimodalOutput: true,
      duplex: true,
      interrupt: true,
      emergencyStop: true,
      orderedDelivery: true,
      auth: true,
      sandbox: true,
      safetyEnvelope: true,
      proofReceipt: true,
      traceExport: true,
      ...(config.capabilities ?? {})
    },
    requiredEnv: uniqueStrings([
      domainIdEnv,
      ...(config.requiredEnv ?? [])
    ]),
    ...(config.requiredCredentialRefs !== undefined ? { requiredCredentialRefs: [...config.requiredCredentialRefs] } : {}),
    ...(config.requiredSecretRefs !== undefined ? { requiredSecretRefs: [...config.requiredSecretRefs] } : {}),
    evidenceRefs: uniqueStrings([
      ...(config.evidenceRefs ?? []),
      `robotics-ros2-provider:${id}`
    ]),
    metadata: mergeJsonObjects({
      adapterFamily: OMEGA_ROBOTICS_ROS2_ADAPTER_FAMILY,
      concreteProviderPackage: OMEGA_ROBOTICS_ROS2_PROVIDER_PACKAGE_ID,
      rosNamespace: namespace,
      rosDomainIdEnv: domainIdEnv,
      ...(config.domainId !== undefined ? { rosDomainId: String(config.domainId) } : {})
    }, config.metadata)
  };
}

export function createOmegaRos2RoboticsBinding(
  config: OmegaRos2RoboticsProviderConfig,
  options: OmegaRos2RoboticsBindingOptions = {}
): OmegaRoboticsAdapterBinding {
  const adapterConfig = createOmegaRos2RoboticsAdapterConfig(config);
  const emergencyStopClients = [
    ...(options.emergencyStopClients ?? []),
    ...(options.emergencyStop !== undefined ? [options.emergencyStop] : [])
  ];
  const bindingOptions: OmegaRoboticsAdapterBindingOptions = {
    ...(options.id !== undefined ? { id: options.id } : {}),
    sensorProbes: (options.sensorSubscriptions ?? []).map(ros2SensorProbe),
    serviceProbes: (options.serviceClients ?? []).map(ros2ServiceProbe),
    actionProbes: (options.actionClients ?? []).map(ros2ActionProbe),
    emergencyStopProbes: emergencyStopClients.map(ros2EmergencyStopProbe),
    supportedEncodings: [...(options.supportedEncodings ?? ["cdr", "cbor"])],
    evidenceRefs: uniqueStrings([
      ...(adapterConfig.evidenceRefs ?? []),
      ...(options.evidenceRefs ?? [])
    ]),
    metadata: mergeJsonObjects({
      providerKit: "robotics-ros2-provider",
      rosNamespace: config.namespace ?? "/",
      rosDomainIdEnv: config.domainIdEnv ?? "ROS_DOMAIN_ID",
      sensorSubscriptions: options.sensorSubscriptions?.length ?? 0,
      serviceClients: options.serviceClients?.length ?? 0,
      actionClients: options.actionClients?.length ?? 0,
      emergencyStopClients: emergencyStopClients.length
    }, options.metadata)
  };
  return createOmegaRoboticsProviderAdapter(adapterConfig).createBinding(bindingOptions);
}

export function createOmegaRos2RoboticsProviderConformanceKitOptions(
  options: OmegaRos2RoboticsProviderConformanceKitOptions
): OmegaRoboticsProviderConformanceKitOptions {
  const {
    binding,
    bindingOptions,
    requiredProtocols,
    requiredCapabilities,
    requiredModalities,
    packageId,
    adapterFamily,
    metadata,
    ...configAndKitOptions
  } = options;
  const provider = createOmegaRos2RoboticsProvider(configAndKitOptions).adapter;
  const resolvedBinding = binding ?? (bindingOptions !== undefined
    ? createOmegaRos2RoboticsBinding(configAndKitOptions, bindingOptions)
    : undefined);
  return compact({
    ...configAndKitOptions,
    provider,
    ...(resolvedBinding !== undefined ? { binding: resolvedBinding } : {}),
    requiredProtocols: requiredProtocols ?? DEFAULT_ROS2_PROTOCOLS,
    requiredCapabilities: requiredCapabilities ?? DEFAULT_ROS2_CONFORMANCE_CAPABILITIES,
    requiredModalities: requiredModalities ?? DEFAULT_ROS2_CONFORMANCE_MODALITIES,
    requireBinding: configAndKitOptions.requireBinding ?? true,
    requiredSensorProbes: configAndKitOptions.requiredSensorProbes ?? 1,
    requiredServiceProbes: configAndKitOptions.requiredServiceProbes ?? 1,
    requiredActionProbes: configAndKitOptions.requiredActionProbes ?? 1,
    requiredEmergencyStopProbes: configAndKitOptions.requiredEmergencyStopProbes ?? 1,
    packageId: packageId ?? OMEGA_ROBOTICS_ROS2_PROVIDER_PACKAGE_ID,
    adapterFamily: adapterFamily ?? OMEGA_ROBOTICS_ROS2_ADAPTER_FAMILY,
    metadata: mergeJsonObjects(metadata, {
      providerKit: "robotics-ros2-provider",
      adapterFamily: adapterFamily ?? OMEGA_ROBOTICS_ROS2_ADAPTER_FAMILY,
      concreteProviderPackage: packageId ?? OMEGA_ROBOTICS_ROS2_PROVIDER_PACKAGE_ID
    })
  }) as unknown as OmegaRoboticsProviderConformanceKitOptions;
}

export function runOmegaRos2RoboticsProviderConformanceKit(
  options: OmegaRos2RoboticsProviderConformanceKitOptions
): Promise<OmegaRoboticsProviderConformanceKitResult> {
  return runOmegaRoboticsProviderConformanceKit(createOmegaRos2RoboticsProviderConformanceKitOptions(options));
}

function ros2SensorProbe(subscription: OmegaRos2SensorSubscription): OmegaRoboticsSensorProbe {
  return {
    id: subscription.id,
    topic: subscription.topic,
    ...(subscription.modality !== undefined ? { modality: subscription.modality } : {}),
    ...(subscription.binary !== undefined ? { binary: subscription.binary } : {}),
    ...(subscription.metadata !== undefined ? { metadata: subscription.metadata } : {}),
    read: () => subscription.read()
  };
}

function ros2ServiceProbe(client: OmegaRos2ServiceClient): OmegaRoboticsServiceProbe {
  return {
    id: client.id,
    service: client.service,
    ...(client.request !== undefined ? { request: client.request } : {}),
    ...(client.metadata !== undefined ? { metadata: client.metadata } : {}),
    call: (request?: JsonObject) => client.call(request ?? client.request)
  };
}

function ros2ActionProbe(client: OmegaRos2ActionClient): OmegaRoboticsActionProbe {
  return {
    id: client.id,
    action: client.action,
    ...(client.goal !== undefined ? { goal: client.goal } : {}),
    ...(client.metadata !== undefined ? { metadata: client.metadata } : {}),
    sendGoal: (goal?: JsonObject) => client.sendGoal(goal ?? client.goal)
  };
}

function ros2EmergencyStopProbe(client: OmegaRos2EmergencyStopClient): OmegaRoboticsEmergencyStopProbe {
  const route = client.service ?? client.topic ?? client.action ?? "/emergency_stop";
  return {
    id: client.id ?? "ros2-emergency-stop",
    metadata: mergeJsonObjects({
      rosEmergencyStopRoute: route,
      rosEmergencyStopKind: client.service !== undefined ? "service" : client.topic !== undefined ? "topic" : client.action !== undefined ? "action" : "unknown"
    }, client.metadata),
    stop: (reason?: string) => client.stop(reason)
  };
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function mergeJsonObjects(...objects: readonly (JsonObject | undefined)[]): JsonObject {
  const merged: Record<string, JsonValue> = {};
  for (const object of objects) {
    if (object === undefined) continue;
    for (const [key, value] of Object.entries(object)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}
