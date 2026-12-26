import { lstatSync, statSync, type BigIntStats, type Stats } from "node:fs";
import { homedir, release, tmpdir } from "node:os";
import path from "node:path";
import { isPathInsideRoot, LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { ownField, regExpExec, regExpTest } from "../own-fields.js";
import {
  canBeShown,
  FILES_OF,
  isOnAnotherComputer,
  mayBeAskedAbout,
  namedAs,
  realFolder,
} from "./outside-folder-refusal.js";
import { onlyEndsOthers } from "./far-acts.js";
import { CANNOT_END_OTHERS, LIES_OUTSIDE } from "./own-folder-refusal.js";
import { readPlainCommandLine, type PlainCommand, type PlainWord } from "./plain-command-line.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import type { RefusalWords } from "./refusal-words.js";
import {
  CHAT_FORBIDDEN_NAMES,
  CHAT_FORBIDDEN_PATHS,
  CHAT_READ_ONLY_NAMES,
} from "./sandbox-policy.js";

// Calls that the sandbox refuses whatever anybody answers. The gate says so and asks nothing: a yes that does nothing is
// worse than no question. What is not certain here is asked about as before.

const NAMED =
  /^Sandbox anti-leak policy forbids command referencing protected path: (.+?)(?: \(a name inside [^)]*\))?(?:\. [^\n]+)?$/u;

/**
 * The refusal of a change to a protected file by one of Omega's own file tools, in the words that the tool itself has for it.
 */
export async function protectedFileRefusal(
  request: ToolApprovalRequest,
  tool: string | undefined,
  sandbox: LocalSandbox,
): Promise<string | undefined> {
  if (tool === undefined || !Object.hasOwn(FILES_OF, tool)) return undefined;
  const root: string | undefined =
    sandbox instanceof ReadRootSandbox ? sandbox.primaryRoot : sandbox.root;
  if (root === undefined) return undefined;
  for (const name of FILES_OF[tool]!) {
    const file = ownField(request.arguments, name);
    if (typeof file !== "string" || file.trim() === "" || file.includes("\0")) continue;
    if (leadsElsewhere(root, file)) continue;
    const kept =
      (await protectedAtTop(sandbox, root, file)) ?? (await protectedAnywhere(sandbox, root, file));
    if (kept !== undefined)
      return `Sandbox anti-leak policy forbids write of protected path: ${kept}`;
  }
  return undefined;
}

/**
 * Whether a look at this file could reach another computer: it lies there, or a protected place at the top of the folder is a
 * link that leads there. Such a file is not looked at before a yes, and the system would sign in there with the person's
 * name. The gate refuses it afterwards by its text alone.
 */
function leadsElsewhere(root: string, file: string): boolean {
  const places = [file, ...IN_EVERY_FOLDER, ...CHAT_FORBIDDEN_PATHS].map((place) =>
    path.resolve(root, place),
  );
  try {
    return places.some((place) => isOnAnotherComputer(place, [root]));
  } catch {
    return true;
  }
}

/**
 * The protected place that the sandbox names for a command with this file; asking it so changes nothing. That check is wider
 * than the one of the file tools, so its answer counts only when the file lies in the place.
 */
async function protectedAtTop(
  sandbox: LocalSandbox,
  root: string,
  file: string,
): Promise<string | undefined> {
  let refusal: string | undefined;
  try {
    // Not every sandbox can be asked, and one that cannot does not say that anything is protected.
    refusal = (await sandbox.inspectCommand?.({ command: "touch", args: ["--", file], cwd: "." }))
      ?.refusal;
  } catch {
    return undefined;
  }
  const kept = regExpExec(NAMED, refusal ?? "")?.[1];
  if (kept === undefined) return undefined;
  const place = path.resolve(root, kept);
  const target = path.resolve(root, file);
  const isInside =
    isPathInsideRoot(place, target) || isPathInsideRoot(realFolder(place), realFolder(target));
  return isInside ? kept : undefined;
}

/** The names that no file tool changes in any folder of the project. */
const IN_EVERY_FOLDER = new Set([...CHAT_FORBIDDEN_NAMES, ...CHAT_READ_ONLY_NAMES]);

async function protectedAnywhere(
  sandbox: LocalSandbox,
  root: string,
  file: string,
): Promise<string | undefined> {
  const target = path.resolve(root, file);
  for (const [top, at] of [
    [root, target],
    [realFolder(root), realFolder(target)],
  ] as const) {
    if (!isPathInsideRoot(top, at)) continue;
    const parts = path.relative(top, at).split(path.sep);
    const index = parts.findIndex((part) => IN_EVERY_FOLDER.has(part));
    // Where this session protects nothing, it does not protect that name at the top either.
    if (index !== -1 && (await protectedAtTop(sandbox, root, parts[index]!)) !== undefined)
      return parts.slice(0, index + 1).join(path.sep);
  }
  return undefined;
}

export interface KeptInside extends RefusalWords {
  readonly reason: string;
}

/**
 * The refusal of a command that writes outside the open folder, where the system itself holds the writes of every command
 * inside it. Only what a line writes for sure, by its own words, counts. A line of several commands is refused as a whole, also
 * when others of them would have worked: a yes to it could not do what the line says.
 */
export function outsideWriteRefusal(
  line: string,
  cwd: string | undefined,
  sandbox: LocalSandbox,
): KeptInside | undefined {
  const held = heldFolders(sandbox);
  if (held === undefined) return undefined;
  const openFolder = sandbox instanceof ReadRootSandbox ? sandbox.primaryRoot : sandbox.root;
  const place = { held, openFolder, dir: path.resolve(openFolder, cwd ?? "."), sandbox };
  const decisive = decisiveCommand(line);
  const whole = decisive === undefined ? undefined : refusalOf(writtenBy(decisive), place);
  if (whole !== undefined) return whole;
  const inPart = { ...place, isInPart: true };
  for (const part of sureParts(line).slice(0, MOST_PARTS)) {
    const first = decisiveCommand(part.text);
    const kept =
      refusalOf(part.outputs, inPart) ??
      (first === undefined ? undefined : refusalOf(writtenBy(first), inPart));
    if (kept !== undefined) return kept;
  }
  return undefined;
}

