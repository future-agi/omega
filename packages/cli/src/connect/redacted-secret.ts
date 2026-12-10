import { inspect } from "node:util";

/**
 * A secret value (API key / OAuth access or refresh token) that is safe to hold, log, serialize,
 * and inspect — because every accidental stringification path returns only a redacted preview
 * (`…last4`), never the real value. The real value is reachable ONLY through the explicit
 * {@link RedactedSecret.reveal} egress, which is the single greppable point where a secret crosses
 * into a network header. This is the cross-cutting "never-print" guardrail from the Omega Connect
 * design (`10-connect-architecture.md` §1.3): a token wrapped here cannot leak through
 * `console.log`, a template literal, `JSON.stringify`, `util.inspect`, or an error message.
 *
 * Invariants:
 *  - `toString()`, `toJSON()`, the `util.inspect.custom` hook, and `Symbol.toPrimitive` all return
 *    the redacted preview, so EVERY implicit coercion is safe by construction.
 *  - `reveal()` is the only method that returns the raw value; call it at the latest possible moment
 *    (the egress point) and never store its result.
 *  - The raw value is held in a closure (not an enumerable field), so it does not appear in
 *    `Object.keys`, spreads, or structured clones.
 */
export class RedactedSecret {
  /** A short tag (e.g. "anthropic-api-key") for diagnostics — never the value. */
  readonly label: string;
  readonly #reveal: () => string;

  constructor(value: string, label = "secret") {
    const raw = value;
    this.label = label;
    this.#reveal = () => raw;
    // Make the redacted preview the result of every implicit string/JSON coercion.
    Object.defineProperty(this, "toString", {
      value: () => redactPreview(raw, label),
      enumerable: false
    });
  }

  /** The ONLY path to the raw secret. Call at egress (building a header); never persist the result. */
  reveal(): string {
    return this.#reveal();
  }

  /** Redacted preview — safe to print. Shape: `secret(anthropic-api-key:…AB12)`. */
  preview(): string {
    return redactPreview(this.#reveal(), this.label);
  }

  /** `JSON.stringify` returns the redacted preview, never the value. */
  toJSON(): string {
    return this.preview();
  }

  /** `util.inspect` / `console.log` returns the redacted preview. */
  [inspect.custom](): string {
    return this.preview();
  }

  /** Implicit coercion (template literals, `String(x)`, `+`) returns the redacted preview. */
  [Symbol.toPrimitive](): string {
    return this.preview();
  }
}

/**
 * Build the redacted preview for a secret: the label plus the last 4 chars (or `…` alone when the value is shorter than
 * {@link LAST4_DISPLAY_MIN_LENGTH}). Never returns more than the last 4 characters, and never any of the first.
 */
export function redactPreview(value: string, label = "secret"): string {
  const tail = value.length >= LAST4_DISPLAY_MIN_LENGTH ? value.slice(-4) : "";
  return `secret(${label}:…${tail})`;
}

/** True when `value` is a RedactedSecret (duck-typed across module instances). */
export function isRedactedSecret(value: unknown): value is RedactedSecret {
  return (
    value instanceof RedactedSecret ||
    (typeof value === "object" &&
      value !== null &&
      typeof (value as { reveal?: unknown }).reveal === "function" &&
      typeof (value as { preview?: unknown }).preview === "function")
  );
}

/**
 * Scan arbitrary text for a raw secret value and replace it with the redacted preview. Used by the
 * never-print release-gate test to assert that no raw token substring escaped into output. Returns
 * the text unchanged when the value is empty/too short to match safely.
 */
export function scrubSecretFromText(text: string, secret: RedactedSecret): string {
  const raw = secret.reveal();
  if (raw.length < 8) {
    return text;
  }
  return text.split(raw).join(secret.preview());
}

/**
 * The shortest secret whose last 4 characters a display may show (the CLI's named last-4 display
 * convention; producers: redactPreview, accountHint, the gateway status line): the final 4 only, never any part of the
 * start, and nothing for a shorter secret.
 */
export const LAST4_DISPLAY_MIN_LENGTH = 20;
