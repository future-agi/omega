import {
  createOmegaRealtimeAdapterBinding,
  createOmegaRealtimeProviderAdapter,
  runOmegaRealtimeAdapterConformance,
  resolveOmegaRealtimeAdapterCredentials
} from "@omega/realtime-adapter";
import type {
  OmegaRealtimeAdapterConfig,
  OmegaRealtimeAdapterConformanceOptions,
  OmegaRealtimeAdapterConformanceReport,
  OmegaRealtimeAdapterCredentialResolution,
  OmegaRealtimeAdapterCredentialResolutionOptions,
  OmegaRealtimeAdapterCredentialSpec,
  OmegaRealtimeProviderAdapter
} from "@omega/realtime-adapter";
import type {
  JsonObject,
  OmegaSecretLeasePolicy,
  OmegaSecretProvider,
  RealtimeRoomDataChannelAdapter,
  RealtimeRoomMediaKind,
  RealtimeTransportCapabilities,
  RealtimeTransportAdapterFrameSourceBinding,
  RealtimeTransportAdapterObjectBindingOptions,
  RealtimeTransportAdapterStatsPoller,
  RealtimeTransportAdapterTrackBinding,
  RealtimeTransportBinding,
  RealtimeTransportCallLike,
  RealtimeTransportInterruptController,
  RealtimeTransportProtocol,
  RealtimeTransportRuntime,
  RealtimeTransportPeerLike
} from "@omega/core";

export interface OmegaRoomRealtimeProviderConfig {
  readonly id?: string;
  readonly name?: string;
  readonly provider?: string;
  readonly runtimes?: readonly RealtimeTransportRuntime[];
  readonly protocols?: readonly RealtimeTransportProtocol[];
  readonly capabilities?: Partial<RealtimeTransportCapabilities>;
  readonly credentials?: readonly OmegaRealtimeAdapterCredentialSpec[];
  readonly credentialLeasePolicy?: OmegaSecretLeasePolicy;
  readonly metadata?: JsonObject;
}

