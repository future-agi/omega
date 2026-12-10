/**
 * THE LEXICAL LAYER OF A FAMILY'S OWN HELP: what a usage line is, and where a `Commands:` block
 * keeps its entries.
 *
 * `family-help-coverage.ts` reads the commands out of what `omega <family> --help` actually prints.
 * That only works for the layouts it can SEE, and the first cut of it saw exactly one: a line that
 * begins `omega <family> `. Three real layouts do not (GATE-RW-206, second review):
 *
 *  - a BARE `Commands:` block, where the family name is written once in the header and each entry
 *    names only the subcommand — `omega bench --help` prints sixty-two of them, `omega blueprint
 *    --help` three. Read with the qualified reader alone, `omega bench` yields `paths=[]`: the
 *    CLI's largest family, zero commands seen, guard green, while `bench official-campaign`,
 *    `bench bridge-verify` and `bench attempt-feedback` were dispatched (cli-main.ts:5857, :5881,
 *    :5939) and absent from the reference. That is the SAME structural blindness as the inventory
 *    guard this one replaced, one shape further in;
 *  - a `usage: ` prefix on the line itself. `omega gaia --help` prints exactly one line,
 *    `usage: omega gaia run …`, so the family advertised nothing the guard could match and the
 *    whole family was missing from `help --all` without a word of complaint;
 *  - a bare block on a GROUP rather than a family. `omega workflow dispatch-policy-receipt --help`
 *    writes its five commands that way, and `get` — dispatched, and thrown about at
 *    workflow-dispatch-policy-receipt-command.ts:96 — reached neither `omega workflow --help` nor
 *    the reference.
 *
 * So this module is deliberately the place where "a shape we do not understand" becomes VISIBLE
 * rather than silent: `readCommandBlocks` classifies every entry of a `Commands:` block as
 * qualified, bare, or UNREAD, and a non-empty `unread` is what `family-help-coverage.ts` turns into
 * a red test. A guard whose parser can go blind needs a guard against the parser.
 *
 * WHERE THIS MODULE CAN STILL GO QUIET, stated because that is the whole point of it:
 *  - a block ends at the first blank line after its entries begin, so a family that puts a blank
 *    line INSIDE its `Commands:` block to group commands would lose the tail — and `unread` would
 *    stay empty, because the head still produced commands. No family in this CLI does that today;
 *    dropping the blank-line terminator is not free, because `omega attribute --help` has indented
 *    prose that a coarser reader would take for entries;
 *  - detection needs the literal header `Commands:` alone on its line. `omega auth --help` writes
 *    `login`, `status` and `logout` as an indented block with no header, and they are unread here.
 */

/** A lowercase command word. `<id>`, `ID`, `--flag` and `omega.workflow.json` are not. */
export const COMMAND_WORD = /^[a-z][a-z0-9-]*$/;

/**
 * A run of sibling COMMANDS written as one token: `enable|disable`, `promote|accept|reject|retire`.
 *
 * The bracket is what separates the two readings. This CLI always wraps a value in `<>` or `[]`
 * (`[claude|anthropic|openai]` is a vendor, `<sessionId|recordId>` an id), so an UNbracketed pipe
 * run in a command position is never a value — it is the family writing several subcommands that
 * share a line. Deliberately tight (two or more plain command words, nothing else) because a false
 * alarm in a guard is worse than a narrow guard.
 */
export const COMMAND_RUN = /^[a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)+$/;

/** `usage: omega gaia run …` and `Usage: omega worker-runtime …` both document an invocation. */
const USAGE_PREFIX = /^usage:\s+/iu;

/**
 * The invocation a raw help line documents: its `usage: ` label dropped and its description column
 * cut off, so a trailing description can never be read as subcommands.
 */
export function usageOf(rawLine: string): string {
  return rawLine.trim().replace(USAGE_PREFIX, "").split(/ {2,}/u)[0] ?? "";
}

/** How a `Commands:` block's entries divide up, and — the point of this module — what is left over. */
export interface CommandBlockReading {
  /** Every entry line of every `Commands:` block, at the block's own indent. */
  readonly entries: readonly string[];
  /** Entries that spell the whole invocation, `omega context capture …`. */
  readonly qualified: readonly string[];
  /** Entries that name only the subcommand, `official-campaign  Plan or run …`. */
  readonly bare: readonly string[];
  /** Entries that are neither — a layout this module does not understand. Must never be silent. */
  readonly unread: readonly string[];
}

/** `Commands:`, optionally indented, alone on its line. */
const COMMAND_BLOCK_HEADER = /^(\s*)Commands:\s*$/u;

/**
 * The entry lines of every `Commands:` block.
 *
 * An ENTRY sits at the block's own indent; anything deeper is that entry's wrapped description
 * (`omega bench --help` puts a long command on one line and its description on the next, indented
 * to the description column). The block ends at a blank line, or at any line indented no further
 * than the `Commands:` header — which is how `Common options:` and `Options:` stay out.
 */
function commandBlockEntries(help: string): string[] {
  const lines = help.split("\n");
  const entries: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const header = COMMAND_BLOCK_HEADER.exec(lines[index] ?? "");
    if (header === null) continue;
    const headerIndent = (header[1] ?? "").length;
    let entryIndent: number | undefined;
    let seenEntry = false;
    for (index += 1; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (line.trim() === "") {
        if (seenEntry) break;
        continue;
      }
      const indent = line.length - line.trimStart().length;
      if (indent <= headerIndent) break;
      entryIndent ??= indent;
      if (indent < entryIndent) break;
      if (indent === entryIndent) {
        entries.push(line.trim());
        seenEntry = true;
      }
    }
  }
  return entries;
}

/** Read and classify every `Commands:` block in one help surface. */
export function readCommandBlocks(help: string): CommandBlockReading {
  const entries = commandBlockEntries(help);
  const qualified: string[] = [];
  const bare: string[] = [];
  const unread: string[] = [];
  for (const entry of entries) {
    const usage = usageOf(entry);
    if (usage === "omega" || usage.startsWith("omega ")) {
      qualified.push(usage);
      continue;
    }
    const first = usage.split(/\s+/u)[0] ?? "";
    if (COMMAND_WORD.test(first) || COMMAND_RUN.test(first)) bare.push(entry);
    else unread.push(entry);
  }
  return { entries, qualified, bare, unread };
}
