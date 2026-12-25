/**
 * A stdout for Ink that sends only the rows of the live region that changed, while the chat works.
 *
 * Outside full-screen mode Ink erases the whole live region and writes it again for every frame, so a spinner
 * that turns costs as much as a new screen. Here each frame is compared with the one before it, and the rows
 * that stay the same are stepped over. Whatever else is written (a settled message, a cleared screen, text from
 * outside the frame) goes through unchanged, and the frame after it is written whole again.
 *
 * That holds only while frames follow each other by themselves ({@link sendChangedRows}): a row that another
 * program wrote over stays wrong until a frame writes all of them, and in a list or an idle chat the frame of the
 * last key may be the last one for a long time.
 */
const ESC = "\u001b";
/**
 * Another program on this terminal, such as a job started with `&`, may have written over the rows or moved them,
 * and nothing tells the chat. So one frame in this time writes all of them again.
 */
const WHOLE_FRAME_MS = 250;

/** Where Ink's frame update starts: the cursor goes from the input to the line below the frame, then each row is erased. */
const ERASE_FRAME =
  /^((?:\u001b\[\?25l)?(?:\u001b\[\d+B)?(?:\u001b\[1G)?)((?:\u001b\[2K\u001b\[1A)*\u001b\[2K\u001b\[G)/u;
const ROW_ERASED = `${ESC}[2K`;
/** A row must stay one row: one that the terminal draws wider than measured is cut, not wrapped. */
const WRAP_OFF = `${ESC}[?7l`;
/** Also part of every way out of the chat, which can cut a frame in two on a slow terminal. */
export const WRAP_ON = `${ESC}[?7h`;
/** Characters that can move the cursor to another row or column. The bell also ends a link. */
const MOVES_CURSOR = /[\u0000-\u0006\u0008\u0009\u000b-\u001a\u001c-\u001f\u007f-\u009f]/u;
/** Moves of the cursor to the input and back, and the marks around a frame: nothing on the screen changes. */
const NO_ROW_CHANGED = /^(?:\u001b\[(?:\?25[lh]|\?2026[lh]|\d*[ABG])|\u000f)*$/u;

let framesFollow = 0;
/** From here on frames come by themselves, several a second, so each may send its changed rows only. Returns what ends that. */
export function sendChangedRows(): () => void {
  framesFollow += 1;
  return () => {
    framesFollow -= 1;
  };
}

interface ShownFrame {
  readonly rows: readonly string[];
  readonly columns: number | undefined;
  readonly lines: number | undefined;
  readonly writtenAt: number;
}

/** The rows that differ, each written in its place. Starts and ends on the line below the frame, as a whole frame does. */
function changedRows(before: readonly string[], rows: readonly string[]): string {
  const down = (count: number): string => (count > 0 ? `${ESC}[${count}B` : "");
  let out = before.length > 0 ? `${ESC}[${before.length}A` : "";
  let same = 0;
  for (const [index, row] of rows.entries()) {
    if (index < before.length && row === before[index]) {
      same += 1;
      continue;
    }
    // Erased first: after a row that fills the terminal, an erase would take its last cell.
    out += `${down(same)}${ROW_ERASED}${row}\n`;
    same = 0;
  }
  return `${out}${down(same)}${rows.length < before.length ? `${ESC}[J` : ""}`;
}

/** `stdout` for Ink's `render()`. Everything but `write` is the stream itself. */
export function changedRowsStdout<T extends NodeJS.WriteStream>(stdout: T): T {
  if (stdout.isTTY !== true) return stdout;
  let shown: ShownFrame | undefined;
  // Text that others wrote to this terminal, past this stream, may have moved the frame.
  const allWritten = (): number => (stdout.bytesWritten ?? 0) + (process.stderr.bytesWritten ?? 0);
  let writtenSoFar = allWritten();
  // A stopped process may find the shell's own output where the frame was.
  process.on("SIGCONT", () => {
    shown = undefined;
  });

  const onlyChanges = (chunk: string): string => {
    if (NO_ROW_CHANGED.test(chunk)) return chunk;
    const before = shown;
    shown = undefined;
    const erase = ERASE_FRAME.exec(chunk);
    if (erase === null) return chunk;
    const rows = chunk.slice(erase[0].length).split("\n");
    const cursor = rows.pop() ?? "";
    if (
      rows.length === 0 ||
      !NO_ROW_CHANGED.test(cursor) ||
      rows.some((row) => MOVES_CURSOR.test(row))
    )
      return chunk;
    const { columns, rows: lines } = stdout;
    const known =
      framesFollow > 0 &&
      before !== undefined &&
      before.rows.length === erase[2]!.split(ROW_ERASED).length - 2 &&
      before.columns === columns &&
      before.lines === lines &&
      performance.now() - before.writtenAt < WHOLE_FRAME_MS;
    shown = { rows, columns, lines, writtenAt: known ? before.writtenAt : performance.now() };
    const body = known ? changedRows(before.rows, rows) : `${erase[2]}${rows.join("\n")}\n`;
    return `${erase[1]}${WRAP_OFF}${body}${WRAP_ON}${cursor}`;
  };
  const write = (chunk: unknown, ...rest: unknown[]): boolean => {
    if (typeof chunk !== "string" || allWritten() !== writtenSoFar) shown = undefined;
    const taken = (stdout.write as (...args: unknown[]) => boolean)(
      typeof chunk === "string" ? onlyChanges(chunk) : chunk,
      ...rest,
    );
    writtenSoFar = allWritten();
    return taken;
  };
  return new Proxy(stdout, {
    get(target, key) {
      if (key === "write") return write;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
