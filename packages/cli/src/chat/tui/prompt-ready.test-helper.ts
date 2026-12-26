import { setTimeout as pause } from "node:timers/promises";
import { expect, vi } from "vitest";
import { FIRST_REPEAT_MS } from "./held-key.js";
import { createReadingClock } from "./reading-clock.js";
import { answeredWithKey } from "./terminal-input-guard.js";
import { KEY_ALONE_MS } from "./typing-pause.js";

/**
 * Waits until a prompt that is on screen now takes an Enter that grants, also when an Enter opened it. It counts time as the prompt does, so a machine too busy to read keys makes both wait longer.
 */
export async function promptTakesEnter(): Promise<void> {
  const clock = createReadingClock(FIRST_REPEAT_MS + 100);
  clock.restart();
  while (clock.counting()) await pause(20);
}

/**
 * For a prompt that is mounted next: this test owns the time the prompt counts.
 * `vi.advanceTimersByTime(2_000)` makes it ready for a key; end with `vi.useRealTimers()`.
 */
export function ownPromptTime(): void {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
}

/** The next question is not the next one of a row: every key counts as soon as it can be read. */
export function noAnswerBefore(): void {
  answeredWithKey("\u001b");
}

/** The plain yes is marked on the card. The wider ones begin with "Yes," */
export const YES_MARKED = /❯ Yes *$/mu;
/** The no is marked on the card. */
export const NO_MARKED = /❯ No *$/mu;

/** Moves the mark of a card that opened on "No" up to the plain "Yes", its first choice. */
export async function markYes(stdin: { readonly write: (keys: string) => void }, lastFrame: () => string | undefined): Promise<void> {
  for (let up = 0; up < 4 && !YES_MARKED.test(lastFrame() ?? ""); up += 1) {
    stdin.write("\u001b[A");
    await pause(50);
  }
  await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(YES_MARKED));
}

/** Waits until the key that was just pressed at a question counts: nothing has followed it. */
export async function keyAlone(): Promise<void> {
  await pause(KEY_ALONE_MS + 60);
}
