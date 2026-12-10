import {
  createOmegaRoomRealtimeBinding,
  createOmegaRoomRealtimeProvider,
  runOmegaRoomRealtimeProviderConformance,
  resolveOmegaRoomRealtimeCredentials
} from "@omega/realtime-room-provider";
import type {
  OmegaRoomRealtimeBindingOptions,
  OmegaRoomRealtimeCredentialPolicy,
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
  RealtimeRoomMediaFrameSource,
  RealtimeRoomMediaKind,
  RealtimeRoomMediaTrackEmitterLike,
  RealtimeRoomMediaTrackLike,
  RealtimeTransportAdapterFrameSourceBinding,
  RealtimeTransportAdapterStatsPoller,
  RealtimeTransportAdapterTrackBinding,
  RealtimeTransportBinding,
  RealtimeTransportCapabilities,
  RealtimeTransportInterruptController,
  RealtimeTransportInterruptControllerContext,
  RealtimeTransportPeerLike,
  RealtimeTransportProtocol,
  RealtimeTransportRuntime,
  RealtimeTransportStatsSnapshot
} from "@omega/core";

export interface OmegaWebRealtimeProviderConfig {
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

export interface OmegaWebRealtimeBindingOptions {
  readonly adapter: RealtimeRoomDataChannelAdapter;
  readonly credentialResolution?: OmegaRealtimeAdapterCredentialResolution;
  readonly credentialPolicy?: OmegaRoomRealtimeCredentialPolicy;
  readonly room?: OmegaRoomRealtimeRoomBinding;
  readonly peer?: RealtimeTransportPeerLike;
  readonly tracks?: readonly OmegaWebRealtimeTrackBindingOptions[];
  readonly frameSources?: readonly OmegaWebRealtimeFrameSourceOptions[];
  readonly statsPollers?: readonly RealtimeTransportAdapterStatsPoller[];
  readonly interruptControllers?: readonly RealtimeTransportInterruptController[];
  readonly metadata?: JsonObject;
  readonly autoStartMedia?: boolean;
}

export interface OmegaWebRealtimeProvider {
  readonly id: string;
  readonly roomProvider: OmegaRoomRealtimeProvider;
  resolveCredentials(
    provider: OmegaSecretProvider,
    options?: OmegaRealtimeAdapterCredentialResolutionOptions
  ): Promise<OmegaRealtimeAdapterCredentialResolution>;
  createBinding(options: OmegaWebRealtimeBindingOptions): RealtimeTransportBinding;
}

/**
 * The web kit holds a provider to the browser protocols, runtimes and capabilities, and every one it
 * declares needs a probe in `protocolProbes` or `capabilityProbes`; without one its gate is `unverified`
 * and the run is not ready.
 */
export interface OmegaWebRealtimeProviderConformanceOptions
  extends Omit<OmegaRoomRealtimeProviderConformanceOptions, "provider" | "requiredCapabilities" | "requiredProtocols" | "requiredRuntimes" | "requiredMediaSources" | "requiredMediaKind"> {
  readonly provider: OmegaWebRealtimeProvider;
  /**
   * Sources of `requiredMediaKind` the binding must carry, such as the caller's microphone track. A
   * binding without one, or no binding, fails `media_sources`; pass 0 for a binding with no media. @default 1
   */
  readonly requiredMediaSources?: number;
  /** Which sources `requiredMediaSources` counts: `"audio"`, `"video"`, or `"any"` for every source. @default "audio" */
  readonly requiredMediaKind?: RealtimeRoomMediaKind | "any";
  readonly requiredCapabilities?: readonly (keyof RealtimeTransportCapabilities)[];
  readonly requiredProtocols?: readonly RealtimeTransportProtocol[];
  readonly requiredRuntimes?: readonly RealtimeTransportRuntime[];
}

export interface OmegaWebRealtimeTrackLike extends RealtimeRoomMediaTrackLike, RealtimeRoomMediaTrackEmitterLike {
  readonly label?: string;
  readonly readyState?: string;
  readonly enabled?: boolean;
  readonly muted?: boolean;
  readonly settings?: JsonObject;
  readonly constraints?: JsonObject;
}

export interface OmegaWebRealtimeTrackBindingOptions {
  readonly id?: string;
  readonly track: OmegaWebRealtimeTrackLike;
  readonly kind?: RealtimeRoomMediaKind;
  readonly peer?: RealtimeTransportPeerLike;
  readonly source?: "user" | "system" | "transport" | "frontend";
  readonly frameEventName?: string;
  readonly endedEventName?: string;
  readonly metadata?: JsonObject;
  readonly frameMetadata?: JsonObject;
  readonly commitOnFinalFrame?: boolean;
  readonly commitMetadata?: JsonObject;
}

export interface OmegaWebRealtimeFrameSourceOptions {
  readonly id?: string;
  readonly frames: RealtimeRoomMediaFrameSource;
  readonly kind: RealtimeRoomMediaKind;
  readonly track?: OmegaWebRealtimeTrackLike;
  readonly peer?: RealtimeTransportPeerLike;
  readonly source?: "user" | "system" | "transport" | "frontend";
  readonly metadata?: JsonObject;
  readonly frameMetadata?: JsonObject;
  readonly commitOnFinalFrame?: boolean;
  readonly commitOnEnd?: boolean;
  readonly commitMetadata?: JsonObject;
}

export interface OmegaWebRealtimeStatsLike {
  readonly id?: string;
  readonly type?: string;
  readonly timestamp?: number;
  readonly roundTripTime?: number;
  readonly jitter?: number;
  readonly packetsLost?: number;
  readonly packetsReceived?: number;
  readonly bytesSent?: number;
  readonly bytesReceived?: number;
  readonly framesPerSecond?: number;
  readonly audioLevel?: number;
  readonly trackIdentifier?: string;
  readonly mediaSourceId?: string;
}

export interface OmegaWebRealtimeStatsPollerOptions {
  readonly id?: string;
  readonly peer?: RealtimeTransportPeerLike;
  readonly provider?: string;
  readonly trackId?: string;
  readonly metadata?: JsonObject;
  readonly sample: () => OmegaWebRealtimeStatsLike | readonly OmegaWebRealtimeStatsLike[] | undefined | Promise<OmegaWebRealtimeStatsLike | readonly OmegaWebRealtimeStatsLike[] | undefined>;
}

export interface OmegaWebRealtimeInterruptControllerOptions {
  readonly id?: string;
  readonly peer?: RealtimeTransportPeerLike;
  readonly abortController?: Pick<AbortController, "abort">;
  readonly metadata?: JsonObject;
  readonly interrupt?: (context: RealtimeTransportInterruptControllerContext) => Promise<void> | void;
}

const DEFAULT_WEB_PROVIDER_ID = "omega-web-provider";
const DEFAULT_WEB_PROVIDER_NAME = "Omega web realtime provider";
const DEFAULT_WEB_PROVIDER_RUNTIMES: readonly RealtimeTransportRuntime[] = ["browser", "server"];
const DEFAULT_WEB_PROVIDER_PROTOCOLS: readonly RealtimeTransportProtocol[] = ["webrtc", "data-channel"];
const DEFAULT_WEB_PROVIDER_CAPABILITIES: readonly (keyof RealtimeTransportCapabilities)[] = [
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

export function createOmegaWebRealtimeProvider(config: OmegaWebRealtimeProviderConfig = {}): OmegaWebRealtimeProvider {
  const roomConfig = createOmegaWebRealtimeRoomConfig(config);
  const roomProvider = createOmegaRoomRealtimeProvider(roomConfig);
  return {
    id: roomConfig.id ?? DEFAULT_WEB_PROVIDER_ID,
    roomProvider,
    resolveCredentials(provider, options) {
      return resolveOmegaWebRealtimeCredentials(config, provider, options);
    },
    createBinding(options) {
      return createOmegaWebRealtimeBinding(config, options);
    }
  };
}

export function createOmegaWebRealtimeRoomConfig(
  config: OmegaWebRealtimeProviderConfig = {}
): OmegaRoomRealtimeProviderConfig {
  return {
    id: config.id ?? DEFAULT_WEB_PROVIDER_ID,
    name: config.name ?? DEFAULT_WEB_PROVIDER_NAME,
    provider: config.provider ?? DEFAULT_WEB_PROVIDER_ID,
    runtimes: [...(config.runtimes ?? DEFAULT_WEB_PROVIDER_RUNTIMES)],
    protocols: [...(config.protocols ?? DEFAULT_WEB_PROVIDER_PROTOCOLS)],
    capabilities: {
      audio: true,
      video: true,
      text: true,
      data: true,
      duplex: true,
      browserClient: true,
      serverWorkers: true,
      telephony: false,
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
      adapterFamily: "web-provider",
      concreteProviderPackage: "@omega/realtime-web-provider"
    }, config.metadata)
  };
}

export function resolveOmegaWebRealtimeCredentials(
  config: OmegaWebRealtimeProviderConfig,
  provider: OmegaSecretProvider,
  options: OmegaRealtimeAdapterCredentialResolutionOptions = {}
): Promise<OmegaRealtimeAdapterCredentialResolution> {
  return resolveOmegaRoomRealtimeCredentials(createOmegaWebRealtimeRoomConfig(config), provider, options);
}

export function createOmegaWebRealtimeBinding(
  config: OmegaWebRealtimeProviderConfig,
  options: OmegaWebRealtimeBindingOptions
): RealtimeTransportBinding {
  return createOmegaRoomRealtimeBinding(createOmegaWebRealtimeRoomConfig(config), {
    adapter: options.adapter,
    ...(options.credentialResolution !== undefined ? { credentialResolution: options.credentialResolution } : {}),
    ...(options.credentialPolicy !== undefined ? { credentialPolicy: options.credentialPolicy } : {}),
    ...(options.room !== undefined ? { room: options.room } : {}),
    ...(options.peer !== undefined ? { peer: options.peer } : {}),
    tracks: (options.tracks ?? []).map(createOmegaWebRealtimeTrackBinding),
    frameSources: (options.frameSources ?? []).map(createOmegaWebRealtimeFrameSource),
    ...(options.statsPollers !== undefined ? { statsPollers: options.statsPollers } : {}),
    ...(options.interruptControllers !== undefined ? { interruptControllers: options.interruptControllers } : {}),
    ...(options.autoStartMedia !== undefined ? { autoStartMedia: options.autoStartMedia } : {}),
    metadata: mergeJsonObjects({
      webProvider: {
        id: config.id ?? DEFAULT_WEB_PROVIDER_ID,
        provider: config.provider ?? config.id ?? DEFAULT_WEB_PROVIDER_ID,
        package: "@omega/realtime-web-provider",
        credentialStatus: options.credentialResolution?.status ?? "not_resolved",
        trackCount: options.tracks?.length ?? 0,
        frameSourceCount: options.frameSources?.length ?? 0
      }
    }, options.metadata)
  } satisfies OmegaRoomRealtimeBindingOptions);
}

export function runOmegaWebRealtimeProviderConformance(
  options: OmegaWebRealtimeProviderConformanceOptions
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
    requiredProtocols: requiredProtocols ?? DEFAULT_WEB_PROVIDER_PROTOCOLS,
    requiredRuntimes: requiredRuntimes ?? DEFAULT_WEB_PROVIDER_RUNTIMES,
    requiredCapabilities: requiredCapabilities ?? DEFAULT_WEB_PROVIDER_CAPABILITIES
  });
}

