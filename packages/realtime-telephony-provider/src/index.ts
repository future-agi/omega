import {
  createOmegaRoomRealtimeBinding,
  createOmegaRoomRealtimeProvider,
  runOmegaRoomRealtimeProviderConformance,
  resolveOmegaRoomRealtimeCredentials
} from "@omega/realtime-room-provider";
import type {
  OmegaRoomRealtimeBindingOptions,
  OmegaRoomRealtimeProvider,
  OmegaRoomRealtimeProviderConformanceOptions,
  OmegaRoomRealtimeProviderConfig,
  OmegaRoomRealtimeRoomBinding
} from "@omega/realtime-room-provider";
import type {
  OmegaRealtimeAdapterConformanceReport,
  OmegaRealtimeAdapterCredentialResolution,
  OmegaRealtimeAdapterCredentialResolutionOptions,
  OmegaRealtimeAdapterCredentialSpec
} from "@omega/realtime-adapter";
import type {
  JsonObject,
  OmegaSecretLeasePolicy,
  OmegaSecretProvider,
  RealtimeRoomDataChannelAdapter,
  RealtimeRoomMediaKind,
  RealtimeTransportCapabilities,
  RealtimeTransportAdapterFrameSourceBinding,
  RealtimeTransportAdapterStatsPoller,
  RealtimeTransportAdapterTrackBinding,
  RealtimeTransportBinding,
  RealtimeTransportCallDirection,
  RealtimeTransportCallLike,
  RealtimeTransportInterruptController,
  RealtimeTransportProtocol,
  RealtimeTransportRuntime,
  RealtimeTransportPeerLike
} from "@omega/core";

export {
  createOmegaSipSignalingProbe,
  runOmegaSipSignalingProbe
} from "./sip-signaling-probe.js";
export type {
  OmegaSipProbeRtpOptions,
  OmegaSipSignalingProbeOptions,
  OmegaSipSignalingProbeReport
} from "./sip-signaling-probe.js";

export type OmegaTelephonyTrunkDirection = "inbound" | "outbound" | "bidirectional";

export interface OmegaTelephonyRealtimeProviderConfig {
  readonly id?: string;
  readonly name?: string;
  readonly provider?: string;
  readonly runtimes?: readonly RealtimeTransportRuntime[];
  readonly protocols?: readonly RealtimeTransportProtocol[];
  readonly capabilities?: Partial<RealtimeTransportCapabilities>;
  readonly credentials?: readonly OmegaRealtimeAdapterCredentialSpec[];
  readonly credentialLeasePolicy?: OmegaSecretLeasePolicy;
  readonly trunks?: readonly OmegaTelephonyTrunkConfig[];
  readonly metadata?: JsonObject;
}

