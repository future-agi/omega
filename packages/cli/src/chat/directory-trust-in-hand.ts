import type { DirectoryTrustDecision } from "./directory-trust.js";

/**
 * F29 — trust decisions THIS process already has in hand, whatever the store on disk says.
 *
 * One concern: remember, for the life of the process, the answer the operator gave it — on argv
 * (`--trust-directory`) or on the trust card (`/trust reset` holds the posture the session ran with) — so
 * that answer is never asked for again and never read back as "no decision" because the receipt did not
 * reach disk. The store is machine-global and shared by every running `omega`; a write can fail (disk,
 * permissions, a wedged lock) or be lost (an older build without the lock renamed in the copy it read
 * before ours). Before this, either one made the launching session mount the ceremony it had just been
 * told the answer to — and made a lost `reduced` read as UNDECIDED, which allows the remembered
 * relaxations.
 *
 * Two functions write here, both only from operator input (directory-trust.ts):
 * `adoptDirectoryTrustDecision` (argv, or a card choice saved with remember) and
 * `holdDirectoryTrustForSession` (a card choice with remember off, Esc's "decide later" at launch, and the
 * posture `/trust reset` keeps, which can be the verified saved decision it forgets). Nothing else on disk
 * populates it, and `/trust reset` over a log that fails verification is refused, so it cannot be used to
 * launder a store that failed verification. How `resolveDirectoryTrust` weighs it against the store is
 * documented there.
 *
 * Keyed by the STORE path as well as the directory: two Omega homes (OMEGA_HOME / OMEGA_PROFILE) are
 * two machines' worth of decisions, and an answer given against one must not leak into the other.
 */

export interface InHandTrustDecision {
  readonly decision: DirectoryTrustDecision;
  /** When the operator gave it (ISO-8601). */
  readonly at: string;
  /** True once the receipt was written. A recorded answer defers to the store's integrity rules. */
  readonly recorded: boolean;
}

const inHand = new Map<string, InHandTrustDecision>();

function slot(storePath: string, directoryKey: string): string {
  return `${storePath}\u0000${directoryKey}`;
}

/** Hold `decision` for `directoryKey` (the canonical key) against the store at `storePath`. */
export function holdTrustDecisionInHand(storePath: string, directoryKey: string, decision: InHandTrustDecision): void {
  inHand.set(slot(storePath, directoryKey), decision);
}

/** The decision held for any spelling of the directory (see `directoryTrustLookupKeys`). */
export function trustDecisionInHand(storePath: string, directoryKeys: readonly string[]): InHandTrustDecision | undefined {
  for (const key of directoryKeys) {
    const held = inHand.get(slot(storePath, key));
    if (held !== undefined) return held;
  }
  return undefined;
}
