/**
 * The width-aware receipt primitive.
 *
 * Every slash-command receipt in the chat surface is emitted as ALIGNED plain text — a leading
 * indent, a label column, then a value made of `key=value` atoms and `·`-separated clauses
 * (`status-formatters.ts`, `connection-surface.ts`, `readiness-surface.ts`, …). Those strings reach
 * Ink as one `<Text wrap="wrap">`, and Ink hands them to `wrap-ansi` with `hard: true`, which knows
 * nothing about the alignment: at 80 columns a continuation lands at the transcript's own column 2,
 * detached from its row, and a long token is cut mid-word. `keymap=default` on its own at the far
 * left reads as a new row, not as the tail of `operator`.
 *
 * This module wraps such a line the way the receipt means it: the continuation hangs under the VALUE
 * column, whitespace runs that carry column alignment survive on the first physical line, a
 * whitespace-delimited atom (`inspect=/route`, a path, a `/command`) is never broken unless it alone
 * cannot fit, and prose wraps at word boundaries under the same indent.
 *
 * Pure and width-parameterised, so it is testable at any terminal width and shared by every receipt
 * surface through one renderer (`components/ReceiptBlock.tsx`) rather than four local patches.
 */

/** Below this a "wrap" is meaningless — the caller gets the line back untouched. */
const MIN_USABLE_WIDTH = 8;

/**
 * A hanging indent is only worth having if it leaves a readable value column. Under this many cells
 * the continuation falls back to the line's own indent, which is still aligned and still readable.
 */
const MIN_VALUE_WIDTH = 24;

/** Longest label a single-space `label: value` row may have before it reads as prose, not a label. */
const MAX_INLINE_LABEL = 40;

/** `label:` at the head of a row — the `/connect` shape (`Messaging apps: not set up — …`). */
const INLINE_LABEL_RE = /^([^\s:][^:]{0,38}):[^\S\r\n]/u;

/** A run of 2+ spaces: how every column-aligned receipt separates its label from its value. */
const COLUMN_GAP_RE = /[^\S\r\n]{2,}/u;

/**
 * Terminal cell width. Ink measures with `string-width`; this is the same rule for the characters a
 * receipt can hold (ASCII, `·`, box drawing, arrows) and never UNDER-counts a wide glyph, so a
 * wrapped line can not come out wider than the caller's budget.
 */
export function receiptCellWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) continue; // ZWJ + variation selectors
    width += isWideCodePoint(code) ? 2 : 1;
  }
  return width;
}

/** East-Asian Wide/Fullwidth plus the emoji planes — the only things a terminal paints two cells wide. */
function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f300 && code <= 0x1f64f)
    || (code >= 0x1f900 && code <= 0x1f9ff)
    || (code >= 0x20000 && code <= 0x3fffd)
  );
}

/** One whitespace-delimited atom plus the whitespace that preceded it (column alignment is content). */
interface Atom {
  readonly gap: string;
  readonly text: string;
}

/**
 * A glyph that only ever JOINS two clauses — it is never a clause. `/tasks` renders its cockpit row
 * as `workflow <summary> | inspect=… | control=…`, and wrapping it at a whitespace boundary put the
 * bare `|` at the head of the continuation:
 *
 *     workflow no settled workflow route receipt yet | inspect=/route last --json
 *     | control=/route elastic|auto|direct|organism|society
 *
 * A line that opens with a separator reads as a new, empty row. A separator belongs to the clause it
 * follows, so it is glued there and can never lead a line. Only a whitespace-DELIMITED glyph counts:
 * the `|`s inside `elastic|auto|direct` are part of that token and are left alone.
 */
const CLAUSE_SEPARATOR_RE = /^[|·—–─→,;]+$/u;

/**
 * Split a receipt body into atoms, keeping each atom's preceding whitespace run verbatim. A bare
 * clause separator is folded into the atom before it, so no continuation can begin with one.
 */
function splitAtoms(body: string): Atom[] {
  const atoms: Atom[] = [];
  const re = /([^\S\r\n]*)(\S+)/gu;
  for (const match of body.matchAll(re)) {
    const gap = match[1] ?? "";
    const text = match[2] ?? "";
    const previous = atoms[atoms.length - 1];
    if (previous !== undefined && CLAUSE_SEPARATOR_RE.test(text)) {
      atoms[atoms.length - 1] = { gap: previous.gap, text: `${previous.text}${gap}${text}` };
      continue;
    }
    atoms.push({ gap, text });
  }
  return atoms;
}

/** Count of leading spaces/tabs — the row's own indent, which every continuation inherits. */
function leadingIndent(line: string): number {
  const match = /^[^\S\r\n]*/u.exec(line);
  return match === null ? 0 : receiptCellWidth(match[0]);
}

