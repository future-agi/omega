/**
 * What a person has typed, as the message box of a frame shows it: below the last line across the page, behind the mark, without the caret.
 * Empty when there is no box, or only its grey words.
 */
export function messageBoxText(frame: string): string {
  const rows = frame.replace(/\u001b\[[0-9;]*m/gu, "").split("\n");
  const line = rows.map((row) => /^─{8,}\s*$/u.test(row)).lastIndexOf(true);
  const box: string[] = [];
  for (const row of line < 0 ? [] : rows.slice(line + 1)) {
    if (box.length === 0 ? !/^❯(?: |$)/u.test(row) : !/^ {2}\S/u.test(row)) break;
    box.push(row.slice(2).replaceAll("▍", "").trimEnd());
  }
  const text = box.join("\n").trimEnd();
  return /^(?:What should we do\?|First connect a model: \/login|First choose a model: \/model|Your answer|Write here, it goes out after this)$/u.test(
    text,
  )
    ? ""
    : text;
}

/** The message box while Omega works and nothing is typed: the mark, and once in a chat that one may write. Not the words of an idle chat. */
export const EMPTY_WHILE_IT_WORKS = /^❯ ?▍? *(?:Write here, it goes out after this)? *$/mu;
