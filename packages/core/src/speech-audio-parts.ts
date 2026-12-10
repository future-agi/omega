/**
 * Plan how a message's content parts are transcribed: consecutive inline audio parts that are pieces
 * of one recording become one utterance and one speech-to-text request, instead of one request per
 * part. A realtime session that commits fifty 20 ms microphone frames hands the runtime a message
 * with fifty audio parts; transcribed one by one, each fragment is too short to understand.
 *
 * Parts are joined only when that is safe: they sit next to each other, carry the same media type,
 * and the format can be joined. Raw PCM (`audio/pcm`, `audio/l16`, `audio/raw`) joins as bytes; when
 * its media type names a rate (`audio/pcm;rate=16000`), the bytes go out as one 16-bit WAV file, so a
 * speech endpoint that needs a header can read them (`audio/L16` is big-endian by its definition and
 * is swapped to WAV's little-endian; `audio/pcm` and `audio/raw` are read as little-endian). Without a
 * rate the joined bytes keep their media type and need a provider that reads raw PCM. WAV files that
 * all read as PCM WAV of one format become one WAV file over their samples. MP3 parts join (a leading
 * ID3v2 tag is dropped from every part after the first). WebM and Ogg parts join until a part opens a
 * new stream with its own header, which starts a new request. Any other format is transcribed part by part.
 */
import type { BinaryPart, ContentPart } from "./types.js";
import { concatBytes, decodeOmegaPcmWav, encodeOmegaPcmWav } from "./speech-wav.js";

/** How the runtime's `speechProvider` transcribes a message's audio parts. */
export type OmegaAudioPartTranscription = "utterance" | "part";

/** One step of the plan: keep a part as it is, or transcribe some audio in its place. */
export type AudioPartPlanStep =
  | { readonly kind: "keep"; readonly part: ContentPart }
  | { readonly kind: "transcribe"; readonly audio: Uint8Array; readonly mimeType?: string; readonly partCount: number };

const RAW_PCM_TYPES = new Set(["audio/pcm", "audio/l16", "audio/raw"]);
const WAV_TYPES = new Set(["audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave"]);
const MP3_TYPES = new Set(["audio/mpeg", "audio/mp3"]);
const WEBM_TYPES = new Set(["audio/webm", "video/webm"]);
const OGG_TYPES = new Set(["audio/ogg"]);

/** The compressed container family of a media type whose parts of one stream can be joined by bytes. */
export type CompressedStreamFamily = "mpeg" | "webm" | "ogg";

/** The most bytes one joined compressed request holds: under the 25 MB upload limit of OpenAI-compatible speech endpoints. */
export const COMPRESSED_REQUEST_MAX_BYTES = 24 * 1024 * 1024;
/** MP3 is frame-based, so a live stream sends a block at this size and a partial transcript appears before the stream ends (about two seconds at 128 kbps). */
export const MP3_LIVE_BLOCK_BYTES = 64 * 1024;

/** `mpeg`, `webm` or `ogg` for a media type that names one of them; `undefined` otherwise. */
export function compressedStreamFamily(mimeType: string | undefined): CompressedStreamFamily | undefined {
  const family = (mimeType ?? "").split(";")[0]!.trim().toLowerCase();
  if (MP3_TYPES.has(family)) return "mpeg";
  if (WEBM_TYPES.has(family)) return "webm";
  if (OGG_TYPES.has(family)) return "ogg";
  return undefined;
}

/** True when `bytes` open a new stream: a WebM EBML header or an Ogg beginning-of-stream page. MP3 frames never do. */
export function startsCompressedStream(family: CompressedStreamFamily, bytes: Uint8Array): boolean {
  if (family === "webm") return bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  if (family === "ogg") {
    return bytes.length >= 6 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53 && (bytes[5]! & 0x02) !== 0;
  }
  return false;
}

/** Drops a leading ID3v2 tag (and its footer, when flagged) from MP3 bytes; other bytes come back as they are. */
export function stripId3v2(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return bytes;
  const size = ((bytes[6]! & 0x7f) << 21) | ((bytes[7]! & 0x7f) << 14) | ((bytes[8]! & 0x7f) << 7) | (bytes[9]! & 0x7f);
  const total = 10 + size + ((bytes[5]! & 0x10) !== 0 ? 10 : 0);
  return bytes.subarray(Math.min(total, bytes.length));
}

/** True for an audio part that carries its bytes inline, which the speech provider can transcribe. */
export function isInlineAudioPart(part: ContentPart): part is BinaryPart & { readonly data: string } {
  return part.type === "audio" && typeof (part as BinaryPart).data === "string";
}

