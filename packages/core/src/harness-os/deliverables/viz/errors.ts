/**
 * @module harness-os/deliverables/viz/errors
 *
 * Typed error for the viz deliverable engine. Every failure path throws a {@link VizError} with a stable
 * `code` so callers (routes, SDK, tests) branch on the code, never on message text.
 */

/** The closed set of viz failure codes. */
export type VizErrorCode =
  | "generation_failed" // the model returned no extractable JSON viz object
  | "invalid_spec" // a spec could not be normalized into at least one renderable chart
  | "unsupported_format"; // an export format this engine does not produce server-side (e.g. png)

/** A typed error carrying a stable {@link VizErrorCode} and optional structured detail. */
export class VizError extends Error {
  readonly code: VizErrorCode;
  readonly detail?: Record<string, unknown>;

  constructor(code: VizErrorCode, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.name = "VizError";
    this.code = code;
    if (detail !== undefined) {
      this.detail = detail;
    }
  }
}
