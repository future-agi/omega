/**
 * @module harness-os/deliverables/sheet/formula
 *
 * A small, SAFE spreadsheet formula engine — no `eval`, no dependency. It resolves the live formulas in a
 * {@link SheetTab} (cells whose value is a string beginning with `"="`, plus any A1 `formulas` overrides)
 * against the same sheet's grid, so a generated workbook carries formula-COMPUTED totals/derivations, not
 * numbers a model guessed. This is what makes the sheet a real spreadsheet and its outputs reproducible.
 *
 * Addressing: A1-style, where header is row 1 and the first data row is row 2 — so `SUM(B2:B13)` sums the 12
 * data cells of column B. Computed here: `+ - * / ^ &`, comparisons, unary `±`, a trailing `%` (value/100),
 * parentheses, texts in quotes, cell refs, ranges, and the functions SUM, AVERAGE/AVG, MIN, MAX, COUNT, PRODUCT,
 * ROUND, ABS, IF and IFERROR, with the rules of Excel: SUM, AVERAGE, COUNT, MIN, MAX and PRODUCT pass over empty cells
 * and texts that are no number, and a blank cell in arithmetic is 0. Three rules are those of Omega 1.9.0, so its sheets
 * keep their numbers: a header and a cell with a word ("-", "n/a") are 0 in arithmetic, but not a word in a date column,
 * a number written in a text column counts ({@link CellText}), and SUM and its family count TRUE as 1 and FALSE as 0.
 *
 * Three things a formula can be that it cannot compute, never a throw that fails the whole render:
 * - an Excel-style error on that cell (`#DIV/0!`, `#VALUE!`, `#NUM!`, `#CYCLE!`),
 * - `uncomputed`: a function of a spreadsheet program that is not computed here (SUMIF, VLOOKUP, …), a cell of
 *   another tab, or a text too long for a cell. The formula is kept and has no value until such a program opens the file,
 * - no formula at all ("=== Total ===", "=Revenue*2", a function that calls out of the file): it is text.
 */

import { deliverableNotes } from "../facts.js";
import { isoDate, readDate, type WrittenDate } from "./dates.js";
import { cleanFloat, roundHalfUp } from "./format.js";
import type { CellValue, SheetColumn, SheetSpec, SheetTab } from "./types.js";
import { coerceNumber, inNote, readColumnNumbers, type ColumnNumbers } from "./numbers.js";

export { coerceNumber };

/** One computed data cell. */
export interface EvaluatedCell {
  /** The source value (a literal, or the formula string incl. the leading "="). */
  readonly raw: CellValue;
  /** The computed value: the result of a formula, the number a literal stands for, the literal otherwise, or an error string. */
  readonly value: CellValue;
  /** The formula source WITHOUT the leading "=" (present only when this cell is a formula). */
  readonly formula?: string;
  /** The formula of a workbook, when it has to say there that a word counts as 0: `D2+B3-N(C3)`. */
  readonly fileFormula?: string;
  /** An Excel-style error token when the formula could not be computed. */
  readonly error?: string;
  /** The day this cell of a date column means; {@link value} is the date as it was written, or as `2025-04-03` when computed. */
  readonly date?: WrittenDate;
  /** A formula that only a spreadsheet program can compute; {@link value} is null. */
  readonly uncomputed?: true;
  /** Whether {@link value} is a finite number (drives right-alignment + numeric formatting). */
  readonly numeric: boolean;
}

/** A fully-computed sheet: the columns plus a rectangular grid of evaluated data cells. */
export interface EvaluatedSheet {
  /** The tab's columns, each with the unit and the decimals its amounts are shown with. */
  readonly columns: readonly SheetColumn[];
  readonly rows: readonly (readonly EvaluatedCell[])[];
  /** What a reader of this tab has to know, one sentence each. */
  readonly notes: readonly string[];
  /** The columns with a number that can be read in two ways, also by another program. The CSV file does not say it. */
  readonly doubts: readonly string[];
}

