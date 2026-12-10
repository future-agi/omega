import { chunkMessage, type SendResult } from "@omega/gateway";
import { wholeWords } from "./channel-send.js";
import type { StudioClient } from "@omega/studio-protocol/client";

/** One preview the engine asks a channel to show: the reply so far, capped to one platform message. */
export interface ReplyPreviewUpdate {
  /** The reply so far (at most one message long). Empty only when a retraction emptied a preview that is already shown. */
  readonly text: string;
  /** True while `text` only adds to what the last accepted preview showed; false after a retraction or any other rewrite. */
  readonly extends: boolean;
  /** The id of the live message already shown, or undefined before the first preview is accepted. */
  readonly id: string | undefined;
  /** The mode the channel reported with the last accepted preview. */
  readonly mode: string | undefined;
}
/** What a channel answers for one preview: a platform result, with the id and mode of the live message it now holds. */
export type ReplyPreviewResult = (SendResult & { readonly mode?: string }) | undefined | void;

export interface ReplyPreviewOptions {
  readonly client: Pick<StudioClient, "streamRunModes">;
  readonly runId: string;
  /** Ends the preview with the channel (close, drain). */
  readonly signal?: AbortSignal;
  /** The least time between two previews, in milliseconds. */
  readonly interval: number;
  /** When the first preview may show, in milliseconds (defaults to `interval`); later ones keep `interval` apart. */
  readonly firstInterval?: number;
  /**
   * Called once when previews stop for good before the run ends: the platform refused one (a throttle only pauses them) or the
   * run's stream was lost. The live message keeps the last accepted text, and the channel shows its working indicator until the
   * final reply.
   */
  readonly onRefused?: () => void;
  /**
   * Called with true when the platform rate-limits a preview and the engine waits the stated time (the waits of one reply total at
   * most 30 seconds), and with false when the next preview is accepted. A channel keeps its working cue alive while it waits.
   */
  readonly onWait?: (waiting: boolean) => void;
  /** Jitter source in [0, 1) for a stated wait. Default `Math.random`; tests pass a constant. */
  readonly random?: () => number;
  /** Called with the whole reply so far when it grows after previews ended (refused or lost), so a channel can show a progress line. */
  readonly onProgress?: (text: string) => void;
  /** The platform's message length; the preview is its first chunk. */
  readonly maxLength: number;
  /** Shows one preview. A refusal before anything is shown turns previews off for the run; a later refusal drops that preview. */
  readonly onPreview: (update: ReplyPreviewUpdate) => Promise<ReplyPreviewResult>;
  /** Called when the live message id or mode changes, so a channel can record where the reply so far lives. */
  /** A live message recorded before a restart: previews then continue it instead of opening another. */
  readonly resume?: { readonly id: string; readonly mode?: string | undefined; readonly text?: string | undefined };
  readonly onShown?: (shown: { readonly id: string; readonly mode: string | undefined }) => void;
}
export interface ReplyPreview {
  /** The id of the live message, once a preview was accepted. */
  shownId(): string | undefined;
  /** The mode the channel last reported with an accepted preview. */
  mode(): string | undefined;
  /** The text the last accepted preview showed. */
  shown(): string;
  /** Whether the platform refused a preview, which stopped the previews for this run. */
  refused(): boolean;
  /** Stops previews, closes the stream and waits for a preview in flight. It never throws. */
  finish(): Promise<void>;
}

// A stream that dropped this many times in a row is not worth holding: the final reply still arrives.
const MAX_RECONNECTS = 2;
// A rate-limited preview waits the time the platform states (plus at most 10% jitter); the waits of one reply add up to at most this
// long. A throttle that would pass it ends the previews (the draft and the cue stay, and the final goes at the end of the run).
export const PREVIEW_THROTTLE_BUDGET_MS = 30_000;
const THROTTLE_JITTER = 0.1;
// The jitter never moves the resume more than this past the stated wait: the newest text shows right after Retry-After passes.
const THROTTLE_JITTER_CAP_MS = 150;

// Frames come from a JSON parse, but every field is read as own data so an inherited value never becomes reply text.
function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

