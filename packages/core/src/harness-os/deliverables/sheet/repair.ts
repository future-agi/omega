/**
 * @module harness-os/deliverables/sheet/repair
 *
 * `repairSheetFormulas` — the validation + repair pass that guarantees a generated {@link SheetTab} NEVER renders
 * an Excel-style error token (`#ERR!`, `#NAME?`, `#REF!`, `#VALUE!`, `#DIV/0!`, `#CYCLE!`). The model is fluent
 * but not bound to this engine's grammar, so it emits formulas the pure evaluator cannot compute:
 *   - absolute refs (`=$B$2`, `=SUM($B$2:$B$13)`) and cross-sheet refs (`=Model!B2`) — chars the tokenizer rejects,
 *   - European arg separators (`=ROUND(A2;2)`),
 *   - a bare range used where a scalar is expected (`=B2:B13` in a total cell) — a `#VALUE!`,
 *   - unsupported functions (`=NPV(...)`, `=IF(...)`, `=VLOOKUP(...)`) — a `#NAME?`,
 *   - refs to a COLUMN that does not exist in the grid (`=Z2` in a 4-column sheet) — a silently-wrong 0.
 *
 * Strategy (deterministic + pure — the same tab always repairs to the same tab):
 *   1. Sanitize every formula source syntactically (strip `$`, map `;`→`,`) so absolute/European refs COMPUTE
 *      and stay LIVE — the common case is rescued, not dropped.
 *   2. Evaluate, then repair the broken cells LEAF-FIRST: a cell whose error is only inherited from a still-broken
 *      dependency is deferred, so a valid aggregate (`=SUM(B2:B13)`) recovers once its inputs are fixed instead
 *      of being clobbered. A bare range is wrapped in `SUM(...)` (stays live); everything else becomes an empty
 *      cell: a `0` there would be a number that nobody gave. A formula that needs such a cell becomes empty too; a
 *      plain sum over it stays. The tab's `note` names the cells and the reasons.
 *   3. A final safety net force-literalizes anything still erroring, so a re-evaluation is provably clean.
 *
 * Formulas that DO compute (Ending MRR, Runway, SUM totals) are never touched — the real computed model stays
 * live; only the error tokens are eliminated. This is the layer that makes {@link evaluateSheet} see only valid
 * formulas, so the renderer + exporters (pure functions of the evaluated grid) can never surface an error token.
 */

import { columnLetter, evaluateSheet, letterToColumn, type EvaluatedSheet } from "./formula.js";
import type { CellValue, SheetTab } from "./types.js";

/** An A1 ref/range-endpoint token ("B2", "AA13") anywhere in a formula body. */
const A1_REF = /([A-Za-z]+)(\d+)/g;
/** A range inside a formula body ("B2:B13", "B2:D2"). */
const RANGE_REF = /([A-Za-z]+\d+):([A-Za-z]+\d+)/g;
/** A formula body that is EXACTLY a range ("B2:B13") — a scalar-context `#VALUE!` the model meant as a SUM. */
const BARE_RANGE = /^[A-Za-z]+\d+:[A-Za-z]+\d+$/;
/** Cap enumerated range members for dependency detection (a within-grid range is far smaller than this). */
const MAX_RANGE_CELLS = 20000;
/** A plain sum: what it adds up may have a gap, which the note names. */
const PLAIN_SUM = /\bSUM\([^()]*\)/gi;
/** So many cells are named in the note. */
const MAX_NAMED = 12;
/** What an error token means, for a person. */
const REASONS: Readonly<Record<string, string>> = {
  "#NAME?": "it uses a function or a name that is not known here",
  "#DIV/0!": "it divides by zero",
  "#CYCLE!": "it needs its own result",
  "#REF!": "it points outside the sheet",
  "#VALUE!": "it needs one number and gets several"
};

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
    overrides.set(key.toUpperCase(), sanitizeFormula(value));
  }

  // 1. Syntactic sanitize of inline "=" cells (strip $, map ;→,) so absolute/European refs compute + stay live.
  let formulaCount = overrides.size;
  for (let r = 0; r < grid.length; r += 1) {
    for (let c = 0; c < width; c += 1) {
      if (!isFormula(grid[r]![c])) continue;
      grid[r]![c] = sanitizeFormula(grid[r]![c] as string);
      formulaCount += 1;
    }
  }

  // 2. Iteratively repair broken cells (error tokens or dead-column refs), fixing LEAF errors first. Bounded by
  //    the formula count (every pass either literalizes a formula or wraps a bare range, both one-shot).
  const maxPasses = formulaCount + 2;
  const emptied = new Map<string, string>(); // cell → why it is empty
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const evaluated = evaluateSheet(buildTab(tab, grid, overrides));
    const erroring = erroringAddresses(evaluated, width);
    let changed = false;
    for (let r = 0; r < grid.length; r += 1) {
      for (let c = 0; c < width; c += 1) {
        const a1 = `${columnLetter(c)}${r + 2}`;
        const source = formulaSource(grid, overrides, r, c, a1);
        if (source === undefined) continue; // literal cell — never an error token
        const token = evaluated.rows[r]?.[c]?.error;
        const isError = token !== undefined;
        const badColumn = hasInvalidColumn(source, width);
        const needed = neededEmptyCell(source, emptied);
        if (!isError && !badColumn && needed === undefined) continue;
        // Defer a cell whose error is only inherited from a still-broken dependency — fix its leaves first.
        if (isError && !badColumn && referencesBroken(source, erroring)) continue;

        const wrapped = wrapBareRange(source);
        if (wrapped !== undefined && !hasInvalidColumn(wrapped, width)) {
          setFormula(grid, overrides, r, c, a1, wrapped); // rescue: bare range → SUM(range), stays live
        } else {
          clearCell(grid, overrides, r, c, a1);
          emptied.set(a1, needed !== undefined ? `it needs ${needed}` : badColumn ? REASONS["#REF!"]! : reasonOf(token));
        }
        changed = true;
      }
    }
    if (!changed) break;
  }

  // 3. Safety net: force any still-erroring formula to a literal, so a final evaluation is provably clean.
  const netEval = evaluateSheet(buildTab(tab, grid, overrides));
  for (let r = 0; r < grid.length; r += 1) {
    for (let c = 0; c < width; c += 1) {
      const token = netEval.rows[r]?.[c]?.error;
      if (token === undefined) continue;
      clearCell(grid, overrides, r, c, `${columnLetter(c)}${r + 2}`);
      emptied.set(`${columnLetter(c)}${r + 2}`, reasonOf(token));
    }
  }

  const formulas = Object.fromEntries(overrides);
  const note = [tab.note, emptyCellsNote(grid, overrides, emptied)].filter((part) => part !== undefined).join(" ");
  return {
    name: tab.name,
    columns: tab.columns,
    rows: grid.map((row) => row.slice()),
    ...(Object.keys(formulas).length > 0 ? { formulas } : {}),
    ...(note !== "" ? { note } : {})
  };
}