/**
 * The files outside that the line writes for sure, when a yes can open them all: each is one plain file, or a new one in a folder
 * that is there, and the command writes into the file itself. `mkdir`, `mv` or `rm` change the folder around it, and no yes opens a
 * whole folder outside. Undefined when one of them stays closed, and when there is none.
 */
export function outsideFilesToOpen(
  line: string,
  cwd: string | undefined,
  sandbox: LocalSandbox,
): readonly OpenedFile[] | undefined {
  if (!(sandbox instanceof ReadRootSandbox)) return undefined;
  const dir = path.resolve(sandbox.primaryRoot, cwd ?? ".");
  const decisive = decisiveCommand(line);
  const parts = sureParts(line).slice(0, MOST_PARTS + 1);
  if (parts.length > MOST_PARTS) return undefined;
  const all = [
    ...(decisive === undefined ? [] : writtenBy(decisive)),
    ...parts.flatMap(({ text, outputs }) => {
      const first = decisiveCommand(text);
      return [...outputs, ...(first === undefined ? [] : writtenBy(first))];
    }),
  ];
  if (!all.some(({ file }) => leavesFolder(path.resolve(dir, file), sandbox))) return undefined;
  const held = heldFolders(sandbox);
  if (held === undefined) return undefined;
  const files = new Map<string, OpenedFile>();
  for (const written of all) {
    const place = path.resolve(dir, written.file);
    if (isOnAnotherComputer(place, held)) return undefined;
    try {
      if (
        regExpTest(DEVICE, place) ||
        held.some((root) => isPathInsideRoot(root, realFolder(place)))
      )
        continue;
      const file = fileToOpen(written, place, dir, sandbox.primaryRoot);
      if (file === undefined) return undefined;
      files.set(file.file, file);
    } catch {
      return undefined;
    }
  }
  return files.size === 0 ? undefined : [...files.values()];
}

/** A file that a yes opens, by its real path. */
export interface OpenedFile {
  readonly file: string;
  /** The rights that a new one gets: those of the file that `cp` copies, so that a program stays one. */
  readonly mode?: number;
}

/** The one file that a command in `dir` writes into, when a person may be asked about it. */
function fileToOpen(
  { asText, ofProgram, copyOf }: Written,
  place: string,
  dir: string | undefined,
  openFolder: string,
): OpenedFile | undefined {
  if (asText === undefined && ofProgram === undefined) return undefined;
  if (isOnAnotherComputer(place, [openFolder])) return undefined;
  const isFolder = statSync(place, { throwIfNoEntry: false })?.isDirectory() === true;
  if (isFolder && copyOf === undefined) return undefined;
  const file = openable(isFolder ? path.join(place, path.basename(copyOf!)) : place, openFolder);
  if (file === undefined || copyOf === undefined) return file === undefined ? undefined : { file };
  const source = path.resolve(dir ?? "/", copyOf);
  if (isOnAnotherComputer(source, [openFolder])) return { file };
  const from = statSync(source, { throwIfNoEntry: false });
  return { file, ...(from?.isFile() === true ? { mode: from.mode & 0o777 } : {}) };
}

