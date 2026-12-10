/**
 * @module harness-os/deliverables/doc/errors
 *
 * Typed errors for the document deliverable engine. Every failure path (a model that returns unparseable JSON,
 * a spec that cannot be normalized into a usable document, a bad document id, an unsupported export format)
 * surfaces as a {@link DocError} carrying a stable `code` — never a bare throw or a fake success.
 */

export type DocErrorCode =
  | "generation_failed" // the model call / JSON extraction produced nothing usable
  | "invalid_spec" // a spec (from the model or a caller) is structurally unusable even after repair
  | "invalid_doc_id" // a document id is not a `sha256-<64hex>` artifact id
  | "not_found" // no stored document for a valid id
  | "unsupported_format"; // an export was requested in a format the engine does not produce

export class DocError extends Error {
  constructor(
    readonly code: DocErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>
  ) {
    super(message);
    this.name = "DocError";
  }
}
