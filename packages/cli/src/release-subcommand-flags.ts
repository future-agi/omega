/**
 * Each `omega release` subcommand accepts only the flags it reads.
 *
 * A family-wide table made "an unread flag exits 2" false: `omega release list --policy release` was
 * accepted because `create` reads `--policy`, and dropped. Here every subcommand gets its own table from
 * the generated `RELEASE_SUBCOMMAND_FLAGS`, so a flag only a sibling reads is refused with the same
 * unknown-flag message as any other, and `omega release <subcommand> --help` lists exactly the flags that
 * subcommand accepts (`--internal` is an alias of `--all` and changes nothing here).
 *
 */
import { commandReferenceSection } from "./cli-command-help.js";
import { RELEASE_SUBCOMMAND_FLAGS, type ReleaseSubcommandFlags } from "./release-flag-table.js";
import { releaseSubcommandName } from "./release-subcommand-name.js";
import { parseStrictFlags, type StrictFlagParse, type StrictFlagTable } from "./strict-flags.js";

export { releaseSubcommandName };

/** The table `strict-flags.ts` checks `omega release <command>` against, as typed (an alias keeps its own name in messages). */
export function releaseSubcommandFlagTable(command: string | undefined): StrictFlagTable | undefined {
  const name = releaseSubcommandName(command);
  if (name === undefined) return undefined;
  const entry = RELEASE_SUBCOMMAND_FLAGS[name]!;
  return { command: `omega release ${command}`, valueFlags: entry.valueFlags, booleanFlags: entry.booleanFlags };
}

/**
 * Checks the arguments after `omega release <command>` against that subcommand's own flags. An unknown
 * subcommand is not checked here: `releaseCommand` refuses it by name.
 */
export function parseReleaseSubcommandFlags(command: string | undefined, args: readonly string[]): StrictFlagParse {
  const table = releaseSubcommandFlagTable(command);
  return table === undefined ? { ok: true, args: [...args] } : parseStrictFlags(args, table);
}

/**
 * The usage lines of `name` in the family help: its own entry with the notes indented under it
 * (`commandReferenceSection`), and a note under a sibling's entry that names it ("online-evals and
 * online-eval-worker also take ...").
 */
function usageLines(name: string, familyHelp: string): string[] {
  const out = (commandReferenceSection(familyHelp, `release ${name}`) ?? "").split("\n").filter((line) => line.length > 0);
  const lines = familyHelp.split("\n");
  const sharedNote = new RegExp(`^ {6}(?:${name} and [a-z0-9-]+|[a-z0-9-]+ and ${name}) also take `, "u");
  for (let index = 0; index < lines.length; index += 1) {
    if (!sharedNote.test(lines[index]!) || out.includes(lines[index]!)) continue;
    out.push(lines[index]!);
    while (index + 1 < lines.length && /^ {6}\S/u.test(lines[index + 1]!)) out.push(lines[++index]!);
  }
  return out;
}

function flagLines(entry: ReleaseSubcommandFlags): string[] {
  return [
    ...entry.valueFlags.map((flag) => ({ flag, line: `  ${flag} <value>` })),
    ...entry.booleanFlags.map((flag) => ({ flag, line: `  ${flag}` }))
  ]
    .sort((a, b) => a.flag.localeCompare(b.flag))
    .map((item) => item.line);
}

/**
 * The help of one subcommand, cut from the family help: its usage lines, then every flag it accepts
 * (a flag outside the list exits 2). Undefined for an unknown subcommand. The bin's `--help` filter would drop the
 * row of an option no command or reader can feed; none is left (`--internal` is an alias, not a switch).
 */
export function releaseSubcommandHelp(command: string | undefined, familyHelp: string): string | undefined {
  const name = releaseSubcommandName(command);
  if (name === undefined) return undefined;
  const entry = RELEASE_SUBCOMMAND_FLAGS[name]!;
  const aliases = entry.aliases.length > 0 ? ` (also: ${entry.aliases.join(", ")})` : "";
  return [
    `omega release ${name}${aliases}`,
    "",
    "Usage:",
    ...usageLines(name, familyHelp),
    "",
    `Flags ${name} reads (a flag it does not read exits 2):`,
    ...flagLines(entry),
    // No footer: the bin's filter (help-family-filter.ts) leaves every row, since no option's input is unwritable now.
    ""
  ].join("\n");
}

/**
 * An io whose stdout turns the family help into the help of `command` (for `omega release <command>
 * --help`); the family help passes through for an unknown or absent subcommand.
 */
export function releaseSubcommandHelpIo<Io extends { readonly stdout: { write(chunk: string): unknown } }>(command: string | undefined, io: Io): Io {
  return { ...io, stdout: { write: (chunk: string) => io.stdout.write(releaseSubcommandHelp(command, String(chunk)) ?? chunk) } };
}
