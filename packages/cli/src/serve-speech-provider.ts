import {
  createOmegaBufferedStreamingSpeechProvider,
  createOmegaOpenAISpeechProvider,
  type JsonObject,
  type OmegaSpeechAudioInput,
  type OmegaSpeechProvider
} from "@omega/core";
import { loadEnvFile } from "./cli-env.js";

export const OMEGA_SERVE_SPEECH_PROVIDER_PROTOCOL = "omega-serve-speech-provider/v0" as const;
export const OMEGA_SERVE_SPEECH_PROVIDER_CONFORMANCE_PROTOCOL = "omega-serve-speech-provider-conformance/v0" as const;

export interface ServeSpeechProviderSetup {
  readonly id: string;
  readonly kind: "audio-compatible";
  readonly provider: OmegaSpeechProvider;
  /** `--speech-min-chunk-bytes`: live audio is joined into blocks of at least this size per request. */
  readonly minChunkBytes?: number; readonly utterance?: ServeSpeechUtteranceSetup;
  readonly credentialRef: string;
  readonly credentialAvailable: boolean;
}

export type ServeSpeechProviderConformanceGateStatus = "passed" | "warning" | "failed" | "skipped";
export type ServeSpeechProviderConformanceStatus = "passed" | "warning" | "failed";

