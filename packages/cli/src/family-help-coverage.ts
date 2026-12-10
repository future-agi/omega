/**
 * WHAT `help --all` IS MISSING, READ OUT OF THE FAMILY'S OWN HELP.
 *
 * `omega help --all` advertises itself as "the complete command reference (every command + flag)".
 * `family-command-lines.ts` made that claim true for thirteen families by rendering both surfaces
 * from one inventory — but the inventory is itself a hand-kept SUBSET of the hand-written family
 * help, so a command that is in no inventory is invisible to `help --all` AND to the guard that
 * watches it. `omega memory put` is dispatched (memory-command.ts), printed by `omega memory
 * --help`, and absent from both the inventory and the complete reference; so is `omega workflow
 * communication-policy evolve-protocol` (OMEGA-QA-021 / GATE-RW-206, QA-0143).
 *
 * This module takes the other direction: it reads the commands out of what the CLI ACTUALLY PRINTS
 * for `omega <family> --help`, with no inventory in the loop, so a command outside every inventory
 * is visible. `family-help-coverage.test.ts` runs it across every registered family.
 *
 * The parser is deliberately conservative — a false alarm in a guard is worse than a narrow guard:
 *  - only lowercase literal words count as command words (`<id>`, `ID`, `omega.workflow.json` stop
 *    the walk), and the usage is cut at the first two-space run so a trailing description cannot
 *    be read as subcommands;
 *  - a word the family documents as one ALTERNATIVE of a value is an argument, not a subcommand:
 *    `omega login [claude|anthropic|openai]` means `claude` is a vendor, while `omega society
 *    <subcommand>` says nothing about `form` and `optimize`, which are real;
 *  - but an UNBRACKETED pipe run in a command position is several commands sharing a line, so
 *    `omega plugins enable|disable <id>` counts as both. Reading those as a value is how a first
 *    cut of this guard stayed silent about `omega runtime-adapter promote|accept|reject|retire` —
 *    the same blindness as the defect, one shape further in;
 *  - a path with two or more children is a command GROUP, so its own `--help` is read too — that is
 *    the only way to reach `workflow communication-policy evolve-protocol`, which `omega workflow
 *    --help` never prints;
 *  - a family may write its commands two ways, so both are read: the QUALIFIED line that spells the
 *    whole invocation, and the BARE entry of a `Commands:` block that names only the subcommand
 *    (`omega bench --help`, sixty-two of them). `family-help-lexicon.ts` owns that distinction and,
 *    more importantly, reports any block entry it cannot classify, which `unreadableFamilyHelp()`
 *    below turns into a red test. Reading only qualified lines is how the first cut of this guard
 *    saw `paths=[]` for the CLI's largest family and went green anyway.
 *
 * Scope, stated plainly, so nobody reads more assurance into a green run than it carries:
 *  - it compares family help against `help --all`, so a command hidden from BOTH is out of scope
 *    (`omega personal service plan` is withheld from the public CLI on purpose) — which is exactly
 *    the acceptance as written, "the complete reference contains every executable family
 *    subcommand";
 *  - the caller walks command groups ONE level below the family, and a group is recognised only by
 *    having two or more children in its PARENT's help. `omega bench --help` lists
 *    `official-campaign` with no children while `omega bench official-campaign --help` names three
 *    (`plan`, `run`, `unlock`), so generic discovery misses them. The maintained sweep explicitly
 *    includes that reviewed wrapper help through `reviewedNestedHelpSurfaces`; this does not add
 *    recursive discovery or authorize invoking unclassified nested commands.
 */

import {
  COMMAND_RUN,
  COMMAND_WORD,
  readCommandBlocks,
  usageOf
} from "./family-help-lexicon.js";
import { commandWordsAfter } from "./usage-line-commands.js";

/** The command words of one help surface, plus the value words that are arguments rather than commands. */
export interface FamilyHelpShape {
  /** Every command path below the prefix, e.g. `communication-policy evolve-protocol`. */
  readonly paths: ReadonlySet<string>;
  /** Per parent path, the words the family documents as alternatives of a VALUE in that position. */
  readonly valueAlternatives: ReadonlyMap<string, ReadonlySet<string>>;
}