// The LangGraph message types a reply is made of: an AI message and its streamed chunk. Tool results, tool errors, human and
// system messages and any other type are not reply text, so they leave the reply so far as it is.
const REPLY_MESSAGE_TYPES: ReadonlySet<string> = new Set(["ai", "AIMessageChunk"]);

/** Whether a piece's `message` (absent for an Omega Agents piece) is an AI message or AI message chunk. */
function replyMessage(data: unknown): boolean {
  if (data === null || typeof data !== "object" || Object.getOwnPropertyDescriptor(data, "message") === undefined) return true;
  const type = own(own(data, "message"), "type");
  return typeof type === "string" && REPLY_MESSAGE_TYPES.has(type);
}

/**
 * Folds a run's `messages` frames into the reply so far. A piece belongs to its `callId`, else to `nodeId:turn`; it adds its
 * text to that key. A retraction empties its key. The reply is the non-empty keys in first-seen order, joined by a blank line,
 * so several model calls grow the text and only a retraction shrinks it. Nested graphs and null text add nothing, and so does a
 * piece whose `message` is not an AI message or AI message chunk (a tool result, a tool error, a human or system message).
 */
export function createReplyFold() {
  const parts = new Map<string, string>();
  let retracted = false;
  return {
    /** Takes one decoded `messages` frame; returns whether the reply so far changed. */
    push(frame: unknown): boolean {
      const ns = own(frame, "ns");
      if (!Array.isArray(ns) || ns.length !== 0) return false; // only the root graph counts
      const data = own(frame, "data");
      if (!replyMessage(data)) return false; // only an AI message or chunk is reply text
      const callId = own(data, "callId"), nodeId = own(data, "nodeId"), turn = own(data, "turn"), text = own(data, "text");
      const key = typeof callId === "string" && callId !== "" ? callId : `${typeof nodeId === "string" ? nodeId : ""}:${typeof turn === "number" ? turn : ""}`;
      if (own(data, "retracted") === true) {
        if ((parts.get(key) ?? "") === "") return false;
        parts.set(key, ""); retracted = true; return true;
      }
      if (typeof text !== "string" || text === "") return false;
      parts.set(key, (parts.get(key) ?? "") + text);
      return true;
    },
    text(): string { return [...parts.values()].filter(part => part !== "").join("\n\n"); },
    /** Whether a retraction happened since the last `settle()`. */
    retracted(): boolean { return retracted; },
    settle(): void { retracted = false; }
  };
}

