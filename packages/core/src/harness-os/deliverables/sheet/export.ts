/**
 * @module harness-os/deliverables/sheet/export
 *
 * `exportSheet` — dispatch a {@link SheetSpec} to a downloadable artifact in a requested format. Every export is
 * a PURE function of the spec (computed by the shared engine), so a downloaded file is a re-derivable fact about
 * the content-addressed spec, not an opaque side artifact. Supported: `csv`, `xlsx`, `json`, `html`.
 */

import { deliverableNotes } from "../facts.js";
import { renderSheetHtml, canonicalizeSheetSpec } from "./render.js";
import { sheetToCsv } from "./csv.js";
import { sheetToXlsx } from "./xlsx.js";
import { SheetError } from "./errors.js";
import type { SheetSpec } from "./types.js";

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
  const slug = slugify(spec.title);
  const fmt = format.toLowerCase();
  switch (fmt) {
    case "csv":
      return { bytes: encode(sheetToCsv(spec)), mime: "text/csv;charset=utf-8", filename: `${slug}.csv` };
    case "xlsx":
      return {
        bytes: sheetToXlsx(withNotesTab(spec)),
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

/** An Excel file shows neither title nor subtitle, so what the workbook says about its data gets a tab of its own. */
function withNotesTab(spec: SheetSpec): SheetSpec {
  const notes = deliverableNotes(spec);
  if (notes.length === 0) {
    return spec;
  }
  const taken = new Set(spec.sheets.map((sheet) => sheet.name.trim().toLowerCase()));
  let name = "Notes";
  for (let n = 2; taken.has(name.toLowerCase()); n += 1) {
    name = `Notes ${n}`;
  }
  return { ...spec, sheets: [...spec.sheets, { name, columns: [{ header: "Notes", type: "text" }], rows: notes.map((note) => [note]) }] };
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** A filesystem-safe slug from a title (lowercased, non-alnum → single dash). */
function slugify(title: string): string {
  const slug = title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug.slice(0, 60) : "sheet";
}
