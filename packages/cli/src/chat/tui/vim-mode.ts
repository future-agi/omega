/**
 * K2 — vim mode for the composer (`/vim` toggles it). A PURE modal layer over the existing
 * cursor-aware reducer: insert mode is exactly the normal composer (every existing key keeps
 * working); Esc enters NORMAL mode, where a curated, honest subset of vim motions/operators edits
 * the draft. No fake keys: everything listed here is implemented, nothing else is claimed.
 *
 * Normal-mode surface:
 *   motions   h l  (grapheme) · w b (word) · 0 $ (line start/end)
 *   operators x (delete under cursor) · D (delete to EOL) · dd (delete line) · dw (delete word)
 *   inserts   i a (before/after) · I A (line start/end) · o O (open line below/above)
 *   submit    ⏎ submits the draft (readline vi-mode parity)
 *   editing   arrows · Home/End · ⌃A ⌃E ⌃W ⌃K ⌃U ⌃D ⌃Z · ⌥B ⌥F ⌥⌫ work as in INSERT (they never
 *             type text); ⌫ moves left like `h`
 * Unknown normal-mode keys are swallowed (they must never type text while in NORMAL).
 */

export type VimMode = "insert" | "normal";

export interface VimState {
  readonly mode: VimMode;
  /** A pending operator awaiting its motion (only `d` today: `dd` / `dw`). */
  readonly pendingOp?: "d";
}

export const VIM_INSERT: VimState = { mode: "insert" };
export const VIM_NORMAL: VimState = { mode: "normal" };

/** The minimal key slice vim reads — matches the composer's `ComposerKey` shape. */
interface VimKey {
  readonly return: boolean;
  readonly escape: boolean;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly shift?: boolean;
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
  readonly backspace?: boolean;
  readonly delete?: boolean;
  readonly home?: boolean;
  readonly end?: boolean;
}

/** Composer editing chords that never insert text, so NORMAL hands them to the composer. */
const NORMAL_PASSTHROUGH_CTRL = new Set(["a", "e", "w", "k", "u", "d", "z"]);
const NORMAL_PASSTHROUGH_META = new Set(["b", "f"]);

/** Navigation/editing keys NORMAL leaves to the composer: none of them types text. */
function isNormalPassthrough(input: string, key: VimKey): boolean {
  if (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow || key.home || key.end) {
    return true;
  }
  if (key.ctrl && !key.meta) return NORMAL_PASSTHROUGH_CTRL.has(input);
  if (key.meta && !key.ctrl) return NORMAL_PASSTHROUGH_META.has(input) || key.backspace === true || key.delete === true;
  return false;
}

export interface VimEdit {
  readonly value: string;
  readonly cursor: number;
  /** Return in normal mode submits the draft. */
  readonly submit?: string;
}

export type VimAction =
  | { readonly kind: "state"; readonly vim: VimState }
  | { readonly kind: "edit"; readonly vim: VimState; readonly edit: VimEdit }
  | { readonly kind: "passthrough" } // insert mode → the normal composer path handles the key
  | { readonly kind: "swallow" };

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function graphemeBefore(v: string, c: number): number {
  let prev = 0;
  for (const seg of GRAPHEMES.segment(v)) {
    if (seg.index >= c) break;
    prev = seg.index;
  }
  return prev;
}

function graphemeAfter(v: string, c: number): number {
  for (const seg of GRAPHEMES.segment(v)) {
    const end = seg.index + seg.segment.length;
    if (end > c) return end;
  }
  return v.length;
}

function lineStart(v: string, c: number): number {
  const nl = v.lastIndexOf("\n", c - 1);
  return nl === -1 ? 0 : nl + 1;
}

function lineEnd(v: string, c: number): number {
  const nl = v.indexOf("\n", c);
  return nl === -1 ? v.length : nl;
}

/** Start of the NEXT word (vim `w`): skip the current run, then whitespace. */
function nextWordStart(v: string, c: number): number {
  let i = c;
  while (i < v.length && !/\s/.test(v[i]!)) i += 1;
  while (i < v.length && /\s/.test(v[i]!)) i += 1;
  return i;
}

/** Start of the PREVIOUS word (vim `b`). */
function prevWordStart(v: string, c: number): number {
  let i = c;
  while (i > 0 && /\s/.test(v[i - 1]!)) i -= 1;
  while (i > 0 && !/\s/.test(v[i - 1]!)) i -= 1;
  return i;
}

/** Clamp a NORMAL-mode cursor onto the line (vim parks on the last char, not past it). */
function clampNormal(v: string, c: number): number {
  const le = lineEnd(v, Math.min(c, v.length));
  return Math.max(0, Math.min(c, Math.max(lineStart(v, Math.min(c, v.length)), le === 0 ? 0 : le - 1)));
}

