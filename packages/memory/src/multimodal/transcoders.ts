/**
 * Pluggable Multimodal Transcoder Contracts + ffmpeg-assisted Video Decomposer.
 *
 * Keeps model/CLI I/O cleanly ABOVE the pure connector seam while providing
 * strongly-typed structured extraction surfaces for:
 *  - Images & scanned PDF pages ({@link MultimodalVisionExtractor})
 *  - Timestamped, speaker-diarized audio ({@link MultimodalAudioTranscriber})
 *  - Dual-track audio + scene-keyframe video ({@link MultimodalVideoAnalyzer})
 */

import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { MultimodalMediaError } from "./magic-bytes.js";

const execFileAsync = promisify(execFile);

/** Input offered to a vision/OCR extractor for a single image or scanned PDF page. */
export interface VisionExtractInput {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly filename?: string;
  readonly uri?: string;
  /** Optional 1-based page number when extracting a scanned PDF page. */
  readonly pageNumber?: number;
  /** Optional extraction hint (e.g., domain glossary or layout guidance). */
  readonly promptHint?: string;
  readonly signal?: AbortSignal;
}

/** Structured extraction result returned by a {@link MultimodalVisionExtractor}. */
export interface VisionExtractResult {
  /** Verbatim OCR text extracted from the visual asset. */
  readonly extractedText: string;
  /** Optional tables rendered cleanly as Markdown tables. */
  readonly tablesMarkdown?: readonly string[];
  /** Extracted named entities (people, orgs, SKUs, dates, metrics). */
  readonly entities?: readonly string[];
  /** Rich visual description covering charts, diagrams, UI state, colors, and spatial layout. */
  readonly visualDescription: string;
  /** Optional concise 1-line layout caption. */
  readonly layoutCaption?: string;
  /** Optional OCR confidence score in [0, 1]. */
  readonly ocrConfidence?: number;
  readonly warnings?: readonly string[];
}

/** Input for batch OCR extraction of a scanned PDF document. */
export interface PdfOcrExtractInput {
  readonly bytes: Uint8Array;
  readonly filename?: string;
  readonly uri?: string;
  /** Specific 1-based page numbers needing OCR (empty/omitted means all pages). */
  readonly missingPages?: readonly number[];
  readonly signal?: AbortSignal;
}

/** One OCR-extracted PDF page. */
export interface PdfOcrPageResult extends VisionExtractResult {
  readonly pageNumber: number;
}

/** Pluggable vision + OCR extractor contract. */
export interface MultimodalVisionExtractor {
  readonly id: string;
  extractImage(input: VisionExtractInput): Promise<VisionExtractResult>;
  extractPdfPages?(input: PdfOcrExtractInput): Promise<readonly PdfOcrPageResult[]>;
}

/** Input offered to an audio transcription + diarization adapter. */
export interface AudioTranscribeInput {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly filename?: string;
  readonly uri?: string;
  readonly languageHint?: string;
  readonly signal?: AbortSignal;
}

/** One timestamped, optionally speaker-diarized spoken segment. */
export interface AudioTranscriptSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly speaker?: string;
  readonly text: string;
  readonly confidence?: number;
}

/** Structured output of {@link MultimodalAudioTranscriber}. */
export interface AudioTranscribeResult {
  readonly language?: string;
  readonly durationMs?: number;
  readonly summary?: string;
  readonly segments: readonly AudioTranscriptSegment[];
  readonly warnings?: readonly string[];
}

/** Pluggable audio transcriber contract. */
export interface MultimodalAudioTranscriber {
  readonly id: string;
  transcribeAudio(input: AudioTranscribeInput): Promise<AudioTranscribeResult>;
}

/** Input offered to a video scene + transcript analyzer. */
export interface VideoAnalyzeInput {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly filename?: string;
  readonly uri?: string;
  /** Target scene keyframe sampling interval in milliseconds (default 10000). */
  readonly keyframeIntervalMs?: number;
  readonly maxKeyframes?: number;
  readonly signal?: AbortSignal;
}

/** One synchronized video scene combining visual summary, transcript, and optional keyframe bytes. */
export interface VideoSceneSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly transcript?: string;
  readonly visualSummary: string;
  readonly speaker?: string;
  readonly entities?: readonly string[];
  readonly keyframeBytes?: Uint8Array;
  readonly keyframeMediaType?: string;
}

/** Structured output of {@link MultimodalVideoAnalyzer}. */
export interface VideoAnalyzeResult {
  readonly durationMs?: number;
  readonly summary?: string;
  readonly scenes: readonly VideoSceneSegment[];
  readonly warnings?: readonly string[];
}