export interface OmegaRoomRealtimeRoomBinding {
  readonly id?: string;
  readonly name?: string;
  readonly region?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaRoomRealtimeParticipantBinding {
  readonly peer: RealtimeTransportPeerLike;
  readonly call?: RealtimeTransportCallLike;
  readonly tracks?: readonly RealtimeTransportAdapterTrackBinding[];
  readonly frameSources?: readonly RealtimeTransportAdapterFrameSourceBinding[];
  readonly metadata?: JsonObject;
}

export interface OmegaRoomRealtimeCredentialPolicy {
  readonly allowMissingCredentialResolution?: boolean;
  readonly allowReviewRequired?: boolean;
  readonly allowBlocked?: boolean;
}

export interface OmegaRoomRealtimeBindingOptions {
  readonly adapter: RealtimeRoomDataChannelAdapter;
  readonly credentialResolution?: OmegaRealtimeAdapterCredentialResolution;
  readonly credentialPolicy?: OmegaRoomRealtimeCredentialPolicy;
  readonly room?: OmegaRoomRealtimeRoomBinding;
  readonly peer?: RealtimeTransportPeerLike;
  readonly call?: RealtimeTransportCallLike;
  readonly participants?: readonly OmegaRoomRealtimeParticipantBinding[];
  readonly tracks?: readonly RealtimeTransportAdapterTrackBinding[];
  readonly frameSources?: readonly RealtimeTransportAdapterFrameSourceBinding[];
  readonly statsPollers?: readonly RealtimeTransportAdapterStatsPoller[];
  readonly interruptControllers?: readonly RealtimeTransportInterruptController[];
  readonly metadata?: JsonObject;
  readonly autoStartMedia?: boolean;
}

export interface OmegaRoomRealtimeProvider {
  readonly id: string;
  readonly adapter: OmegaRealtimeProviderAdapter;
  resolveCredentials(
    provider: OmegaSecretProvider,
    options?: OmegaRealtimeAdapterCredentialResolutionOptions
  ): Promise<OmegaRealtimeAdapterCredentialResolution>;
  createBinding(options: OmegaRoomRealtimeBindingOptions): RealtimeTransportBinding;
}

/**
 * The room kit holds a provider to the room's protocols, runtimes and capabilities, wants one audio
 * source in the binding, and every capability and protocol the provider declares needs a probe in
 * `capabilityProbes` or `protocolProbes`; without one its gate is `unverified` and the run is not ready.
 */
export interface OmegaRoomRealtimeProviderConformanceOptions
  extends Omit<OmegaRealtimeAdapterConformanceOptions, "descriptor" | "requiredCapabilities" | "requiredProtocols" | "requiredRuntimes" | "requiredMediaSources" | "requiredMediaKind"> {
  readonly provider: OmegaRoomRealtimeProvider;
  /**
   * Sources of `requiredMediaKind` the binding must carry, such as a participant's microphone track. A
   * binding without one, or no binding, fails `media_sources`; pass 0 for a room with no media. @default 1
   */
  readonly requiredMediaSources?: number;
  /** Which sources `requiredMediaSources` counts: `"audio"`, `"video"`, or `"any"` for every source. @default "audio" */
  readonly requiredMediaKind?: RealtimeRoomMediaKind | "any";
  readonly requiredCapabilities?: readonly (keyof RealtimeTransportCapabilities)[];
  readonly requiredProtocols?: readonly RealtimeTransportProtocol[];
  readonly requiredRuntimes?: readonly RealtimeTransportRuntime[];
}

const DEFAULT_ROOM_PROVIDER_ID = "omega-room-provider";
const DEFAULT_ROOM_PROVIDER_NAME = "Omega room provider";
const DEFAULT_ROOM_PROVIDER_RUNTIMES: readonly RealtimeTransportRuntime[] = ["browser", "server", "telephony"];
const DEFAULT_ROOM_PROVIDER_PROTOCOLS: readonly RealtimeTransportProtocol[] = ["webrtc", "sip", "data-channel"];
const DEFAULT_ROOM_PROVIDER_CONFORMANCE_CAPABILITIES: readonly (keyof RealtimeTransportCapabilities)[] = [
  "audio",
  "video",
  "text",
  "data",
  "duplex",
  "browserClient",
  "serverWorkers",
  "recording",
  "ingress",
  "egress",
  "handoff",
  "interruptionSignals"
];

export function createOmegaRoomRealtimeProvider(config: OmegaRoomRealtimeProviderConfig = {}): OmegaRoomRealtimeProvider {
  const adapterConfig = createOmegaRoomRealtimeAdapterConfig(config);
  const adapter = createOmegaRealtimeProviderAdapter(adapterConfig);
  return {
    id: adapterConfig.id,
    adapter,
    resolveCredentials(provider, options) {
      return resolveOmegaRoomRealtimeCredentials(config, provider, options);
    },
    createBinding(options) {
      return createOmegaRoomRealtimeBinding(config, options);
    }
  };
}

export function createOmegaRoomRealtimeAdapterConfig(config: OmegaRoomRealtimeProviderConfig = {}): OmegaRealtimeAdapterConfig {
  return {
    id: config.id ?? DEFAULT_ROOM_PROVIDER_ID,
    name: config.name ?? DEFAULT_ROOM_PROVIDER_NAME,
    provider: config.provider ?? DEFAULT_ROOM_PROVIDER_ID,
    runtimes: [...(config.runtimes ?? DEFAULT_ROOM_PROVIDER_RUNTIMES)],
    protocols: [...(config.protocols ?? DEFAULT_ROOM_PROVIDER_PROTOCOLS)],
    // Only what the caller set: the adapter fills the rest with the same defaults (all on) and records which were named.
    capabilities: { ...(config.capabilities ?? {}) },
    ...(config.credentials !== undefined ? { credentials: config.credentials } : {}),
    ...(config.credentialLeasePolicy !== undefined ? { credentialLeasePolicy: config.credentialLeasePolicy } : {}),
    metadata: mergeJsonObjects({
      adapterFamily: "room-provider",
      concreteProviderPackage: "@omega/realtime-room-provider"
    }, config.metadata)
  };
}

export function resolveOmegaRoomRealtimeCredentials(
  config: OmegaRoomRealtimeProviderConfig,
  provider: OmegaSecretProvider,
  options: OmegaRealtimeAdapterCredentialResolutionOptions = {}
): Promise<OmegaRealtimeAdapterCredentialResolution> {
  return resolveOmegaRealtimeAdapterCredentials(createOmegaRoomRealtimeAdapterConfig(config), provider, options);
}

export function runOmegaRoomRealtimeProviderConformance(
  options: OmegaRoomRealtimeProviderConformanceOptions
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
  return runOmegaRealtimeAdapterConformance({
    ...conformanceOptions,
    descriptor: provider.adapter.descriptor,
    requiredMediaSources: requiredMediaSources ?? 1,
    requiredMediaKind: requiredMediaKind ?? "audio",
    requiredProtocols: requiredProtocols ?? DEFAULT_ROOM_PROVIDER_PROTOCOLS,
    requiredRuntimes: requiredRuntimes ?? DEFAULT_ROOM_PROVIDER_RUNTIMES,
    requiredCapabilities: requiredCapabilities ?? DEFAULT_ROOM_PROVIDER_CONFORMANCE_CAPABILITIES
  });
}

export function createOmegaRoomRealtimeBinding(
  config: OmegaRoomRealtimeProviderConfig,
  options: OmegaRoomRealtimeBindingOptions
): RealtimeTransportBinding {
  const adapterConfig = createOmegaRoomRealtimeAdapterConfig(config);
  assertOmegaRoomRealtimeCredentialReadiness(adapterConfig, options.credentialResolution, options.credentialPolicy);
  const participants = options.participants ?? [];
  const tracks = [
    ...participantTracks(participants, options.call),
    ...(options.tracks ?? [])
  ];
  const frameSources = [
    ...participantFrameSources(participants, options.call),
    ...(options.frameSources ?? [])
  ];
  const metadata = mergeJsonObjects(
    omegaRoomRealtimeBindingMetadata(adapterConfig, options),
    options.metadata
  );
  return createOmegaRealtimeAdapterBinding(adapterConfig, {
    adapter: options.adapter,
    ...(options.credentialResolution !== undefined ? { credentialResolution: options.credentialResolution } : {}),
    ...(options.peer !== undefined ? { peer: options.peer } : {}),
    ...(options.call !== undefined ? { call: options.call } : {}),
    tracks,
    frameSources,
    ...(options.statsPollers !== undefined ? { statsPollers: options.statsPollers } : {}),
    ...(options.interruptControllers !== undefined ? { interruptControllers: options.interruptControllers } : {}),
    ...(options.autoStartMedia !== undefined ? { autoStartMedia: options.autoStartMedia } : {}),
    metadata
  } satisfies RealtimeTransportAdapterObjectBindingOptions & {
    readonly credentialResolution?: OmegaRealtimeAdapterCredentialResolution;
  });
}

export function assertOmegaRoomRealtimeCredentialReadiness(
  config: OmegaRealtimeAdapterConfig,
  resolution: OmegaRealtimeAdapterCredentialResolution | undefined,
  policy: OmegaRoomRealtimeCredentialPolicy = {}
): void {
  const credentialCount = config.credentials?.length ?? 0;
  if (credentialCount > 0 && resolution === undefined && policy.allowMissingCredentialResolution !== true) {
    throw new Error(`Realtime room provider ${config.id} requires credential resolution before binding.`);
  }
  if (resolution === undefined) {
    return;
  }
  if (resolution.status === "blocked" && policy.allowBlocked !== true) {
    throw new Error(`Realtime room provider ${config.id} cannot bind because credential readiness is blocked.`);
  }
  if (resolution.status === "review_required" && policy.allowReviewRequired === false) {
    throw new Error(`Realtime room provider ${config.id} requires credential review before binding.`);
  }
}

function participantTracks(
  participants: readonly OmegaRoomRealtimeParticipantBinding[],
  defaultCall: RealtimeTransportCallLike | undefined
): RealtimeTransportAdapterTrackBinding[] {
  return participants.flatMap((participant) =>
    (participant.tracks ?? []).map((track) => {
      const call = track.call ?? participant.call ?? defaultCall;
      return {
        ...track,
        peer: track.peer ?? participant.peer,
        ...(call !== undefined ? { call } : {}),
        metadata: mergeJsonObjects(participant.metadata, track.metadata)
      };
    })
  );
}

function participantFrameSources(
  participants: readonly OmegaRoomRealtimeParticipantBinding[],
  defaultCall: RealtimeTransportCallLike | undefined
): RealtimeTransportAdapterFrameSourceBinding[] {
  return participants.flatMap((participant) =>
    (participant.frameSources ?? []).map((frameSource) => {
      const call = frameSource.call ?? participant.call ?? defaultCall;
      return {
        ...frameSource,
        peer: frameSource.peer ?? participant.peer,
        ...(call !== undefined ? { call } : {}),
        metadata: mergeJsonObjects(participant.metadata, frameSource.metadata)
      };
    })
  );
}

function omegaRoomRealtimeBindingMetadata(
  config: OmegaRealtimeAdapterConfig,
  options: OmegaRoomRealtimeBindingOptions
): JsonObject {
  return mergeJsonObjects(config.metadata, {
    roomProvider: {
      id: config.id,
      ...(config.provider !== undefined ? { provider: config.provider } : {}),
      package: "@omega/realtime-room-provider",
      credentialStatus: options.credentialResolution?.status ?? "not_resolved",
      participantCount: options.participants?.length ?? 0,
      trackCount: (options.tracks?.length ?? 0) +
        (options.participants ?? []).reduce((count, participant) => count + (participant.tracks?.length ?? 0), 0),
      frameSourceCount: (options.frameSources?.length ?? 0) +
        (options.participants ?? []).reduce((count, participant) => count + (participant.frameSources?.length ?? 0), 0),
      ...(options.room !== undefined ? { room: roomMetadata(options.room) } : {})
    }
  });
}

function roomMetadata(room: OmegaRoomRealtimeRoomBinding): JsonObject {
  return mergeJsonObjects(room.metadata, {
    ...(room.id !== undefined ? { id: room.id } : {}),
    ...(room.name !== undefined ? { name: room.name } : {}),
    ...(room.region !== undefined ? { region: room.region } : {})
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

export {
  DEFAULT_LIVEKIT_VOICE_ACTIVITY,
  createLiveKitUtteranceDetector,
  fromLiveKitAudioTrack
} from "./livekit-audio-input.js";
export type {
  LiveKitAudioFrameLike,
  LiveKitAudioTrackOptions,
  LiveKitUtterance,
  LiveKitUtteranceDetector,
  LiveKitUtteranceEnd,
  LiveKitVoiceActivityOptions
} from "./livekit-audio-input.js";
export { asyncFrames, subscribeLiveKitAudioTracks } from "./livekit-audio-tracks.js";
export type {
  LiveKitAudioFrameStream,
  LiveKitAudioInputSdk,
  LiveKitAudioTrackSubscription,
  LiveKitAudioTrackSubscriptionOptions,
  LiveKitHeardParticipant,
  LiveKitListeningRoomLike,
  LiveKitRemoteParticipantLike,
  LiveKitRemoteTrackLike
} from "./livekit-audio-tracks.js";
export { createLiveKitSpeaker } from "./livekit-audio-output.js";
/** Both halves of the LiveKit audio binding take `import * as rtc from "@livekit/rtc-node"`; this is what they read from it. */
export type LiveKitAudioSdk = import("./livekit-audio-tracks.js").LiveKitAudioInputSdk & import("./livekit-audio-output.js").LiveKitAudioOutputSdk;
export type {
  LiveKitAudioOutputSdk,
  LiveKitAudioSourceLike,
  LiveKitLocalAudioTrackLike,
  LiveKitPublishingParticipantLike,
  LiveKitSpeaker,
  LiveKitSpeakerOptions,
  LiveKitSpeakerPlayback
} from "./livekit-audio-output.js";
export {
  decodeSpeechAudio,
  decodeWav,
  encodeWav,
  frameLevelDbfs,
  pcm16FromBytes,
  resamplePcm16,
  toMonoPcm16
} from "./pcm.js";
export type { Pcm16Audio } from "./pcm.js";
