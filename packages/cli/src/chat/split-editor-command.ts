/**
 * `$VISUAL`/`$EDITOR` as argv. The value is a COMMAND LINE, not a path: `code --wait`, `subl -w`,
 * `emacsclient -t` all carry arguments, and spawning the whole string as one executable failed with
 * ENOENT for every one of them. Split shell-style — whitespace separates words; single quotes are
 * literal; double quotes group and honour `\"`; outside quotes a backslash escapes a following space,
 * quote or backslash — and still spawn WITHOUT a shell, so the value can never run shell syntax.
 */
export function splitEditorCommand(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = undefined;
      } else if (ch === "\\" && (command[i + 1] === '"' || command[i + 1] === "\\")) {
        current += command[i + 1];
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    // Only an escape before whitespace, a quote or a backslash — `C:\tools\ed.exe` keeps its separators.
    if (ch === "\\" && /[\s'"\\]/.test(command[i + 1] ?? "")) {
      current += command[i + 1];
      i += 1;
      inWord = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inWord) {
        words.push(current);
        current = "";
        inWord = false;
      }
      continue;
    }
    current += ch;
    inWord = true;
  }
  if (inWord) {
    words.push(current);
  }
  return words;
}
