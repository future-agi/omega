/**
 * transport-retry-hud — name a provider TRANSPORT backoff in the working row, then take it down.
 *
 * The shared retry wrapper (core `createRetryingModelProvider`) re-sends a model request that
 * provably never reached the model — a replay-safe 429, a refused connection. It used to do that
 * silently: the working row showed the same shimmer for the whole backoff. Naming it raised two
 * problems this module owns:
 *
 *   1. ONE WORDING PER LAYER. A whole-turn retry ("↻ retrying 1/2 — …") re-runs the pass, so tools
 *      may run again; a transport retry re-runs nothing. Borrowing the turn-retry label made the two
 *      indistinguishable, so this layer says "↻ reconnecting 1/3 — …".
 *   2. THE LABEL MUST COME DOWN. The wrapper fires `onRetry` before its backoff sleep; without a
 *      matching resume the retried answer streamed under "waiting 0.5s" for its whole length. On
 *      `onRetryResume` the label that was showing before the backoff goes back — but only if the
 *      reconnect line is STILL what is on screen. Anything that repainted meanwhile (a reasoning
 *      phrase, "interrupted", "ready") is newer truth and is left alone.
 *
 * Only the FOREGROUND turn's own requests may touch the HUD. Every consumer shares the one wrapped
 * provider — the verifier, background lanes, organs — and a lane's 429 must not overwrite the
 * foreground working row: `/tasks` says it (lane-waits.ts). The caller decides what "foreground"
 * means (`isForeground`).
 *
 * Pure state; the controller supplies the label reader and painter.
 */

import type { ModelRequest } from "@omega/core";
import { tellAgentOfResume, tellAgentOfWait } from "../lane-waits.js";
import { formatTransportRetryStatus, providerPause, turnRetryReason } from "./turn-retry.js";

/** What the working row falls back to when nothing was labelled before the backoff. */
const FALLBACK_WORKING_LABEL = "thinking";

export interface TransportRetryHudOptions {
  /** Told each error after which a request of the foreground turn is sent again. */
  onError?(error: unknown): void;
  /** True only for the foreground turn's own model requests, while that turn is live. */
  readonly isForeground: (request: ModelRequest) => boolean;
  /** The working-row label currently on screen (the last one the controller painted). */
  readonly currentLabel: () => string | undefined;
  /** Paint a working-row label. */
  readonly show: (label: string) => void;
  /** The wrapper's retry budget, for the "1/3" counter. */
  readonly maxRetries: () => number;
}

export interface TransportRetryHud {
  /** Wire to the retry wrapper's `onRetry` (fires before the backoff sleep). */
  readonly onRetry: (info: { readonly attempt: number; readonly delayMs: number; readonly error: unknown; readonly request: ModelRequest }) => void;
  /** Wire to the retry wrapper's `onRetryResume` (fires once the backoff has elapsed). */
  readonly onRetryResume: (info: { readonly attempt: number; readonly request: ModelRequest }) => void;
}

/** For the waits of a retry inside the provider (inner-waits.ts): only a limit or an overload has a line, the others are short. */
export const pausesOf = (hud: TransportRetryHud): TransportRetryHud => ({
  ...hud,
  onRetry: (info) => {
    if (providerPause(info.error) !== undefined) hud.onRetry(info);
  },
});

export function createTransportRetryHud(options: TransportRetryHudOptions): TransportRetryHud {
  // Keyed by the caller's request object: the wrapper hands the same one to both callbacks, and a
  // WeakMap lets an abandoned request (aborted mid-backoff, no resume) drop out with it.
  const painted = new WeakMap<ModelRequest, { readonly label: string; readonly restore: string | undefined }>();
  return {
    onRetry({ attempt, delayMs, error, request }) {
      tellAgentOfWait(error, delayMs);
      if (!options.isForeground(request)) return;
      options.onError?.(error);
      const label = formatTransportRetryStatus({
        retry: attempt,
        maxRetries: options.maxRetries(),
        delayMs,
        reason: turnRetryReason(error),
        error,
      });
      // A second backoff on the same request (resume skipped because something else repainted, or
      // two backoffs in a row) restores to what was there before the FIRST one, never to itself.
      const earlier = painted.get(request);
      const restore = earlier?.restore ?? options.currentLabel();
      painted.set(request, { label, restore });
      options.show(label);
    },
    onRetryResume({ request }) {
      tellAgentOfResume();
      const entry = painted.get(request);
      if (entry === undefined) return;
      painted.delete(request);
      if (!options.isForeground(request)) return;
      if (options.currentLabel() !== entry.label) return;
      options.show(entry.restore ?? FALLBACK_WORKING_LABEL);
    },
  };
}
