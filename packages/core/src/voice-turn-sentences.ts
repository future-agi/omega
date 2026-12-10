/**
 * The answer half of a streamed voice turn when it speaks while the model writes: the model's text
 * deltas go through a segmenter, each segment it releases is synthesized at once, and the audio comes
 * back in order while the model is still writing. `streamOmegaVoiceTurn` hands over to this after the
 * transcript is in, unless `synthesisSegmentation` is `"response"`.
 *
 * Text that is spoken: the deltas the model streamed. When the text `run` returns continues them, the
 * rest is spoken at the end; when the run streamed nothing, all of the returned text is spoken. When
 * it streamed something else (an earlier model call's words, say), only the streamed text is spoken.
 */
import type { VoiceStageSample } from "./realtime-latency-governor.js";
import { AsyncItemQueue, OrderedSegmentSynthesis, type OmegaSpeechSegmentEvent } from "./speech-segment-synthesis.js";
import { createOmegaSpeechTextSegmenter, type OmegaSpeechSegmentationOptions } from "./speech-text-segmenter.js";
import { joinOmegaSpeechAudio } from "./speech-wav.js";
import type {
  OmegaSpeechProvider,
  OmegaSpeechSynthesizeInput,
  OmegaSpeechSynthesizeResult,
  OmegaVoiceTurnRunOptions,
  OmegaVoiceTurnStreamEvent
} from "./speech.js";
import type { ModelStreamEvent } from "./types.js";

export interface VoiceTurnSentencesInput {
  readonly speech: OmegaSpeechProvider;
  readonly transcript: string;
  readonly run: (transcript: string, options: OmegaVoiceTurnRunOptions) => Promise<string>;
  /** The turn's trace and run ids, handed to `run`. */
  readonly ids: { readonly traceId: string; readonly runId: string };
  readonly synthesize?: Omit<OmegaSpeechSynthesizeInput, "text">;
  readonly signal?: AbortSignal;
  readonly segmentation: OmegaSpeechSegmentationOptions;
  readonly concurrency: number;
  /** Set when the turn is governed: read once at the model's end, the first synthesis and the last audio. */
  readonly now?: () => number;
  readonly samples: VoiceStageSample[];
  readonly llmStart?: number;
  /** Turns one model stream event into the turn's `voice.response.*` events. */
  readonly modelEvents: (event: ModelStreamEvent) => Iterable<OmegaVoiceTurnStreamEvent>;
  readonly textOf: (event: ModelStreamEvent) => string | undefined;
}

export interface VoiceTurnSentencesResult {
  readonly responseText: string;
  readonly tts: OmegaSpeechSynthesizeResult;
}

type SegmentCompleted = Extract<OmegaSpeechSegmentEvent, { kind: "segment.completed" }>;

type Item =
  | { readonly type: "model"; readonly event: ModelStreamEvent }
  | { readonly type: "run"; readonly ok: true; readonly responseText: string }
  | { readonly type: "run"; readonly ok: false; readonly error: unknown }
  | { readonly type: "speech"; readonly event: OmegaSpeechSegmentEvent }
  | { readonly type: "speech_failed"; readonly error: unknown }
  | { readonly type: "speech_done"; readonly segments: readonly SegmentCompleted[] }
  | { readonly type: "aborted" };

