/**
 * What the pairing gate remembers about each unpaired sender: the code it showed them (the pairing store
 * keeps only a hash), when that code expires, and how many times it was shown. Internal to `gate.ts`.
 *
 * Bounded two ways, so a busy or spammed bot cannot grow it without limit: every write first drops the
 * entries whose code has expired (a stranger who wrote once and never again is forgotten when their code
 * expires, not kept forever), and past `max` live entries the oldest is dropped. A dropped sender who writes
 * again is simply issued a new code.
 *
 * @module gate-memory
 */

/** One remembered challenge. `challenges` is how many times the code was shown. */
export interface RememberedChallenge {
  readonly code: string;
  readonly expiresAt: number;
  challenges: number;
}

/** The most unpaired senders the gate remembers at once. */
export const MAX_REMEMBERED_CHALLENGES = 10_000;

export interface ChallengeMemory {
  get(key: string): RememberedChallenge | undefined;
  /** Remember `entry` for `key`, after dropping expired entries and, past the cap, the oldest. */
  remember(key: string, entry: RememberedChallenge): void;
  forget(key: string): void;
  readonly size: number;
}

export function createChallengeMemory(options: { readonly now: () => number; readonly max?: number }): ChallengeMemory {
  const max = Math.max(1, Math.floor(options.max ?? MAX_REMEMBERED_CHALLENGES));
  const entries = new Map<string, RememberedChallenge>();
  const dropExpired = (at: number): void => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= at) entries.delete(key);
    }
  };
  return {
    get: (key) => entries.get(key),
    remember(key, entry) {
      dropExpired(options.now());
      entries.delete(key); // a re-issued sender moves to the newest position
      entries.set(key, entry);
      while (entries.size > max) {
        const oldest = entries.keys().next().value as string;
        entries.delete(oldest);
      }
    },
    forget(key) {
      entries.delete(key);
    },
    get size() {
      return entries.size;
    }
  };
}
