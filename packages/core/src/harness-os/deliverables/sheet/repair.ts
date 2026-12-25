/**
 * @module harness-os/deliverables/sheet/repair
 *
 * `repairSheetFormulas` — the validation + repair pass that guarantees a generated {@link SheetTab} NEVER renders
 * an Excel-style error token (`#VALUE!`, `#DIV/0!`, `#NUM!`, `#CYCLE!`). The model is fluent but not bound to this
 * engine's grammar, so it emits formulas the pure evaluator cannot compute:
 *   - absolute refs (`=$B$2`, `=SUM($B$2:$B$13)`), European arg separators (`=ROUND(A2;2)`) and a space or a line break
 *     before the "=": written the plain way,
 *   - a bare range used where a scalar is expected (`=B2:B13` in a total cell) — a `#VALUE!` the model meant as a SUM,
 *   - a formula that divides by an empty cell, reads itself, or names a column the grid does not have.
 *
 * Strategy (deterministic + pure — the same tab always repairs to the same tab): a bare range is wrapped in `SUM(...)`
 * (stays live); every other broken formula becomes an empty cell — never an error token, and never a number that nobody
 * computed. The formulas that read a broken cell are computed over the empty one, so a valid aggregate (`=SUM(B2:B13)`)
 * keeps its place, also behind a chain of ten thousand errors. Those that read a circle are emptied with it.
 *
 * Formulas that DO compute are never touched. Neither is a formula that only a spreadsheet program can compute
 * (`=SUMIF(...)`, another tab's cell): it stays in the file for that program, without a value.
 */

import { columnLetter, evaluateSheet, parseA1, parseFormula, sanitizeFormula } from "./formula.js";
import type { CellValue, SheetTab } from "./types.js";

export { sanitizeFormula } from "./formula.js";

/** A formula that is EXACTLY a range of cells ("B2:B13") — a scalar-context `#VALUE!` the model meant as a SUM. */
const BARE_RANGE = /^([A-Z]+\d+):(?!\1$)[A-Z]+\d+$/;

/**
 * Return a copy of `tab` whose every formula is guaranteed to evaluate without an error token. Pure: no
 * randomness, no wall-clock — a given tab always yields the same repaired tab (preserves content-addressing).
 */
export function repairSheetFormulas(tab: SheetTab): SheetTab {
  const width = tab.columns.length;
  const grid: CellValue[][] = tab.rows.map((row) => {
    const cells = row.slice(0, width) as CellValue[];
    while (cells.length < width) cells.push(null);
    return cells;
  });
  const overrides = new Map<string, string>();
  for (const [key, value] of Object.entries(tab.formulas ?? {})) {
    const at = parseA1(key);
    const formula = repairFormula(value, width);
    if (formula !== null) overrides.set(key.toUpperCase(), formula);
    else if (at !== undefined && at.row < grid.length && at.col < width) grid[at.row]![at.col] = null;
  }
  for (const row of grid) {
    for (const [c, cell] of row.entries()) {
      if (typeof cell === "string" && cell.trimStart().startsWith("=") && parseFormula(cell) !== undefined) row[c] = repairFormula(cell, width);
    }
  }

  // Each formula is computed after the ones it reads, and those that are broken are empty by then.
  const evaluated = evaluateSheet({ name: tab.name, columns: tab.columns, rows: grid, formulas: Object.fromEntries(overrides) }, true);
  for (const [r, row] of evaluated.rows.entries()) {
    for (const [c, cell] of row.entries()) {
      if (cell.error === undefined) continue;
      overrides.delete(`${columnLetter(c)}${r + 2}`);
      grid[r]![c] = null;
    }
  }

  const formulas = Object.fromEntries(overrides);
  return {
    name: tab.name,
    columns: tab.columns,
    rows: grid.map((row) => row.slice()),
    ...(Object.keys(formulas).length > 0 ? { formulas } : {}),
    ...(tab.note !== undefined ? { note: tab.note } : {})
  };
}

/** The formula written the plain way, a bare range as its sum; null when it reads only columns that the grid does not have. */
function repairFormula(source: string, width: number): string | null {
  const plain = sanitizeFormula(source);
  const tokens = parseFormula(plain);
  if (tokens === undefined) return plain;
  if (tokens.some((token) => token.kind === "ref" && token.sheet === undefined && token.range.fromCol >= width)) return null;
  const [only] = tokens;
  return tokens.length === 1 && only!.kind === "ref" && only!.sheet === undefined && BARE_RANGE.test(only!.text) ? `=SUM(${only!.text})` : plain;
}
