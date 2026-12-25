/**
 * Terminal mode codes go to the terminal directly (`writeTtyControlSequence`), so they can overtake a frame that the
 * terminal has taken only in part. The rest of that frame then stands behind them, and a code inside another code
 * shows as text. So a code that is not urgent waits until the terminal has the whole frame.
 */

/** A terminal that takes longer than this for its frames gets the code anyway. */
const LONGEST_WAIT_MS = 1_000;
const LOOK_AGAIN_MS = 5;

interface Waiting {
  readonly write: () => void;
  readonly since: number;
}
const waiting: Waiting[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;

function writeWaiting(output: { readonly writableLength?: number }): void {
  clearTimeout(timer);
  timer = undefined;
  while (waiting[0] !== undefined) {
    if (
      (output.writableLength ?? 0) > 0 &&
      performance.now() - waiting[0].since < LONGEST_WAIT_MS
    ) {
      timer = setTimeout(() => writeWaiting(output), LOOK_AGAIN_MS);
      return;
    }
    waiting.shift()?.write();
  }
}

/** Call `write` when `output` has no unfinished frame, at once if possible, in the order asked. Returns how to call it off. */
export function betweenFrames(
  output: { readonly writableLength?: number },
  write: () => void,
): () => void {
  const entry: Waiting = { write, since: performance.now() };
  waiting.push(entry);
  writeWaiting(output);
  return () => {
    const place = waiting.indexOf(entry);
    if (place !== -1) waiting.splice(place, 1);
  };
}