export interface ServeSpeechProviderConformanceGate {
  readonly id: string;
  readonly label: string;
  readonly status: ServeSpeechProviderConformanceGateStatus;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface ServeSpeechProviderConformanceOptions {
  readonly checkedAt?: string;
  readonly requireCredential?: boolean;
  readonly liveSmoke?: boolean;
  readonly smokeText?: string;
  readonly sampleAudio?: OmegaSpeechAudioInput;
  readonly sampleAudioMimeType?: string;
  readonly forbiddenSubstrings?: readonly string[];
}

export interface ServeSpeechProviderConformanceReport {
  readonly protocol: typeof OMEGA_SERVE_SPEECH_PROVIDER_CONFORMANCE_PROTOCOL;
  readonly providerId: string;
  readonly kind: ServeSpeechProviderSetup["kind"];
  readonly status: ServeSpeechProviderConformanceStatus;
  readonly ready: boolean;
  readonly checkedAt: string;
  readonly bootstrap: JsonObject;
  readonly gates: readonly ServeSpeechProviderConformanceGate[];
  readonly summary: string;
  readonly liveSmoke: {
    readonly enabled: boolean;
    readonly synthesisAudioBytes?: number;
    readonly synthesisDeltaCount?: number;
    readonly transcriptionTextLength?: number;
  };
}

export function serveSpeechProviderSetupToJson(setup: ServeSpeechProviderSetup): JsonObject {
  return {
    protocol: OMEGA_SERVE_SPEECH_PROVIDER_PROTOCOL,
    providerId: setup.id,
    kind: setup.kind,
    credentialRef: setup.credentialRef,
    credentialAvailable: setup.credentialAvailable,
    bufferedStreaming: true,
    ...(setup.minChunkBytes !== undefined ? { minChunkBytes: setup.minChunkBytes } : {}), ...(setup.utterance?.explicit === true ? { utterance: serveSpeechUtteranceToJson(setup.utterance) } : {})
  };
}

export async function checkServeSpeechProviderConformance(
  setup: ServeSpeechProviderSetup,
  options: ServeSpeechProviderConformanceOptions = {}
): Promise<ServeSpeechProviderConformanceReport> {
  const checkedAt = options.checkedAt ?? new Date().toISOString();
  const bootstrap = serveSpeechProviderSetupToJson(setup);
  const gates: ServeSpeechProviderConformanceGate[] = [
    {
      id: "bootstrap_protocol",
      label: "Bootstrap Protocol",
      status: bootstrap.protocol === OMEGA_SERVE_SPEECH_PROVIDER_PROTOCOL ? "passed" : "failed",
      summary: bootstrap.protocol === OMEGA_SERVE_SPEECH_PROVIDER_PROTOCOL
        ? "Speech provider bootstrap uses the expected protocol."
        : "Speech provider bootstrap protocol is not recognized."
    },
    {
      id: "audio_text_modalities",
      label: "Audio/Text Modalities",
      status: setup.provider.supports.includes("audio") && setup.provider.supports.includes("text") ? "passed" : "failed",
      summary: setup.provider.supports.includes("audio") && setup.provider.supports.includes("text")
        ? "Speech provider declares both audio and text modality support."
        : "Speech provider must declare audio and text modality support.",
      metadata: { supports: [...setup.provider.supports] }
    },
    {
      id: "credential_available",
      label: "Credential Availability",
      status: setup.credentialAvailable ? "passed" : options.requireCredential ? "failed" : "warning",
      summary: setup.credentialAvailable
        ? `Credential env ref ${setup.credentialRef} is present.`
        : options.requireCredential
          ? `Credential env ref ${setup.credentialRef} is required but missing.`
          : `Credential env ref ${setup.credentialRef} is missing; unauthenticated local endpoints may still work.`,
      metadata: { credentialRef: setup.credentialRef, required: options.requireCredential === true }
    },
    {
      id: "streaming_transcription",
      label: "Streaming Transcription",
      status: setup.provider.transcribeStream !== undefined ? "passed" : "failed",
      summary: setup.provider.transcribeStream !== undefined
        ? "Speech provider exposes streaming transcription for live media-frame input."
        : "Speech provider does not expose streaming transcription."
    },
    {
      id: "media_frame_audio_stream",
      label: "Media-Frame Audio Stream",
      status: setup.provider.transcribeStream !== undefined ? "passed" : "failed",
      summary: setup.provider.transcribeStream !== undefined
        ? "Speech provider can consume async audio chunks from realtime media frames."
        : "Realtime media-frame speech input requires async audio stream transcription."
    },
    {
      id: "streaming_synthesis",
      label: "Streaming Synthesis",
      status: setup.provider.synthesizeStream !== undefined ? "passed" : "failed",
      summary: setup.provider.synthesizeStream !== undefined
        ? "Speech provider exposes streaming synthesis for low-latency audio output."
        : "Speech provider does not expose streaming synthesis."
    }
  ];

  const smoke = {
    enabled: options.liveSmoke === true,
    synthesisAudioBytes: undefined as number | undefined,
    synthesisDeltaCount: undefined as number | undefined,
    transcriptionTextLength: undefined as number | undefined
  };

  if (options.liveSmoke === true) {
    if (setup.provider.synthesizeStream === undefined) {
      gates.push({
        id: "live_synthesis_smoke",
        label: "Live Synthesis Smoke",
        status: "failed",
        summary: "Live synthesis smoke requires streaming synthesis support."
      });
    } else {
      try {
        let bytes = 0;
        let deltas = 0;
        for await (const event of setup.provider.synthesizeStream({ text: options.smokeText ?? "Omega realtime speech smoke." })) {
          if (event.kind === "speech.synthesis.audio_delta") {
            bytes += event.audio.byteLength;
            deltas += 1;
          }
          if (event.kind === "speech.synthesis.completed") {
            bytes = Math.max(bytes, event.result.audio.byteLength);
          }
        }
        smoke.synthesisAudioBytes = bytes;
        smoke.synthesisDeltaCount = deltas;
        gates.push({
          id: "live_synthesis_smoke",
          label: "Live Synthesis Smoke",
          status: bytes > 0 ? "passed" : "failed",
          summary: bytes > 0
            ? `Streaming synthesis returned ${bytes} audio byte(s) across ${deltas} delta event(s).`
            : "Streaming synthesis completed without audio bytes.",
          metadata: { audioBytes: bytes, deltaCount: deltas }
        });
      } catch (error) {
        gates.push({
          id: "live_synthesis_smoke",
          label: "Live Synthesis Smoke",
          status: "failed",
          summary: `Streaming synthesis smoke failed: ${maskCaughtErrorText(error, errorMessage(error))}`
        });
      }
    }

    if (options.sampleAudio === undefined) {
      gates.push({
        id: "live_transcription_smoke",
        label: "Live Transcription Smoke",
        status: "skipped",
        summary: "No sample audio was provided for live transcription smoke."
      });
    } else if (setup.provider.transcribeStream === undefined) {
      gates.push({
        id: "live_transcription_smoke",
        label: "Live Transcription Smoke",
        status: "failed",
        summary: "Live transcription smoke requires streaming transcription support."
      });
    } else {
      const sampleAudio = options.sampleAudio;
      try {
        let transcript = "";
        async function* sampleAudioStream(): AsyncIterable<OmegaSpeechAudioInput> {
          yield sampleAudio;
        }
        for await (const event of setup.provider.transcribeStream({
          audioStream: sampleAudioStream(),
          mimeType: options.sampleAudioMimeType ?? "audio/wav"
        })) {
          if (event.kind === "speech.transcription.delta") {
            transcript = event.transcript ?? `${transcript}${event.textDelta}`;
          } else {
            transcript = event.result.text;
          }
        }
        smoke.transcriptionTextLength = transcript.length;
        gates.push({
          id: "live_transcription_smoke",
          label: "Live Transcription Smoke",
          status: transcript.trim().length > 0 ? "passed" : "failed",
          summary: transcript.trim().length > 0
            ? `Streaming transcription returned ${transcript.length} character(s).`
            : "Streaming transcription completed without transcript text.",
          metadata: { transcriptLength: transcript.length }
        });
      } catch (error) {
        gates.push({
          id: "live_transcription_smoke",
          label: "Live Transcription Smoke",
          status: "failed",
          summary: `Streaming transcription smoke failed: ${maskCaughtErrorText(error, errorMessage(error))}`
        });
      }
    }
  } else {
    gates.push({
      id: "live_synthesis_smoke",
      label: "Live Synthesis Smoke",
      status: "skipped",
      summary: "Live synthesis smoke was not requested."
    });
    gates.push({
      id: "live_transcription_smoke",
      label: "Live Transcription Smoke",
      status: "skipped",
      summary: "Live transcription smoke was not requested."
    });
  }

  const preSecretReport = {
    protocol: OMEGA_SERVE_SPEECH_PROVIDER_CONFORMANCE_PROTOCOL,
    providerId: setup.id,
    kind: setup.kind,
    status: conformanceStatus(gates),
    ready: false,
    checkedAt,
    bootstrap,
    gates,
    summary: "",
    liveSmoke: {
      enabled: smoke.enabled,
      ...(smoke.synthesisAudioBytes !== undefined ? { synthesisAudioBytes: smoke.synthesisAudioBytes } : {}),
      ...(smoke.synthesisDeltaCount !== undefined ? { synthesisDeltaCount: smoke.synthesisDeltaCount } : {}),
      ...(smoke.transcriptionTextLength !== undefined ? { transcriptionTextLength: smoke.transcriptionTextLength } : {})
    }
  };
  gates.push(noSecretGate(preSecretReport, options.forbiddenSubstrings ?? []));
  const status = conformanceStatus(gates);
  const ready = status === "passed";
  return {
    ...preSecretReport,
    status,
    ready,
    gates,
    summary: ready
      ? `Speech provider ${setup.id} passed realtime speech conformance.`
      : `Speech provider ${setup.id} conformance is ${status}.`
  };
}

export async function loadServeEnvFromArgs(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<Record<string, string | undefined>> {
  return {
    ...env,
    ...(await loadEnvFile(valueAfter(args, "--env-file")))
  };
}

export function createServeSpeechProvider(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: { readonly fetch?: typeof fetch } = {}
): ServeSpeechProviderSetup | undefined {
  const requestedKind = nonEmpty(valueAfter(args, "--speech-provider"));
  if (requestedKind === "none") {
    return undefined;
  }

  const baseUrl = nonEmpty(valueAfter(args, "--speech-base-url")) ?? nonEmpty(env.OMEGA_SPEECH_BASE_URL);
  if (requestedKind === undefined && baseUrl === undefined) {
    return undefined;
  }

  const kind = requestedKind ?? "audio-compatible";
  if (!isSupportedSpeechProviderKind(kind)) {
    throw new Error(`Unsupported speech provider: ${kind}. Expected audio-compatible or none.`);
  }
  if (baseUrl === undefined) {
    throw new Error("Missing --speech-base-url or OMEGA_SPEECH_BASE_URL for audio-compatible speech provider.");
  }

  const id = nonEmpty(valueAfter(args, "--speech-provider-id")) ?? "omega-speech";
  const apiKeyEnv = nonEmpty(valueAfter(args, "--speech-api-key-env")) ?? "OMEGA_SPEECH_API_KEY";
  const apiKey = nonEmpty(env[apiKeyEnv]);
  const transcribeModel = nonEmpty(valueAfter(args, "--speech-transcribe-model")) ??
    nonEmpty(env.OMEGA_SPEECH_TRANSCRIBE_MODEL);
  const speechModel = nonEmpty(valueAfter(args, "--speech-model")) ?? nonEmpty(env.OMEGA_SPEECH_MODEL);
  const voice = nonEmpty(valueAfter(args, "--speech-voice")) ?? nonEmpty(env.OMEGA_SPEECH_VOICE);
  // Without it, each live audio chunk is one speech-to-text request; with it, raw PCM frames are
  // joined until they hold this many bytes, so twenty-millisecond frames are not transcribed one by one.
  const minChunkBytesRaw = nonEmpty(valueAfter(args, "--speech-min-chunk-bytes"));
  const minChunkBytes = minChunkBytesRaw === undefined ? undefined : Number(minChunkBytesRaw);
  if (minChunkBytes !== undefined && (!Number.isSafeInteger(minChunkBytes) || minChunkBytes < 1)) {
    throw new Error(`--speech-min-chunk-bytes must be a positive integer (got ${minChunkBytesRaw}).`);
  }
  const utteranceSetup = serveSpeechUtteranceFromArgs(args, minChunkBytes);

  const batchProvider = createOmegaOpenAISpeechProvider({
    id: `${id}-batch`,
    baseUrl,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(transcribeModel !== undefined ? { transcribeModel } : {}),
    ...(speechModel !== undefined ? { speechModel } : {}),
    ...(voice !== undefined ? { voice } : {}),
    ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {})
  });

  const chunked = createOmegaBufferedStreamingSpeechProvider(batchProvider, { id, ...(minChunkBytes !== undefined ? { minChunkBytes } : {}) });
  return {
    id,
    kind: "audio-compatible",
    provider: utteranceSetup.mode === "off" ? chunked : serveUtteranceSpeechProvider(batchProvider, chunked, id, utteranceSetup),
    ...(minChunkBytes !== undefined ? { minChunkBytes } : {}),
    ...(utteranceSetup.explicit ? { utterance: utteranceSetup } : {}),
    credentialRef: apiKeyEnv,
    credentialAvailable: apiKey !== undefined
  };
}

/**
 * `--speech-utterance`: `auto` (the default) transcribes live audio once per utterance when its PCM format is known, `on`
 * always does, and `off` keeps one request per chunk. `explicit` is true when any utterance flag was passed.
 */
export interface ServeSpeechUtteranceSetup {
  readonly mode: "auto" | "on" | "off";
  readonly explicit: boolean;
  readonly pcm?: OmegaPcmAudioFormat;
  readonly minSilenceMs?: number;
  readonly maxUtteranceMs?: number;
}

const UTTERANCE_FLAGS = ["--speech-utterance", "--speech-pcm-sample-rate", "--speech-pcm-channels", "--speech-min-silence-ms", "--speech-max-utterance-ms"] as const;

function serveSpeechUtteranceFromArgs(args: readonly string[], minChunkBytes: number | undefined): ServeSpeechUtteranceSetup {
  const modeRaw = nonEmpty(valueAfter(args, "--speech-utterance")) ?? "auto";
  if (modeRaw !== "auto" && modeRaw !== "on" && modeRaw !== "off") {
    throw new Error(`--speech-utterance must be auto, on or off (got ${modeRaw}).`);
  }
  const positive = (flag: string): number | undefined => {
    const raw = nonEmpty(valueAfter(args, flag));
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${flag} must be a positive integer (got ${raw}).`);
    return value;
  };
  const nonNegative = (flag: string): number | undefined => {
    const raw = nonEmpty(valueAfter(args, flag));
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${flag} must be a non-negative integer (got ${raw}).`);
    return value;
  };
  const sampleRate = positive("--speech-pcm-sample-rate");
  const channels = positive("--speech-pcm-channels");
  const minSilenceMs = nonNegative("--speech-min-silence-ms");
  const maxUtteranceMs = nonNegative("--speech-max-utterance-ms");
  if (modeRaw === "on" && minChunkBytes !== undefined) {
    throw new Error("--speech-utterance on cannot be combined with --speech-min-chunk-bytes.");
  }
  return {
    // Today's --speech-min-chunk-bytes keeps its block joining: auto yields to it.
    mode: modeRaw === "auto" && minChunkBytes !== undefined ? "off" : modeRaw,
    explicit: UTTERANCE_FLAGS.some((flag) => args.includes(flag)),
    ...(sampleRate !== undefined ? { pcm: { sampleRate, ...(channels !== undefined ? { channels } : {}) } } : {}),
    ...(minSilenceMs !== undefined ? { minSilenceMs } : {}),
    ...(maxUtteranceMs !== undefined ? { maxUtteranceMs } : {})
  };
}

