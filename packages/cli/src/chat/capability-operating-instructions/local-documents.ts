import type { CapabilityInstructionInput } from "./types.js";

/** Operating guidance for bounded local spreadsheet extraction and web-backed row enrichment. */
export function localDocumentCapabilityInstructions(
  input: CapabilityInstructionInput,
): readonly string[] {
  const readers = [
    input.names.has("extract_spreadsheet") ? "`extract_spreadsheet` for XLSX" : undefined,
    input.names.has("extract_pdf") ? "`extract_pdf` for PDF" : undefined,
    input.names.has("view_image") ? "`view_image` for pixels" : undefined,
    input.names.has("file_read") ? "`file_read` for bounded text/CSV/JSON and the text of DOCX/PPTX/XLSX/PDF" : undefined,
  ].filter((reader): reader is string => reader !== undefined);
  if (readers.length === 0) return [];
  const instructions = [
    `For a local attachment, inspect that attachment before open-web retrieval. Available native readers: ${readers.join(", ")}. ` +
    "Extract only answer-required fields and track the inspected sheet/page/row/region. Do not repeatedly reopen unchanged bytes; revisit only a distinct range or region.",
  ];
  if (!input.names.has("extract_spreadsheet")) return instructions;
  instructions.push(
    "For XLSX arithmetic, preserve raw values; inspect the workbook dateSystem and inspect each cell's numberFormat metadata before interpreting dates, percentages, currency, rounded display values, or identifiers. " +
    "For multiple rows, classify header or structural rows separately, then preserve the physical order and cardinality of the data rows. Never emit an output slot for a header. " +
    "For web enrichment, treat each data row as an independent evidence unit. Reuse or batch already-opened authoritative content; use at most one targeted query-and-open sequence per unresolved row. " +
    "Do not use a search snippet or neighboring row as row evidence; build a private row ledger in physical order and verify exactly one ledger entry and one output position per populated row. " +
    "A repeated output is valid only when separate row-specific evidence explicitly supports the same mapping; otherwise label it unresolved instead of guessing.",
  );
  return instructions;
}
