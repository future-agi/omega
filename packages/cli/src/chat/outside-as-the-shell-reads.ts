/**
 * The places a command line names once its shell has read it: `"$PWD/../notes.txt"`, `{a.txt,../notes.txt}`, `~+/../notes.txt`,
 * `src/a*b/link/x`, `cd src && cat link/x`. The words alone do not show that these lie outside the open folder. The line check of
 * the sandbox reads a line as its shell does, so it is asked which places it finds. What stands in the line as it is does not
 * count here: a word such as `/start/,/end/p` is no place, and the plain ones are looked at already.
 */
import path from "node:path";
import { guardShellCommand } from "@omega/core";
import { regExpExec, regExpReplace, regExpTest } from "../own-fields.js";

/** What only a shell reads: a variable, `~+`, braces, a pattern, an escape, or another folder on the way. */
const SHELL_READS = /[$~{*?[\\]|\b(?:cd|pushd)\b/;
/** Whether a shell reads anything in the line in another way than it stands there. */
export const isReadByShell = (line: string): boolean => regExpTest(SHELL_READS, line);
const OTHER_FOLDER = /\b(?:cd|pushd|popd)\b/;
const THIS_FOLDER = /^(?:\$PWD|\$\{PWD\}|~\+)(?=[\\/]|$)/;
/** A pattern for the name of a folder that an older bash also takes for `..`. */
const MAY_BE_PARENT = /(?<![^/])\.(?:\?|\[[^\]/]*\])(?=\/)/g;
/** A lone slash in quotes is a sign between two parts, as in `awk 'BEGIN{FS="/"}'`. */
const SLASH_AS_SIGN = /(["'])\/\1/;
const SLASH_OPTION = /^-\w\/$/;
/** What follows a place in one word: `$PWD:/app` of a container, `$PWD/bin:$PATH`. */
const NEXT_PLACE = /(?<=.{2})[:;].*$/s;

export interface LineOfAShell {
  /** The shell with its line, as it is started. */
  readonly argv: readonly string[];
  /** Every word of the line, without its quotes. */
  readonly words: readonly string[];
  /** The words, and parts of them, that say nothing new: they were looked at, or are no place. */
  readonly written: readonly string[];
  readonly root: string;
  /** Where the shell starts. */
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** The absolute places that no word of the line names as it stands. */
export async function placesTheShellMakes(line: LineOfAShell): Promise<ReadonlySet<string>> {
  const { argv, cwd, env } = line;
  const text = argv.at(-1) ?? "";
  const found = new Set<string>();
  if (!isReadByShell(text)) return found;
  // `$PATH` stands for folders of programs, and nothing in the line opens them.
  const searched = (env["PATH"] ?? "").split(path.delimiter).filter((folder) => folder !== "");
  const written = new Set([...line.written, ...searched].map((word) => path.resolve(cwd, word)));
  const isSlashASign =
    regExpTest(SLASH_AS_SIGN, text) || line.words.some((word) => regExpTest(SLASH_OPTION, word));
  if (isSlashASign) written.add(path.resolve("/"));
  const add = (place: string): void => {
    const first = regExpReplace(place, NEXT_PLACE, "");
    if (!written.has(place) && !written.has(first)) found.add(first);
  };
  const policy = {
    root: line.root,
    cwd,
    env: { PATH: env["PATH"], HOME: env["HOME"], PWD: cwd },
    denylist: [],
    deniedProgram: () => false,
    protectedPathOf: async (place: string) => {
      add(place);
      return undefined;
    },
    // A link that a program meets on its way through the folder stands in no line.
    namesOnly: true as const,
  };
  await guardShellCommand(argv, policy);
  if (regExpTest(OTHER_FOLDER, text)) return found;
  for (const word of line.words) {
    // A command that only lists names, such as `ls`, opens nothing for the line check.
    const start = regExpExec(THIS_FOLDER, word)?.[0];
    if (start !== undefined) add(path.resolve(cwd, `.${word.slice(start.length)}`));
    const parent = regExpReplace(word, MAY_BE_PARENT, "..");
    if (parent !== word && !parent.includes("$")) add(path.resolve(cwd, parent));
  }
  return found;
}
