import { createHmac } from "node:crypto";

/** The fixed refusal for a seed that is not base32; it does not echo the seed. */
export const OMEGA_BROWSER_TOTP_SEED_ERROR = "The TOTP seed is not valid base32.";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(seed: string): Buffer {
  const cleaned = seed.replace(/[\s-]/gu, "").replace(/=+$/u, "").toUpperCase();
  if (cleaned.length < 2) throw new Error(OMEGA_BROWSER_TOTP_SEED_ERROR);
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of cleaned) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error(OMEGA_BROWSER_TOTP_SEED_ERROR);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  if (bytes.length === 0) throw new Error(OMEGA_BROWSER_TOTP_SEED_ERROR);
  return Buffer.from(bytes);
}

/** What `totpCode` reads besides the seed. */
export interface TotpOptions {
  /** The time to compute the code for, in milliseconds since the epoch. */
  readonly atMs: number;
  /** Digits in the code, 6 to 8. @default 6 */
  readonly digits?: number;
  /** The step in seconds. @default 30 */
  readonly periodSeconds?: number;
}

/** The RFC 6238 code (HMAC-SHA-1, RFC 4226 truncation) for a base32 seed, as a zero-padded string. */
export function totpCode(seedBase32: string, options: TotpOptions): string {
  const digits = options.digits ?? 6;
  const period = options.periodSeconds ?? 30;
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) throw new Error("TOTP digits must be 6, 7 or 8.");
  if (!Number.isInteger(period) || period < 1 || period > 300) throw new Error("TOTP periodSeconds must be an integer from 1 to 300.");
  const key = decodeBase32(seedBase32);
  const counter = Math.floor(options.atMs / 1000 / period);
  const message = Buffer.alloc(8);
  message.writeUInt32BE(Math.floor(counter / 0x1_0000_0000), 0);
  message.writeUInt32BE(counter >>> 0, 4);
  const hash = createHmac("sha1", key).update(message).digest();
  const offset = hash[hash.length - 1]! & 0x0f;
  const binary = ((hash[offset]! & 0x7f) << 24) | (hash[offset + 1]! << 16) | (hash[offset + 2]! << 8) | hash[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, "0");
}
