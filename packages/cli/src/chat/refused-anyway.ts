import { lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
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
import { LIES_OUTSIDE } from "./own-folder-refusal.js";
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
 * inside it. Only what a plain line writes for sure, by its own words, counts, and only when nothing else of the line would
 * have worked: such a line is one command or one pipeline, and everything else stands behind `&&`.
 */
export function outsideWriteRefusal(
  line: string,
  cwd: string | undefined,
  sandbox: LocalSandbox,
): KeptInside | undefined {
  const held = heldFolders(sandbox);
  const decisive = held === undefined ? undefined : decisiveCommand(line);
  if (held === undefined || decisive === undefined) return undefined;
  const openFolder = sandbox instanceof ReadRootSandbox ? sandbox.primaryRoot : sandbox.root;
  const dir = path.resolve(openFolder, cwd ?? ".");
  let kept: KeptInside | undefined;
  for (const written of writtenBy(decisive)) {
    const { only, isPart } = written;
    const target = path.resolve(dir, written.file);
    if (isOnAnotherComputer(target, held)) return undefined;
    let real: string;
    try {
      real = realFolder(target);
      // `mkdir -p` of a folder that is there, and `rm -f` of a file that is not, change nothing and end well.
      const isThere = lstatSync(target, { throwIfNoEntry: false }) !== undefined;
      if (only !== undefined && isThere !== (only === "when there")) {
        if (isPart) return undefined;
        continue;
      }
    } catch {
      return undefined;
    }
    if (regExpTest(DEVICE, real) || held.some((root) => isPathInsideRoot(root, real))) {
      if (isPart) return undefined;
      continue;
    }
    const why = `${namedAs(target, real)}${LIES_OUTSIDE}${openFolder}), and a command cannot write there, so Omega did not ask.`;
    kept ??= {
      reason: `${why} You ${TERMINAL} your own.`,
      ...wordsForModel(why, wayWithFileTool(written, target, sandbox)),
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
  const written: Written[] =
    named === undefined ? [] : [{ file: named, asText: adds === true ? "added" : "whole" }];
  const [program, ...rest] = words;
  if (program.quoted || program.pattern) return written;
  // git finds the file of its settings by variables, and those in front of it can name another one.
  const own =
    program.text === "git" && variables.length > 0 ? undefined : ofProgram(program.text, rest);
  // tee also writes to its own output, whatever becomes of the file that it names: `tee ../log.txt > in.txt`.
  if (program.text === "tee" && output !== undefined && own !== undefined)
    return named === undefined ? [] : [...written, ...asPart(own), ...asPart(written)];
  return own === undefined ? written : [...written, ...own];
}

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

/** The path that a word stands for, or undefined when the shell puts file names in its place. */
const placeOf = ({ text, pattern }: PlainWord): string | undefined =>
  pattern || text === "" ? undefined : text;