export function createOmegaWebRealtimeTrackBinding(
  options: OmegaWebRealtimeTrackBindingOptions
): RealtimeTransportAdapterTrackBinding {
  const track = normalizeWebRealtimeTrack(options.track, options.kind);
  const kind = options.kind ?? track.kind;
  return {
    ...(options.id !== undefined ? { id: options.id } : {}),
    track,
    ...(kind !== undefined ? { kind } : {}),
    ...(options.peer !== undefined ? { peer: options.peer } : {}),
    source: options.source ?? "transport",
    ...(options.frameEventName !== undefined ? { frameEventName: options.frameEventName } : {}),
    ...(options.endedEventName !== undefined ? { endedEventName: options.endedEventName } : {}),
    metadata: mergeJsonObjects(webTrackMetadata(options.track), options.metadata),
    ...(options.frameMetadata !== undefined ? { frameMetadata: options.frameMetadata } : {}),
    ...(options.commitOnFinalFrame !== undefined ? { commitOnFinalFrame: options.commitOnFinalFrame } : {}),
    ...(options.commitMetadata !== undefined ? { commitMetadata: options.commitMetadata } : {})
  };
}

export function createOmegaWebRealtimeFrameSource(
  options: OmegaWebRealtimeFrameSourceOptions
): RealtimeTransportAdapterFrameSourceBinding {
  const track = options.track !== undefined ? normalizeWebRealtimeTrack(options.track, options.kind) : undefined;
  return {
    ...(options.id !== undefined ? { id: options.id } : {}),
    frames: options.frames,
    kind: options.kind,
    ...(track !== undefined ? { track } : {}),
    ...(options.peer !== undefined ? { peer: options.peer } : {}),
    source: options.source ?? "transport",
    metadata: mergeJsonObjects(track !== undefined ? webTrackMetadata(options.track) : undefined, options.metadata),
    ...(options.frameMetadata !== undefined ? { frameMetadata: options.frameMetadata } : {}),
    ...(options.commitOnFinalFrame !== undefined ? { commitOnFinalFrame: options.commitOnFinalFrame } : {}),
    ...(options.commitOnEnd !== undefined ? { commitOnEnd: options.commitOnEnd } : {}),
    ...(options.commitMetadata !== undefined ? { commitMetadata: options.commitMetadata } : {})
  };
}