/** Opens a run's `messages` stream next to a join and shows the reply so far through `onPreview`, at most once per interval. */
export function openReplyPreview(options: ReplyPreviewOptions): ReplyPreview {
  const fold = createReplyFold();
  const tickMs = Math.max(1, Math.min(options.firstInterval ?? options.interval, options.interval));
  let shownText = options.resume?.text ?? "", shownId: string | undefined = options.resume?.id, shownMode: string | undefined = options.resume?.mode;
  let done = false, disabled = false, refused = false, inFlight: Promise<void> | undefined, pausedUntil = 0, dirty = false, lastAt: number | undefined;
  let waited = 0, waiting = false;
  const setWaiting = (value: boolean) => { if (waiting === value) return; waiting = value; try { options.onWait?.(value); } catch { /* the cue is best effort */ } };
  // One refusal ends previews: the live message keeps its last accepted text, so the user never watches a frozen fragment
  // while edits keep failing, and the final reply arrives by one path (see sendFinalOverPreview).
  let ended = false;
  const ending = () => { if (!ended && !done) { ended = true; try { options.onRefused?.(); } catch { /* the indicator is best effort */ } } };
  const refuse = () => { refused = true; ending(); disabled = true; };
  const lost = () => { ending(); disabled = true; };
  const controller = new AbortController();
  let resume: ReturnType<typeof setTimeout> | undefined;
  const stop = () => { done = true; clearInterval(timer); if (resume !== undefined) clearTimeout(resume); resume = undefined; controller.abort(); };
  const onAbort = () => stop();
  const outer = options.signal;
  if (outer?.aborted) { done = true; controller.abort(); } else outer?.addEventListener("abort", onAbort, { once: true });

  /** `resumed`: the wait a throttle stated has passed, so the newest text goes now, not at the next interval slot. */
  const tick = (resumed = false) => {
    if (done || disabled || inFlight !== undefined || !dirty || Date.now() < pausedUntil) return;
    // Half a timer tick of slack: a real interval may fire a millisecond early, which must not skip a whole tick.
    if (!resumed && lastAt !== undefined && Date.now() - lastAt + tickMs / 2 < options.interval) return;
    // Only whole words show: a piece that ends inside a word waits for the rest of it.
    const next = wholeWords(chunkMessage(fold.text(), options.maxLength)[0] ?? "");
    if (next === shownText || (next === "" && shownId === undefined)) { dirty = false; return; }
    const update: ReplyPreviewUpdate = { text: next, extends: !fold.retracted() && next.startsWith(shownText), id: shownId, mode: shownMode };
    dirty = false; lastAt = Date.now();
    inFlight = (async () => {
      let result: ReplyPreviewResult;
      try { result = await options.onPreview(update); } catch { result = { success: false }; }
      if (result !== undefined && result.success === true) {
        setWaiting(false);
        fold.settle(); shownText = next;
        const changed = (result.messageId !== undefined && result.messageId !== shownId) || (result.mode !== undefined && result.mode !== shownMode);
        if (result.messageId !== undefined) shownId = result.messageId;
        if (result.mode !== undefined) shownMode = result.mode;
        if (changed && shownId !== undefined) { try { options.onShown?.({ id: shownId, mode: shownMode }); } catch { /* recording is best effort */ } }
        return;
      }
      if (result === undefined) { return; }
      // A throttle pauses previews for the platform's own wait (plus at most 10% jitter, never more than 150 ms) and keeps the text
      // pending; a timer then sends the newest text at the wait's end, not at the next interval tick. The waits of one reply total at most 30 seconds; a throttle that would pass that bound stops
      // the previews without a refusal: the draft keeps its text, the cue goes on, and the final edits it at the end of the run.
      // Any other refusal ends previews as a refusal.
      const asked = result.retryAfterMs;
      if (result.retryable === true && asked !== undefined && Number.isFinite(asked) && asked > 0) {
        const wait = asked + Math.min(THROTTLE_JITTER_CAP_MS, Math.floor(asked * THROTTLE_JITTER * (options.random ?? Math.random)()));
        if (waited + wait <= PREVIEW_THROTTLE_BUDGET_MS) { waited += wait; setWaiting(true); pausedUntil = Date.now() + wait; dirty = true; if (resume !== undefined) clearTimeout(resume);
        // a timer that fires a millisecond early must still resume, so it lifts the pause itself
        resume = setTimeout(() => { resume = undefined; pausedUntil = 0; tick(true); }, wait); resume.unref(); return; }
        setWaiting(false); lost(); return;
      }
      setWaiting(false); refuse();
    })().finally(() => { inFlight = undefined; });
  };
  // The timer runs at the first interval; `lastAt` keeps later previews `interval` apart.
  const timer = setInterval(() => tick(), tickMs);
  timer.unref();

  let stream: { readonly done: Promise<void>; close(): void } | undefined;
  if (!done) {
    try {
      stream = options.client.streamRunModes(options.runId, ["messages"], {
        signal: controller.signal,
        onFrame: frame => {
          if (frame.event !== "messages") return;
          let decoded: unknown;
          try { decoded = JSON.parse(frame.data); } catch { return; }
          if (fold.push(decoded)) { dirty = true; if (disabled) { try { options.onProgress?.(fold.text()); } catch { /* best effort */ } } }
        },
        onReconnect: attempt => { if (attempt > MAX_RECONNECTS) { lost(); stop(); } }
      }, false);
      // A refused or failed stream only means no preview; the join stays authoritative.
      stream.done.catch(() => { lost(); });
    } catch { disabled = true; }
  }
  return {
    shownId: () => shownId,
    mode: () => shownMode,
    shown: () => shownText,
    refused: () => refused,
    async finish() {
      stop();
      outer?.removeEventListener("abort", onAbort);
      try { stream?.close(); } catch { /* already closed */ }
      try { await inFlight; } catch { /* a preview never fails the run */ }
      try { await stream?.done; } catch { /* a rejected stream means no preview */ }
    }
  };
}