/** A name in quotes, also with a backslash before them. */
const NAME = String.raw`(\\?["'\x60])((?:(?!\1)[^\n])+?)\1`;
/** Programs that run code which stands in the line. */
const RUNS_CODE =
  /(?:^|[\s;&|(/])(?:node|deno|bun|tsx|python[\d.]*|pypy3?|ruby)(?=[ \t]+(?:-|eval\b)|[ \t]*<<)/u;
/** Where such code names the file that it writes. */
const WRITTEN_IN_CODE: readonly RegExp[] = [
  new RegExp(
    String.raw`\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|savefig|to_csv|to_json|to_excel|to_parquet|to_pickle)\s*\(\s*${NAME}(?=\s*[,)])`,
    "gu",
  ),
  new RegExp(
    String.raw`\b(?:copyFile|copyFileSync|copyfile|copy2?)\s*\([^(),]+,\s*${NAME}(?=\s*[,)])`,
    "gu",
  ),
  new RegExp(String.raw`\bopen\s*\(\s*${NAME}\s*,\s*(?:mode\s*=\s*)?\\?["'\x60][wa]`, "gu"),
  new RegExp(String.raw`\bPath\s*\(\s*${NAME}\s*\)\s*\.\s*write_`, "gu"),
];
/** Options that name such a file: long ones of any program, `-o` where it means that. */
const OUTPUT_OPTION =
  /(?<=^|\s)--(?:out|output|output-file|outfile|out-file|log-file|report-file)(?:=|\s+)/gu;
const SHORT_OUTPUT_OPTION =
  /^\s*(?:(?:curl|sort|gcc|g\+\+|cc|c\+\+|clang|clang\+\+|rustc|go|pandoc)\s(?:.*\s)?-o|wget\s(?:.*\s)?-O)\s*/u;
/** Words of the shell in front of a command, and its brackets. */
const NO_COMMAND = /(?<=^|[\s;&|(){}])(?:if|then|elif|else|while|until|do|!)(?=\s)|[(){}`]/gu;

/**
 * The files outside that the line writes when it comes to it, as far as it names them, and that a yes can open: behind a `||`, in a
 * pipe or an `if`, in code (`node -e`) and behind an option (`curl -o`). Nobody knows here whether the line comes to it, so such a
 * line is never refused before a question.
 */
export function filesPerhapsWritten(
  line: string,
  cwd: string | undefined,
  sandbox: LocalSandbox,
): readonly OpenedFile[] {
  if (!(sandbox instanceof ReadRootSandbox) || line.length > LONGEST_TEXT) return [];
  const { written, dir } = writtenPerhaps(line, path.resolve(sandbox.primaryRoot, cwd ?? "."));
  if (!written.some(({ file }) => leavesFolder(path.resolve(dir ?? "/", file), sandbox))) return [];
  const held = heldFolders(sandbox);
  if (held === undefined) return [];
  const files = new Map<string, OpenedFile>();
  for (const one of written) {
    if (files.size >= MOST_NAMED) break;
    if (dir === undefined && !path.isAbsolute(one.file)) continue;
    const place = path.resolve(dir ?? "/", one.file);
    const file = fileToOpen(one, place, dir, sandbox.primaryRoot);
    if (file !== undefined && !held.some((root) => isPathInsideRoot(root, file.file)))
      files.set(file.file, file);
  }
  return [...files.values()];
}

/**
 * Whether `place` can lie outside the open folder. Asked first: what the system holds takes longer to say. Not so on another computer: a
 * yes opens no file there, and before it nobody looks there.
 */
function leavesFolder(place: string, sandbox: ReadRootSandbox): boolean {
  try {
    if (isOnAnotherComputer(place, [sandbox.primaryRoot])) return false;
    if (regExpTest(DEVICE, place)) return false;
    return !isPathInsideRoot(realFolder(sandbox.primaryRoot), realFolder(place));
  } catch {
    return true;
  }
}

/** The files outside that a yes to the line opens. Undefined when there is none, or when the line writes a place that stays closed. */
export function filesToOpen(
  line: string,
  cwd: string | undefined,
  sandbox: LocalSandbox,
): readonly OpenedFile[] | undefined {
  const sure = outsideFilesToOpen(line, cwd, sandbox);
  if (sure === undefined && outsideWriteRefusal(line, cwd, sandbox) !== undefined) return undefined;
  const files = new Map<string, OpenedFile>();
  for (const one of [...filesPerhapsWritten(line, cwd, sandbox), ...(sure ?? [])])
    files.set(one.file, one);
  return files.size === 0 ? undefined : [...files.values()];
}

/**
 * The places outside behind a `>` of the line that only the shell can read (`../$NAME.txt`), as they stand there. A yes does not open
 * them, and the line fails at them: the card says so beside the files that it does open.
 */
export function placesNotRead(line: string): readonly string[] {
  return line.length > LONGEST_TEXT
    ? []
    : [...new Set(writtenPerhaps(line, "/").unread)].slice(0, MOST_NAMED);
}

/** The line without every text that the lines below give to a command (`<<END`): a `>` in it is a sign of that text. */
function withoutAnyGivenText(line: string): string {
  const kept: string[] = [];
  let ends: string[] = [];
  for (const row of line.split("\n")) {
    if (ends.length > 0) {
      if (row.replace(/^\t+/u, "") === ends[0]) ends = ends.slice(1);
      continue;
    }
    kept.push(row);
    ends = [...row.matchAll(/(?<!<)<<-?\s*(["']?)([\w.-]+)\1/gu)].map(([, , end = ""]) => end);
  }
  return kept.join("\n");
}

/** What `line` writes when it comes to it, and the folder that its names start from: undefined when that changes on the way. */
function writtenPerhaps(
  line: string,
  startsIn: string,
): {
  readonly written: readonly Written[];
  readonly dir: string | undefined;
  /** Places behind a `>` that only the shell can read, as they stand in the line. */
  readonly unread: readonly string[];
} {
  const written: Written[] = [];
  const unread: string[] = [];
  const add = (name: string): void => {
    if (!regExpTest(/[$*?`{}]/u, name)) written.push({ file: withHome(name), asText: "whole" });
  };
  const text = withoutAnyGivenText(line);
  const seen = withoutTexts(text);
  if (regExpTest(RUNS_CODE, seen ?? line))
    for (const pattern of WRITTEN_IN_CODE)
      for (const [, , name = ""] of line.matchAll(pattern)) add(name);
  if (seen === undefined) return { written, unread, dir: folderAfterCd(line, line, startsIn) };
  const isHomeKnown = !regExpTest(/(?<!\w)HOME=/u, seen);
  const signs = seen.replace(NO_COMMAND, (word) => " ".repeat(word.length));
  // Both have the same length, sign for sign.
  const own = text
    .split("")
    .map((sign, at) => (signs[at] === seen[at] ? sign : " "))
    .join("");
  let from = 0;
  const command = (to: number): void => {
    const piece = own.slice(from, to);
    written.push(...outputsOf(own, signs, { from, to }, "waits", isHomeKnown, unread));
    for (const one of readPlainCommandLine(isHomeKnown ? withHome(piece.trim()) : piece.trim()) ??
      [])
      written.push(...writtenBy(one));
    const short = regExpExec(SHORT_OUTPUT_OPTION, piece);
    for (const { 0: option, index } of [
      ...piece.matchAll(OUTPUT_OPTION),
      ...(short ?? []).slice(0, 1).map((found) => ({ 0: found, index: 0 })),
    ]) {
      const file = plainPlace(wordAt(piece, index + option.length), isHomeKnown);
      if (file !== undefined) written.push({ file, asText: "whole" });
    }
  };
  for (const { 0: sign, index } of signs.matchAll(SIGNS)) {
    if (!["&&", "||", "|", "|&", ";", "&", "\n"].includes(sign)) continue;
    command(index);
    from = index + sign.length;
  }
  command(signs.length);
  return { written, unread, dir: folderAfterCd(text, seen, startsIn) };
}

