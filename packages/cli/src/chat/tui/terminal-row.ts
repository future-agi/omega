/**
 * Which row of an element was clicked. A click names a row of the window, but Ink's output stands somewhere above the
 * end of the window, so the terminal is asked where the cursor is: Ink leaves it right below its output.
 */
import type { LayoutNodeLike } from "./hardware-cursor.js";

/** The answer to `ESC[6n`, with or without the ESC that Ink takes away. */
export const CURSOR_REPORT_RE = /^\x1b?\[(\d+);(\d+)R$/u;

export interface ClickTarget {
  /** Counted from 1, as the terminal says it. */
  readonly row: number;
  /** The row of the cursor when it was clicked; undefined: the last one of the window. */
  readonly cursorRow: number | undefined;
}

/** The row inside `node`, counted from 0; below 0 or past its end when the click was beside it. */
export function clickedRow(
  node: LayoutNodeLike | null | undefined,
  target: ClickTarget,
  window: { readonly rows?: number } | undefined,
): number | undefined {
  if (node === null || node === undefined) return undefined;
  let top = 0;
  let height = 0;
  for (
    let current: LayoutNodeLike | null | undefined = node;
    current !== null && current !== undefined;
    current = current.parentNode
  ) {
    top += current.yogaNode?.getComputedTop() ?? 0;
    height = current.yogaNode?.getComputedHeight?.() ?? height;
  }
  const last = target.cursorRow ?? window?.rows ?? 24;
  // An output as high as the window starts at its first row; a lower one ends right above the cursor.
  const first = height >= (window?.rows ?? 24) ? 1 : last - height;
  return target.row - first - top;
}

/** The parts of an Ink element that hold its text. */
interface TextNodeLike extends LayoutNodeLike {
  readonly nodeName?: string;
  readonly nodeValue?: string;
  readonly childNodes?: readonly TextNodeLike[];
}

/** The text drawn in a row (counted from 1) of the own screen, whose first row is the first row of the window. */
export function textInRow(
  root: LayoutNodeLike | null | undefined,
  row: number,
  above = 0,
): string | undefined {
  const node = root as TextNodeLike | null | undefined;
  if (node === null || node === undefined) return undefined;
  const top = above + (node.yogaNode?.getComputedTop() ?? 0);
  if (node.nodeName === "ink-text") {
    const height = node.yogaNode?.getComputedHeight?.() ?? 0;
    return row > top && row <= top + height ? textOf(node) : undefined;
  }
  for (const child of node.childNodes ?? []) {
    const text = textInRow(child, row, top);
    if (text !== undefined) return text;
  }
  return undefined;
}

function textOf(node: TextNodeLike): string {
  return node.nodeValue ?? (node.childNodes ?? []).map(textOf).join("");
}

/** The rows that stay after a run (run-status.ts): a click on them opens the steps. */
export function isClosingRow(text: string | undefined): boolean {
  return (
    text !== undefined &&
    (/^[✓✗!■–] /u.test(text) || /Ctrl\+O all steps|\/steps all steps/u.test(text))
  );
}
