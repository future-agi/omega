/**
 * `/resume` and the chat it names. The name of a chat (`--session "one two"`) can have blanks, and one of digits alone looks like a number
 * of the list. In quotation marks it is always the name, with all that stands between them.
 */
const ONE_WORD = /^(?!\d+$|--)[^\s"]+$/u;

/** The command that opens the chat of this name, and no other one. */
export function resumeLine(id: string, json = false): string {
  return `/resume ${ONE_WORD.test(id) ? id : `"${id}"`}${json ? " --json" : ""}`;
}

/** What stands behind a command, without the `--json` before or after it. */
export function behindCommand(line: string): string {
  return line
    .trim()
    .replace(/^\S+\s*/u, "")
    .replace(/^(?:--json(?:\s+|$))+/iu, "")
    .replace(/(?:\s+--json)+$/iu, "");
}

/** The name in what stands behind `/resume`. In quotation marks it is no number of the list. */
export function chatNamed(text: string): { readonly name: string; readonly isQuoted: boolean } {
  const quoted = /^"(.+)"$/su.exec(text.trim())?.[1];
  return quoted === undefined
    ? { name: text.trim(), isQuoted: false }
    : { name: quoted, isQuoted: true };
}
