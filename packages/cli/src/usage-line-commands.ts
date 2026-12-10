/**
 * WHICH COMMANDS ONE USAGE LINE ACTUALLY DOCUMENTS.
 *
 * Two guards ask this of the `omega help --all` reference — `family-help-coverage.ts` for the
 * commands a family's own `--help` prints, `dispatch-reference-coverage.ts` for the commands the CLI
 * dispatches — and they must not answer it differently, because the answer is the whole content of
 * both.
 *
 * They did. `referenceDocuments()` searched the WHOLE line for the command word, so this line
 *
 *   omega completions <bash|zsh|fish>   print a shell completion script (omega completions install …)
 *
 * made the guard believe `omega completions install` was documented: PROSE ABOUT a command satisfied
 * a guard looking FOR the command, and a shipping guard with 325 green tests was hiding exactly the
 * class of defect it was written for (GATE-RW-214). So the line is cut at its description column
 * before any word is read, and only the command position is read at all.
 *
 * WHAT COUNTS AND WHAT DOES NOT:
 *  - everything from the first flag onward is options and their VALUES, never commands — reading past
 *    it would let `--status released|expired|conflict` document a command called `expired`;
 *  - a bracketed run with a pipe documents each alternative (`omega auth <login|status|logout>`), and
 *    so does an unbracketed one (`omega mcp list | get <name>`); this CLI writes both;
 *  - a SINGLE bracketed word is a placeholder, not a command: `omega memory get <id>` documents no
 *    command called `id`.
 */

/** A word a user could type as a command. */
const COMMAND_WORD = /^[a-z][a-z0-9-]*$/u;

/**
 * The words one usage line documents in the command position after `head`.
 *
 * `head` is the invocation the words would follow — `"omega "` for a top-level command, `"omega os
 * connectors "` for a group's. A line that does not begin with it documents nothing here.
 */
export function commandWordsAfter(line: string, head: string): string[] {
  if (!line.startsWith(head)) return [];
  const usage = line.slice(head.length).split(/ {2,}/u)[0] ?? "";
  const words: string[] = [];
  for (const token of usage.split(/\s+/u)) {
    if (token.startsWith("-")) break;
    const inner = token.replace(/^[<[{(]+/u, "").replace(/[>\]})]+,?$/u, "");
    const bracketed = inner.length < token.length;
    if (bracketed && !inner.includes("|")) continue;
    for (const part of inner.split("|")) {
      const word = part.trim();
      if (COMMAND_WORD.test(word)) words.push(word);
    }
  }
  return words;
}