/** Plan a message's parts. With `part`, every inline audio part is its own request. */
export function planAudioPartTranscription(parts: readonly ContentPart[], mode: OmegaAudioPartTranscription): AudioPartPlanStep[] {
  const steps: AudioPartPlanStep[] = [];
  let index = 0;
  while (index < parts.length) {
    const part = parts[index]!;
    if (!isInlineAudioPart(part)) {
      steps.push({ kind: "keep", part });
      index += 1;
      continue;
    }
    if (mode === "part") {
      steps.push(singleStep(new Uint8Array(Buffer.from(part.data, "base64")), part));
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < parts.length && sameInlineAudioType(parts[end]!, part)) end += 1;
    steps.push(...transcribeSteps(parts.slice(index, end) as Array<BinaryPart & { readonly data: string }>));
    index = end;
  }
  return steps;
}

function sameInlineAudioType(candidate: ContentPart, first: BinaryPart): boolean {
  return isInlineAudioPart(candidate) && candidate.mimeType !== undefined && first.mimeType !== undefined &&
    candidate.mimeType.toLowerCase() === first.mimeType.toLowerCase();
}

function singleStep(audio: Uint8Array, part: BinaryPart): AudioPartPlanStep {
  return { kind: "transcribe", audio, ...(part.mimeType !== undefined ? { mimeType: part.mimeType } : {}), partCount: 1 };
}

function transcribeSteps(run: ReadonlyArray<BinaryPart & { readonly data: string }>): AudioPartPlanStep[] {
  const bytes = run.map((part) => new Uint8Array(Buffer.from(part.data, "base64")));
  const mimeType = run[0]!.mimeType;
  const [familyText, ...params] = (mimeType ?? "").split(";");
  const family = familyText!.trim().toLowerCase();
  if (RAW_PCM_TYPES.has(family)) {
    const joined = concatBytes(bytes);
    const rate = mediaTypeInteger(params, "rate");
    if (rate !== undefined) {
      const channels = mediaTypeInteger(params, "channels") ?? 1;
      const pcm = family === "audio/l16" ? swap16(joined) : joined;
      return [{ kind: "transcribe", audio: encodeOmegaPcmWav(pcm, { sampleRate: rate, channels, bitsPerSample: 16 }), mimeType: "audio/wav", partCount: run.length }];
    }
    if (run.length === 1) return [singleStep(bytes[0]!, run[0]!)];
    return [{ kind: "transcribe", audio: joined, mimeType: mimeType!, partCount: run.length }];
  }
  if (run.length === 1) return [singleStep(bytes[0]!, run[0]!)];
  if (WAV_TYPES.has(family)) {
    const decoded = bytes.map((piece) => decodeOmegaPcmWav(piece));
    const format = decoded[0]?.format;
    const joinable = format !== undefined && decoded.every((wav) =>
      wav !== undefined &&
      wav.format.sampleRate === format.sampleRate &&
      wav.format.channels === format.channels &&
      wav.format.bitsPerSample === format.bitsPerSample);
    if (joinable) {
      const audio = encodeOmegaPcmWav(concatBytes(decoded.map((wav) => wav!.data)), format);
      return [{ kind: "transcribe", audio, mimeType: mimeType!, partCount: run.length }];
    }
  }
  const compressed = compressedStreamFamily(mimeType);
  if (compressed !== undefined) {
    const groups: number[][] = [];
    let groupBytes = 0;
    bytes.forEach((piece, position) => {
      // A new stream, or a part that would take the joined request past the size cap, starts a request.
      if (position === 0 || startsCompressedStream(compressed, piece) || groupBytes + piece.byteLength > COMPRESSED_REQUEST_MAX_BYTES) {
        groups.push([position]);
        groupBytes = piece.byteLength;
      } else {
        groups[groups.length - 1]!.push(position);
        groupBytes += piece.byteLength;
      }
    });
    return groups.map((group) => {
      if (group.length === 1) return singleStep(bytes[group[0]!]!, run[group[0]!]!);
      const pieces = group.map((position, order) => (compressed === "mpeg" && order > 0 ? stripId3v2(bytes[position]!) : bytes[position]!));
      return { kind: "transcribe" as const, audio: concatBytes(pieces), mimeType: mimeType!, partCount: group.length };
    });
  }
  return run.map((part, position) => singleStep(bytes[position]!, part));
}

/** A positive integer media-type parameter, such as `rate=16000`. */
function mediaTypeInteger(params: readonly string[], name: string): number | undefined {
  for (const param of params) {
    const [key, value] = param.split("=");
    if (key?.trim().toLowerCase() !== name || value === undefined) continue;
    const parsed = Number(value.trim().replace(/^"|"$/g, ""));
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

/** Swap each 16-bit sample's bytes: big-endian `audio/L16` to WAV's little-endian. A trailing odd byte is dropped. */
function swap16(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.byteLength - (bytes.byteLength % 2));
  for (let index = 0; index + 1 < bytes.byteLength; index += 2) {
    out[index] = bytes[index + 1]!;
    out[index + 1] = bytes[index]!;
  }
  return out;
}