/** The alternatives a placeholder token offers: `[claude|anthropic]` → claude, anthropic. */
function alternativesOf(token: string): string[] {
  return token
    .replace(/^[<[{(]+/u, "")
    .replace(/[>\]})]+,?$/u, "")
    .split("|")
    .map((part) => part.trim())
    .filter((part) => COMMAND_WORD.test(part));
}

/**
 * Every invocation this help surface documents for `omega <prefixWords> …`.
 *
 * Two layouts, one list: the lines that spell the whole invocation, plus the BARE entries of a
 * `Commands:` block, each given the family head the block's header stated once.
 */
function advertisedUsages(help: string, prefixWords: readonly string[]): string[] {
  const head = `omega ${prefixWords.join(" ")} `;
  const lines = help.split("\n").map((raw) => usageOf(raw));
  const bare = readCommandBlocks(help).bare.map((entry) => usageOf(`${head}${entry}`));
  return [...lines, ...bare];
}

/**
 * Read the command paths `omega <prefix> --help` advertises.
 *
 * `prefixWords` is the command being asked, e.g. `["memory"]` or
 * `["workflow", "communication-policy"]`.
 */
export function parseFamilyHelp(help: string, prefixWords: readonly string[]): FamilyHelpShape {
  const head = `omega ${prefixWords.join(" ")} `;
  const paths = new Set<string>();
  const valueAlternatives = new Map<string, Set<string>>();
  for (const usage of advertisedUsages(help, prefixWords)) {
    if (!usage.startsWith(head)) continue;
    const tokens = usage.split(/\s+/u).slice(prefixWords.length + 1);
    const words: string[] = [];
    for (const token of tokens) {
      if (!COMMAND_WORD.test(token)) break;
      words.push(token);
    }
    const stopper = tokens[words.length];
    if (stopper !== undefined && COMMAND_RUN.test(stopper)) {
      // `omega plugins enable|disable <id>` documents two commands, not one value.
      for (const sibling of alternativesOf(stopper)) paths.add([...words, sibling].join(" "));
    } else if (stopper !== undefined) {
      const parent = words.join(" ");
      const alternatives = valueAlternatives.get(parent) ?? new Set<string>();
      for (const alternative of alternativesOf(stopper)) alternatives.add(alternative);
      valueAlternatives.set(parent, alternatives);
    }
    for (let depth = 1; depth <= words.length; depth += 1) paths.add(words.slice(0, depth).join(" "));
  }
  return { paths, valueAlternatives };
}

/** Paths under this shape that have two or more children, so their own `--help` is worth reading. */
export function commandGroups(shape: FamilyHelpShape): string[] {
  const paths = [...shape.paths];
  return paths.filter((candidate) => paths.filter((other) => other.startsWith(`${candidate} `)).length >= 2);
}

/**
 * True when the complete reference documents `omega <parentWords> <command>`.
 *
 * Matched against the reference's own lines rather than the whole blob, so a word cannot be
 * satisfied by an unrelated family's line. A line may carry several commands
 * (`omega mcp list | get <name> | remove <name>`), so the word is searched inside the line.
 */
export function referenceDocuments(
  fullHelpLines: readonly string[],
  parentWords: readonly string[],
  command: string
): boolean {
  const prefix = `omega ${parentWords.join(" ")} `;
  // The COMMAND POSITION only. Searching the whole line let a parenthetical stand in for a command:
  // `omega completions <bash|zsh|fish>   print a shell completion script (omega completions install
  // for setup)` made this guard believe `omega completions install` was documented (GATE-RW-214).
  return fullHelpLines.some((line) => commandWordsAfter(line, prefix).includes(command));
}

