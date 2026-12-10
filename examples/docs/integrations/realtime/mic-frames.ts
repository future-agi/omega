/**
 * Stand-in microphone audio for the voice pages: 20 ms frames of 16 kHz 16-bit mono PCM, either a
 * 440 Hz tone (someone speaking) or silence, in the order a plan gives.
 */
const RATE = 16_000;
const FRAME_SAMPLES = (RATE / 1000) * 20;

function frame(kind: "speech" | "silence", offset: number): Uint8Array {
  const out = new Uint8Array(FRAME_SAMPLES * 2);
  if (kind === "silence") return out;
  const view = new DataView(out.buffer);
  for (let index = 0; index < FRAME_SAMPLES; index += 1) {
    view.setInt16(index * 2, Math.round(0.3 * 32767 * Math.sin((2 * Math.PI * 440 * (offset + index)) / RATE)), true);
  }
  return out;
}

/** The frames of a plan such as `[["silence", 400], ["speech", 600]]`, in milliseconds. */
export function micFrames(plan: ReadonlyArray<readonly ["speech" | "silence", number]>): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (const [kind, ms] of plan) {
    for (let index = 0; index < ms / 20; index += 1) frames.push(frame(kind, index * FRAME_SAMPLES));
  }
  return frames;
}

/** The same frames as a stream, as a microphone delivers them. */
export async function* micStream(plan: ReadonlyArray<readonly ["speech" | "silence", number]>): AsyncIterable<Uint8Array> {
  for (const audio of micFrames(plan)) yield audio;
}

/** A caller who asks one question, pauses, adds to it, and leaves the line open. */
export const QUESTION_WITH_PAUSE = [["silence", 400], ["speech", 600], ["silence", 800], ["speech", 400], ["silence", 1500]] as const;