export function applyVimKey(
  vim: VimState,
  value: string,
  cursor: number,
  input: string,
  key: VimKey
): VimAction {
  if (vim.mode === "insert") {
    if (key.escape) {
      // Leaving insert steps the cursor back one grapheme (vim parity), clamped to the line.
      return { kind: "edit", vim: VIM_NORMAL, edit: { value, cursor: clampNormal(value, graphemeBefore(value, cursor)) } };
    }
    return { kind: "passthrough" };
  }

  // NORMAL mode ------------------------------------------------------------------------------
  if (key.escape) {
    return { kind: "state", vim: VIM_NORMAL }; // clears any pending operator
  }
  if (key.return) {
    if (key.shift || key.meta) {
      return { kind: "swallow" };
    }
    return { kind: "edit", vim: VIM_INSERT, edit: { value: "", cursor: 0, submit: value } };
  }
  if (vim.pendingOp === undefined && isNormalPassthrough(input, key)) {
    return { kind: "passthrough" };
  }
  // Ink reports the physical Backspace key as `delete`, so both move left (vim's ⌫), never erase.
  if ((key.backspace || key.delete) && !key.ctrl && !key.meta && vim.pendingOp === undefined) {
    return { kind: "edit", vim, edit: { value, cursor: Math.max(lineStart(value, cursor), graphemeBefore(value, cursor)) } };
  }
  if (key.ctrl || key.meta || input.length === 0) {
    return { kind: "swallow" };
  }

  // Pending `d` operator: dd (line) / dw (word).
  if (vim.pendingOp === "d") {
    if (input === "d") {
      const ls = lineStart(value, cursor);
      const le = lineEnd(value, cursor);
      const cut = value.slice(0, Math.max(0, ls - (ls > 0 && le === value.length ? 1 : 0))) +
        value.slice(le < value.length ? le + 1 : le);
      return { kind: "edit", vim: VIM_NORMAL, edit: { value: cut, cursor: clampNormal(cut, ls) } };
    }
    if (input === "w") {
      const cut = value.slice(0, cursor) + value.slice(nextWordStart(value, cursor));
      return { kind: "edit", vim: VIM_NORMAL, edit: { value: cut, cursor: clampNormal(cut, cursor) } };
    }
    return { kind: "state", vim: VIM_NORMAL }; // unknown motion cancels the operator
  }

  switch (input) {
    // `h` stops at the line start: stepping onto the previous line's `\n` let `x` join the lines.
    case "h": return { kind: "edit", vim, edit: { value, cursor: Math.max(lineStart(value, cursor), graphemeBefore(value, cursor)) } };
    case "l": return { kind: "edit", vim, edit: { value, cursor: clampNormal(value, graphemeAfter(value, cursor)) } };
    case "w": return { kind: "edit", vim, edit: { value, cursor: clampNormal(value, nextWordStart(value, cursor)) } };
    case "b": return { kind: "edit", vim, edit: { value, cursor: prevWordStart(value, cursor) } };
    case "0": return { kind: "edit", vim, edit: { value, cursor: lineStart(value, cursor) } };
    case "$": return { kind: "edit", vim, edit: { value, cursor: clampNormal(value, lineEnd(value, cursor)) } };
    case "x": {
      const end = graphemeAfter(value, cursor);
      // Nothing under the cursor at the end of the draft or on a line break (an empty line, or a
      // cursor an arrow/End left past the last char): `x` must not join two lines.
      if (cursor >= value.length || value[cursor] === "\n") return { kind: "swallow" };
      const cut = value.slice(0, cursor) + value.slice(end);
      return { kind: "edit", vim, edit: { value: cut, cursor: clampNormal(cut, cursor) } };
    }
    case "D": {
      const cut = value.slice(0, cursor) + value.slice(lineEnd(value, cursor));
      return { kind: "edit", vim, edit: { value: cut, cursor: clampNormal(cut, cursor) } };
    }
    case "d": return { kind: "state", vim: { mode: "normal", pendingOp: "d" } };
    case "i": return { kind: "edit", vim: VIM_INSERT, edit: { value, cursor } };
    // On a line break (an empty line, or past the last char) `a` appends on this line, not the next.
    case "a": return { kind: "edit", vim: VIM_INSERT, edit: { value, cursor: value[cursor] === "\n" ? cursor : Math.min(value.length, graphemeAfter(value, cursor)) } };
    case "I": return { kind: "edit", vim: VIM_INSERT, edit: { value, cursor: lineStart(value, cursor) } };
    case "A": return { kind: "edit", vim: VIM_INSERT, edit: { value, cursor: lineEnd(value, cursor) } };
    case "o": {
      const le = lineEnd(value, cursor);
      const next = value.slice(0, le) + "\n" + value.slice(le);
      return { kind: "edit", vim: VIM_INSERT, edit: { value: next, cursor: le + 1 } };
    }
    case "O": {
      const ls = lineStart(value, cursor);
      const next = value.slice(0, ls) + "\n" + value.slice(ls);
      return { kind: "edit", vim: VIM_INSERT, edit: { value: next, cursor: ls } };
    }
    default:
      return { kind: "swallow" };
  }
}

/** The composer hint-row tag while vim mode is enabled. */
export function vimModeHint(vim: VimState): string {
  return vim.mode === "normal" ? (vim.pendingOp === "d" ? "-- NORMAL (d…) --" : "-- NORMAL --") : "-- INSERT --";
}
