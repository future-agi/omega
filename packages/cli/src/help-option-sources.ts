/**
 * WHERE EACH INPUT AN OPTION READS COMES FROM, AND THE PUBLIC OPTIONS THAT FOLLOW FROM IT.
 *
 * A public help page may show an option only when a reader can make what it reads: a file or record that a public
 * command writes, a public tool writes, or that the reader writes. `omega release create --help` used to list
 * `--agent-orchestration-receipt`, whose receipt only the internal `omega runtime-session orchestration-receipt`
 * writes, and `--launch-evidence-command-center-proof-receipt`, whose receipt no command writes. A hand-kept list of
 * hidden option patterns fixed the five a review named and missed the rest.
 *
 * So the hidden set is derived, not listed. {@link OPTION_SOURCES} (help-option-sources-data.ts) records, for every
 * input option a public help page shows, who writes what it reads; {@link hiddenOptions} hides an option exactly when
 * none of its writers is public in the groups `omega help --all` prints (help-public.ts). Promoting a producer makes
 * its consumers' options public, and hiding one hides them. help-family-filter.test.ts fails when a public page shows
 * an input option this registry does not know, or one whose writers are all internal.
 */
import type { PublicHelpGroup } from "./help-public.js";
import { OPTION_SOURCES } from "./help-option-sources-data.js";

export { OPTION_SOURCES };

/** Who writes the file or record a set of options reads. */
export interface OptionSource {
  /** The options that read it, with the `--require-*` gates and companion options that only work alongside them. */
  readonly options: readonly string[];
  /** The families whose help shows these options with this meaning. Omitted: every family. */
  readonly families?: readonly string[];
  /** The Omega commands that write it, as `family subcommand` (or `family` for a command with no subcommand). Empty: none. */
  readonly writtenBy?: readonly string[];
  /** A public tool outside the `omega` bin that writes it, and the guide (under docs/public-docs) that teaches it. */
  readonly tool?: { readonly command: string; readonly guide: string };
  /** The reader writes it, by hand or from their own program: what it is. */
  readonly authored?: string;
  /** A `--require-*` gate on the command's own result, which reads no input of its own: what it checks. */
  readonly gate?: string;
  /** A path the command writes and does not read (`serve --token-file`): what goes there. */
  readonly output?: string;
  /** Tooling no guide teaches: no public page shows these options, whoever writes their input. Why. */
  readonly internal?: string;
}

/** True when `command` (`family` or `family subcommand`) is shown by `omega help --all` under these groups. */
export function publicCommand(command: string, groups: readonly PublicHelpGroup[]): boolean {
  const [family, subcommand] = command.split(" ");
  const entry = groups.flatMap((group) => group.families).find((candidate) => candidate.family === family);
  return entry !== undefined && (entry.subcommands === undefined || subcommand === undefined || entry.subcommands.includes(subcommand));
}

/** `omega models` lists the model catalog and prints the model family's page, so the registry knows it as `model`. */
function registryFamily(family: string): string {
  return family === "models" ? "model" : family;
}

/** The registry entries that describe `option` on `family`'s pages (more than one is a registry error the tests catch). */
export function sourcesOf(family: string, option: string, sources: readonly OptionSource[] = OPTION_SOURCES): OptionSource[] {
  const key = registryFamily(family);
  return sources.filter((source) => source.options.includes(option) && (source.families === undefined || source.families.includes(key)));
}

/**
 * True when a reader can use these options: what they read is written by the reader, a public tool or a public command
 * (or they read nothing: a gate on the command's own result, an output path), and they are not internal tooling.
 */
export function feedable(source: OptionSource, groups: readonly PublicHelpGroup[]): boolean {
  if (source.internal !== undefined) return false;
  if (source.authored !== undefined || source.tool !== undefined || source.gate !== undefined || source.output !== undefined) return true;
  return (source.writtenBy ?? []).some((command) => publicCommand(command, groups));
}

/** The options `family`'s public help leaves out: every option of a source that nothing public writes. */
export function hiddenOptions(family: string, groups: readonly PublicHelpGroup[], sources: readonly OptionSource[] = OPTION_SOURCES): ReadonlySet<string> {
  const key = registryFamily(family);
  return new Set(
    sources
      .filter((source) => (source.families === undefined || source.families.includes(key)) && !feedable(source, groups))
      .flatMap((source) => source.options)
  );
}

