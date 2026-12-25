/**
 * @module harness-os/deliverables/sheet/export
 *
 * `exportSheet` — dispatch a {@link SheetSpec} to a downloadable artifact in a requested format. Every export is
 * a PURE function of the spec (computed by the shared engine), so a downloaded file is a re-derivable fact about
 * the content-addressed spec, not an opaque side artifact. Supported: `csv`, `xlsx`, `json`, `html`.
 */

import { renderSheetHtml, canonicalizeSheetSpec } from "./render.js";
import { sheetToCsv } from "./csv.js";
import { sheetToXlsx } from "./xlsx.js";
import { SheetError } from "./errors.js";
import type { SheetSpec } from "./types.js";
import { fileSlug } from "../file-name.js";

/** A produced export payload — bytes plus how a client should save/serve them. */
export interface SheetExport {
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly filename: string;
}

/** The formats {@link exportSheet} can emit. */
export const SHEET_EXPORT_FORMATS = ["csv", "xlsx", "json", "html"] as const;
export type SheetExportFormat = (typeof SHEET_EXPORT_FORMATS)[number];

/** Export a workbook to `csv` | `xlsx` | `json` | `html`. Throws {@link SheetError} `unsupported_format` otherwise. */
export async function exportSheet(spec: SheetSpec, format: string): Promise<SheetExport> {
  const slug = fileSlug(spec.title, "sheet");
  const fmt = format.toLowerCase();
  switch (fmt) {
    case "csv":
      return { bytes: encode(sheetToCsv(spec)), mime: "text/csv;charset=utf-8", filename: `${slug}.csv` };
    case "xlsx":
      return {
        bytes: sheetToXlsx(spec),
        mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        filename: `${slug}.xlsx`
      };
    case "json":
      return { bytes: encode(canonicalizeSheetSpec(spec)), mime: "application/json;charset=utf-8", filename: `${slug}.json` };
    case "html":
      return { bytes: encode(renderSheetHtml(spec)), mime: "text/html;charset=utf-8", filename: `${slug}.html` };
    default:
      throw new SheetError("unsupported_format", `Sheet export format "${format}" is not supported.`, {
        supported: [...SHEET_EXPORT_FORMATS]
      });
  }
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