function reasonOf(token: string | undefined): string {
  return REASONS[token ?? ""] ?? "it cannot be read as a formula";
}

/** The first emptied cell that the formula needs to be right. A plain sum does without: its gap is named in the note. */
function neededEmptyCell(source: string, emptied: ReadonlyMap<string, string>): string | undefined {
  if (emptied.size === 0) return undefined;
  return [...referencedAddresses(source.replace(PLAIN_SUM, "0"))].find((address) => emptied.has(address));
}

/** One line for the person: which cells are empty and why, and which sums leave them out. */
function emptyCellsNote(
  grid: CellValue[][],
  overrides: Map<string, string>,
  emptied: ReadonlyMap<string, string>
): string | undefined {
  if (emptied.size === 0) return undefined;
  const sums: string[] = [];
  for (let r = 0; r < grid.length; r += 1) {
    for (let c = 0; c < grid[r]!.length; c += 1) {
      const a1 = `${columnLetter(c)}${r + 2}`;
      const source = formulaSource(grid, overrides, r, c, a1);
      if (source !== undefined && [...referencedAddresses(source)].some((address) => emptied.has(address))) sums.push(a1);
    }
  }
  const named = (cells: readonly string[]): string =>
    cells.length > MAX_NAMED ? `${cells.slice(0, MAX_NAMED).join(", ")} and ${cells.length - MAX_NAMED} more` : cells.join(", ");
  const empty = named([...emptied].map(([a1, why]) => `${a1} (${why})`));
  return `Empty because the formula could not be calculated: ${empty}.${sums.length > 0 ? ` Sums without these cells: ${named(sums)}.` : ""}`;
}

/** The active formula source at (r,c): the A1 override if present, else the inline "=" cell, else undefined. */
function formulaSource(
  grid: CellValue[][],
  overrides: Map<string, string>,
  r: number,
  c: number,
  a1: string
): string | undefined {
  if (overrides.has(a1)) return overrides.get(a1);
  const cell = grid[r]![c];
  return isFormula(cell) ? (cell as string) : undefined;
}

/** Rewrite the formula in place, preserving whether it lived in the override map or the inline grid cell. */
function setFormula(
  grid: CellValue[][],
  overrides: Map<string, string>,
  r: number,
  c: number,
  a1: string,
  formula: string
): void {
  if (overrides.has(a1)) overrides.set(a1, formula);
  else grid[r]![c] = formula;
}

/** Drop a formula that cannot be calculated (both an override AND the inline cell) and leave the cell empty. */
function clearCell(grid: CellValue[][], overrides: Map<string, string>, r: number, c: number, a1: string): void {
  overrides.delete(a1);
  grid[r]![c] = null;
}