const OPTION_TOKEN = /--[a-z0-9][a-z0-9-]*/gu;

/** The `--options` a piece of help text names. */
export function optionsIn(text: string): string[] {
  return [...text.matchAll(OPTION_TOKEN)].map((match) => match[0]);
}

/** A value that names a file: `omega.agent.json`, `.omega/runs.sqlite`, `<file>`, `<path>`. */
const FILE_VALUE = /^(?:[^\s<>]*\.(?:json|jsonl|ndjson|sqlite|ya?ml|md|txt)|<(?:[a-z-]*file|path|p)>)$/u;
/** An option that names where a command writes, not what it reads. */
const OUTPUT_OPTION = /^--(?:(?:[a-z0-9-]+-)?out(?:-dir)?|junit)$/u;

/**
 * The input options a piece of help text shows: an option whose value names a file (other than an output), and every
 * `--require-*` gate, which passes only on evidence some input carries.
 */
export function inputOptionsIn(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/(--[a-z0-9][a-z0-9-]*)(?:[ =](\S+))?/gu)) {
    const option = match[1]!;
    const value = match[2]?.replace(/[\]),|]+$/u, "").replace(/\|.*$/u, "");
    if (option.startsWith("--require-") || (value !== undefined && FILE_VALUE.test(value) && !OUTPUT_OPTION.test(option))) {
      found.add(option);
    }
  }
  return [...found];
}

const mentions = (text: string, hidden: ReadonlySet<string>): boolean => optionsIn(text).some((option) => hidden.has(option));

/**
 * `line` without the bracketed groups (`[--flag value]`, `[--a x|--b y (--c z)]`) that name a hidden option. The
 * innermost group that names one goes, with the space before it; a group around it that then names none stays.
 */
export function withoutHiddenGroups(line: string, hidden: ReadonlySet<string>): string {
  if (hidden.size === 0 || !mentions(line, hidden)) {
    return line;
  }
  let text = line;
  for (let changed = true; changed; ) {
    changed = false;
    const open: number[] = [];
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] === "[") {
        open.push(index);
      } else if (text[index] === "]" && open.length > 0) {
        const start = open.pop()!;
        const group = text.slice(start, index + 1);
        if (!group.slice(1).includes("[") && mentions(group, hidden)) {
          const from = start > 0 && text[start - 1] === " " ? start - 1 : start;
          text = text.slice(0, from) + text.slice(index + 1);
          changed = true;
          break;
        }
      }
    }
  }
  return text;
}

/** An option row (`  --flag <value>   what it does`): its leading options, when the line is one. */
export function optionRowOptions(line: string): string[] | undefined {
  const match = /^\s*(--?[a-z0-9][^\s]*(?:,? --?[a-z0-9][^\s]*)*)/u.exec(line);
  return match === null || !/^\s*--/u.test(line) ? undefined : optionsIn(match[1]!);
}

/**
 * A stateful filter for help text written in chunks: drops the bracketed groups that name a hidden option, and an
 * option row that documents one with the indented lines that continue it. `familyOf` names the family a line belongs
 * to (a page's own family, or the family of the last usage line in `omega help --all`).
 */
export function hiddenOptionFilter(familyOf: (line: string) => string | undefined, groups: readonly PublicHelpGroup[]): (text: string) => string {
  const cache = new Map<string, ReadonlySet<string>>();
  const hiddenFor = (family: string | undefined): ReadonlySet<string> => {
    if (family === undefined) return new Set();
    let hidden = cache.get(family);
    if (hidden === undefined) {
      hidden = hiddenOptions(family, groups);
      cache.set(family, hidden);
    }
    return hidden;
  };
  let droppedRowIndent: number | undefined;
  return (text) =>
    text
      .split("\n")
      .flatMap((line, index, lines) => {
        if (line === "" && index === lines.length - 1) return [line];
        const indent = /^\s*/u.exec(line)?.[0].length ?? 0;
        if (droppedRowIndent !== undefined && line.trim() !== "" && indent > droppedRowIndent && !/^\s*-/u.test(line)) return [];
        droppedRowIndent = undefined;
        const hidden = hiddenFor(familyOf(line));
        const row = optionRowOptions(line);
        if (row !== undefined && row.some((option) => hidden.has(option))) {
          droppedRowIndent = indent;
          return [];
        }
        return [withoutHiddenGroups(line, hidden)];
      })
      .join("\n");
}
