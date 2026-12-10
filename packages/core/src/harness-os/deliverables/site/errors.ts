/**
 * @module harness-os/deliverables/site/errors
 *
 * Typed errors for the site deliverable engine. Every failure path (a model that returns unparseable JSON, a
 * spec that cannot be normalized into a valid site, an unsupported export format) surfaces as a
 * {@link SiteError} carrying a stable `code` — never a bare throw or a fake success.
 */

export type SiteErrorCode =
  | "generation_failed" // the model call / JSON extraction produced nothing usable
  | "invalid_spec" // a spec (from the model or a caller) is structurally unusable even after repair
  | "unsupported_format"; // an export format the engine does not produce

export class SiteError extends Error {
  constructor(
    readonly code: SiteErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>
  ) {
    super(message);
    this.name = "SiteError";
  }
}