function serveSpeechUtteranceToJson(setup: ServeSpeechUtteranceSetup): JsonObject {
  return {
    mode: setup.mode,
    ...(setup.pcm !== undefined ? { pcmSampleRate: setup.pcm.sampleRate } : {}),
    ...(setup.pcm?.channels !== undefined ? { pcmChannels: setup.pcm.channels } : {}),
    ...(setup.minSilenceMs !== undefined ? { minSilenceMs: setup.minSilenceMs } : {}),
    ...(setup.maxUtteranceMs !== undefined ? { maxUtteranceMs: setup.maxUtteranceMs } : {})
  };
}

/** The family, rate and channels of an `audio/pcm`, `audio/raw` or `audio/l16` media type; `undefined` for any other. */
function rawPcmMediaType(mimeType: string | undefined): { readonly family: string; readonly rate?: number; readonly channels?: number } | undefined {
  if (mimeType === undefined) return undefined;
  const [familyText, ...params] = mimeType.split(";");
  const family = familyText!.trim().toLowerCase();
  if (family !== "audio/pcm" && family !== "audio/raw" && family !== "audio/l16") return undefined;
  const integer = (name: string): number | undefined => {
    for (const param of params) {
      const [key, value] = param.split("=");
      if (key?.trim().toLowerCase() !== name || value === undefined) continue;
      const parsed = Number(value.trim().replace(/^"|"$/g, ""));
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
    }
    return undefined;
  };
  const rate = integer("rate");
  const channels = integer("channels");
  return { family, ...(rate !== undefined ? { rate } : {}), ...(channels !== undefined ? { channels } : {}) };
}