export interface OmegaTelephonyTrunkConfig {
  readonly id: string;
  readonly name?: string;
  readonly direction?: OmegaTelephonyTrunkDirection;
  readonly numbers?: readonly string[];
  readonly domain?: string;
  readonly region?: string;
  readonly credentialIds?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaTelephonyCallBindingOptions {
  readonly adapter: RealtimeRoomDataChannelAdapter;
  readonly credentialResolution?: OmegaRealtimeAdapterCredentialResolution;
  readonly credentialPolicy?: OmegaRoomRealtimeBindingOptions["credentialPolicy"];
  readonly room?: OmegaRoomRealtimeRoomBinding;
  readonly trunkId?: string;
  readonly peer?: RealtimeTransportPeerLike;
  readonly call: OmegaTelephonyCallConfig;
  readonly tracks?: readonly RealtimeTransportAdapterTrackBinding[];
  readonly frameSources?: readonly RealtimeTransportAdapterFrameSourceBinding[];
  readonly statsPollers?: readonly RealtimeTransportAdapterStatsPoller[];
  readonly interruptControllers?: readonly RealtimeTransportInterruptController[];
  readonly metadata?: JsonObject;
  readonly autoStartMedia?: boolean;
}

export interface OmegaTelephonyCallConfig {
  readonly id: string;
  readonly direction: RealtimeTransportCallDirection;
  readonly from?: string;
  readonly to?: string;
  readonly state?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaTelephonyRealtimeProvider {
  readonly id: string;
  readonly roomProvider: OmegaRoomRealtimeProvider;
  readonly trunks: readonly OmegaTelephonyTrunkConfig[];
  resolveCredentials(
    provider: OmegaSecretProvider,
    options?: OmegaRealtimeAdapterCredentialResolutionOptions
  ): Promise<OmegaRealtimeAdapterCredentialResolution>;
  createCallBinding(options: OmegaTelephonyCallBindingOptions): RealtimeTransportBinding;
}

/**
 * The telephony kit holds a provider to the telephony protocols, runtimes and capabilities, and every one
 * it declares needs a probe in `protocolProbes` or `capabilityProbes` (`createOmegaSipSignalingProbe`
 * covers `sip`, `rtp` and `telephony`); without one its gate is `unverified` and the run is not ready.
 */
export interface OmegaTelephonyRealtimeProviderConformanceOptions
  extends Omit<OmegaRoomRealtimeProviderConformanceOptions, "provider" | "requiredCapabilities" | "requiredProtocols" | "requiredRuntimes" | "requiredMediaSources" | "requiredMediaKind"> {
  readonly provider: OmegaTelephonyRealtimeProvider;
  /**
   * Sources of `requiredMediaKind` the binding must carry, such as the call's audio track. A binding
   * without one, or no binding, fails `media_sources`; pass 0 for a binding with no media. @default 1
   */
  readonly requiredMediaSources?: number;
  /** Which sources `requiredMediaSources` counts: `"audio"`, `"video"`, or `"any"` for every source. @default "audio" */
  readonly requiredMediaKind?: RealtimeRoomMediaKind | "any";
  readonly requiredCapabilities?: readonly (keyof RealtimeTransportCapabilities)[];
  readonly requiredProtocols?: readonly RealtimeTransportProtocol[];
  readonly requiredRuntimes?: readonly RealtimeTransportRuntime[];
}

const DEFAULT_TELEPHONY_PROVIDER_ID = "omega-telephony-provider";
const DEFAULT_TELEPHONY_PROVIDER_NAME = "Omega telephony provider";
const DEFAULT_TELEPHONY_PROVIDER_RUNTIMES: readonly RealtimeTransportRuntime[] = ["server", "telephony"];
const DEFAULT_TELEPHONY_PROVIDER_PROTOCOLS: readonly RealtimeTransportProtocol[] = ["sip", "pstn", "rtp", "data-channel"];
const DEFAULT_TELEPHONY_PROVIDER_CAPABILITIES: readonly (keyof RealtimeTransportCapabilities)[] = [
  "audio",
  "text",
  "data",
  "duplex",
  "serverWorkers",
  "telephony",
  "recording",
  "ingress",
  "egress",
  "handoff",
  "interruptionSignals"
];

export function createOmegaTelephonyRealtimeProvider(
  config: OmegaTelephonyRealtimeProviderConfig = {}
): OmegaTelephonyRealtimeProvider {
  const roomConfig = createOmegaTelephonyRoomConfig(config);
  const roomProvider = createOmegaRoomRealtimeProvider(roomConfig);
  return {
    id: roomConfig.id ?? DEFAULT_TELEPHONY_PROVIDER_ID,
    roomProvider,
    trunks: [...(config.trunks ?? [])],
    resolveCredentials(provider, options) {
      return resolveOmegaTelephonyRealtimeCredentials(config, provider, options);
    },
    createCallBinding(options) {
      return createOmegaTelephonyCallBinding(config, options);
    }
  };
}

export function createOmegaTelephonyRoomConfig(
  config: OmegaTelephonyRealtimeProviderConfig = {}
): OmegaRoomRealtimeProviderConfig {
  return {
    id: config.id ?? DEFAULT_TELEPHONY_PROVIDER_ID,
    name: config.name ?? DEFAULT_TELEPHONY_PROVIDER_NAME,
    provider: config.provider ?? DEFAULT_TELEPHONY_PROVIDER_ID,
    runtimes: [...(config.runtimes ?? DEFAULT_TELEPHONY_PROVIDER_RUNTIMES)],
    protocols: [...(config.protocols ?? DEFAULT_TELEPHONY_PROVIDER_PROTOCOLS)],
    capabilities: {
      audio: true,
      video: false,
      text: true,
      data: true,
      duplex: true,
      browserClient: false,
      serverWorkers: true,
      telephony: true,
      recording: true,
      ingress: true,
      egress: true,
      handoff: true,
      interruptionSignals: true,
      ...(config.capabilities ?? {})
    },
    ...(config.credentials !== undefined ? { credentials: config.credentials } : {}),
    ...(config.credentialLeasePolicy !== undefined ? { credentialLeasePolicy: config.credentialLeasePolicy } : {}),
    metadata: mergeJsonObjects({
      adapterFamily: "telephony-provider",
      concreteProviderPackage: "@omega/realtime-telephony-provider",
      trunkIds: (config.trunks ?? []).map((trunk) => trunk.id)
    }, config.metadata)
  };
}

export function resolveOmegaTelephonyRealtimeCredentials(
  config: OmegaTelephonyRealtimeProviderConfig,
  provider: OmegaSecretProvider,
  options: OmegaRealtimeAdapterCredentialResolutionOptions = {}
): Promise<OmegaRealtimeAdapterCredentialResolution> {
  return resolveOmegaRoomRealtimeCredentials(createOmegaTelephonyRoomConfig(config), provider, options);
}

export function runOmegaTelephonyRealtimeProviderConformance(
  options: OmegaTelephonyRealtimeProviderConformanceOptions
): Promise<OmegaRealtimeAdapterConformanceReport> {
  const {
    provider,
    requiredCapabilities,
    requiredProtocols,
    requiredRuntimes,
    requiredMediaSources,
    requiredMediaKind,
    ...conformanceOptions
  } = options;
  return runOmegaRoomRealtimeProviderConformance({
    ...conformanceOptions,
    provider: provider.roomProvider,
    requiredMediaSources: requiredMediaSources ?? 1,
    requiredMediaKind: requiredMediaKind ?? "audio",
    requiredProtocols: requiredProtocols ?? DEFAULT_TELEPHONY_PROVIDER_PROTOCOLS,
    requiredRuntimes: requiredRuntimes ?? DEFAULT_TELEPHONY_PROVIDER_RUNTIMES,
    requiredCapabilities: requiredCapabilities ?? DEFAULT_TELEPHONY_PROVIDER_CAPABILITIES
  });
}

export function createOmegaTelephonyCallBinding(
  config: OmegaTelephonyRealtimeProviderConfig,
  options: OmegaTelephonyCallBindingOptions
): RealtimeTransportBinding {
  const trunk = findTelephonyTrunk(config, options.trunkId);
  const call = telephonyCallMetadata(config, options.call, trunk);
  const peer = options.peer ?? telephonyPeerFromCall(options.call);
  const metadata = mergeJsonObjects(
    telephonyBindingMetadata(config, options, trunk),
    options.metadata
  );
  return createOmegaRoomRealtimeBinding(createOmegaTelephonyRoomConfig(config), {
    adapter: options.adapter,
    ...(options.credentialResolution !== undefined ? { credentialResolution: options.credentialResolution } : {}),
    ...(options.credentialPolicy !== undefined ? { credentialPolicy: options.credentialPolicy } : {}),
    ...(options.room !== undefined ? { room: options.room } : {}),
    peer,
    call,
    ...(options.tracks !== undefined ? { tracks: options.tracks } : {}),
    ...(options.frameSources !== undefined ? { frameSources: options.frameSources } : {}),
    ...(options.statsPollers !== undefined ? { statsPollers: options.statsPollers } : {}),
    ...(options.interruptControllers !== undefined ? { interruptControllers: options.interruptControllers } : {}),
    ...(options.autoStartMedia !== undefined ? { autoStartMedia: options.autoStartMedia } : {}),
    metadata
  });
}

export function createOmegaTelephonyStatsPoller(
  options: {
    readonly id?: string;
    readonly source?: string;
    readonly trunkId?: string;
    readonly callId?: string;
    readonly metadata?: JsonObject;
    readonly sample: RealtimeTransportAdapterStatsPoller["sample"];
  }
): RealtimeTransportAdapterStatsPoller {
  return {
    ...(options.id !== undefined ? { id: options.id } : {}),
    source: options.source ?? options.id ?? "telephony-provider-stats",
    metadata: mergeJsonObjects(options.metadata, {
      telephony: {
        ...(options.trunkId !== undefined ? { trunkId: options.trunkId } : {}),
        ...(options.callId !== undefined ? { callId: options.callId } : {})
      }
    }),
    sample: options.sample
  };
}

function telephonyCallMetadata(
  config: OmegaTelephonyRealtimeProviderConfig,
  call: OmegaTelephonyCallConfig,
  trunk: OmegaTelephonyTrunkConfig | undefined
): RealtimeTransportCallLike {
  return {
    id: call.id,
    provider: config.provider ?? config.id ?? DEFAULT_TELEPHONY_PROVIDER_ID,
    direction: call.direction,
    ...(call.from !== undefined ? { from: call.from } : {}),
    ...(call.to !== undefined ? { to: call.to } : {}),
    ...(call.state !== undefined ? { state: call.state } : {}),
    ...(call.startedAt !== undefined ? { startedAt: call.startedAt } : {}),
    ...(call.endedAt !== undefined ? { endedAt: call.endedAt } : {}),
    metadata: mergeJsonObjects(call.metadata, {
      telephony: {
        ...(trunk !== undefined ? { trunk: telephonyTrunkMetadata(trunk) } : {})
      }
    })
  };
}

function telephonyPeerFromCall(call: OmegaTelephonyCallConfig): RealtimeTransportPeerLike {
  const identity = call.direction === "outbound" ? call.to : call.from;
  return {
    ...(identity !== undefined ? { identity } : {}),
    metadata: {
      telephony: {
        direction: call.direction,
        ...(call.from !== undefined ? { from: call.from } : {}),
        ...(call.to !== undefined ? { to: call.to } : {})
      }
    }
  };
}

function telephonyBindingMetadata(
  config: OmegaTelephonyRealtimeProviderConfig,
  options: OmegaTelephonyCallBindingOptions,
  trunk: OmegaTelephonyTrunkConfig | undefined
): JsonObject {
  return mergeJsonObjects(config.metadata, {
    telephonyProvider: {
      id: config.id ?? DEFAULT_TELEPHONY_PROVIDER_ID,
      provider: config.provider ?? config.id ?? DEFAULT_TELEPHONY_PROVIDER_ID,
      package: "@omega/realtime-telephony-provider",
      credentialStatus: options.credentialResolution?.status ?? "not_resolved",
      callId: options.call.id,
      direction: options.call.direction,
      ...(options.call.from !== undefined ? { from: options.call.from } : {}),
      ...(options.call.to !== undefined ? { to: options.call.to } : {}),
      ...(trunk !== undefined ? { trunk: telephonyTrunkMetadata(trunk) } : {})
    }
  });
}

function findTelephonyTrunk(
  config: OmegaTelephonyRealtimeProviderConfig,
  trunkId: string | undefined
): OmegaTelephonyTrunkConfig | undefined {
  if (trunkId === undefined) {
    return config.trunks?.[0];
  }
  const trunk = config.trunks?.find((item) => item.id === trunkId);
  if (trunk === undefined) {
    throw new Error(`Unknown telephony trunk ${trunkId} for provider ${config.id ?? DEFAULT_TELEPHONY_PROVIDER_ID}.`);
  }
  return trunk;
}

function telephonyTrunkMetadata(trunk: OmegaTelephonyTrunkConfig): JsonObject {
  return mergeJsonObjects(trunk.metadata, {
    id: trunk.id,
    ...(trunk.name !== undefined ? { name: trunk.name } : {}),
    ...(trunk.direction !== undefined ? { direction: trunk.direction } : {}),
    ...(trunk.numbers !== undefined ? { numbers: [...trunk.numbers] } : {}),
    ...(trunk.domain !== undefined ? { domain: trunk.domain } : {}),
    ...(trunk.region !== undefined ? { region: trunk.region } : {}),
    ...(trunk.credentialIds !== undefined ? { credentialIds: [...trunk.credentialIds] } : {})
  });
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
