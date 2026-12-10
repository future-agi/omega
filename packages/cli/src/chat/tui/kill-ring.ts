/**
 * W4-06 — Emacs-style kill ring: the pure buffer behind the composer's `⌃K`/`⌃U`/`⌃W` cuts and the
 * `⌃Y` yank that pastes the newest cut back.
 *
 * A cut pushes the removed text onto a bounded ring (newest first, oldest evicted past {@link
 * DEFAULT_KILL_RING_MAX}); {@link yankLatest} reads the newest cut. The ring is held OUTSIDE the
 * per-line composer reducer state (the component keeps it in a ref), so a cut on one *submitted* line
 * can be yanked into the next — "the yank survives submit". Empty cuts are ignored so a `⌃K` at
 * end-of-line never buries a real entry.
 *
 * A paste-collapse token (W1-13) is cut and yanked as its exact token substring — never split — so a
 * yanked `[pasted N lines — sent in full]` re-matches the W1-13 span/render helpers and stays atomic
 * with zero special-casing here.
 */

/** An immutable kill ring: cut entries newest-first, bounded to `max`. */
export interface KillRing {
  /** Cut texts, newest first. Length ≤ {@link KillRing.max}. */
  readonly entries: readonly string[];
  /** Capacity — the oldest entry is evicted when a cut would overflow it. */
  readonly max: number;
}

/** Default ring capacity (matches Emacs' `kill-ring-max`). */
export const DEFAULT_KILL_RING_MAX = 60;

/** An empty ring with the given capacity (floored to ≥1). */
export function createKillRing(max: number = DEFAULT_KILL_RING_MAX): KillRing {
  return { entries: [], max: Math.max(1, Math.floor(max)) };
}

/**
 * Record a cut. Empty text is a no-op (an at-EOL `⌃K` must not push a blank entry that shadows the
 * real one on the next `⌃Y`). The text lands at the front (newest); the oldest is evicted at capacity.
 */
export function kill(ring: KillRing, text: string): KillRing {
  if (text.length === 0) {
    return ring;
  }
  const entries = [text, ...ring.entries].slice(0, ring.max);
  return { entries, max: ring.max };
}

/** The newest cut, or `undefined` when nothing has been cut yet (a `⌃Y` on an empty ring is inert). */
export function yankLatest(ring: KillRing): string | undefined {
  return ring.entries[0];
}
