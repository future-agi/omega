/**
 * The places a command line names once its shell has read it: `"$PWD/../notes.txt"`, `{a.txt,../notes.txt}`, `~+/../notes.txt`,
 * `src/a*b/link/x`, `cd src && cat link/x`. The words alone do not show that these lie outside the open folder. The line check of
 * the sandbox reads a line as its shell does, so it is asked which places it finds. What stands in the line as it is does not
 * count here: a word such as `/start/,/end/p` is no place, and the plain ones are looked at already.
 */
import path from "node:path";
import { guardShellCommand } from "@omega/core";
import { regExpExec, regExpReplace, regExpTest } from "../own-fields.js";

/** What only a shell reads: a variable, `~+`, braces, a pattern, an escape, another folder on the way, or folders for programs. */
const SHELL_READS = /[$~{*?[\\]|\b(?:cd|pushd)\b|\bPATH\+?=/;
/** Whether a shell reads anything in the line in another way than it stands there. */
export const isReadByShell = (line: string): boolean => regExpTest(SHELL_READS, line);
const OTHER_FOLDER = /\b(?:cd|pushd|popd)\b/;
const THIS_FOLDER = /^(?:\$PWD|\$\{PWD\}|~\+)(?=[\\/]|$)/;
/** A pattern for the name of a folder that an older bash also takes for `..`. */
const MAY_BE_PARENT = /(?<![^/])\.(?:\?|\[[^\]/]*\])(?=\/)/g;
/** A lone slash in quotes is a sign between two parts, as in `awk 'BEGIN{FS="/"}'`. `$'/'` is the top of the disk. */
const SLASH_AS_SIGN = /(?<!\$)(["'])\/\1/;
const SLASH_OPTION = /^-\w\/$/;
/** What follows a place in one word: `$PWD:/app` of a container, `$PWD/bin:$PATH`. */
const NEXT_PLACE = /(?<=.{2})[:;].*$/s;
/** `${PATH%%:*}`: only a part of what `$PATH` holds. */
const PART_OF_PATH = /\$\{[!#]?PATH(?!\}|:?[-+=?])/;
/** What a reader of the line takes for the end of a place: the blank of `Program Files`, a comma, the `:` of a drive. */
const ENDS_A_PLACE = /[^\w.+~\\/-]/g;
/** `w/tools` at the top of a disk: Git Bash writes `/w` for the drive W, so such a name would be read as another place too. */
const LIKE_A_DRIVE = /^(?:[a-z]|mnt|cygdrive|tmp)(?:[\\/]|$)/i;
/** The way from a folder to a place that is not in it. */
const LEADS_AWAY = /^\.\.(?:[\\/]|$)|^(?:[a-z]:|[\\/])/i;

/** Stands among the places when not all of them were looked at. */
export const TOO_MANY_PLACES = "perhaps, the line names more places than Omega can look at";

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

const MADE_UP = "/omega-program-folder";
/** With `/`, as Git Bash writes it: `echo` takes the `\n` of `Files\nodejs` for the end of a line. */
const inBash = (place: string): string =>
  path.sep === "\\" ? regExpReplace(place, /\\/gu, "/") : place;
/** Windows takes `c:\Tools` and `C:\tools` for one place. */
const sameName = (place: string): string => (path.sep === "\\" ? place.toLowerCase() : place);

/**
 * Whether `/tools` is the same place for the line check as for the open folder. On Windows the check takes the disk that Omega
 * was started from, and the folder can lie on another one.
 */
const hasOneDisk = (cwd: string): boolean =>
  sameName(path.parse(path.resolve(cwd)).root) === sameName(path.resolve("/"));

/** A folder of `$PATH` under a name that stays in one piece, on the disk of the open folder. It is the real one where that will do. */
function inOnePiece(folder: string, cwd: string): string {
  const full = path.resolve(cwd, folder);
  const { root } = path.parse(full);
  const name = full.slice(root.length);
  const plain = regExpReplace(name, ENDS_A_PLACE, "_");
  const isOnThisDisk = sameName(root) === sameName(path.parse(path.resolve(cwd)).root);
  // Only there: a link such as `/tmp/a/link` keeps its name, for a `..` behind it goes up from where it leads.
  const isLikeADrive = path.sep === "\\" && regExpTest(LIKE_A_DRIVE, name);
  const isWhole = plain === name && isOnThisDisk && hasOneDisk(cwd) && !isLikeADrive;
  return isWhole ? `/${inBash(name)}` : `${MADE_UP}/${inBash(plain)}`;
}

/** The place itself, when `place` was made from a name of {@link inOnePiece}. */
function asItIs(found: string, searched: readonly string[], cwd: string): string {
  // The line check names it on its own disk.
  const made = path.relative(path.resolve(MADE_UP), found);
  const place = regExpTest(LEADS_AWAY, made) ? found : path.resolve(cwd, MADE_UP, made);
  if (regExpTest(LEADS_AWAY, path.relative(path.resolve(cwd, MADE_UP), place))) return place;
  const ways = searched.map((folder) => ({
    folder,
    way: path.relative(path.resolve(cwd, inOnePiece(folder, cwd)), place),
  }));
  const [nearest] = ways.sort((a, b) => a.way.length - b.way.length);
  return nearest === undefined ? place : path.resolve(cwd, nearest.folder, nearest.way);
}

/** The absolute places that no word of the line names as it stands. */
export async function placesTheShellMakes(line: LineOfAShell): Promise<ReadonlySet<string>> {
  const { argv, cwd, env } = line;
  const text = argv.at(-1) ?? "";
  const found = new Set<string>();
  if (!isReadByShell(text)) return found;
  // `$PATH` stands for folders of programs, and nothing in the line opens them. A blank or a drive in one makes no new place.
  const searched = (env["PATH"] ?? "").split(path.delimiter).filter((folder) => folder !== "");
  const pieces = searched.map((folder) => inOnePiece(folder, cwd));
  const PATH =
    pieces.length === 0 || regExpTest(PART_OF_PATH, text)
      ? env["PATH"]
      : pieces.join(path.delimiter);
  const written = new Set(
    [...line.written, ...searched, ...pieces].map((word) => sameName(path.resolve(cwd, word))),
  );
  // On two disks these are all made-up names, so no real place is taken for one of them.
  for (const piece of pieces) written.add(sameName(path.resolve(piece)));
  const isSlashASign =
    regExpTest(SLASH_AS_SIGN, text) || line.words.some((word) => regExpTest(SLASH_OPTION, word));
  if (isSlashASign) written.add(sameName(path.resolve(cwd, "/")));
  const add = (place: string): void => {
    const first = regExpReplace(place, NEXT_PLACE, "");
    if (written.has(sameName(place)) || written.has(sameName(first))) return;
    found.add(asItIs(first, searched, cwd));
  };
  const policy = {
    root: line.root,
    cwd,
    env: { PATH, HOME: env["HOME"], PWD: cwd },
    denylist: [],
    deniedProgram: () => false,
    protectedPathOf: async (place: string) => {
      add(place);
      return undefined;
    },
    // A link that a program meets on its way through the folder stands in no line.
    namesOnly: true as const,
  };
  const { protectedPath, unfinished } = await guardShellCommand(argv, policy);
  // Nothing is protected here, so this only says that the check gave up.
  if (protectedPath !== undefined || unfinished !== undefined) found.add(TOO_MANY_PLACES);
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