export function createOmegaWebRealtimeStatsPoller(
  options: OmegaWebRealtimeStatsPollerOptions
): RealtimeTransportAdapterStatsPoller {
  const previousSamples = new Map<string, OmegaWebRealtimeStatsLike>();
  return {
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.peer !== undefined ? { peer: options.peer } : {}),
    source: options.id ?? "web-realtime-stats",
    metadata: mergeJsonObjects(options.metadata, {
      webProvider: {
        ...(options.trackId !== undefined ? { trackId: options.trackId } : {})
      }
    }),
    async sample() {
      const value = await options.sample();
      const samples = value === undefined ? [] : Array.isArray(value) ? value : [value];
      return samples.map((sample, index) => {
        const previous = sample.id !== undefined ? previousSamples.get(sample.id) : undefined;
        // An overlapping poll may resolve late; do not rewind a newer baseline.
        const stale = sample.timestamp !== undefined && previous?.timestamp !== undefined
          && Number.isFinite(sample.timestamp) && Number.isFinite(previous.timestamp)
          && sample.timestamp <= previous.timestamp;
        if (sample.id !== undefined && !stale) {
          // The sampler may reuse and mutate its report object between polls.
          previousSamples.set(sample.id, { ...sample });
        }
        return normalizeWebRealtimeStats(sample, {
          index,
          ...(previous !== undefined ? { previous } : {}),
          ...(options.provider !== undefined ? { provider: options.provider } : {}),
          ...(options.peer !== undefined ? { peer: options.peer } : {}),
          ...(options.trackId !== undefined ? { trackId: options.trackId } : {})
        });
      });
    }
  };
}