/**
 * The column a wrapped continuation should hang at.
 *
 * Two receipt shapes carry a label; both are recognised from the TEXT alone, so no surface has to
 * declare itself:
 *  - column-aligned (`operator           : effort=…`) — the first run of 2+ spaces ends the label,
 *    and a `: ` immediately after it belongs to the gutter, not the value;
 *  - inline (`Messaging apps: not set up — …`) — a short `label:` followed by one space.
 *
 * Anything else (a sentence, a single-spaced row) hangs at the line's own indent. A label column so
 * wide that it would leave less than {@link MIN_VALUE_WIDTH} cells is abandoned for the same reason.
 */
export function receiptHangingIndent(line: string, width: number): number {
  const indent = leadingIndent(line);
  const body = line.slice(line.length - line.trimStart().length);
  let column = indent;

  const gap = COLUMN_GAP_RE.exec(body);
  if (gap !== null && gap.index > 0) {
    column = indent + receiptCellWidth(body.slice(0, gap.index)) + receiptCellWidth(gap[0]);
    const rest = body.slice(gap.index + gap[0].length);
    const colon = /^:[^\S\r\n]/u.exec(rest);
    if (colon !== null) column += 2;
  } else {
    const framedRule = /^(─+[^\S\r\n])/u.exec(body);
    if (framedRule?.[1] !== undefined) {
      column = indent + receiptCellWidth(framedRule[1]);
    } else {
      const inline = INLINE_LABEL_RE.exec(body);
      // A sentence that merely contains a colon is prose; only a short, single-clause head is a label.
      if (inline !== null && !inline[1]!.includes(". ") && inline[1]!.length <= MAX_INLINE_LABEL) {
        column = indent + receiptCellWidth(inline[1]!) + 2;
      }
    }
  }

  return width - column < MIN_VALUE_WIDTH ? indent : column;
}

/**
 * Wrap ONE receipt line to `width` cells. Returns the physical lines to paint, in order; the first
 * keeps the row's own indent and internal column spacing, every continuation starts at the hanging
 * indent. A line that already fits comes back unchanged, so this is a no-op on the common case.
 */
export function wrapReceiptLine(line: string, width: number): string[] {
  if (width < MIN_USABLE_WIDTH || receiptCellWidth(line) <= width) return [line];

  // Pure horizontal rules and labeled section rules (`── label ──────`) size their trailing `─`
  // fill to the terminal width instead of spilling lone `─` characters onto a continuation row.
  const pureRule = /^([^\S\r\n]*)(─+)$/u.exec(line);
  if (pureRule !== null) {
    const lead = pureRule[1] ?? "";
    const remaining = width - receiptCellWidth(lead);
    if (remaining >= 1) return [`${lead}${"─".repeat(remaining)}`];
  }
  const labeledRule = /^([^\S\r\n]*(─+)[^\S\r\n]+.*\S[^\S\r\n])(─+)$/u.exec(line);
  if (labeledRule !== null) {
    const prefix = labeledRule[1];
    const head = labeledRule[2];
    const tail = labeledRule[3];
    if (prefix !== undefined && head !== undefined && tail !== undefined && tail.length > head.length) {
      const remaining = width - receiptCellWidth(prefix);
      if (remaining >= 1) return [`${prefix}${"─".repeat(remaining)}`];
    }
  }

  const indent = leadingIndent(line);
  const hanging = receiptHangingIndent(line, width);
  const atoms = splitAtoms(line.slice(line.length - line.trimStart().length));
  if (atoms.length === 0) return [line];

  const out: string[] = [];
  const hangPad = " ".repeat(hanging);
  const hangBudget = Math.max(1, width - hanging);
  // `current` is the physical line being filled; `pending` is false until it holds an atom, so the
  // first atom keeps the row's own indent and every later line starts at the hanging column.
  let current = " ".repeat(indent);
  let pending = false;

  for (const atom of atoms) {
    const gap = pending ? atom.gap : "";
    const candidate = `${current}${gap}${atom.text}`;
    if (receiptCellWidth(candidate) <= width) {
      current = candidate;
      pending = true;
      continue;
    }
    if (receiptCellWidth(atom.text) <= hangBudget) {
      // It fits on a line of its own: start one at the hanging column.
      if (pending) out.push(current);
      current = `${hangPad}${atom.text}`;
      pending = true;
      continue;
    }
    // An atom wider than ANY line (a long path, a signature). Break it where we stand rather than
    // flushing first — flushing would leave the label alone on a line with its value below it.
    let chunk = `${current}${gap}`;
    for (const char of atom.text) {
      if (receiptCellWidth(chunk + char) > width && chunk.trimStart().length > 0) {
        out.push(chunk);
        chunk = hangPad;
      }
      chunk += char;
    }
    current = chunk;
    pending = true;
  }
  if (pending) out.push(current);
  return out.length > 0 ? out : [line];
}

/**
 * Wrap a whole receipt (a multi-line message) to `width`. Blank lines survive as blank lines, so the
 * receipt's own vertical rhythm is preserved.
 */
export function wrapReceiptText(text: string, width: number): string[] {
  return text.split("\n").flatMap((line) => (line.trim().length === 0 ? [line] : wrapReceiptLine(line, width)));
}