/** A usage line's next token is a flag, a placeholder, or a command word — never an em dash. */
const USAGE_TOKEN = /^[-<[{(]/u;

/**
 * The lines of `help` that are real usage for `omega <family>`, rather than prose about it.
 *
 * `omega doctor — checking your setup` and `omega account — sign in to an Omega deployment` both
 * begin with the family's name and document no invocation, so the next token decides.
 */
function usageLinesFor(help: string, family: string): string[] {
  const head = `omega ${family}`;
  const lines: string[] = [];
  for (const raw of help.split("\n")) {
    const usage = usageOf(raw);
    if (usage === head) {
      // `omega setup` is a complete invocation on its own.
      lines.push(usage);
      continue;
    }
    if (!usage.startsWith(`${head} `)) continue;
    const next = usage.slice(head.length + 1).split(/\s+/u)[0] ?? "";
    if (next.length > 0 && (USAGE_TOKEN.test(next) || COMMAND_WORD.test(next))) lines.push(usage);
  }
  return lines;
}

/**
 * The usage a family advertises when the complete reference carries NO line for that family at all.
 *
 * A whole family can go missing, which no sweep over subcommands can see: `omega gateway` and
 * `omega provider` print only a bracketed synopsis (`<connect|approve|status|disconnect>`), so they
 * offer no command word to look up, and `omega attribute` takes flags instead of subcommands. All
 * three were absent from `help --all` entirely at the pin while `omega <family> --help` documented
 * them (GATE-RW-206).
 *
 * An ALIAS is exempt for free, without a list of aliases to keep: `omega prompts --help` prints
 * `omega prompt list …`, under the canonical name, so it advertises nothing under its own name and
 * this returns empty. That is the difference between the four real gaps and the forty-three
 * aliases that share this shape.
 *
 * A family that writes its commands ONLY as bare `Commands:` entries states its own name just once,
 * in the block header, so those entries are read too — otherwise such a family would be silently
 * exempted as if it were an alias.
 */
export function familyAbsentFromReference(familyHelp: string, family: string, fullHelp: string): string[] {
  const bare = readCommandBlocks(familyHelp).bare.map((entry) => usageOf(`omega ${family} ${entry}`));
  const advertised = [...usageLinesFor(familyHelp, family), ...bare];
  if (advertised.length === 0) return [];
  return usageLinesFor(fullHelp, family).length > 0 ? [] : advertised;
}

/**
 * THE GUARD AGAINST THE GUARD: the `Commands:` block entries this module did not turn into a
 * command path for `omega <prefixWords>`.
 *
 * A sweep that reads help can only be as complete as its reader, and the way this row reopened
 * twice is a reader that met a layout it did not know and reported NOTHING — 29/29 green while
 * `omega memory put` was missing, then `paths=[]` for `omega bench` while three of its commands were
 * missing. So a block whose entries produce no command is a red test here, not a quiet zero.
 *
 * Two ways to be unread, both reported:
 *  - an entry the lexicon cannot classify at all — a third layout nobody has taught it;
 *  - a block that yields no path for this family AND names no other command path. An alias is
 *    exempt by that second clause and by nothing else: `omega contexts --help` prints a full block
 *    of `omega context …` lines, which are paths under the canonical family. A block of bracketed
 *    synopses (`<list|verify|inspect>`) is NOT exempt and will go red on purpose — the parser reads
 *    a bracketed run as a value, so every alternative in it is unguarded, and that should be argued
 *    about in a review rather than assumed safe.
 */
export function unreadableFamilyHelp(help: string, prefixWords: readonly string[]): string[] {
  const reading = readCommandBlocks(help);
  if (reading.entries.length === 0) return [];
  if (reading.unread.length > 0) return [...reading.unread];
  if (parseFamilyHelp(help, prefixWords).paths.size > 0) return [];
  const head = `omega ${prefixWords.join(" ")}`;
  const elsewhere = reading.qualified.filter((usage) => usage !== head && !usage.startsWith(`${head} `));
  return elsewhere.length > 0 ? [] : [...reading.entries];
}

/** One help surface and the command being asked for it. */
export interface HelpSurface {
  /** The command words, e.g. `["workflow", "communication-policy"]`. */
  readonly words: readonly string[];
  /** What `omega <words> --help` printed. */
  readonly help: string;
}

/**
 * The command paths these surfaces advertise that the complete reference does not document.
 *
 * Returned as full invocations (`omega memory put`) so a failure names what a user would type.
 */
export function missingFromReference(surfaces: readonly HelpSurface[], fullHelp: string): string[] {
  const fullHelpLines = fullHelp.split("\n").map((line) => line.trim());
  const missing = new Set<string>();
  for (const surface of surfaces) {
    const shape = parseFamilyHelp(surface.help, surface.words);
    for (const path of shape.paths) {
      const parts = path.split(" ");
      const command = parts[parts.length - 1] ?? "";
      const parent = parts.slice(0, -1);
      if (shape.valueAlternatives.get(parent.join(" "))?.has(command) === true) continue;
      if (referenceDocuments(fullHelpLines, [...surface.words, ...parent], command)) continue;
      missing.add(`omega ${[...surface.words, ...parts].join(" ")}`);
    }
  }
  return [...missing].sort();
}