/** Pluggable video analyzer contract. */
export interface MultimodalVideoAnalyzer {
  readonly id: string;
  analyzeVideo(input: VideoAnalyzeInput): Promise<VideoAnalyzeResult>;
}

/** Output of local ffmpeg decomposition of a video into an audio track + sampled scene keyframes. */
export interface DecomposedVideoTracks {
  readonly audioWavBytes?: Uint8Array;
  readonly keyframes: readonly {
    readonly timestampMs: number;
    readonly bytes: Uint8Array;
    readonly mediaType: "image/jpeg";
  }[];
  readonly warnings: readonly string[];
}

/** Options for {@link FfmpegVideoDecomposer}. */
export interface FfmpegVideoDecomposerOptions {
  readonly ffmpegPath?: string;
  readonly timeoutMs?: number;
  readonly defaultIntervalMs?: number;
  readonly defaultMaxKeyframes?: number;
}

/**
 * Production ffmpeg-assisted video decomposer: extracts real audio tracks (16kHz mono WAV)
 * and scene keyframes (JPEG) into an isolated temp directory (always cleaned up in `finally`),
 * then pairs them with {@link MultimodalAudioTranscriber} + {@link MultimodalVisionExtractor}.
 */
export class FfmpegVideoDecomposer {
  private readonly ffmpegPath: string;
  private readonly timeoutMs: number;
  private readonly defaultIntervalMs: number;
  private readonly defaultMaxKeyframes: number;

  constructor(options: FfmpegVideoDecomposerOptions = {}) {
    this.ffmpegPath = options.ffmpegPath ?? "ffmpeg";
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.defaultIntervalMs = options.defaultIntervalMs ?? 10_000;
    this.defaultMaxKeyframes = options.defaultMaxKeyframes ?? 12;
  }

  /** Probe whether `ffmpeg` is installed and executable on this host. */
  async isAvailable(): Promise<boolean> {
    try {
      await execFileAsync(this.ffmpegPath, ["-version"], { timeout: 5_000 });
      return true;
    } catch {
      return false;
    }
  }

  /** Decompose video bytes into a WAV audio track (if present) and JPEG scene keyframes. */
  async decompose(input: VideoAnalyzeInput): Promise<DecomposedVideoTracks> {
    const workDir = await mkdtemp(path.join(tmpdir(), "omega-mm-video-"));
    const warnings: string[] = [];
    try {
      const ext = input.mediaType === "video/webm" ? "webm" : input.mediaType === "video/quicktime" ? "mov" : "mp4";
      const inPath = path.join(workDir, `input.${ext}`);
      const audioPath = path.join(workDir, "audio.wav");
      const framePattern = path.join(workDir, "frame_%04d.jpg");
      await writeFile(inPath, input.bytes, { mode: 0o600 });

      const intervalMs = Math.max(1_000, input.keyframeIntervalMs ?? this.defaultIntervalMs);
      const maxFrames = Math.max(1, Math.min(60, input.maxKeyframes ?? this.defaultMaxKeyframes));
      const fps = Number((1000 / intervalMs).toFixed(4));

      // Extract sampled keyframes
      try {
        await execFileAsync(
          this.ffmpegPath,
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            inPath,
            "-vf",
            `fps=${fps}`,
            "-frames:v",
            String(maxFrames),
            "-q:v",
            "4",
            framePattern
          ],
          { timeout: this.timeoutMs, signal: input.signal }
        );
      } catch (error) {
        warnings.push(`ffmpeg keyframe extraction failed: ${(error as Error).message}`);
      }

      // Extract optional audio track (video-only files fail cleanly here without aborting keyframes)
      let audioWavBytes: Uint8Array | undefined;
      try {
        await execFileAsync(
          this.ffmpegPath,
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            inPath,
            "-vn",
            "-acodec",
            "pcm_s16le",
            "-ar",
            "16000",
            "-ac",
            "1",
            audioPath
          ],
          { timeout: this.timeoutMs, signal: input.signal }
        );
        const buf = await readFile(audioPath);
        if (buf.byteLength > 44) {
          audioWavBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        }
      } catch {
        warnings.push("Video has no extractable audio track or audio decode failed; indexing visual keyframes only.");
      }

      const files = (await readdir(workDir)).filter((f) => /^frame_\d+\.jpg$/i.test(f)).sort();
      const keyframes: { readonly timestampMs: number; readonly bytes: Uint8Array; readonly mediaType: "image/jpeg" }[] = [];
      for (let i = 0; i < files.length; i += 1) {
        const buf = await readFile(path.join(workDir, files[i]!));
        keyframes.push({
          timestampMs: i * intervalMs,
          bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
          mediaType: "image/jpeg"
        });
      }