export function createOmegaWebRealtimeInterruptController(
  options: OmegaWebRealtimeInterruptControllerOptions
): RealtimeTransportInterruptController {
  return {
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.peer !== undefined ? { peer: options.peer } : {}),
    metadata: mergeJsonObjects(options.metadata, {
      webProvider: {
        abortable: options.abortController !== undefined
      }
    }),
    async interrupt(context) {
      options.abortController?.abort();
      await options.interrupt?.(context);
    }
  };
}

function normalizeWebRealtimeTrack(
  track: OmegaWebRealtimeTrackLike,
  kind: RealtimeRoomMediaKind | undefined
): RealtimeRoomMediaTrackLike & RealtimeRoomMediaTrackEmitterLike {
  void kind;
  return track;
}

function normalizeWebRealtimeStats(
  stats: OmegaWebRealtimeStatsLike,
  options: {
    readonly index: number;
    readonly previous?: OmegaWebRealtimeStatsLike;
    readonly provider?: string;
    readonly peer?: RealtimeTransportPeerLike;
    readonly trackId?: string;
  }
): RealtimeTransportStatsSnapshot {
  const packetsLost = stats.packetsLost ?? 0;
  const packetsReceived = stats.packetsReceived ?? 0;
  const packetTotal = packetsLost + packetsReceived;
  const packetLoss = packetTotal > 0 ? packetsLost / packetTotal : undefined;
  const participantIdentity = options.peer?.identity;
  const trackId = options.trackId ?? stats.trackIdentifier ?? stats.mediaSourceId;
  const bitrateKbps = webBitrateKbps(stats, options.previous);
  return {
    id: stats.id ?? `web_stats_${options.index + 1}`,
    provider: options.provider ?? DEFAULT_WEB_PROVIDER_ID,
    ...(participantIdentity !== undefined ? { participantIdentity } : {}),
    ...(trackId !== undefined ? { trackId } : {}),
    ...(stats.timestamp !== undefined ? { timestampMs: stats.timestamp } : {}),
    ...(stats.roundTripTime !== undefined ? { latencyMs: Math.round(stats.roundTripTime * 1000) } : {}),
    ...(stats.jitter !== undefined ? { jitterMs: Math.round(stats.jitter * 1000) } : {}),
    ...(packetLoss !== undefined ? { packetLoss } : {}),
    ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
    ...(stats.audioLevel !== undefined ? { audioLevel: stats.audioLevel } : {}),
    ...(stats.framesPerSecond !== undefined ? { framesPerSecond: stats.framesPerSecond } : {}),
    metadata: {
      webProvider: {
        type: stats.type ?? "unknown",
        packetsLost,
        packetsReceived,
        ...(stats.bytesSent !== undefined ? { bytesSent: stats.bytesSent } : {}),
        ...(stats.bytesReceived !== undefined ? { bytesReceived: stats.bytesReceived } : {})
      }
    }
  };
}

