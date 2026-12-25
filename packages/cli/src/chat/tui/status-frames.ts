/**
 * Status frames that only carry numbers (tokens, context, helpers) come several times with every model call. While the
 * steps are closed they are put together and reach the screen once a second.
 */
import type { TuiStatus } from "./types.js";

export const STATUS_FRAME_MS = 1_000;

/** A frame that begins or ends work, or that waits for the person, is never held back. */
export function changesTheState(status: Partial<TuiStatus>): boolean {
  return (
    status.busy !== undefined ||
    status.settledTurn !== undefined ||
    status.sessionReady !== undefined ||
    status.model !== undefined ||
    status.mode !== undefined ||
    "societyWait" in status ||
    "managed" in status
  );
}

export interface StatusFrames {
  readonly add: (status: Partial<TuiStatus>) => void;
  /** Show what is held now; called before a frame that must not be overtaken. */
  readonly flush: () => void;
  readonly dispose: () => void;
}

export function createStatusFrames(show: (status: Partial<TuiStatus>) => void): StatusFrames {
  let held: Partial<TuiStatus> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let shownAt = 0;
  const flush = (): void => {
    clearTimeout(timer);
    timer = undefined;
    if (held === undefined) return;
    const status = held;
    held = undefined;
    shownAt = Date.now();
    show(status);
  };
  return {
    add: (status) => {
      held = { ...held, ...status };
      const wait = STATUS_FRAME_MS - (Date.now() - shownAt);
      if (wait <= 0) flush();
      else timer ??= setTimeout(flush, wait);
    },
    flush,
    dispose: () => {
      clearTimeout(timer);
      timer = undefined;
      held = undefined;
    },
  };
}
