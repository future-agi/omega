import type { DOMElement } from "ink";

/**
 * Ink keeps every row it has laid out under the text that was written on it (`rowCache` in patches/ink@6.8.0.patch): the same text gives
 * the same row, and only other rows are laid out sign by sign. A picture that moves has a colour code for nearly every sign, and reading
 * these codes takes ten times as long as working the picture out. Its rows are finished already, so before a frame they are put into that
 * memory, under the text that Ink is about to ask for.
 *
 * Nothing depends on it: a row that is not found there, because something beside the picture has changed too, is laid out as any other.
 */
interface InkRoot extends DOMElement {
  readonly rowCache?: { readonly rows?: Map<string, string> };
}

const CODE = /\u001b\[[\d;]*m/uy;

/** What a row holds behind its first `cells` signs, each one cell wide, and behind the codes that end their colours. */
export function behind(row: string, cells: number): string {
  let at = 0;
  for (let left = cells; left > 0 && at < row.length; ) {
    CODE.lastIndex = at;
    if (row.charCodeAt(at) === 27 && CODE.test(row)) at = CODE.lastIndex;
    else {
      at += (row.codePointAt(at) ?? 0) > 0xffff ? 2 : 1;
      left--;
    }
  }
  return row.slice(at).replace(/^(?:\u001b\[[34]9m)+/u, "");
}

/**
 * Prepares the next frame of a picture at the left edge, `cells` wide, whose rows change from `shown` to `rows`. Each row is a finished
 * one: exactly so wide, and at its end in the terminal's own colours.
 */
export function prepareRows(
  element: DOMElement | null,
  cells: number,
  shown: readonly string[],
  rows: readonly string[],
): void {
  let node: DOMElement | undefined = element ?? undefined;
  while (node !== undefined && node.nodeName !== "ink-root") node = node.parentNode;
  const known = (node as InkRoot | undefined)?.rowCache?.rows;
  if (known === undefined) return;
  const changes = new Map<string, Set<string>>();
  shown.forEach((old, index) => {
    const now = rows[index];
    if (now !== undefined && now !== old)
      changes.set(old, (changes.get(old) ?? new Set()).add(now));
  });
  // Ink names a text by its column, its length and itself, and a row by all its texts from left to right.
  for (const [name, row] of [...known]) {
    const length = /^0:(\d{1,6}):/u.exec(name);
    if (length === null) continue;
    const from = length[0].length,
      to = from + Number(length[1]);
    const next = changes.get(name.slice(from, to));
    if (next === undefined) continue;
    const beside = name.slice(to),
      drawnBeside = behind(row, cells);
    for (const now of next)
      known.set(`0:${now.length}:${now}${beside}`, `${now}${drawnBeside}`.trimEnd());
  }
}
