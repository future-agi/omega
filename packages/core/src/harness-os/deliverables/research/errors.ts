/**
 * @module harness-os/deliverables/research/errors
 *
 * Typed errors for the research deliverable engine. Every failure path (a model that returns unparseable JSON,
 * a spec that cannot be normalized into a usable report, a bad report id, an unsupported export format) surfaces
 * as a {@link ResearchError} carrying a stable `code` — never a bare throw or a fake success.
 */

export type ResearchErrorCode =
  | "generation_failed" // the model call / JSON extraction produced nothing usable
  | "invalid_spec" // a spec (from the model or a caller) is structurally unusable even after repair
  | "invalid_report_id" // a report id is not a `sha256-<64hex>` artifact id
  | "not_found" // no stored report for a valid id
  | "unsupported_format"; // an export was requested in a format the engine does not produce

export class ResearchError extends Error {
  constructor(
    readonly code: ResearchErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>
  ) {
    super(message);
    this.name = "ResearchError";
  }
}
