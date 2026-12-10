/**
 * @module harness-os/deliverables/sheet/errors
 *
 * Typed errors for the sheet deliverable engine. Every failure path (a model that returns unparseable JSON, a
 * spec that cannot be normalized into a usable workbook, a bad sheet id, an unsupported export format) surfaces
 * as a {@link SheetError} carrying a stable `code` — never a bare throw or a fake success.
 */

export type SheetErrorCode =
  | "generation_failed" // the model call / JSON extraction produced nothing usable
  | "invalid_spec" // a spec (from the model or a caller) is structurally unusable even after repair
  | "invalid_sheet_id" // a sheet id is not a `sha256-<64hex>` artifact id
  | "not_found" // no stored sheet for a valid id
  | "unsupported_format"; // an export was requested in a format the engine does not emit

export class SheetError extends Error {
  constructor(
    readonly code: SheetErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>
  ) {
    super(message);
    this.name = "SheetError";
  }
}
