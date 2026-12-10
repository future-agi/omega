/**
 * @module harness-os/artifact/errors
 *
 * Typed error surface for the content-addressed artifact store. The `code` on each
 * error is stable for programmatic handling.
 */

/** Typed error codes surfaced by {@link ArtifactFS}. */
export type ArtifactFsErrorCode =
  | "invalid_hash"
  | "content_too_large"
  | "not_found"
  | "integrity_failed"
  | "remote_error"
  | "invalid_config";

/** A typed error from {@link ArtifactFS}. The `code` is stable for programmatic handling. */
export class ArtifactFsError extends Error {
  readonly code: ArtifactFsErrorCode;
  constructor(code: ArtifactFsErrorCode, message: string) {
    super(message);
    this.name = "ArtifactFsError";
    this.code = code;
  }
}