/** Run the model and speak its answer segment by segment; returns the answer and the joined audio. */
export async function* streamVoiceTurnSentences(
  input: VoiceTurnSentencesInput
): AsyncGenerator<OmegaVoiceTurnStreamEvent, VoiceTurnSentencesResult> {
  const queue = new AsyncItemQueue<Item>();
  const controller = new AbortController();
  const onAbort = () => {
    controller.abort(input.signal?.reason);
    queue.push({ type: "aborted" });
  };
  input.signal?.addEventListener("abort", onAbort, { once: true });
  const { synthesize: synthesizeOptions = {}, now } = input;
  const onSynthesizeAbort = () => controller.abort(synthesizeOptions.signal?.reason);
  synthesizeOptions.signal?.addEventListener("abort", onSynthesizeAbort, { once: true });
  const shared: Omit<OmegaSpeechSynthesizeInput, "text" | "signal"> = {
    ...(synthesizeOptions.model !== undefined ? { model: synthesizeOptions.model } : {}),
    ...(synthesizeOptions.voice !== undefined ? { voice: synthesizeOptions.voice } : {}),
    ...(synthesizeOptions.format !== undefined ? { format: synthesizeOptions.format } : {}),
    ...(synthesizeOptions.speed !== undefined ? { speed: synthesizeOptions.speed } : {})
  };
  let ttsStart: number | undefined;
  let llmEnd: number | undefined;
  const synthesis = new OrderedSegmentSynthesis({
    speech: input.speech,
    synthesize: shared,
    signal: controller.signal,
    concurrency: input.concurrency,
    onEvent: (event) => queue.push({ type: "speech", event }),
    onError: (error) => queue.push({ type: "speech_failed", error }),
    onFirstStart: () => {
      ttsStart = now?.();
    },
    onDone: (segments) => queue.push({ type: "speech_done", segments })
  });
  const segmenter = createOmegaSpeechTextSegmenter(input.segmentation);
  const signalOption = input.signal !== undefined ? { signal: input.signal } : {};
  input.run(input.transcript, {
    ...signalOption,
    ...input.ids,
    onModelStreamEvent: (event) => {
      queue.push({ type: "model", event });
    }
  }).then(
    (responseText) => queue.push({ type: "run", ok: true, responseText }),
    (error: unknown) => queue.push({ type: "run", ok: false, error })
  );

  let streamed = "";
  let responseText: string | undefined;
  let synthesisStarted = false;
  let finished = false;
  /**
   * Hand segments to the synthesizer. Before the first one, `voice.synthesis.started` goes out and the
   * consumer has taken it before any request starts, as in `response` mode, so a caller timing the
   * stages from the events sees synthesis begin where it does.
   */
  function* speak(segments: readonly string[]): Generator<OmegaVoiceTurnStreamEvent, void> {
    if (segments.length === 0) return;
    if (!synthesisStarted) {
      synthesisStarted = true;
      yield { kind: "voice.synthesis.started", responseText: responseText ?? streamed };
    }
    for (const segment of segments) synthesis.add(segment);
  }
  try {
    for (;;) {
      const item = await queue.next();
      // Model events that came before an abort still go out, as they do in `response` mode; speech
      // after it does not.
      if (item.type !== "model") throwIfAborted(input.signal);
      switch (item.type) {
        case "aborted":
          throwIfAborted(input.signal);
          break;
        case "model": {
          yield* input.modelEvents(item.event);
          const text = input.textOf(item.event);
          if (text !== undefined && text.length > 0) {
            streamed += text;
            yield* speak(segmenter.push(text));
          }
          break;
        }
        case "run": {
          if (!item.ok) throw item.error;
          responseText = item.responseText;
          llmEnd = now?.();
          if (now !== undefined && input.llmStart !== undefined && llmEnd !== undefined) {
            input.samples.push({ stage: "llm", elapsedMs: llmEnd - input.llmStart });
          }
          yield { kind: "voice.response.completed", responseText };
          const rest = responseText.startsWith(streamed) ? responseText.slice(streamed.length) : "";
          const last = [...segmenter.push(rest), ...segmenter.finish()];
          yield* speak(last.length === 0 && synthesis.size === 0 ? [responseText] : last);
          synthesis.close();
          break;
        }
        case "speech":
          yield turnEvent(item.event);
          break;
        case "speech_failed":
          throw item.error;
        case "speech_done": {
          const ttsEnd = now?.();
          if (now !== undefined && ttsEnd !== undefined && ttsStart !== undefined) {
            input.samples.push({ stage: "tts", elapsedMs: Math.max(0, ttsEnd - Math.max(ttsStart, llmEnd ?? ttsStart)) });
          }
          const completed = item.segments;
          const first = completed[0]!;
          const tts: OmegaSpeechSynthesizeResult = {
            audio: joinOmegaSpeechAudio(completed.map((segment) => segment.audio), first.format),
            format: first.format,
            contentType: first.contentType
          };
          finished = true;
          return { responseText: responseText ?? streamed, tts };
        }
      }
    }
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    synthesizeOptions.signal?.removeEventListener("abort", onSynthesizeAbort);
    synthesis.stop();
    if (!finished && !controller.signal.aborted) {
      controller.abort(new Error("Voice turn closed before its speech finished."));
    }
  }
}

function turnEvent(event: OmegaSpeechSegmentEvent): OmegaVoiceTurnStreamEvent {
  switch (event.kind) {
    case "segment.started":
      return { kind: "voice.synthesis.segment.started", segmentIndex: event.segmentIndex, text: event.text };
    case "segment.audio_delta":
      return { kind: "voice.synthesis.audio_delta", audio: event.audio, format: event.format, contentType: event.contentType };
    case "segment.completed":
      return {
        kind: "voice.synthesis.segment.completed",
        segmentIndex: event.segmentIndex,
        text: event.text,
        audio: event.audio,
        format: event.format,
        contentType: event.contentType
      };
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Voice turn aborted.");
  }
}
