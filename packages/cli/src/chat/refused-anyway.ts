import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isPathInsideRoot, LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { ownField, regExpExec, regExpTest } from "../own-fields.js";
import { FILES_OF, isOnAnotherComputer, namedAs, realFolder } from "./outside-folder-refusal.js";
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
 * have worked: such a line is one command, one pipeline, or a command with everything else behind `&&`.
 */
export function outsideWriteRefusal(
  line: string,
  cwd: string | undefined,
  sandbox: LocalSandbox,
): KeptInside | undefined {
  const held = heldFolders(sandbox);
  const commands = held === undefined ? undefined : readPlainCommandLine(withHome(line));
  if (held === undefined || commands === undefined) return undefined;
  const openFolder = sandbox instanceof ReadRootSandbox ? sandbox.primaryRoot : sandbox.root;
  const dir = path.resolve(openFolder, cwd ?? ".");
  const isOnePipeline =
    commands.slice(0, -1).every(({ endedBy }) => endedBy === "|") &&
    commands.at(-1)?.endedBy === "";
  const decisive = isOnePipeline
    ? commands
    : commands[0]?.endedBy === "&&"
      ? commands.slice(0, 1)
      : [];
  for (const command of decisive) {
    for (const { file, isOneText, only } of writtenBy(command)) {
      const target = path.resolve(dir, file);
      if (isOnAnotherComputer(target, held)) return undefined;
      let real: string;
      try {
        real = realFolder(target);
        // `mkdir -p` of a folder that is there, and `rm -f` of a file that is not, change nothing and end well.
        const isThere = lstatSync(target, { throwIfNoEntry: false }) !== undefined;
        if (only !== undefined && isThere !== (only === "when there")) continue;
      } catch {
        return undefined;
      }
      if (regExpTest(DEVICE, real) || held.some((root) => isPathInsideRoot(root, real))) continue;
      return keptInside(namedAs(target, real), openFolder, isOneText);
    }
  }
  return undefined;
}

/** `~/` at the beginning of a word is the home folder. The reader of plain lines leaves such a line alone. */
function withHome(line: string): string {
  const home = homedir();
  return regExpTest(/^\/[\w./@+-]+$/u, home)
    ? line.replace(/(^|[\s>|;&])~(?=\/)/gu, (_all, before: string) => `${before}${home}`)
    : line;
}

const TERMINAL = "can type the command in a terminal of";

function keptInside(name: string, openFolder: string, isOneText: boolean): KeptInside {
  const why = `${name}${LIES_OUTSIDE}${openFolder}), and a command cannot write there, so Omega did not ask.`;
  const other = isOneText
    ? "One text file you can write there with file_write: then the person is asked. For more say so;"
    : "Say so;";
  return {
    reason: `${why} You ${TERMINAL} your own.`,
    reasonForModel: `Not run: ${why} ${other} the person ${TERMINAL} their own.`,
    ...(isOneText ? { offersAnotherWay: true as const } : {}),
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
  /** The file tool that writes one text file does the same. */
  readonly isOneText: boolean;
  /** The command writes only when the file is there, or only when it is not. */
  readonly only?: "when there" | "when missing" | undefined;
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
  rm: "when there",
  rmdir: "when there",
  unlink: "when there",
};
/** The last word is what they make; the words before it are read. */
const MAKES_LAST = new Set(["cp", "ln"]);

function writtenBy({ words, output }: PlainCommand): readonly Written[] {
  const named = output === undefined ? undefined : placeOf(output);
  const written: Written[] = named === undefined ? [] : [{ file: named, isOneText: true }];
  const [program, ...rest] = words;
  if (program.quoted || program.pattern) return written;
  const own = ofProgram(program.text, rest);
  return own === undefined ? written : [...written, ...own];
}

function ofProgram(program: string, rest: readonly PlainWord[]): readonly Written[] | undefined {
  const texts = rest.map(({ text }) => text);
  if (program === "git" && texts[0] === "config" && texts.includes("--global")) {
    const [, ...given] = texts.filter((text) => text !== "--global");
    // `git config --global NAME VALUE` writes; with another option or without a value it may only read.
    return given.length === 2 && !given.some((text) => text.startsWith("-"))
      ? [{ file: path.join(homedir(), ".gitconfig"), isOneText: false }]
      : undefined;
  }
  const option = Object.hasOwn(PLAIN_OPTION, program) ? PLAIN_OPTION[program] : undefined;
  if (option === undefined) return undefined;
  const files = rest.filter(({ text, quoted }) => quoted || !text.startsWith("-"));
  if (rest.some((word) => !files.includes(word) && !regExpTest(option, word.text)))
    return undefined;
  const made = MAKES_LAST.has(program) ? files.slice(1).slice(-1) : files;
  const isOneText = program === "touch" || program === "tee" || program === "cp";
  return made.flatMap((word) => {
    const file = placeOf(word);
    return file === undefined
      ? []
      : [{ file, isOneText, only: Object.hasOwn(ONLY, program) ? ONLY[program] : undefined }];
  });
}

/** The path that a word stands for, or undefined when the shell puts file names in its place. */
const placeOf = ({ text, pattern }: PlainWord): string | undefined =>
  pattern || text === "" ? undefined : text;
