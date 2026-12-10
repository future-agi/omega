/**
 * @module harness-os/deck/errors
 *
 * Typed errors for the deck deliverable engine. Every failure path (a model that returns unparseable JSON, a
 * spec that cannot be normalized into a valid deck, a bad deck id) surfaces as a {@link DeckError} carrying a
 * stable `code` — never a bare throw or a fake success.
 */

export type DeckErrorCode =
  | "generation_failed" // the model call / JSON extraction produced nothing usable
  | "invalid_spec" // a spec (from the model or a caller) is structurally unusable even after repair
  | "invalid_deck_id" // a deck id is not a `sha256-<64hex>` artifact id
  | "not_found"; // no stored deck for a valid id

export class DeckError extends Error {
  constructor(
    readonly code: DeckErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>
  ) {
    super(message);
    this.name = "DeckError";
  }
}