/** A1 column index (0-based) → letters ("A", "Z", "AA", …). */
export function columnLetter(index: number): string {
  let n = Math.max(0, Math.floor(index));
  let out = "";
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

/** Letters → 0-based column index. Inverse of {@link columnLetter}. */
export function letterToColumn(letters: string): number {
  let n = 0;
  for (const ch of letters) {
    n = n * 26 + (ch.toUpperCase().charCodeAt(0) - 64);
  }
  return n - 1;
}

/** A1 address → 0-based {col,row} into the DATA grid (row 1 header ⇒ undefined; row ≥2 ⇒ row-2). */
export function parseA1(a1: string): { col: number; row: number } | undefined {
  const m = /^([A-Za-z]+)(\d+)$/.exec(a1.trim());
  if (m === null) return undefined;
  const sheetRow = Number(m[2]);
  if (sheetRow < 2) return undefined;
  return { col: letterToColumn(m[1]!), row: sheetRow - 2 };
}

/** A result that is no value: an Excel-style error, a plain value in the formulas that read it. */
class FormulaError {
  constructor(readonly token: string) {}
}
/** The error of a formula that reads itself, also by way of others. */
export const CIRCLE = "#CYCLE!";
/** The result of what only a spreadsheet program can compute, and of every formula that reads it. */
const UNCOMPUTED = new FormulaError("");

/** The text of a cell and what it is in a calculation; a text that a formula makes on its way is a plain string. */
class CellText {
  /** Without a digit: a calculation with it is an error in every spreadsheet program. "2025" is 2025 there. */
  readonly isWord: boolean;
  constructor(
    readonly text: string,
    readonly column: number,
    readonly number: number | FormulaError,
    /** A number written in a column that is not one for numbers: SUM counts it too. */
    readonly isNumber = false,
    /** The header of a column is 0, also when it is a year. */
    readonly isHeader = false
  ) {
    this.isWord = !/\d/.test(text);
  }
}

type Scalar = number | string | boolean | null | FormulaError | CellText;
/** The cells of a reference; columns are 0-based, rows are the spreadsheet's row numbers (1 = header). */
interface CellRange {
  readonly fromCol: number;
  readonly toCol: number;
  readonly fromRow: number;
  readonly toRow: number;
}
type Operand = Scalar | CellRange;
/** What a function made of a column down to a row, so the next row of a running total does not start again at the top. */
interface RunningTotal {
  readonly toRow: number;
  readonly count: number;
  readonly total: number;
}

const NUMERIC_TYPES: ReadonlySet<SheetColumn["type"]> = new Set(["number", "currency", "percent", "formula"]);
/** 1954-10-03. A smaller result in a date column is a number of days, not a day. */
const FIRST_COMPUTED_DAY = 20_000;
/** 9999-12-31, the last day that spreadsheet programs know. */
const LAST_DAY = 2_958_465;
/** After this many cells read for one tab the rest of its formulas is left to the spreadsheet program. */
const MAX_READS = 50_000_000;
/** Excel takes at most this many characters in one cell. */
export const MAX_CELL_TEXT = 32_767;
/**
 * The characters that the texts made by the formulas of a workbook take in its page. The page holds each of them three
 * times, so they add 60 MB at most. After that, joined texts are left to the spreadsheet program.
 */
const MAX_MADE_TEXT = 20_000_000;
const PENDING = 1;
const OPEN = 2;

/**
 * Evaluate every live formula in a tab and return the computed grid. Pure: the same tab always yields the same
 * evaluated cells (the provable, re-verifiable property). With `errorsAreEmpty` the formulas that read a cell with an
 * error read an empty cell, so only a formula that is broken itself has an error; a circle has no such cell, so it is an
 * error in all that read it. The formulas make texts of `maxMadeText` characters at most.
 */
export function evaluateSheet(tab: SheetTab, errorsAreEmpty = false, maxMadeText = MAX_MADE_TEXT): EvaluatedSheet {
  const width = tab.columns.length;
  const height = tab.rows.length;
  const grid = tab.rows.map((row) => Array.from({ length: width }, (_, c) => plainCell(row[c])));

  // The formula of each cell, as tokens: inline "=" cells, then A1 overrides win. What is no formula stays its text.
  const formulas = new Map<number, readonly Token[]>();
  const addFormula = (row: number, col: number, source: string): void => {
    const tokens = parseFormula(source);
    if (tokens !== undefined) formulas.set(row * width + col, tokens);
    else {
      formulas.delete(row * width + col);
      grid[row]![col] = source;
    }
  };
  for (let r = 0; r < height; r += 1) {
    for (let c = 0; c < width; c += 1) {
      const cell = grid[r]![c]!;
      if (typeof cell !== "string") continue;
      if (cell.startsWith("=")) addFormula(r, c, cell);
      else if (cell.startsWith("'=")) grid[r]![c] = cell.slice(1); // the quote says that it is text, as in Excel
    }
  }
  for (const [a1, text] of Object.entries(tab.formulas ?? {})) {
    const at = parseA1(a1);
    if (at !== undefined && at.row < height && at.col < width) addFormula(at.row, at.col, text.startsWith("=") ? text : `=${text}`);
  }

  // What each cell is to a formula, by column with the header on top, and which formulas still wait for their result.
  const columns: SheetColumn[] = [];
  const columnNumbers: (ColumnNumbers | undefined)[] = [];
  const values: Scalar[][] = [];
  const state: Uint8Array[] = [];
  const firstUnfinished: number[] = tab.columns.map(() => 0); // the row above which every formula of a column has its result
  const dates = new Map<number, WrittenDate>();
  tab.columns.forEach((column, c) => {
    const isFormula = (_: unknown, r: number): boolean => formulas.has(r * width + c);
    const literals = grid.map((row, r) => (isFormula(row, r) ? null : row[c]!));
    state.push(Uint8Array.from([0, ...literals.map((_, r) => (isFormula(_, r) ? PENDING : 0))]));
    if (column.type === "date") {
      literals.forEach((cell, r) => {
        const date = typeof cell === "string" ? readDate(cell) : undefined;
        if (date !== undefined) dates.set(r * width + c, date);
      });
    }
    const isNumeric = NUMERIC_TYPES.has(column.type);
    // The texts of any other column only matter to the formulas.
    const numbers = isNumeric || formulas.size > 0 ? readColumnNumbers(isNumeric ? column : { header: column.header, type: "number" }, literals) : undefined;
    columnNumbers.push(numbers);
    columns.push(isNumeric ? withShownDecimals(column, numbers!.unit, numbers!.values) : column);
    values.push([
      column.header ? new CellText(String(column.header), c, 0, false, true) : null,
      ...literals.map((cell, r): Scalar => {
        const number = dates.get(r * width + c)?.serial ?? numbers?.values[r];
        if (typeof cell !== "string") return isNumeric ? (number ?? cell) : cell;
        if (number !== undefined && (isNumeric || dates.has(r * width + c))) return number;
        // "7 EUR" and "192.168.100.200" were no numbers in 1.9.0, and nobody said that this column has numbers.
        if (number === undefined || coerceNumber(cell) === undefined) return new CellText(cell, c, countsAs(cell, wordIn(column)));
        return new CellText(cell, c, number, true);
      })
    ]);
  });

  /** The columns with TRUE or FALSE that a sum counted. */
  const truthsCounted = new Set<number>();
  /** The cells a range names, column by column; cells outside of the grid are empty. In a sum, TRUE is 1 and FALSE is 0. */
  let reads = 0;
  const readRange = (range: CellRange, inSum = false): Scalar[] => {
    if (reads > MAX_READS) return [UNCOMPUTED];
    const columnsRead = values.slice(range.fromCol, range.toCol + 1).map((column, i) => {
      const read = column.slice(range.fromRow - 1, range.toRow);
      if (!inSum || !read.some((cell) => typeof cell === "boolean")) return read;
      truthsCounted.add(range.fromCol + i);
      return read.map((cell) => (typeof cell === "boolean" ? Number(cell) : cell));
    });
    const cells = columnsRead.length === 1 ? columnsRead[0]! : columnsRead.flat();
    reads += cells.length;
    return cells;
  };
  const running = new Map<string, RunningTotal>();

  /** The formulas a formula reads that have no result yet. */
  function* waitingFor(tokens: readonly Token[]): Generator<number> {
    for (const token of tokens) {
      if (token.kind !== "ref" || token.sheet !== undefined) continue;
      for (let c = token.range.fromCol; c <= Math.min(token.range.toCol, width - 1); c += 1) {
        while (state[c]![firstUnfinished[c]!] === 0) firstUnfinished[c]! += 1;
        for (let r = Math.max(token.range.fromRow - 1, firstUnfinished[c]!); r < Math.min(token.range.toRow, height + 1); r += 1) {
          if (state[c]![r]! > 0) yield (r - 1) * width + c;
        }
      }
    }
  }

  const errors = new Map<number, FormulaError>();
  const setState = (key: number, next: number): void => {
    state[key % width]![Math.floor(key / width) + 1] = next;
  };
  const isOpen = (key: number): boolean => state[key % width]![Math.floor(key / width) + 1] === OPEN;
  let textLeft = maxMadeText;
  /** The texts that formulas counted or left out, and those that left a formula without a value. */
  const textsRead = new Set<CellText>();
  const textsWithoutValue = new Set<CellText>();
  const fileFormulas = new Map<number, string>();
  const finish = (key: number, made: Scalar): void => {
    const column = columns[key % width]!;
    const text = plainText(made);
    const tooLong = typeof text === "string" && (textLeft < 0 || text.length > MAX_CELL_TEXT || (textLeft -= lengthInPage(text)) < 0);
    let result = tooLong ? UNCOMPUTED : made;
    if (typeof result === "string") result = new CellText(result, key % width, countsAs(result, wordIn(column)));
    if (result instanceof CellText && result.isNumber && NUMERIC_TYPES.has(column.type)) {
      textsRead.add(result);
      result = result.number;
    }
    const isError = result instanceof FormulaError && result !== UNCOMPUTED;
    if (isError) errors.set(key, result as FormulaError);
    const isEmpty = isError && errorsAreEmpty && (result as FormulaError).token !== CIRCLE;
    values[key % width]![Math.floor(key / width) + 1] = isEmpty ? null : (result ?? 0); // a formula that names a blank cell shows 0
    setState(key, 0);
  };
  const compute = (key: number): void => {
    const tokens = formulas.get(key)!;
    const evaluation = new Evaluation(tokens, readRange, running, key % width, textsRead);
    const made = evaluation.run();
    finish(key, made);
    if (made === UNCOMPUTED) for (const text of evaluation.withoutValue) textsWithoutValue.add(text);
    else if (evaluation.words.size > 0) fileFormulas.set(key, formulaText(tokens, evaluation.words));
  };
  // Each formula after the ones it reads. The waiting ones are a list, not a recursion: ten thousand rows that each
  // read the next one are one long chain.
  for (const start of formulas.keys()) {
    const chain = isPending(start) ? [open(start)] : [];
    while (chain.length > 0) {
      const { key, waiting } = chain.at(-1)!;
      const next = waiting.next();
      if (next.done === true) {
        compute(key);
        chain.pop();
      } else if (isOpen(next.value)) {
        finish(key, new FormulaError(CIRCLE));
        chain.pop();
      } else {
        chain.push(open(next.value));
      }
    }
  }
  function isPending(key: number): boolean {
    return state[key % width]![Math.floor(key / width) + 1] === PENDING;
  }
  function open(key: number): { key: number; waiting: Generator<number> } {
    setState(key, OPEN);
    return { key, waiting: waitingFor(formulas.get(key)!) };
  }

  const rows = grid.map((row, r) =>
    row.map((raw, c): EvaluatedCell => {
      const key = r * width + c;
      const value = errors.get(key) ?? plainText(values[c]![r + 1]!);
      const tokens = formulas.get(key);
      const date = dates.get(key);
      if (date !== undefined) return { raw, value: raw, date, numeric: false };
      if (tokens === undefined) return { raw, value: value as CellValue, numeric: typeof value === "number" };
      const formula = formulaText(tokens);
      if (value === UNCOMPUTED) return { raw, value: null, formula, uncomputed: true, numeric: false };
      const fileFormula = fileFormulas.get(key);
      const source = { raw, formula, ...(fileFormula !== undefined ? { fileFormula } : {}) };
      if (value instanceof FormulaError) {
        return { ...source, value: value.token, error: value.token, numeric: false };
      }
      if (tab.columns[c]!.type === "date" && typeof value === "number" && value >= FIRST_COMPUTED_DAY && value <= LAST_DAY) {
        return { ...source, value: isoDate(value), date: { serial: cleanFloat(value), format: "yyyy-mm-dd" }, numeric: false };
      }
      return { ...source, value, numeric: typeof value === "number" };
    })
  );
  return { columns, rows, ...notesOf(columns, columnNumbers, textsRead, textsWithoutValue, truthsCounted) };
}

/** What a reader has to know about each column: one sentence at most, the most important one. */
function notesOf(
  columns: readonly SheetColumn[],
  columnNumbers: readonly (ColumnNumbers | undefined)[],
  textsRead: Iterable<CellText>,
  textsWithoutValue: Iterable<CellText>,
  truthsCounted: ReadonlySet<number>
): Pick<EvaluatedSheet, "notes" | "doubts"> {
  const notes: string[] = [];
  const doubts: string[] = [];
  const byColumn = (texts: Iterable<CellText>): CellText[][] => {
    const lists = columns.map((): CellText[] => []);
    for (const text of texts) lists[text.column]!.push(text);
    return lists;
  };
  const [readBy, withoutValueBy] = [byColumn(textsRead), byColumn(textsWithoutValue)];
  columns.forEach((column, c) => {
    const read = readBy[c]!;
    const withoutValue = withoutValueBy[c]!.map(({ text }) => text);
    const isRead = NUMERIC_TYPES.has(column.type) || read.length + withoutValue.length > 0;
    const { otherMoney = [], isMixed = false, doubtful = [] } = (isRead && columnNumbers[c]) || {};
    const counted = read.filter((text) => text.isNumber).map(({ text }) => text);
    if (otherMoney.length > 0) {
      const why = isMixed ? "one of several currencies in this column" : "in another currency";
      notes.push(`${column.header}: ${inNote(otherMoney[0]!)} is ${why}, so it stays text and sums leave it out.${withoutValue.length > 0 ? " A formula that calculates with such a text has no value here." : ""} Give each currency its own column to count it.${andMore(otherMoney)}`);
    } else if (withoutValue.length > 0) {
      notes.push(`${column.header}: ${inNote(withoutValue[0]!)} is text, so a formula that calculates with it has no value here. Enter a plain number, or a date such as 2025-04-03.${andMore(withoutValue)}`);
    } else if (doubtful.length > 0) {
      const more = doubtful.length > 1 ? ` ${doubtful.length - 1} more in this column can be read in two ways.` : "";
      doubts.push(`${column.header}: ${doubtful[0]}. Enter it as a number to be sure.${more}`);
    } else if (counted.length > 0) {
      doubts.push(`${column.header}: ${inNote(counted[0]!)} is a number written as text. The formulas here count it, but a spreadsheet program may leave it out. Give the column the type "number" to be sure.${andMore(counted)}`);
    } else if (truthsCounted.has(c)) {
      doubts.push(`${column.header}: The sums here count TRUE as 1 and FALSE as 0, but a spreadsheet program may leave them out. Enter 1 and 0 to be sure.`);
    }
  });
  return { notes, doubts };
}

/** What a text is in a calculation: what "200 (est.)" or a written date is there depends on the program and its language. */
function countsAs(text: string, word: 0 | FormulaError): number | FormulaError {
  if (/^[-+]?\d+$/.test(text.trim())) return Number(text);
  return /\d/.test(text) ? UNCOMPUTED : word;
}

/** "TBD" in a column of dates is not the day 0. */
function wordIn(column: SheetColumn): 0 | FormulaError {
  return column.type === "date" ? UNCOMPUTED : 0;
}

function plainText(value: Scalar): Exclude<Scalar, CellText> {
  return value instanceof CellText ? value.text : value;
}

/**
 * Evaluate tabs of a workbook. Each tab has the same share of the text a workbook can make, so a tab has the same values
 * in the page and in every file, also when it is exported alone.
 */
export function evaluateTabs(spec: SheetSpec, tabs: readonly SheetTab[] = spec.sheets): EvaluatedSheet[] {
  return tabs.map((tab) => evaluateSheet(tab, false, MAX_MADE_TEXT / spec.sheets.length));
}

/** A cell as the engine reads it; a value that is no cell value, from a spec that nobody checked, is its text. */
function plainCell(cell: CellValue | undefined): CellValue {
  if (cell === undefined || cell === "") return null;
  return typeof cell === "object" && cell !== null ? String(cell) : cell;
}

/** How long a text is in HTML, where each of & < > " ' takes up to six characters. */
function lengthInPage(text: string): number {
  return text.length + 5 * (text.split(/[&<>"']/).length - 1);
}

/** The column with the unit found in its cells and, for amounts, cents when an amount has cents. */
function withShownDecimals(column: SheetColumn, unit: string | undefined, numbers: readonly (number | undefined)[]): SheetColumn {
  const cents = column.type === "currency" && numbers.some((value) => value !== undefined && !Number.isInteger(value));
  return {
    ...column,
    ...(unit !== undefined ? { unit } : {}),
    ...(column.decimals === undefined && cents ? { decimals: 2 } : {})
  };
}

function andMore(texts: readonly string[]): string {
  return texts.length > 1 ? ` The same holds for ${texts.length - 1} more in this column.` : "";
}

/**
 * What a reader of the whole workbook has to know: what the spec says about its data, then the notes of each tab.
 * Without `all` only what changes a sum: what was left out and what is not counted, for the end of a CSV file.
 */
export function workbookNotes(spec: SheetSpec, evaluated: readonly EvaluatedSheet[], all = false): string[] {
  const notesOf = (sheet: EvaluatedSheet): readonly string[] => (all ? [...sheet.notes, ...sheet.doubts] : sheet.notes);
  return [...deliverableNotes(all ? spec : { leftOut: spec.leftOut }), ...evaluated.flatMap((sheet, i) => notesOf(sheet).map((note) => `${spec.sheets[i]!.name}: ${note}`))];
}

// ── Formula source → tokens ─────────────────────────────────────────────────────────────────────────────

/** One piece of a formula; `text` is what it is written as. */
type Token = { readonly text: string } & (
  | { readonly kind: "value"; readonly value: number | string | boolean }
  | { readonly kind: "ref"; readonly range: CellRange; readonly sheet?: string }
  | { readonly kind: "func"; readonly name: string }
  | { readonly kind: "op" }
);

/** The functions computed here, with the fewest and the most arguments they take. */
const COMPUTED: ReadonlyMap<string, readonly [number, number]> = new Map([
  ["SUM", [1, 255]], ["AVERAGE", [1, 255]], ["AVG", [1, 255]], ["MIN", [1, 255]], ["MAX", [1, 255]], ["COUNT", [1, 255]],
  ["PRODUCT", [1, 255]], ["ROUND", [1, 2]], ["ABS", [1, 1]], ["IF", [2, 3]], ["IFERROR", [2, 2]]
]);
/**
 * Functions of Excel, LibreOffice and Google Sheets that are written into the file for that program to compute. A list
 * and not "every name": a formula can hold what a person or a web page wrote, and WEBSERVICE, HYPERLINK, IMAGE or
 * IMPORTDATA send the sheet's values out. Excel also wants to repair a file with a wrong number of arguments.
 */
const PASSED_ON: ReadonlyMap<string, readonly [number, number]> = new Map(
  Object.entries({
    "0-0": "PI TODAY NOW NA",
    "0-1": "ROW COLUMN",
    "1-1":
      "N NOT ISBLANK ISERROR ISNA ISNUMBER ISTEXT INT SQRT EXP LN LOG10 SIGN SIN COS TAN YEAR MONTH DAY HOUR MINUTE SECOND DATEVALUE LEN TRIM UPPER LOWER PROPER VALUE ROWS COLUMNS COUNTBLANK",
    "1-2": "TRUNC LOG LEFT RIGHT WEEKDAY WEEKNUM IRR",
    "1-255": "AND OR XOR COUNTA AVERAGEA SUMPRODUCT MEDIAN MODE STDEV STDEVP VAR VARP GCD LCM CONCATENATE CONCAT STDEV.S STDEV.P VAR.S VAR.P",
    "2-2": "IFNA COUNTIF LARGE SMALL PERCENTILE QUARTILE CORREL ROUNDUP ROUNDDOWN CEILING FLOOR MOD POWER QUOTIENT MROUND EDATE EOMONTH TEXT REPT DAYS",
    "2-3": "SUMIF AVERAGEIF RANK MATCH LOOKUP NETWORKDAYS WORKDAY FIND SEARCH",
    "2-4": "INDEX",
    "2-255": "CHOOSE SUBTOTAL NPV COUNTIFS IFS",
    "3-3": "DATE TIME MID DATEDIF SLN XNPV",
    "3-4": "VLOOKUP HLOOKUP SUBSTITUTE",
    "3-5": "PMT PV FV NPER OFFSET",
    "3-6": "RATE XLOOKUP",
    "3-255": "SUMIFS AVERAGEIFS MAXIFS MINIFS SWITCH TEXTJOIN",
    "4-4": "REPLACE",
    "4-6": "IPMT PPMT"
  }).flatMap(([range, names]) => {
    const [least, most] = range.split("-").map(Number) as [number, number];
    return names.split(" ").map((name): [string, [number, number]] => [name, [least, most]]);
  })
);
/** Functions newer than the file format; Excel only knows them in a file with this prefix. */
const NEWER = /^(?:CONCAT|IFS|IFNA|MAXIFS|MINIFS|SWITCH|TEXTJOIN|XLOOKUP|XOR|DAYS|(?:STDEV|VAR)\.[SP])$/;

const TOKEN = new RegExp(
  [
    `("(?:[^"]|"")*")`, // 1 text
    `((?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?)(?![\\p{L}\\p{N}_.])`, // 2 number
    `(?:('(?:[^']|'')+'|[\\p{L}_][\\p{L}\\p{N}_.]*)!)?` + // 3 tab
      `(?:([A-Za-z]{1,3})([1-9]\\d{0,6})(?:\\s*:\\s*([A-Za-z]{1,3})([1-9]\\d{0,6}))?|([A-Za-z]{1,3})\\s*:\\s*([A-Za-z]{1,3}))(?![\\p{L}\\p{N}_.(!:])`, // 4-9 cells
    `([A-Za-z][A-Za-z0-9.]*)\\s*\\(`, // 10 function
    `(TRUE|FALSE)(?![\\p{L}\\p{N}_.(!])`, // 11 truth value
    `(<>|<=|>=|[-+*/^(),%&=<>])` // 12 operator
  ].join("|"),
  "iuy"
);
const LAST_COLUMN = letterToColumn("XFD");
const LAST_ROW = 1_048_576;
/** Excel refuses a file with a longer formula, with more brackets inside each other or with a longer text in quotes. */
const MAX_FORMULA_LENGTH = 8_192;
const MAX_FORMULA_DEPTH = 64;
const MAX_QUOTED_TEXT = 255;

/** The tokens of a formula (with its leading "="), or undefined when no spreadsheet would take it as one. */
export function parseFormula(source: string): readonly Token[] | undefined {
  const tokens: Token[] = [];
  const body = sanitizeFormula(source).slice(1);
  let at = 0;
  while (at < body.length) {
    if (/\s/.test(body[at]!)) {
      at += 1;
      continue;
    }
    TOKEN.lastIndex = at;
    const match = TOKEN.exec(body);
    if (match === null) return undefined;
    const token = toToken(match);
    if (token === undefined) return undefined;
    tokens.push(token);
    at = TOKEN.lastIndex;
  }
  try {
    // A run over empty cells only checks the shape.
    const check = new Evaluation(tokens, () => [], new Map(), 0, new Set());
    check.run();
    for (const at of check.shortRounds.reverse()) tokens.splice(at, 0, { kind: "op", text: "," }, { kind: "value", text: "0", value: 0 });
    return tokens;
  } catch {
    return undefined;
  }
}

function toToken(match: RegExpExecArray): Token | undefined {
  const [text, quoted, number, tab, col, row, toCol, toRow, wholeCol, wholeToCol, name, truth] = match;
  if (quoted !== undefined) return { kind: "value", text, value: quoted.slice(1, -1).replace(/""/g, '"') };
  if (number !== undefined) return { kind: "value", text, value: Number(number) };
  if (truth !== undefined) return { kind: "value", text, value: truth.toUpperCase() === "TRUE" };
  if (name !== undefined) return { kind: "func", text: `${name.toUpperCase()}(`, name: name.toUpperCase() };
  const from = col ?? wholeCol;
  if (from === undefined) return { kind: "op", text };
  const cols = [letterToColumn(from), letterToColumn(toCol ?? wholeToCol ?? from)].sort((a, b) => a - b) as [number, number];
  const rows = row === undefined ? [1, LAST_ROW] : [Number(row), Number(toRow ?? row)].sort((a, b) => a - b);
  if (cols[1] > LAST_COLUMN || rows[1]! > LAST_ROW) return undefined;
  return {
    kind: "ref",
    text: text.slice(tab === undefined ? 0 : tab.length + 1).toUpperCase().replace(/\s/g, ""),
    range: { fromCol: cols[0], toCol: cols[1], fromRow: rows[0]!, toRow: rows[1]! },
    ...(tab !== undefined ? { sheet: tab.startsWith("'") ? tab.slice(1, -1).replace(/''/g, "'") : tab } : {})
  };
}

/**
 * Make a formula string parseable by the engine WITHOUT changing its computed meaning: ensure a leading "=",
 * drop `$` absolute markers, and map `;` argument separators to `,`, outside of texts and tab names in quotes. These
 * are the syntactic differences of a well-intentioned formula, and fixing them keeps the formula LIVE.
 */
export function sanitizeFormula(source: string): string {
  const trimmed = source.trim();
  const body = trimmed.startsWith("=") ? trimmed.slice(1) : trimmed;
  const parts = body.split(/("(?:[^"]|"")*"|'(?:[^']|'')*')/); // every second part is in quotes
  return `=${parts.map((part, i) => (i % 2 === 1 ? part : part.replaceAll("$", "").replaceAll(";", ","))).join("")}`;
}

/** The formula as text, without the leading "="; N() makes a word 0 in every spreadsheet program. */
function formulaText(tokens: readonly Token[], words: ReadonlySet<CellRange> = new Set()): string {
  return tokens
    .map((token) => {
      if (token.kind !== "ref") return token.text;
      if (token.sheet !== undefined) return `${quoteTab(token.sheet)}!${token.text}`;
      return words.has(token.range) ? `N(${token.text})` : token.text;
    })
    .join("");
}

function quoteTab(name: string): string {
  return `'${name.replace(/'/g, "''")}'`;
}

/**
 * The formula as Excel reads it from a file, without the leading "=". `fileTabName` gives the name a tab has in the file;
 * a formula that names a tab the file does not have, or that is over a limit of Excel, gives undefined, because Excel
 * would want to repair the file.
 */
export function formulaForFile(formula: string, fileTabName: (tab: string) => string | undefined): string | undefined {
  const parts: string[] = [];
  let depth = 0;
  for (const token of parseFormula(`=${formula}`) ?? []) {
    if (token.kind === "func" || token.text === "(") depth += 1;
    else if (token.kind === "op" && token.text === ")") depth -= 1;
    if (depth > MAX_FORMULA_DEPTH) return undefined;
    if (token.kind === "value" && (String(token.value).length > MAX_QUOTED_TEXT || token.value === Number.POSITIVE_INFINITY)) return undefined;
    if (token.kind === "ref" && token.sheet !== undefined) {
      const name = fileTabName(token.sheet);
      if (name === undefined) return undefined;
      parts.push(`${quoteTab(name)}!${token.text}`);
    } else if (token.kind === "func") {
      parts.push(token.name === "AVG" ? "AVERAGE(" : NEWER.test(token.name) ? `_xlfn.${token.text}` : token.text);
    } else {
      parts.push(token.text);
    }
  }
  const text = parts.join("");
  return text.length > MAX_FORMULA_LENGTH ? undefined : text;
}

// ── Recursive-descent evaluator ─────────────────────────────────────────────────────────────────────────

/** The operators from the weakest to the strongest; each level works from left to right, also "^" as in Excel. */
const LEVELS: readonly (readonly string[])[] = [["=", "<>", "<", ">", "<=", ">="], ["&"], ["+", "-"], ["*", "/"], ["^"]];

/** One run over a formula. Errors are values, as in a spreadsheet; only a source that is no formula throws. */
class Evaluation {
  /** Where a ROUND with one argument closes. Excel asks for the second one. */
  readonly shortRounds: number[] = [];
  /** The references to a header or to a cell with a word that counted as 0. */
  readonly words = new Set<CellRange>();
  /** The texts that this formula cannot calculate with. */
  readonly withoutValue: CellText[] = [];
  private pos = 0;
  /** Inside of the first argument of IFERROR, which asks for the error that a spreadsheet gives for a word. */
  private asksForErrors = false;

  constructor(
    private readonly tokens: readonly Token[],
    private readonly readRange: (range: CellRange, inSum?: boolean) => Scalar[],
    private readonly running: Map<string, RunningTotal>,
    private readonly column: number,
    private readonly textsRead: Set<CellText>
  ) {}

  run(): Scalar {
    const result = this.scalar(this.binary(0));
    if (this.pos !== this.tokens.length) throw new SyntaxError("not a formula");
    return typeof result === "number" && !Number.isFinite(result) ? new FormulaError("#NUM!") : result;
  }

  private take(...ops: readonly string[]): string | undefined {
    const token = this.tokens[this.pos];
    if (token?.kind !== "op" || !ops.includes(token.text)) return undefined;
    this.pos += 1;
    return token.text;
  }

  private expect(op: string): void {
    if (this.take(op) === undefined) throw new SyntaxError("not a formula");
  }

  /** The one value of an operand; a range of several cells has none. */
  private scalar(operand: Operand): Scalar {
    if (!isRange(operand)) return operand;
    if (operand.fromCol !== operand.toCol || operand.fromRow !== operand.toRow) return new FormulaError("#VALUE!");
    return this.readRange(operand)[0] ?? null;
  }

  /** The one value of an operand as a number. */
  private number(operand: Operand): number | FormulaError {
    const value = this.scalar(operand);
    if (value instanceof FormulaError || typeof value === "number") return value;
    if (typeof value !== "string" && !(value instanceof CellText)) return Number(value);
    // N() has no hold on a word that the formula names itself, so that formula is left to the spreadsheet program.
    const text = typeof value === "string" ? new CellText(value, this.column, countsAs(value, UNCOMPUTED)) : value;
    if (text.isWord && this.asksForErrors) return new FormulaError("#VALUE!");
    if (text.isNumber) this.textsRead.add(text);
    if (text.number instanceof FormulaError) this.withoutValue.push(text);
    else if ((text.isWord || text.isHeader) && isRange(operand)) this.words.add(operand);
    return text.number;
  }

  private condition(operand: Operand): boolean | FormulaError {
    const value = this.scalar(operand);
    if (!(value instanceof CellText) || /^(?:true|false)$/i.test(value.text)) return toBoolean(plainText(value));
    const isZero = value.isWord || value.isHeader;
    if (!isZero) this.withoutValue.push(value); // IF("12",…) is an error in Excel and true in LibreOffice
    const number = isZero ? this.number(operand) : UNCOMPUTED;
    return number instanceof FormulaError ? number : number !== 0;
  }

  /** `left op right`; the first error of the two is the result. */
  private calculate(op: string, left: Operand, right: Operand): Scalar {
    if (op === "&" || LEVELS[0]!.includes(op)) {
      const a = plainText(this.scalar(left));
      const b = plainText(this.scalar(right));
      if (a instanceof FormulaError) return a;
      if (b instanceof FormulaError) return b;
      return op === "&" ? joinTexts(toText(a), toText(b)) : compare(op, a, b);
    }
    const a = this.number(left);
    const b = this.number(right);
    if (typeof a !== "number") return a;
    if (typeof b !== "number") return b;
    const result = arithmetic(op, a, b);
    // A number too large to hold is an error where it comes up: 1/10^400 is not 0.
    return typeof result === "number" && !Number.isFinite(result) ? new FormulaError("#NUM!") : result;
  }

  private binary(level: number): Operand {
    const ops = LEVELS[level];
    if (ops === undefined) return this.unary();
    let left = this.binary(level + 1);
    for (let op = this.take(...ops); op !== undefined; op = this.take(...ops)) {
      left = this.calculate(op, left, this.binary(level + 1));
    }
    return left;
  }

  private unary(): Operand {
    const sign = this.take("-", "+");
    if (sign === undefined) return this.percent();
    const operand = this.unary();
    if (sign === "+") return operand;
    const value = this.number(operand);
    return typeof value === "number" ? -value : value;
  }

  private percent(): Operand {
    let operand = this.primary();
    while (this.take("%") !== undefined) operand = this.calculate("/", operand, 100);
    return operand;
  }

  private primary(): Operand {
    const token = this.tokens[this.pos];
    this.pos += 1;
    if (token?.kind === "value") return token.value === Number.POSITIVE_INFINITY ? new FormulaError("#NUM!") : token.value; // 1E400
    if (token?.kind === "ref") return token.sheet !== undefined ? UNCOMPUTED : token.range;
    if (token?.kind === "func") return this.call(token.name);
    if (token?.text !== "(") throw new SyntaxError("not a formula");
    const inner = this.binary(0);
    this.expect(")");
    return inner;
  }

  private call(name: string): Operand {
    const args: Operand[] = [];
    if (this.take(")") === undefined) {
      const askedForErrors = this.asksForErrors;
      do {
        this.asksForErrors = askedForErrors || (name === "IFERROR" && args.length === 0);
        args.push(this.binary(0));
      } while (this.take(",") !== undefined);
      this.asksForErrors = askedForErrors;
      this.expect(")");
    }
    const arity = COMPUTED.get(name) ?? PASSED_ON.get(name);
    if (arity === undefined || args.length < arity[0] || args.length > arity[1]) throw new SyntaxError("not a formula");
    const [first, second, third] = args as [Operand, Operand?, Operand?];
    switch (name) {
      case "ABS": {
        const value = this.number(first);
        return typeof value === "number" ? Math.abs(value) : value;
      }
      case "ROUND": {
        if (second === undefined) this.shortRounds.push(this.pos - 1);
        const value = this.number(first);
        const places = this.number(second ?? 0);
        if (typeof value !== "number") return value;
        return typeof places === "number" ? roundHalfUp(value, Math.trunc(places)) : places;
      }
      case "IF": {
        const condition = this.condition(first);
        if (typeof condition !== "boolean") return condition;
        return condition ? second! : (third ?? false);
      }
      case "IFERROR": {
        const value = this.scalar(first);
        return value instanceof FormulaError && value !== UNCOMPUTED ? second! : first;
      }
      default:
        return COMPUTED.has(name) ? this.aggregate(name, args) : UNCOMPUTED;
    }
  }

  /** SUM and its family: the numbers of every range (empty cells and other texts are passed over) and every value. */
  private aggregate(name: string, args: readonly Operand[]): Scalar {
    const join = JOIN.get(name) ?? JOIN.get("SUM")!;
    const [only] = args;
    const column = args.length === 1 && isRange(only!) && only.fromCol === only.toCol ? only : undefined;
    const key = `${name} ${column?.fromCol} ${column?.fromRow}`;
    const above = column !== undefined ? this.running.get(key) : undefined;
    const rest = column !== undefined && above !== undefined && above.toRow <= column.toRow ? above : undefined;
    let { count, total } = rest ?? { count: 0, total: 0 };
    for (const arg of rest !== undefined ? [{ ...column!, fromRow: rest.toRow + 1 }] : args) {
      if (typeof arg === "string") return UNCOMPUTED; // SUM("5") is 5 in Excel and an error in LibreOffice
      for (const cell of isRange(arg) ? this.readRange(arg, true) : [this.number(arg)]) {
        if (cell instanceof CellText && !cell.isWord) this.textsRead.add(cell);
        const number = cell instanceof CellText && cell.isNumber ? cell.number : cell;
        if (typeof number === "number") {
          total = count === 0 ? number : join(total, number);
          count += 1;
        } else if (number instanceof FormulaError && (name !== "COUNT" || number === UNCOMPUTED)) return number;
      }
    }
    if (column !== undefined) this.running.set(key, { toRow: column.toRow, count, total });
    if (name === "COUNT") return count;
    if (!Number.isFinite(total)) return new FormulaError("#NUM!");
    if (name !== "AVERAGE" && name !== "AVG") return total;
    return count === 0 ? new FormulaError("#DIV/0!") : total / count;
  }
}

/** How SUM and its family put two numbers together; without any number the result is 0. */
const JOIN: ReadonlyMap<string, (a: number, b: number) => number> = new Map([
  ["SUM", (a: number, b: number) => a + b],
  ["PRODUCT", (a: number, b: number) => a * b],
  ["MIN", (a: number, b: number) => Math.min(a, b)],
  ["MAX", (a: number, b: number) => Math.max(a, b)]
]);

function isRange(operand: Operand): operand is CellRange {
  return typeof operand === "object" && operand !== null && !(operand instanceof FormulaError) && !(operand instanceof CellText);
}

function arithmetic(op: string, a: number, b: number): Scalar {
  switch (op) {
    case "+":
    case "-": {
      const result = op === "+" ? a + b : a - b;
      // What is left of 0.3 - 0.1 - 0.2 is the noise of binary fractions; spreadsheets show 0.
      return Math.abs(result) < Math.abs(a) * 1e-15 ? 0 : result;
    }
    case "*":
      return a * b;
    case "/":
      return b === 0 ? new FormulaError("#DIV/0!") : a / b;
    default: {
      // Excel and LibreOffice give different answers for 0^0, a root of a negative number and a result too small to hold.
      const result = Math.pow(a, b);
      return (a === 0 ? b <= 0 : result === 0) || Number.isNaN(result) ? UNCOMPUTED : result;
    }
  }
}

function compare(op: string, left: Scalar, right: Scalar): Scalar {
  // A blank cell equals 0, "" and FALSE.
  const a = left ?? emptyLike(right);
  const b = right ?? emptyLike(left);
  let order: number;
  if (typeof a === "number" && typeof b === "number") order = Math.sign(cleanFloat(a) - cleanFloat(b));
  else if (typeof a === "string" && typeof b === "string") {
    order = a.toLowerCase() === b.toLowerCase() ? 0 : Number.NaN;
    if (Number.isNaN(order) && op !== "=" && op !== "<>") return UNCOMPUTED; // the order of words depends on the language
  } else if (typeof a === typeof b) order = Number(a) - Number(b);
  else if (typeof a === "boolean" || typeof b === "boolean") return UNCOMPUTED; // TRUE is more than a text in Excel and 1 in LibreOffice
  else order = typeof a === "string" ? 1 : -1; // every text is more than every number
  if (op === "=") return order === 0;
  if (op === "<>") return order !== 0;
  if (op === "<=") return order <= 0;
  if (op === ">=") return order >= 0;
  return op === "<" ? order < 0 : order > 0;
}

function emptyLike(other: Scalar): Scalar {
  return typeof other === "string" ? "" : typeof other === "boolean" ? false : 0;
}

function toBoolean(value: Scalar): boolean | FormulaError {
  if (typeof value !== "string") return value instanceof FormulaError ? value : Boolean(value);
  if (/^(?:true|false)$/i.test(value)) return value.toLowerCase() === "true";
  return /\d/.test(value) ? UNCOMPUTED : new FormulaError("#VALUE!");
}

/** `left & right`. Rows that each double the text above them would soon hold more than a string can. */
function joinTexts(left: string | undefined, right: string | undefined): Scalar {
  if (left === undefined || right === undefined || left.length + right.length > MAX_CELL_TEXT) return UNCOMPUTED;
  return left + right;
}

/** A value as "&" writes it; undefined for a number that each spreadsheet program writes in its own way ("1E+20"). */
function toText(value: Scalar): string | undefined {
  if (typeof value !== "number") return typeof value === "boolean" ? String(value).toUpperCase() : String(value ?? "");
  const size = Math.abs(value);
  if (size !== 0 && (size < 1e-10 || size > 1e15)) return undefined;
  const [digits, zeros] = String(cleanFloat(size)).split("e-"); // 1.5e-7 is written 0.00000015
  const text = zeros === undefined ? digits! : `0.${"0".repeat(Number(zeros) - 1)}${digits!.replace(".", "")}`;
  return value < 0 ? `-${text}` : text;
}