/** Live audio of a known PCM format goes out once per utterance, cut at a pause; anything else stays per chunk. */
function serveUtteranceSpeechProvider(
  batch: OmegaSpeechProvider,
  chunked: OmegaSpeechProvider,
  id: string,
  setup: ServeSpeechUtteranceSetup
): OmegaSpeechProvider {
  return {
    ...chunked,
    transcribeStream(input) {
      if (input.audioStream === undefined) return chunked.transcribeStream!(input);
      const typed = rawPcmMediaType(input.mimeType);
      const pcm: OmegaPcmAudioFormat | undefined = typed?.rate !== undefined && typed.family !== "audio/l16"
        ? { sampleRate: typed.rate, channels: typed.channels ?? setup.pcm?.channels ?? 1 }
        : (input.mimeType === undefined || typed?.family === "audio/pcm" || typed?.family === "audio/raw") && setup.pcm !== undefined
          ? setup.pcm
          : undefined;
      if (setup.mode === "auto" && pcm === undefined) return chunked.transcribeStream!(input);
      return createOmegaBufferedStreamingSpeechProvider(batch, {
        id,
        utterance: {
          ...(pcm !== undefined ? { pcm } : {}),
          ...(setup.minSilenceMs !== undefined ? { minSilenceMs: setup.minSilenceMs } : {}),
          ...(setup.maxUtteranceMs !== undefined ? { maxUtteranceMs: setup.maxUtteranceMs } : {})
        }
      }).transcribeStream!(input);
    }
  };
}

function isSupportedSpeechProviderKind(value: string): boolean {
  return value === "audio-compatible" || value === "openai-compatible" || value === "openai";
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function conformanceStatus(gates: readonly ServeSpeechProviderConformanceGate[]): ServeSpeechProviderConformanceStatus {
  if (gates.some((gate) => gate.status === "failed")) {
    return "failed";
  }
  if (gates.some((gate) => gate.status === "warning")) {
    return "warning";
  }
  return "passed";
}

function noSecretGate(value: unknown, forbiddenSubstrings: readonly string[]): ServeSpeechProviderConformanceGate {
  const serialized = JSON.stringify(value);
  const leaked = forbiddenSubstrings.filter((item) => item.length > 0 && serialized.includes(item));
  return {
    id: "no_secret_output",
    label: "No Secret Output",
    status: leaked.length === 0 ? "passed" : "failed",
    summary: leaked.length === 0
      ? "Conformance output does not contain configured forbidden secret substrings."
      : "Conformance output contains a configured forbidden secret substring.",
    metadata: { checkedSubstrings: forbiddenSubstrings.length, leakedCount: leaked.length }
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";
import type { OmegaPcmAudioFormat } from "@omega/core";