function webBitrateKbps(
  stats: OmegaWebRealtimeStatsLike,
  previous: OmegaWebRealtimeStatsLike | undefined
): number | undefined {
  if (stats.timestamp === undefined || previous?.timestamp === undefined) {
    return undefined;
  }
  const elapsedMs = stats.timestamp - previous.timestamp;
  if (!Number.isFinite(stats.timestamp) || !Number.isFinite(previous.timestamp)
    || !Number.isFinite(elapsedMs) || elapsedMs <= 0) {
    return undefined;
  }
  let deltaBytes = 0;
  let hasCounter = false;
  for (const counter of ["bytesSent", "bytesReceived"] as const) {
    const current = stats[counter];
    const earlier = previous[counter];
    if (current === undefined && earlier === undefined) {
      continue;
    }
    // A missing, reset or invalid counter cannot establish a rate for this interval.
    if (current === undefined || earlier === undefined
      || !Number.isFinite(current) || !Number.isFinite(earlier)
      || earlier < 0 || current < earlier) {
      return undefined;
    }
    deltaBytes += current - earlier;
    hasCounter = true;
  }
  const bitrateKbps = Math.round((deltaBytes * 8) / elapsedMs);
  return hasCounter && Number.isFinite(bitrateKbps) ? bitrateKbps : undefined;
}

function webTrackMetadata(track: OmegaWebRealtimeTrackLike | undefined): JsonObject | undefined {
  if (track === undefined) {
    return undefined;
  }
  return mergeJsonObjects(track.metadata, {
    webTrack: {
      ...(track.id !== undefined ? { id: track.id } : {}),
      ...(track.kind !== undefined ? { kind: track.kind } : {}),
      ...(track.label !== undefined ? { label: track.label } : {}),
      ...(track.readyState !== undefined ? { readyState: track.readyState } : {}),
      ...(track.enabled !== undefined ? { enabled: track.enabled } : {}),
      ...(track.muted !== undefined ? { muted: track.muted } : {}),
      ...(track.settings !== undefined ? { settings: track.settings } : {}),
      ...(track.constraints !== undefined ? { constraints: track.constraints } : {})
    }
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
