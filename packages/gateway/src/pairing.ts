/**
 * Pairing store — the default-DENY "sign-up" mechanism for inbound messaging users. An unknown DM never
 * drives the agent; instead the gateway ISSUES a short one-time code, the OWNER approves it (linking that
 * platform user to an Omega account via the {@link GatewayIdentityStore}), and only then do the user's
 * messages run. Ported in spirit from Hermes `gateway/pairing.py`.
 *
 * Security: the raw code is shown to the user ONCE and never persisted — only a salted SHA-256 HASH is
 * stored, so a leaked store cannot be replayed. Codes expire (TTL) and are single-use (claim removes them).
 * Pure + injectable: persistence (durable JSON in the server, in-memory in tests), clock, salt, and the
 * code generator are all injected.
 */
import { createHash, randomBytes } from "node:crypto";
import type { MessageSource } from "./types.js";

/** A stored pairing challenge — the code itself is never kept, only its salted hash. */
export interface PairingRecord {
  /** Salted SHA-256 of the code. The code itself is never stored. */
  readonly codeHash: string;
  /** The sender's platform. */
  readonly platform: string;
  /** The sender's platform user id. */
  readonly platformUserId: string;
  /** The chat the code was issued in. */
  readonly chatId: string;
  /** The sender's display name. */
  readonly userName?: string;
  /** Issue time, in epoch milliseconds. */
  readonly issuedAt: number;
  /** Expiry time, in epoch milliseconds. */
  readonly expiresAt: number;
}

/** Durable persistence for pairing records (fs-backed in the server, in-memory in tests). */
export interface PairingPersistence {
  /** Returns every stored record. */
  load(): readonly PairingRecord[];
  /** Replaces the stored records. */
  save(records: readonly PairingRecord[]): void;
}

/** Unambiguous alphabet for a human-typed/relayed code (no 0/O/1/I/L). */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** Generate a random N-char code from {@link CODE_ALPHABET} using CSPRNG bytes. */
export function generatePairingCode(length = 6): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  }
  return out;
}

/** Options for `createPairingStore`. Every field is optional. */
export interface PairingStoreOptions {
  /** Configured backing (default: in-memory). */
  readonly persistence?: PairingPersistence;
  /** Clock (default Date.now). */
  readonly now?: () => number;
  /** Code lifetime (default 15 minutes). */
  readonly ttlMs?: number;
  /** Per-store salt mixed into the code hash (default: a random per-process salt). */
  readonly salt?: string;
  /** Code generator (default {@link generatePairingCode}); injectable for deterministic tests. */
  readonly generate?: () => string;
}

/**
 * The result of claiming a code: the pairing record, or why the claim failed (`unknown` or `expired`).
 */
export type PairingClaim =
  | { readonly ok: true; readonly record: PairingRecord }
  | { readonly ok: false; readonly reason: "unknown" | "expired" };

/** Issues and claims one-time pairing codes. */
export interface PairingStore {
  /** Issue a fresh code for a source (replacing any prior pending code for that same user). Returns the RAW code. */
  issue(source: MessageSource): { readonly code: string; readonly expiresAt: number };
  /** Validate + consume a code, returning the paired source so the caller can link it. Single-use. */
  claim(code: string): PairingClaim;
  /** Non-expired pending records (never exposes a raw code). */
  pending(): readonly PairingRecord[];
}

function memoryPersistence(): PairingPersistence {
  let rows: readonly PairingRecord[] = [];
  return { load: () => rows, save: (r) => { rows = r; } };
}

/**
 * Creates a pairing store. Codes are 6 characters from an alphabet without look-alike characters,
 * expire after the TTL (at least one second), and can be claimed once; claiming is case-insensitive.
 *
 * @param options - Persistence, clock, TTL, salt and code generator.
 * @returns The store.
 *
 * @remarks Security: the default salt is random per process, so codes issued before a restart cannot be
 * claimed after it, and a CLI in another process cannot claim them. Share a persisted salt, as
 * `createFsPairingStore` does. The default persistence is in memory.
 */
export function createPairingStore(options: PairingStoreOptions = {}): PairingStore {
  const persistence = options.persistence ?? memoryPersistence();
  const now = options.now ?? (() => Date.now());
  const ttlMs = Math.max(1000, options.ttlMs ?? 15 * 60 * 1000);
  const salt = options.salt ?? randomBytes(16).toString("hex");
  const generate = options.generate ?? (() => generatePairingCode());
  const hash = (code: string): string => createHash("sha256").update(`${salt}:${code}`, "utf8").digest("hex");

  const live = (records: readonly PairingRecord[], at: number): PairingRecord[] =>
    records.filter((r) => r.expiresAt > at);

  return {
    issue(source): { code: string; expiresAt: number } {
      const at = now();
      const code = generate();
      const expiresAt = at + ttlMs;
      const record: PairingRecord = {
        codeHash: hash(code),
        platform: source.platform,
        platformUserId: source.userId,
        chatId: source.chatId,
        ...(source.userName !== undefined ? { userName: source.userName } : {}),
        issuedAt: at,
        expiresAt
      };
      // Drop this user's prior pending code(s) + any expired records, then add the new one.
      const kept = live(persistence.load(), at).filter(
        (r) => !(r.platform === source.platform && r.platformUserId === source.userId)
      );
      persistence.save([...kept, record]);
      return { code, expiresAt };
    },
    claim(code): PairingClaim {
      const at = now();
      const codeHash = hash(code.trim().toUpperCase());
      const all = persistence.load();
      const match = all.find((r) => r.codeHash === codeHash);
      if (match === undefined) {
        // Prune expired even on a miss so the store stays bounded.
        persistence.save(live(all, at));
        return { ok: false, reason: "unknown" };
      }
      persistence.save(all.filter((r) => r !== match)); // single-use: remove regardless
      if (match.expiresAt <= at) {
        return { ok: false, reason: "expired" };
      }
      return { ok: true, record: match };
    },
    pending(): readonly PairingRecord[] {
      return live(persistence.load(), now());
    }
  };
}