      return {
        ...(audioWavBytes !== undefined ? { audioWavBytes } : {}),
        keyframes,
        warnings
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Build a {@link MultimodalVideoAnalyzer} that runs ffmpeg decomposition + pairs the extracted
   * audio track with `audioTranscriber` and keyframes with `visionExtractor`.
   */
  createVideoAnalyzer(deps: {
    readonly visionExtractor?: MultimodalVisionExtractor;
    readonly audioTranscriber?: MultimodalAudioTranscriber;
    readonly fallbackAnalyzer?: MultimodalVideoAnalyzer;
  }): MultimodalVideoAnalyzer {
    return {
      id: "ffmpeg-dual-track",
      analyzeVideo: async (input: VideoAnalyzeInput): Promise<VideoAnalyzeResult> => {
        const available = await this.isAvailable();
        if (!available) {
          if (deps.fallbackAnalyzer !== undefined) {
            return deps.fallbackAnalyzer.analyzeVideo(input);
          }
          throw new MultimodalMediaError(
            "MM_TRANSCODER_MISSING",
            "Neither local ffmpeg nor a native MultimodalVideoAnalyzer is available for video ingestion."
          );
        }

        const tracks = await this.decompose(input);
        const warnings = [...tracks.warnings];
        const intervalMs = Math.max(1_000, input.keyframeIntervalMs ?? this.defaultIntervalMs);

        let transcriptSegments: readonly AudioTranscriptSegment[] = [];
        if (tracks.audioWavBytes !== undefined && deps.audioTranscriber !== undefined) {
          const audioResult = await deps.audioTranscriber.transcribeAudio({
            bytes: tracks.audioWavBytes,
            mediaType: "audio/wav",
            ...(input.filename !== undefined ? { filename: `${input.filename}.wav` } : {}),
            ...(input.uri !== undefined ? { uri: input.uri } : {}),
            ...(input.signal !== undefined ? { signal: input.signal } : {})
          });
          transcriptSegments = audioResult.segments;
        }

        const scenes: VideoSceneSegment[] = [];
        if (tracks.keyframes.length > 0) {
          for (let i = 0; i < tracks.keyframes.length; i += 1) {
            const frame = tracks.keyframes[i]!;
            const startMs = frame.timestampMs;
            const endMs = i + 1 < tracks.keyframes.length ? tracks.keyframes[i + 1]!.timestampMs : startMs + intervalMs;

            const overlappingSpeech = transcriptSegments.filter(
              (seg) => seg.endMs > startMs && seg.startMs < endMs
            );
            const transcriptText = overlappingSpeech
              .map((seg) => (seg.speaker !== undefined ? `${seg.speaker}: ${seg.text}` : seg.text))
              .join(" ")
              .trim();
            const primarySpeaker = overlappingSpeech.find((seg) => seg.speaker !== undefined)?.speaker;

            let visualSummary = `Video keyframe at ${formatTimestampMs(startMs)}.`;
            let entities: readonly string[] | undefined;
            if (deps.visionExtractor !== undefined) {
              const extracted = await deps.visionExtractor.extractImage({
                bytes: frame.bytes,
                mediaType: frame.mediaType,
                filename: `${input.filename ?? "video"}_frame_${i + 1}.jpg`,
                ...(input.signal !== undefined ? { signal: input.signal } : {})
              });
              const parts = [extracted.visualDescription.trim(), extracted.extractedText.trim()].filter((s) => s.length > 0);
              if (parts.length > 0) visualSummary = parts.join("\n");
              entities = extracted.entities;
            }

            scenes.push({
              startMs,
              endMs,
              ...(transcriptText.length > 0 ? { transcript: transcriptText } : {}),
              visualSummary,
              ...(primarySpeaker !== undefined ? { speaker: primarySpeaker } : {}),
              ...(entities !== undefined && entities.length > 0 ? { entities } : {}),
              keyframeBytes: frame.bytes,
              keyframeMediaType: frame.mediaType
            });
          }
        } else if (transcriptSegments.length > 0) {
          for (const seg of transcriptSegments) {
            scenes.push({
              startMs: seg.startMs,
              endMs: seg.endMs,
              transcript: seg.text,
              visualSummary: "Audio-only video scene (no keyframes extracted).",
              ...(seg.speaker !== undefined ? { speaker: seg.speaker } : {})
            });
          }
        } else if (deps.fallbackAnalyzer !== undefined) {
          return deps.fallbackAnalyzer.analyzeVideo(input);
        }

        return {
          scenes,
          ...(warnings.length > 0 ? { warnings } : {})
        };
      }
    };
  }
}

/** Format milliseconds as `MM:SS` or `HH:MM:SS` for human-grounded citations. */
export function formatTimestampMs(ms: number): string {
  const safe = Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / 1000) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${String(hours).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}
