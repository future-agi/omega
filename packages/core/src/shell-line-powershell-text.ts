/** PowerShell takes the typographic quotes for the plain ones. */
const DOUBLE = /["\u201c-\u201e]/u;
const SINGLE = /['\u2018-\u201b]/u;
/** After a backtick these stand for a sign such as a tab or a line break, which is text wherever it stands, in every version of PowerShell. */
const CONTROL = /[0abfnrtv]/u;

/**
 * Write a line the way the shell lexer reads the commands PowerShell runs of it: PowerShell's escape sign is the
 * backtick, a backslash is an ordinary sign, and quotes are doubled to stand for themselves. A comment is left out.
 *
 * @param text - The line as given to PowerShell.
 * @returns `line` for the shell lexer. It is only for finding commands: a sign written by its escape is shown as a space.
 *   `open` says that a string or a comment has no end: PowerShell reads a line to its end first and runs nothing of that one.
 */
export function powerShellAsShellLine(text: string): { line: string; open: boolean } {
  const written: string[] = [];
  /** The sign written last: a `#` starts a comment only at the start of a word. */
  let last = "";
  const write = (shell: string): void => {
    written.push(shell);
    last = shell.at(-1) ?? last;
  };
  let endless = false;
  /** What surrounds the place: a string, a here-string, or a bracket in or around one. */
  const open: ("string" | "here" | "(")[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    const next = text[i + 1] ?? "";
    const top = open.at(-1);
    const quoted = top === "string" || top === "here";
    if (char === "`") {
      i += 1;
      if (CONTROL.test(next)) write(quoted ? " " : "' '");
      else if (next === "\n" || next === "\r") write(quoted ? next : "\\\n");
      else if (next !== "") write(quoted ? (next === "$" ? "\\$" : textSign(next)) : `\\${next}`);
      if (next === "\r" && text[i + 1] === "\n") i += 1;
      continue;
    }
    if (quoted) {
      if (char === "$" && next === "(") {
        write("$(");
        open.push("(");
        i += 1;
      } else if (top === "here") {
        if (char === "\n" && DOUBLE.test(next) && text[i + 2] === "@") {
          write('"');
          open.pop();
          i += 2;
        } else write(textSign(char));
      } else if (!DOUBLE.test(char)) write(textSign(char));
      else if (DOUBLE.test(next)) {
        write('\\"');
        i += 1;
      } else {
        write('"');
        open.pop();
      }
      continue;
    }
    const hereString =
      char === "@" ? /^@(["'\u2018-\u201e])[ \t]*\r?\n/u.exec(text.slice(i, i + 200)) : null;
    if (hereString !== null && DOUBLE.test(hereString[1]!)) {
      write('"');
      open.push("here");
      i += hereString[0].length - 2; // its line break may start the end
    } else if (hereString !== null) {
      const from = i + hereString[0].length - 1;
      const end = text.slice(from).search(/\n['\u2018-\u201b]@/u);
      write("''");
      endless ||= end < 0;
      i = end < 0 ? text.length : from + end + 2;
    } else if (SINGLE.test(char)) {
      write("'");
      for (
        i += 1;
        i < text.length && (!SINGLE.test(text[i]!) || SINGLE.test(text[i + 1] ?? ""));
        i += 1
      ) {
        if (SINGLE.test(text[i]!)) i += 1;
        else write(text[i]!);
      }
      if (i < text.length) write("'");
      else endless = true;
    } else if (DOUBLE.test(char)) {
      write('"');
      open.push("string");
    } else if (char === "<" && next === "#") {
      const end = text.indexOf("#>", i + 2);
      write(" ");
      endless ||= end < 0;
      i = end < 0 ? text.length : end + 1;
    } else if (char === "#" && (last === "" || /[\s;|&(){}]/u.test(last))) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i += 1;
    } else {
      if (char === "(") open.push("(");
      else if (char === ")" && top === "(") open.pop();
      write(char === "\\" ? "\\\\" : char);
    }
  }
  return { line: written.join(""), open: endless || open.some((place) => place !== "(") };
}

/** A sign inside double quotes that the shell lexer is to take as text, but for the `$` of a variable. */
function textSign(char: string): string {
  return /["\\`]/u.test(char) ? `\\${char}` : char;
}
