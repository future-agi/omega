// Whether run share links are on, and how often the public read may be asked: one concern.

/**
 * The default of the feature: ON for a self-hosted server. A hosted deployment sets OMEGA_SERVE_RUN_SHARE=off in its
 * deployment config; Studio does not detect where it runs. Flip this one constant to change the default.
 */
export const RUN_SHARE_DEFAULT_ON = true;

/** Whether share links are on now: `OMEGA_SERVE_RUN_SHARE` of off, 0, false or no turns them off, on/1/true/yes on, anything else the default. */
export function runShareEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const value = env.OMEGA_SERVE_RUN_SHARE?.trim().toLowerCase();
  if (value === "off" || value === "0" || value === "false" || value === "no") return false;
  if (value === "on" || value === "1" || value === "true" || value === "yes") return true;
  return RUN_SHARE_DEFAULT_ON;
}

/** The public read's fixed windows: reads allowed per source address and per token in each minute. */
export const RUN_SHARE_RATE = { windowMs: 60_000, perSource: 120, perToken: 60, tracked: 10_000 } as const;

/** Fixed-window counters. Keys are hashes or addresses, never a token; the table is bounded so a flood of keys cannot grow it. */
export class FixedWindowLimit {
  private readonly counts = new Map<string, { window: number; count: number }>();
  constructor(private readonly limit: number, private readonly windowMs: number = RUN_SHARE_RATE.windowMs, private readonly now: () => number = Date.now) {}

  /** Counts one hit; false when the key is over its limit in this window. */
  hit(key: string): boolean {
    const window = Math.floor(this.now() / this.windowMs);
    const seen = this.counts.get(key);
    if (seen === undefined || seen.window !== window) {
      if (this.counts.size >= RUN_SHARE_RATE.tracked) {
        for (const [name, entry] of this.counts) if (entry.window !== window) this.counts.delete(name);
        if (this.counts.size >= RUN_SHARE_RATE.tracked) return false;
      }
      this.counts.set(key, { window, count: 1 });
      return true;
    }
    seen.count += 1;
    return seen.count <= this.limit;
  }
}
