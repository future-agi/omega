import { setTimeout as pause } from "node:timers/promises";
import { vi } from "vitest";
import { FIRST_REPEAT_MS } from "./held-key.js";
import { createReadingClock } from "./reading-clock.js";

/**
 * Waits until a prompt that is on screen now takes an Enter that grants (consent rule 10), also when an Enter opened
 * it. It counts time as the prompt does, so a machine too busy to read keys makes both wait longer.
 */
export async function promptTakesEnter(): Promise<void> {
  const clock = createReadingClock(FIRST_REPEAT_MS + 100);
  clock.restart();
  while (clock.counting()) await pause(20);
}

/**
 * For a prompt that is mounted next: this test owns the time the prompt counts (consent rules 9 and 10).
 * `vi.advanceTimersByTime(2_000)` makes it ready for a key; end with `vi.useRealTimers()`.
 */
export function ownPromptTime(): void {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
}