/** Where the commands of a line are: `dir`, or the folder that its first `cd` goes to. Undefined when it changes more than that. */
function folderAfterCd(text: string, seen: string, dir: string): string | undefined {
  if (!regExpTest(OTHER_FOLDER, seen)) return dir;
  const first = regExpExec(/^\s*cd\s+([^\s;&|<>]+)\s*(?:&&|;|\n)/u, text);
  if (first === null || regExpTest(/[(){}`]/u, seen)) return undefined;
  if (regExpTest(OTHER_FOLDER, seen.slice(first[0].length))) return undefined;
  const place = plainPlace(first[1] ?? "", true);
  return place === undefined ? undefined : path.resolve(dir, place);
}
const LONGEST_TEXT = 100_000;
/** So many files stand on one card. */
const MOST_NAMED = 10;

/**
 * `place` as the one file that a yes can open: a plain file of this person with no second name, or none yet in a folder that is
 * there; no closed place.
 */
export function openable(place: string, openFolder: string): string | undefined {
  try {
    if (isOnAnotherComputer(place, [openFolder])) return undefined;
    const real = realFolder(place);
    // The rules of macOS cannot name a file with a backslash, and nothing holds a command on Windows.
    if (real.includes("\\") || !mayBeAskedAbout(place, real)) return undefined;
    const found = lstatSync(real, { throwIfNoEntry: false });
    return found === undefined || isPlainOwnFile(found) ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether commands have a folder of their own for temporary files, held apart from `/tmp`. On Linux an account without a folder for
 * sockets gets none (core, sandbox-temp-directory.ts), as in many containers.
 */
export function haveOwnTemporaryFolder(sandbox: LocalSandbox): boolean {
  if (heldFolders(sandbox) === undefined) return false;
  if (process.platform !== "linux") return true;
  const uid = process.geteuid?.();
  if (uid === 0 || (sandbox.environmentOf({})["XDG_RUNTIME_DIR"] ?? "") !== "") return true;
  try {
    const own = statSync(`/run/user/${uid}`);
    return own.isDirectory() && own.uid === uid && (own.mode & 0o700) === 0o700;
  } catch {
    return false;
  }
}

/**
 * The refusal of a line that writes nothing outside but temporary files: commands have a folder of their own for them, so nobody is
 * asked. Undefined for any other line. A person who wants that very place is asked when the same line comes again.
 */
export function temporaryFilesRefusal(
  files: readonly OpenedFile[],
  sandbox: LocalSandbox,
): KeptInside | undefined {
  const folders = ["/tmp", "/var/tmp", tmpdir()].map(realFolder);
  const [first] = files;
  if (first === undefined || !(sandbox instanceof ReadRootSandbox)) return undefined;
  const isTemporary = files.every(({ file }) =>
    folders.some((folder) => isPathInsideRoot(folder, file)),
  );
  if (!isTemporary || !haveOwnTemporaryFolder(sandbox)) return undefined;
  const why = `${namedAs(first.file, first.file)}${LIES_OUTSIDE}${sandbox.primaryRoot}), and a command cannot write there, so Omega did not ask.`;
  return {
    reason: `${why} You ${TERMINAL} your own.`,
    reasonForModel: `Not run: write to "$TMPDIR" instead of the folder for temporary files that everybody shares. ${why} If the person asked for exactly this place, send the same line again: then they are asked.`,
    offersAnotherWay: true,
  };
}

/** A file with a second name is another file too, which nobody would see on the card. */
export function isPlainOwnFile(found: Stats | BigIntStats): boolean {
  const own = process.getuid?.();
  return (
    found.isFile() && Number(found.nlink) === 1 && (own === undefined || Number(found.uid) === own)
  );
}

/** So many commands of a line are looked at: each asks the disk where its file lies. Behind them it is asked about as before. */
const MOST_PARTS = 200;

interface Place {
  readonly held: readonly string[];
  readonly openFolder: string;
  /** The folder that the line starts in. */
  readonly dir: string;
  readonly sandbox: LocalSandbox;
  /** Other commands stand in the line: one before it can put a folder in the place of a link that leads outside. */
  readonly isInPart?: boolean;
}

function refusalOf(
  all: readonly Written[],
  { held, openFolder, dir, sandbox, isInPart }: Place,
): KeptInside | undefined {
  let kept: KeptInside | undefined;
  for (const written of all) {
    const { only, isPart } = written;
    const target = path.resolve(dir, written.file);
    if (isOnAnotherComputer(target, held)) return undefined;
    let real: string;
    try {
      real = realFolder(target);
      // `mkdir -p` of a folder that is there, and `rm -f` of a file that is not, change nothing and end well.
      // Asked only for these two: in a folder that nobody may enter the question itself fails.
      if (only !== undefined) {
        const isThere = lstatSync(target, { throwIfNoEntry: false }) !== undefined;
        if (isThere !== (only === "when there")) {
          if (isPart) return undefined;
          continue;
        }
      }
    } catch {
      return undefined;
    }
    if (regExpTest(DEVICE, real) || held.some((root) => isPathInsideRoot(root, real))) {
      if (isPart) return undefined;
      continue;
    }
    if (isInPart === true && held.some((root) => isPathInsideRoot(root, target))) return undefined;
    const why = `${namedAs(target, real)}${LIES_OUTSIDE}${openFolder}), and a command cannot write there, so Omega did not ask.`;
    kept ??= {
      reason: `${why} You ${TERMINAL} your own.`,
      ...(written.ofProgram === undefined
        ? wordsForModel(why, wayWithFileTool(written, target, sandbox))
        : wordsForOutput(why, written.ofProgram)),
    };
    if (!isPart) return kept;
  }
  return kept;
}

/**
 * The words for the model about a command line that was to start in a folder outside, when it writes one text file there. No
 * command starts there, and the file tool can do the same after a question. `refusal` is what the sandbox said.
 */
export function wordsForStartOutside(
  refusal: string,
  line: string,
  cwd: string | undefined,
  sandbox: LocalSandbox,
): RefusalWords | undefined {
  if (cwd === undefined || !(sandbox instanceof ReadRootSandbox)) return undefined;
  if (!refusal.startsWith("Sandbox path escapes root: ")) return undefined;
  const openFolder = sandbox.primaryRoot;
  const dir = path.resolve(openFolder, cwd);
  const decisive = decisiveCommand(line);
  const written = decisive === undefined ? undefined : writtenBy(decisive)[0];
  if (written === undefined || !canBeShown(dir)) return undefined;
  const target = path.resolve(dir, written.file);
  try {
    if (isOnAnotherComputer(target, [openFolder])) return undefined;
    const real = realFolder(target);
    if (isPathInsideRoot(realFolder(openFolder), real)) return undefined;
  } catch {
    return undefined;
  }
  const way = wayWithFileTool(written, target, sandbox);
  return way === undefined
    ? undefined
    : wordsForModel(
        `"${dir}"${LIES_OUTSIDE}${openFolder}), and no command starts there, so Omega did not ask.`,
        way,
      );
}

/**
 * The command that decides whether a line does anything. In a pipeline each program does its own work: the one before the
 * write (`npm test | tee ../log.txt`), and the one behind it, which still gets the text (`tee ../log.txt | wc -l`). So only its
 * last command counts, behind commands that just print. What stands behind a `&&` runs only after it has worked.
 * Undefined for a line that cannot be read.
 */
function decisiveCommand(line: string): PlainCommand | undefined {
  const commands = firstPart(withHome(withoutGivenText(line).trimEnd()));
  const isOnePipeline =
    commands.slice(0, -1).every(({ endedBy }) => endedBy === "|") &&
    commands.at(-1)?.endedBy === "";
  return isOnePipeline && commands.slice(0, -1).every(onlyPrints) ? commands.at(-1) : undefined;
}

/** So many `&&` are tried; in a long text between quotes there can be thousands. */
const MOST_PLACES = 20;
/** `2>&1` and `&>`, where `&` ends no command. */
const NO_END = /&&|\d?>&\d|&>/gu;
/** What can begin a command that runs whatever became of the one before it. */
const RUNS_ANYWAY = /[;&\n]|\|\|/u;

/**
 * The commands in front of the first `&&`, when all that stands behind it runs only after they have worked. That rest is not
 * read: nothing of it runs here. The whole line when it has no `&&`, and nothing when a part of it runs anyway.
 */
function firstPart(line: string): readonly PlainCommand[] {
  let at = line.indexOf("&&");
  for (let tried = 0; at >= 0 && tried < MOST_PLACES; tried += 1) {
    // Between quotes `&&` is only text, and then the words before it cannot be read alone.
    const commands = readPlainCommandLine(line.slice(0, at));
    if (commands !== undefined)
      return regExpTest(RUNS_ANYWAY, line.slice(at).replace(NO_END, " ")) ? [] : commands;
    at = line.indexOf("&&", at + 2);
  }
  return readPlainCommandLine(line) ?? [];
}

/** Whether a command does nothing but write text into the pipe behind it. */
const onlyPrints = ({ words, output }: PlainCommand): boolean =>
  output === undefined && ["echo", "printf", "cat"].includes(words[0].text);

/**
 * The line without the text that its first command gets from the lines below (`cat > notes.txt <<'EOF'`). Only where the word
 * for the end is in quotes: then the shell runs nothing of that text.
 */
function withoutGivenText(line: string): string {
  const [first, ...rest] = line.split("\n");
  const opens = regExpExec(/\s?<<(-?)\s?(['"])(\w+)\2/u, first!);
  if (opens === null) return line;
  const before = first!.slice(0, opens.index);
  const end = rest.findIndex(
    (one) => (opens[1] === "" ? one : one.replace(/^\t+/u, "")) === opens[3],
  );
  // Between quotes `<<` is only text, and then the words before it cannot be read alone.
  return end < 0 || readPlainCommandLine(withHome(before)) === undefined
    ? line
    : [before + first!.slice(opens.index + opens[0].length), ...rest.slice(end + 1)].join("\n");
}

/** What the shell takes as it stands, or as one text in double quotes; and the two ways to write the home folder. */
const HOME_AND_QUOTES =
  /'[^']*'|"(?:[^"\\]|\\[^])*"|\\[^]|(?<=^|[\s>|;&])~(?=[/\s|;&]|$)|\$(?:HOME(?!\w)|\{HOME\})/gu;
const HOME_IN_QUOTES = /\\[^]|\$(?:HOME(?!\w)|\{HOME\})/gu;

/**
 * The line with the home folder in place of `~`, `$HOME` and `${HOME}`, as the shell reads them. Omega gives the command that
 * folder itself. The reader of plain lines leaves a line with one of them alone. No line that is looked at here sets HOME
 * before it writes: only its first command counts, or the last one of a pipeline.
 */
function withHome(line: string): string {
  const home = homedir();
  if (!regExpTest(/^\/[\w./@+-]+$/u, home)) return line;
  return line.replace(HOME_AND_QUOTES, (part) => {
    if (part === "~" || part.startsWith("$")) return home;
    return part.startsWith('"')
      ? part.replace(HOME_IN_QUOTES, (inside) => (inside.startsWith("$") ? home : inside))
      : part;
  });
}

const TERMINAL = "can type the command in a terminal of";

/** What works comes first: a way that stands at the end is taken less often. */
function wordsForModel(why: string, way: string | undefined): RefusalWords {
  return way === undefined
    ? { reasonForModel: `Not run: ${why} Say so; the person ${TERMINAL} their own.` }
    : {
        reasonForModel: `Not run: ${way} instead, and the person is asked. ${why} When it takes more than one text file, say so; the person ${TERMINAL} their own.`,
        offersAnotherWay: true,
        isSameEffect: true,
      };
}

/** The words about a program that writes what it prints into a file outside: the shell does not even start it then. */
function wordsForOutput(why: string, how: "waits" | "in the background"): RefusalWords {
  const file = 'send its output to a file in the open folder or in "$TMPDIR"';
  const way =
    how === "waits"
      ? file
      : `start it with background: true and without "&" and the file, then Omega keeps its output, or ${file},`;
  return { reasonForModel: `Not run: ${way} instead. ${why}`, offersAnotherWay: true };
}

/** The call of the file tool that does the same, where a person can say yes to it (outside-file-yes.ts). */
function wayWithFileTool(
  { asText, copyOf }: Written,
  place: string,
  sandbox: LocalSandbox,
): string | undefined {
  if (asText === undefined || !(sandbox instanceof ReadRootSandbox)) return undefined;
  try {
    const there = statSync(place, { throwIfNoEntry: false });
    // A new text for a file that is there would replace what it holds, and `touch` leaves that alone.
    if (there !== undefined && asText === "empty") return undefined;
    const isFolder = there?.isDirectory() === true;
    if (isFolder && copyOf === undefined) return undefined;
    const file = isFolder ? path.join(place, path.basename(copyOf!)) : place;
    if (isOnAnotherComputer(file, [sandbox.primaryRoot])) return undefined;
    if (!mayBeAskedAbout(file, realFolder(file))) return undefined;
    return asText === "added"
      ? `add to "${file}" with file_write and mode "append"`
      : `write "${file}" with file_write`;
  } catch {
    return undefined;
  }
}

/** Since this version of Linux the fence of a command also keeps its signals inside (core, sandbox-linux-landlock.ts). */
const KEEPS_SIGNALS = [6, 12] as const;

/** Outputs that make no file: `2>/dev/null`, `2>&1`. */
const NO_FILE = /(?:\d|&)?>{1,2}\s*(?:\/dev\/null(?![\w/.-])|&\s*\d)/gu;

/** Whether the system keeps a command from every program that it did not start itself. */
export function commandsAreApart(
  sandbox: LocalSandbox,
  system: { readonly platform: string; readonly version: string } = {
    platform: process.platform,
    version: release(),
  },
): boolean {
  if (system.platform !== "linux" || !(sandbox instanceof LocalSandbox)) return false;
  try {
    const { shell } = sandbox.describeConfinement();
    if (shell.writeConfinement !== "enforced") return false;
    // In a mount namespace a command has its own list of processes, too.
    if (shell.mountNamespace?.enforced === true) return true;
  } catch {
    return false;
  }
  const [major = 0, minor = 0] = system.version.split(".").map((part) => Number.parseInt(part, 10));
  return major > KEEPS_SIGNALS[0] || (major === KEEPS_SIGNALS[0] && minor >= KEEPS_SIGNALS[1]);
}

/**
 * The refusal of a line that does nothing else than end programs that another command started, where a command cannot do
 * that: after a yes it would end nothing.
 */
export function endingOthersRefusal(line: string): KeptInside | undefined {
  if (!onlyEndsOthers(line)) return undefined;
  // The text of `bash -c '…'` stands in quotes, and it can write a file as well.
  const seen = regExpTest(/(?<![\w-])(?:ba|z)?sh(?![\w-])/u, line) ? line : withoutTexts(line);
  if (seen === undefined || seen.replace(NO_FILE, "").includes(">")) return undefined;
  return {
    reason: CANNOT_END_OTHERS,
    reasonForModel: `Not run: stop your own background job with shell_kill and its jobId instead. A command here cannot end a program that another command started, so Omega did not ask. For any other program say so; the person ${TERMINAL} their own.`,
    offersAnotherWay: true,
  };
}

/** Places that are no files. */
const DEVICE = /^\/(?:dev|proc|sys)(?:\/|$)/u;

/** The real folders in which the system lets a command write, or undefined when it holds nothing or does not say so. */
function heldFolders(sandbox: LocalSandbox): readonly string[] | undefined {
  if (!(sandbox instanceof LocalSandbox)) return undefined;
  try {
    const { shell } = sandbox.describeConfinement();
    return shell.writeConfinement === "enforced" && shell.writableRoots.length > 0
      ? shell.writableRoots.flatMap((root) => [path.resolve(root), realFolder(root)])
      : undefined;
  } catch {
    return undefined;
  }
}

interface Written {
  readonly file: string;
  /** The file tool that writes one text file does the same: a whole text, one behind what is there, or a new empty file. */
  readonly asText?: "whole" | "added" | "empty" | undefined;
  /** The file it copies. Where `file` is a folder, the copy lies in it under the same name. */
  readonly copyOf?: string;
  /** The command writes only when the file is there, or only when it is not. */
  readonly only?: "when there" | "when missing" | undefined;
  /** One of several files that the command works on one by one, so the others can still succeed. */
  readonly isPart?: boolean;
  /** What a program prints goes into it; the file tool cannot do that. Whether the line waits for the program. */
  readonly ofProgram?: "waits" | "in the background";
}

/** Options that change nothing about which words are files. Any other option makes the command one that is not known here. */
const PLAIN_OPTION: Readonly<Record<string, RegExp>> = {
  touch: /^-[am]+$/u,
  mkdir: /^-[pv]+$|^--parents$/u,
  rmdir: /^-[pv]+$/u,
  // Not with -f: behind the fence some places outside are hidden, and then `rm -f` ends well and the line goes on.
  rm: /^-[rRdvi]+$/u,
  unlink: /^$/u,
  tee: /^-[ai]+$/u,
  cp: /^-[rRafpdvLPi]+$/u,
  mv: /^-[fvi]+$/u,
  ln: /^-[sfnv]+$/u,
};
const ONLY: Readonly<Record<string, Written["only"]>> = {
  mkdir: "when missing",
  // It sets the time of a file that is there, and not every system holds that.
  touch: "when missing",
  rm: "when there",
  rmdir: "when there",
  unlink: "when there",
};
const AS_TEXT: Readonly<Record<string, (words: readonly string[]) => Written["asText"]>> = {
  touch: () => "empty",
  tee: (words) => (words.some((word) => /^-[ai]*a/u.test(word)) ? "added" : "whole"),
};
/** `cp -r` and `cp -a` copy whole folders, and no file tool does that. */
const copiesFolders = (word: string): boolean => /^-\w*[rRa]/u.test(word);
/**
 * The last word is what they make; the words before it are read. `mv` also takes them away, but where it cannot, it has made
 * the copy before: `mv ../report.txt .` leaves the file in the open folder and the old one in its place.
 */
const MAKES_LAST = new Set(["cp", "ln", "mv"]);

function writtenBy({ words, output, adds, variables }: PlainCommand): readonly Written[] {
  const named = output === undefined ? undefined : placeOf(output);
  const [program, ...rest] = words;
  const written: Written[] =
    named === undefined ? [] : [writtenOutput(program.text, named, adds === true, "waits")];
  if (program.quoted || program.pattern) return written;
  // git finds the file of its settings by variables, and those in front of it can name another one.
  const own =
    program.text === "git" && variables.length > 0 ? undefined : ofProgram(program.text, rest);
  // tee also writes to its own output, whatever becomes of the file that it names: `tee ../log.txt > in.txt`.
  if (program.text === "tee" && output !== undefined && own !== undefined)
    return named === undefined ? [] : [...written, ...asPart(own), ...asPart(written)];
  return own === undefined ? written : [...written, ...own];
}

/** What these print is a text that stands in the line, or in a file; the output of any other program is not known before. */
const PRINTS = new Set(["echo", "printf", "cat", "tee"]);
const writtenOutput = (
  program: string,
  file: string,
  adds: boolean,
  how: "waits" | "in the background",
): Written =>
  PRINTS.has(program) ? { file, asText: adds ? "added" : "whole" } : { file, ofProgram: how };

const asPart = (written: readonly Written[]): readonly Written[] =>
  written.map((one) => ({ ...one, isPart: true }));

function ofProgram(program: string, rest: readonly PlainWord[]): readonly Written[] | undefined {
  const texts = rest.map(({ text }) => text);
  if (program === "git" && texts[0] === "config" && texts.includes("--global")) {
    const [, ...given] = texts.filter((text) => text !== "--global");
    // `git config --global NAME VALUE` writes; with another option or without a value it may only read.
    return given.length === 2 && !given.some((text) => text.startsWith("-"))
      ? [{ file: path.join(homedir(), ".gitconfig") }]
      : undefined;
  }
  const changed = changedInPlace(program, rest);
  if (changed !== undefined) {
    const files = changed.map(placeOf);
    if (files.includes(undefined)) return undefined;
    return files.flatMap((file) =>
      file === undefined ? [] : [{ file, only: "when there" as const, isPart: files.length > 1 }],
    );
  }
  const option = Object.hasOwn(PLAIN_OPTION, program) ? PLAIN_OPTION[program] : undefined;
  if (option === undefined) return undefined;
  const files = rest.filter(({ text, quoted }) => quoted || !text.startsWith("-"));
  if (rest.some((word) => !files.includes(word) && !regExpTest(option, word.text)))
    return undefined;
  const made = MAKES_LAST.has(program) ? files.slice(1).slice(-1) : files;
  const isCopyOfOne =
    program === "cp" && files.length === 2 && !files[0]!.pattern && !texts.some(copiesFolders);
  const asText = Object.hasOwn(AS_TEXT, program)
    ? AS_TEXT[program]!(texts)
    : isCopyOfOne
      ? "whole"
      : undefined;
  // The others go through their files one by one, and one that is not known here can succeed.
  const oneByOne = made.length > 1;
  if (oneByOne && made.some((word) => placeOf(word) === undefined)) return undefined;
  return made.flatMap((word) => {
    const file = placeOf(word);
    return file === undefined
      ? []
      : [
          {
            file,
            asText,
            ...(isCopyOfOne ? { copyOf: files[0]!.text } : {}),
            only: Object.hasOwn(ONLY, program) ? ONLY[program] : undefined,
            isPart: oneByOne,
          },
        ];
  });
}

/** The option with which these change a file: they put a new one in its place, and that takes the folder around it. */
const IN_PLACE: Readonly<Record<string, RegExp>> = {
  sed: /^-[nErsz]*i|^--in-place/u,
  gsed: /^-[nErsz]*i|^--in-place/u,
  perl: /^-\w*i/u,
};

function changedInPlace(
  program: string,
  rest: readonly PlainWord[],
): readonly PlainWord[] | undefined {
  const option = Object.hasOwn(IN_PLACE, program) ? IN_PLACE[program] : undefined;
  if (option === undefined || !rest.some(({ text }) => regExpTest(option, text))) return undefined;
  const names: PlainWord[] = [];
  let hasScript = false;
  for (let at = 0; at < rest.length; at += 1) {
    const word = rest[at]!;
    // `sed -i '' …` on macOS: no copy of the old file.
    if (word.text === "") continue;
    if (word.quoted || !word.text.startsWith("-")) names.push(word);
    else if (regExpTest(/^-\w*[ef]$|^--(?:expression|file)$/u, word.text)) {
      hasScript = true;
      at += 1;
    } else if (regExpTest(/^--(?:expression|file)=/u, word.text)) hasScript = true;
  }
  return hasScript ? names : names.slice(1);
}

/** The path that a word stands for, or undefined when the shell puts file names in its place. */
const placeOf = ({ text, pattern }: PlainWord): string | undefined =>
  pattern || text === "" ? undefined : text;

/** Commands of a line that run whatever becomes of the ones before them, and the files that their output goes to for sure. */
interface SurePart {
  readonly text: string;
  readonly outputs: readonly Written[];
}

/** What a shell runs only sometimes, more than once, somewhere else, or as text: nothing of such a line is sure. */
const NOT_SURE =
  /[`{}]|<<|[$<>=\w]\(|\[\[|(?:^|[\s;&|(])(?:if|then|elif|else|fi|for|while|until|do|done|case|esac|select|function|exit|return|eval|source|trap)(?=$|[\s;&|)])/u;
/** The signs between commands, and those that only look like one: `2>&1`, `&>file`, `>|file`. */
const SIGNS = /&&|\|\||\|&|&>>?|[<>]&|>\||[;&|\n]/gu;
const OTHER_FOLDER = /(?:^|[\s;&|(])(?:cd|pushd|popd)(?=$|[\s;&|)])/u;

/**
 * The parts of a line between `;`, `&` and the ends of its rows. None when it has something that is not sure. What stands behind a
 * `||` runs only when something before it failed; what stands before the first one runs like the rest.
 */
function sureParts(given: string): readonly SurePart[] {
  const text = withoutGivenText(given);
  const seen = withoutTexts(text);
  if (seen === undefined || regExpTest(NOT_SURE, seen)) return [];
  // A line that sets HOME itself means another folder by it.
  const isHomeKnown = !regExpTest(/(?<!\w)HOME=/u, seen);
  const signs = withoutBrackets(seen);
  if (signs === undefined) return [];
  const isMoved = regExpTest(OTHER_FOLDER, signs);
  const parts: SurePart[] = [];
  let from = 0;
  let commands: { readonly from: number; readonly to: number }[] = [];
  let commandFrom = 0;
  /** Where the first `||` of this part stands. */
  let otherwise: number | undefined;
  let hasPipe = false;
  const endCommand = (to: number): void => {
    // In a pipe the others work on when one of them cannot start.
    if (!hasPipe && otherwise === undefined) commands.push({ from: commandFrom, to });
  };
  const endPart = (to: number, sign: string): void => {
    endCommand(to);
    const how = sign === "&" ? "in the background" : "waits";
    const outputs = commands.flatMap((one) =>
      outputsOf(text, signs, one, how, isHomeKnown).filter(
        ({ file }) => !isMoved || path.isAbsolute(file),
      ),
    );
    const words = text.slice(from, otherwise ?? to);
    parts.push({ text: isMoved || !isHomeKnown || signs !== seen ? "" : words, outputs });
    commands = [];
    otherwise = undefined;
    hasPipe = false;
  };
  /** A row that ends with `&&`, `||` or `|` goes on in the next one. */
  let goesOn = false;
  for (const { 0: sign, index } of signs.matchAll(SIGNS)) {
    const end = index + sign.length;
    if (sign === "\n" && goesOn && signs.slice(commandFrom, index).trim() === "") continue;
    if (sign === ";" || sign === "&" || sign === "\n") {
      endPart(index, sign);
      from = end;
    } else if (sign === "&&") {
      endCommand(index);
      hasPipe = false;
    } else if (sign === "||") {
      endCommand(index);
      otherwise ??= index;
    } else if (sign === "|" || sign === "|&") hasPipe = true;
    else continue;
    goesOn = sign !== ";" && sign !== "&" && sign !== "\n";
    commandFrom = end;
  }
  endPart(signs.length, "");
  return parts;
}

/** What the shell runs or opens inside `"…"`: it can hold quotes of its own, so nobody knows here where the text ends. */
const RUNS_IN_TEXT = /^(?:`|\$\(|\$\{(?!\w+\}))/u;

/**
 * The same line with every letter in quotes, behind a backslash or in a comment replaced, sign for sign. Undefined when a
 * text does not end, or when it is not certain where it ends.
 */
function withoutTexts(line: string): string | undefined {
  let seen = "";
  for (let at = 0; at < line.length; ) {
    const sign = line[at]!;
    let end = at + 1;
    let put = sign;
    if (sign === "\\") {
      end = at + 2;
      put = line[at + 1] === "\n" ? "  " : "__";
    } else if (sign === "'" || sign === '"') {
      const hasEscapes = sign === '"' || line[at - 1] === "$";
      while (end < line.length && line[end] !== sign) {
        if (sign === '"' && regExpTest(RUNS_IN_TEXT, line.slice(end, end + 200))) return undefined;
        end += hasEscapes && line[end] === "\\" ? 2 : 1;
      }
      if (end >= line.length) return undefined;
      end += 1;
      put = "_".repeat(end - at);
    } else if (sign === "#" && (at === 0 || regExpTest(/[\s;&|(]/u, line[at - 1]!))) {
      const newline = line.indexOf("\n", at);
      end = newline < 0 ? line.length : newline;
      put = " ".repeat(end - at);
    }
    seen += put;
    at = end;
  }
  return seen.slice(0, line.length);
}

/** `(npm start &)`: the commands in the brackets run all the same. Undefined for brackets that are something else. */
function withoutBrackets(seen: string): string | undefined {
  if (!regExpTest(/[()]/u, seen)) return seen;
  let open = seen;
  for (let before = ""; before !== open; ) {
    before = open;
    open = open.replace(/(^|[;&|\n])([ \t]*)\(/gu, "$1$2 ");
  }
  const plain = open.replace(/\)(?=\s*(?:$|[;&|\n)>]|\d>))/gu, " ");
  const count = (sign: string): number => seen.split(sign).length;
  return regExpTest(/[()]/u, plain) || count("(") !== count(")") ? undefined : plain;
}

/** `>`, `>>`, `2>`, `&>` and `>|`; behind `>&` a number or `-` is no file. */
const OUTPUT = /(?<![<>])>(>?)[|&]?[ \t]*/gu;
/** One word of a line, in quotes or not. */
const ONE_WORD =
  /(?:"(?:[^"\\\n]|\\[^\n])*"|'[^'\n]*'|\\[^\n]|[^\s;&|<>()"'\\])+(?=$|[\s;&|<>()])/uy;
/** The whole word of a line that begins at `at`; empty when it cannot be told where it ends. */
function wordAt(text: string, at: number): string {
  ONE_WORD.lastIndex = at;
  return ONE_WORD.exec(text)?.[0] ?? "";
}

function outputsOf(
  text: string,
  signs: string,
  { from, to }: { readonly from: number; readonly to: number },
  how: "waits" | "in the background",
  isHomeKnown: boolean,
  unread: string[] = [],
): readonly Written[] {
  const [, program = ""] =
    regExpExec(/^\s*(?:\w+=\S*\s+)*([\w./-]*)/u, signs.slice(from, to)) ?? [];
  const written: Written[] = [];
  for (const found of signs.slice(from, to).matchAll(OUTPUT)) {
    const word = wordAt(text, from + found.index + found[0].length);
    if (found[0].includes("&") && regExpTest(/^(?:\d+|-)$/u, word)) continue;
    const file = plainPlace(word, isHomeKnown);
    if (file === undefined) {
      if (regExpTest(/^["']?(?:\/|\.\.\/|~)/u, word)) unread.push(word);
      continue;
    }
    written.push(writtenOutput(program, file, found[1] === ">", how));
  }
  return written;
}

/** The path that a word of a line stands for, or undefined when the shell puts something else in its place. */
function plainPlace(word: string, isHomeKnown: boolean): string | undefined {
  const known = isHomeKnown ? withHome(word) : word;
  let place = "";
  for (const { 0: part } of known.matchAll(/"[^"]*"|'[^']*'|\\[^]|[^"'\\]+/gu)) {
    if (part.startsWith("\\")) {
      place += part.slice(1);
      continue;
    }
    const isQuoted = part.startsWith('"') || part.startsWith("'");
    if (regExpTest(isQuoted ? /[$`\\]/u : /[$`\\*?[\]{}~!]/u, part) && !part.startsWith("'"))
      return undefined;
    place += isQuoted ? part.slice(1, -1) : part;
  }
  return place === "" ? undefined : place;
}
