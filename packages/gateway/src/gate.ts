/**
 * The pairing gate — composes the {@link GatewayIdentityStore} and {@link PairingStore} into the runner's
 * {@link Gate}: a LINKED platform user is allowed (and their turn meters to the resolved account); an
 * UNKNOWN user is CHALLENGED with a one-time pairing code (delivered back without running the agent), the
 * same code on repeat messages, and silence after `maxChallenges` until it expires.
 * This is the default-DENY "sign-up" posture — no stranger drives the agent until the owner approves.
 */
import { createChallengeMemory } from "./gate-memory.js";
import type { GatewayIdentityStore } from "./identity-store.js";
import type { PairingStore } from "./pairing.js";
import type { Gate } from "./types.js";

/** Options for `createPairingGate`. */
export interface PairingGateOptions {
  /** Where linked platform users are looked up. */
  readonly identity: GatewayIdentityStore;
  /** Where pairing codes are issued. */
  readonly pairing: PairingStore;
  /** Renders the challenge message shown to an unpaired user (default: a plain "share this code" prompt). */
  readonly challengeMessage?: (code: string) => string;
  /**
   * Platforms that bypass pairing entirely (always allowed, no account) — the trusted internal ingresses.
   * Default: none, so every platform, `echo` included, requires pairing. List `"echo"` here only to let a test
   * webhook skip pairing.
   */
  readonly allowPlatforms?: readonly string[];
  /**
   * How many times one unpaired sender is shown the same pairing code before the gate goes silent (a
   * reply-less deny) until that code expires or is claimed. Repeated messages inside the limit get the SAME
   * code back and do not rewrite the pairing store. Minimum 1.
   *
   * @default 3
   */
  readonly maxChallenges?: number;
  /** Clock used to check a remembered code's expiry (default `Date.now`). Match the pairing store's clock. */
  readonly now?: () => number;
}

/** Default for {@link PairingGateOptions.maxChallenges}. */
export const DEFAULT_MAX_PAIRING_CHALLENGES = 3;

/** Default challenge copy — an owner runs `omega gateway approve <code>` to link the sender to an account. */
export function defaultChallengeMessage(code: string): string {
  return [
    "👋 You're not linked to an Omega account yet.",
    `Your one-time pairing code is:  ${code}`,
    "Ask the owner to approve it (it expires soon). Once linked, just message me normally."
  ].join("\n");
}

/**
 * Creates the pairing gate: a linked sender is allowed (and meters to their account); an unknown sender
 * gets a fresh one-time pairing code and the agent does not run. An owner approves the code with
 * `omega gateway approve <code>`, which links the sender.
 *
 * @param options - The identity and pairing stores, the challenge text, and the platforms that skip
 * pairing.
 * @returns The gate, for `GatewayRunnerOptions.gate`.
 *
 * @remarks Security: platforms in `allowPlatforms` (default none, so `echo` pairs like every platform) skip
 * pairing entirely and run with no account, so anyone who can sign a request for one drives the agent. List
 * `"echo"` only in tests. An unknown sender gets one code; their next
 * messages get the same code back (no store write) up to `maxChallenges` times, then nothing until the
 * code expires or is claimed. Remembered codes live in this gate's memory (expired ones are dropped, and at
 * most 10,000 senders are kept), so a restart, or a sender dropped from that memory, gets a new code.
 *
 * @example
 * ```ts
 * import { createFsIdentityStore, createFsPairingStore, createPairingGate } from "@omega/gateway";
 *
 * const gate = createPairingGate({ identity: createFsIdentityStore(), pairing: createFsPairingStore() });
 * ```
 * Recipe 65 (`examples/cookbook/65-pairing-gated-bot`) walks through a pairing.
 */
export function createPairingGate(options: PairingGateOptions): Gate {
  const render = options.challengeMessage ?? defaultChallengeMessage;
  const allow = new Set(options.allowPlatforms ?? []);
  const maxChallenges = Math.max(1, Math.floor(options.maxChallenges ?? DEFAULT_MAX_PAIRING_CHALLENGES));
  const now = options.now ?? (() => Date.now());
  // The raw code is never stored, so the gate remembers the one it showed each sender. That memory drops
  // expired codes on every write, keeps at most MAX_REMEMBERED_CHALLENGES senders, and forgets a sender once
  // they are linked (gate-memory.ts).
  const shown = createChallengeMemory({ now });
  const stillPending = (source: { platform: string; userId: string }, expiresAt: number): boolean =>
    options.pairing.pending().some((r) => r.platform === source.platform && r.platformUserId === source.userId && r.expiresAt === expiresAt);
  return (source) => {
    if (allow.has(source.platform)) {
      return { kind: "allow" };
    }
    const key = `${source.platform}\u0000${source.userId}`;
    const accountId = options.identity.resolve(source.platform, source.userId);
    if (accountId !== undefined) {
      shown.forget(key);
      return { kind: "allow", accountId };
    }
    const prior = shown.get(key);
    if (prior !== undefined && prior.expiresAt > now() && stillPending(source, prior.expiresAt)) {
      if (prior.challenges >= maxChallenges) {
        return { kind: "deny" };
      }
      prior.challenges += 1;
      return { kind: "challenge", reply: render(prior.code) };
    }
    const issued = options.pairing.issue(source);
    shown.remember(key, { code: issued.code, expiresAt: issued.expiresAt, challenges: 1 });
    return { kind: "challenge", reply: render(issued.code) };
  };
}