/** Assemble a tab for evaluation from the working grid + override map (drops an empty override map). */
function buildTab(tab: SheetTab, grid: CellValue[][], overrides: Map<string, string>): SheetTab {
  const formulas = Object.fromEntries(overrides);
  return {
    name: tab.name,
    columns: tab.columns,
    rows: grid,
    ...(Object.keys(formulas).length > 0 ? { formulas } : {})
  };
}

/** The set of A1 addresses whose formula currently evaluates to an error token. */
function erroringAddresses(evaluated: EvaluatedSheet, width: number): Set<string> {
  const out = new Set<string>();
  for (let r = 0; r < evaluated.rows.length; r += 1) {
    for (let c = 0; c < width; c += 1) {
      if (evaluated.rows[r]?.[c]?.error !== undefined) out.add(`${columnLetter(c)}${r + 2}`);
    }
  }
  return out;
}

/** True when the formula reads any address (a singleton ref, or a member of a range) that is currently broken. */
function referencesBroken(source: string, erroring: Set<string>): boolean {
  if (erroring.size === 0) return false;
  for (const address of referencedAddresses(source)) {
    if (erroring.has(address)) return true;
  }
  return false;
}

/** Every A1 address a formula reads: each singleton ref plus every member of each range, uppercased. */
function referencedAddresses(source: string): Set<string> {
  const body = source.trim().replace(/^=/, "");
  const out = new Set<string>();
  // Ranges first — enumerate every member so a broken cell in the MIDDLE of a range is detected, not just its ends.
  for (const m of body.matchAll(RANGE_REF)) {
    for (const address of expandRange(m[1]!, m[2]!)) out.add(address);
  }
  // Singleton refs — skip a digit-bearing function name ("LOG10(").
  for (const m of body.matchAll(A1_REF)) {
    if (body[m.index! + m[0]!.length] === "(") continue;
    out.add(m[0]!.toUpperCase());
  }
  return out;
}

/** Enumerate the A1 addresses of a rectangular range, row-major (uppercased); falls back to endpoints if huge. */
function expandRange(from: string, to: string): string[] {
  const a = parseCoord(from);
  const b = parseCoord(to);
  if (a === undefined || b === undefined) return [];
  const rows = Math.abs(a.row - b.row) + 1;
  const cols = Math.abs(a.col - b.col) + 1;
  if (rows * cols > MAX_RANGE_CELLS) return [from.toUpperCase(), to.toUpperCase()];
  const out: string[] = [];
  for (let row = Math.min(a.row, b.row); row <= Math.max(a.row, b.row); row += 1) {
    for (let col = Math.min(a.col, b.col); col <= Math.max(a.col, b.col); col += 1) {
      out.push(`${columnLetter(col)}${row}`);
    }
  }
  return out;
}

/** A raw A1 (spreadsheet row as-is) → {col, row}. */
function parseCoord(a1: string): { col: number; row: number } | undefined {
  const m = /^([A-Za-z]+)(\d+)$/.exec(a1.trim());
  return m === null ? undefined : { col: letterToColumn(m[1]!), row: Number(m[2]) };
}

/** A cell is a live formula when it is a string beginning with "=". */
function isFormula(cell: CellValue | undefined): boolean {
  return typeof cell === "string" && cell.trimStart().startsWith("=");
}

/**
 * Make a formula string parseable by the engine WITHOUT changing its computed meaning: ensure a leading "=",
 * drop `$` absolute markers, and map `;` argument separators to `,`. These are the syntactic differences that
 * turn a well-intentioned model formula into a `#ERR!`, and fixing them keeps the formula LIVE.
 */
export function sanitizeFormula(source: string): string {
  const trimmed = source.trim();
  const body = trimmed.startsWith("=") ? trimmed.slice(1) : trimmed;
  return `=${body.replace(/\$/g, "").replace(/;/g, ",")}`;
}

/** A formula body that is exactly a range → `=SUM(range)` (keeps it live); otherwise undefined. */
function wrapBareRange(source: string): string | undefined {
  const body = source.trim().startsWith("=") ? source.trim().slice(1).trim() : source.trim();
  return BARE_RANGE.test(body) ? `=SUM(${body})` : undefined;
}

/** True when the formula references any column beyond the grid's last column (an impossible/`#REF!`-class ref). */
function hasInvalidColumn(source: string, width: number): boolean {
  for (const m of source.matchAll(A1_REF)) {
    // A digit-bearing identifier immediately followed by "(" is a function call (e.g. "LOG10("), not a cell ref.
    if (source[m.index! + m[0]!.length] === "(") continue;
    if (letterToColumn(m[1]!) >= width) return true;
  }
  return false;
}
