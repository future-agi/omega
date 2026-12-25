/** How long a no waits before it goes out (ms). */
export const NO_WAITS_MS = 4_000;

/**
 * The no of an Enter on a "no" that the card itself had marked. Many people press Enter to say yes, so this no goes
 * out a moment later, and until then nothing has happened that cannot be changed.
 */
export class SaidNo {
  private timer: ReturnType<typeof setTimeout> | undefined;

  start(goesOut: () => void): void {
    this.stop();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      goesOut();
    }, NO_WAITS_MS);
  }

  waits(): boolean {
    return this.timer !== undefined;
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
