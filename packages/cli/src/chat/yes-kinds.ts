/**
 * What kind of act a command line or a file change is, to a person who may allow it, and whether a yes given earlier
 * covers it. The kinds: it only looks; it runs a script or tool of the project ({@link CommandFamily}); it makes new
 * files. Everything else is allowed word for word or asked about each time. Nothing here runs a command of the line.
 */
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { regExpTest } from "../own-fields.js";
import { describeApprovalFactor } from "./approval-risk-gloss.js";
import {
  PLAIN_VARIABLE,
  familyOf,
  isFamily,
  NOT_THE_PROJECTS,
  type CommandFamily,
  type NoFamily,
} from "./command-families.js";
import {
  exists,
  HOLDS_SECRETS,
  holdsSecrets,
  isFolder,
  LEADS_OUTSIDE,
  LONGEST_PAUSE_S,
  lookOf,
  NAMES_SECRETS,
  namesOfPattern,
  objectionToPath,
  pauseOf,
  placeIn,
  placeOnDisk,
  realPlace,
  type LineChange,
  type OpenFolder,
} from "./looking-commands.js";
import {
  readPlainCommandLine,
  whyNotRead,
  withReplacedParts,
  withoutWrapper,
  type PlainCommand,
  type PlainWord,
} from "./plain-command-line.js";
import { farAct } from "./far-acts.js";
import { readGit } from "./git-reads.js";
import { whatWordsSend } from "./script-text.js";
import { unrolled, type Unrolled } from "./unrolled-line.js";
import { CANNOT_SEE, type Extraction } from "./written-over.js";
import { INSTRUCTION_FILE_NAMES } from "../instruction-files.js";
import { pathFolders } from "../own-programs.js";
import { objectionOnWindows } from "./windows-names.js";

/** One command of a line, or one file it writes. */
export type LineStep =
  | { readonly kind: "looks"; readonly changed: boolean }
  /** `loses`: why it is asked about, where the program alone does not say it. */
  | { readonly kind: "runs"; readonly family: CommandFamily; readonly loses?: string }
  /** It makes these files or folders, replaces nothing, and /undo or a plain delete takes it back. */
  | {
      readonly kind: "makes";
      readonly files: readonly string[];
      /** It is the output of a command (`> file`). */
      readonly output?: true;
    }
  | {
      readonly kind: "other";
      readonly why: string;
      readonly program: string;
      readonly no?: NoFamily;
    };

export interface LineKinds {
  readonly steps: readonly LineStep[];
  /** What Omega changes in the line when it runs because of its kind. */
  readonly changes: readonly LineChange[];
  /** The line the risk is judged by: `npx vitest` starts an installed program, so it is judged as `vitest`. */
  readonly ratedLine: string;
  /** The real folder the line has reached when its first command that does more than look runs. */
  readonly place: string;
}

/**
 * What the parts of a line before this one have made or moved away, by {@link sameFile}: the next part finds it there. `perhaps`: a
 * `mkdir` names it that may not have run, so a file that is moved there can take the name itself.
 */
type MadeBefore = Map<
  string,
  { readonly as: "file" | "folder" | "perhaps"; readonly name: string }
>;
/** Whether an earlier part of the line made `place` a folder. `C9` and `c9` are one name on a Mac and two on Linux. */
function asFolder(
  earlier: MadeBefore,
  place: string | undefined,
): "folder" | "perhaps" | undefined {
  const made = place === undefined ? undefined : earlier.get(sameFile(place));
  if (made === undefined || made.as === "file") return undefined;
  return made.as === "folder" && made.name === place ? "folder" : "perhaps";
}
/** Whether a command runs: always, only after the one in front of it (`&&`), or nobody can say. */
type Runs = "surely" | "after the last" | "perhaps";
/** Whether an earlier part of the line made a file of this name. */
const madeAs = (earlier: MadeBefore, name: string): boolean =>
  [...earlier.keys()].some((file) => file.endsWith(`/${name.toLowerCase()}`));
/** Two spellings that are one file on a Mac. */
const sameFile = (file: string): string => file.normalize("NFC").toLowerCase();

/**
 * The kinds of `line`, started in the folder `cwd` of the open one. Undefined when Omega cannot read the line to its end.
 * `isItsOutput`: this very line made the file with its output (`> file`) in this chat, and nobody has changed it since.
 * `writes`: the git commands of the line that write the repository. The sandbox has read them, and here they stand by their name
 * alone: `git branch` is then a new branch, and not the list of them.
 * `extractions`: the commands of the line that take files out of an archive or a patch, already looked at.
 * `mayBeSkipped`: a part of the line may not run although nothing in this form of it says so.
 */
export function kindsOfLine(
  folder: OpenFolder,
  line: string,
  cwd = ".",
  isItsOutput: (file: string) => boolean = () => false,
  writes: readonly string[] = [],
  extractions: readonly Extraction[] = [],
  mayBeSkipped = false,
): LineKinds | undefined {
  const commands = readPlainCommandLine(line);
  if (commands === undefined) return kindsOfUnrolled(folder, line, cwd, isItsOutput);
  const start = realPlace(path.resolve(folder.root, cwd));
  if (start === undefined || placeIn(folder.root, start) === undefined) return undefined;
  const steps: LineStep[] = [];
  const changes: LineChange[] = [];
  const unrated: LineChange[] = [];
  let dir = start;
  let place: string | undefined;
  let before = ";";
  /** Every command before this one, back to the last `;`, is a `cd` that works, so this one runs. */
  let runsForSure = true;
  let mayHaveStayed = false;
  let pause = 0;
  const earlier: MadeBefore = new Map();
  /** Folders of a `mkdir` that are certain only as far as `&&` goes on. */
  const untilHere = new Set<string>();
  for (const command of commands) {
    const program = command.words[0];
    const joined = before === "&&" || before === "|";
    if (before !== "&&") {
      for (const name of untilHere)
        if (asFolder(earlier, name) === "folder")
          earlier.set(sameFile(name), { as: "perhaps", name });
      untilHere.clear();
    }
    const isAfter = before === "&&" || mayBeSkipped;
    // Where the file for its output cannot be opened, a command does not start.
    const isUnsure = before === "||" || command.output !== undefined;
    const runs: Runs = isUnsure ? "perhaps" : isAfter ? "after the last" : "surely";
    // `A && cd x; B`: B runs also when A failed and the line never left its folder.
    if (!joined && mayHaveStayed) return undefined;
    if (!joined) runsForSure = before !== "||";
    before = command.endedBy;
    if (program.text !== "cd" || program.quoted) runsForSure = false;
    else {
      const next = followCd(folder, command, dir);
      if (next === undefined || (!runsForSure && !joined)) return undefined;
      if (!runsForSure) mayHaveStayed = true;
      dir = next;
      continue;
    }
    let rest = command;
    if (command.output !== undefined) {
      const { output, adds, ...plain } = command;
      const made = newFile(folder, output, dir, earlier, isItsOutput, adds === true);
      steps.push(
        typeof made === "string"
          ? { kind: "other", why: made, program: program.text }
          : { kind: "makes", files: made, output: true },
      );
      place ??= dir;
      rest = plain;
    }
    const found = extractions.find(({ start: at }) => at === program.start);
    if (found !== undefined && (found.hasForm || found.program !== "rsync")) {
      steps.push(stepOfExtraction(folder, found));
      unrated.push({ start: found.start, end: found.end, text: "true" });
      place ??= dir;
      continue;
    }
    const look = lookOf(folder, rest, dir);
    const isWriting =
      rest.words.length === 2 && writes.includes(`${program.text} ${rest.words[1]!.text}`);
    pause += pauseOf(rest) ?? 0;
    if (look.looks && !isWriting && pause <= LONGEST_PAUSE_S) {
      steps.push({ kind: "looks", changed: look.changes.length > 0 });
      changes.push(...look.changes);
      continue;
    }
    const own = withoutWrapper(rest);
    const variables = own.variables.filter(
      (one) => !regExpTest(PLAIN_VARIABLE, one) && !regExpTest(OTHER_VARIABLE, one),
    );
    const made = filesMade(folder, { ...own, variables }, dir, earlier, runs, untilHere);
    if (made !== undefined) {
      steps.push(
        typeof made === "string"
          ? { kind: "other", why: made, program: program.text }
          : { kind: "makes", files: made },
      );
      place ??= dir;
      continue;
    }
    const family = familyOf(folder, rest, dir);
    const changed = isFamily(family)
      ? family.reads.find((file) => madeAs(earlier, file))
      : undefined;
    if (changed !== undefined) {
      steps.push({ kind: "other", why: `this line makes ${changed}`, program: program.text });
      place ??= dir;
      continue;
    }
    if (isFamily(family)) {
      steps.push({ kind: "runs", family });
      changes.push(...family.changes);
      if (family.ratedWithout !== undefined) unrated.push({ ...family.ratedWithout, text: "" });
      place ??= family.place;
      continue;
    }
    steps.push({
      kind: "other",
      why: family.unknown === true && !look.looks ? look.why : family.why,
      program: program.text,
      no: { ...whatWordsSend(rest.words), ...family },
    });
    place ??= dir;
  }
  return { steps, changes, ratedLine: withReplacedParts(line, unrated), place: place ?? dir };
}

/** A line that {@link readPlainCommandLine} does not read. */
const NOT_READ = "(";
/** `NAME=value` in front of a command that makes a file. No program is found or changed by it. */
const OTHER_VARIABLE =
  /^(?!\w*(?:PATH|ENV|IFS|OPT|SHELL|PRELOAD|HOME|TMP|BACKUP|POSIX|VERSION)|(?:LD|DYLD|GIT|BASH|PERL|PYTHON|RUBY|NODE)_?)[A-Za-z_]\w*=[\w.:@%+-]*$/u;

/** A loop that only looks is read as its commands, one for each value, up to so many. */
const MOST_LOOKS = 20;

/** The kinds of the plain commands of a line with brackets, `if` or `for`. */
function kindsOfForm(
  folder: OpenFolder,
  line: string,
  { form }: Unrolled,
  cwd: string,
  isItsOutput: (file: string) => boolean = () => false,
): LineKinds | undefined {
  // `false && (mkdir a)` and `if false; then mkdir a; fi` are both `false; mkdir a` there.
  const mayBeSkipped = regExpTest(/\bif\b|&&|\|\|/u, line);
  return kindsOfLine(folder, form, cwd, isItsOutput, [], [], mayBeSkipped);
}

/**
 * The kinds of a line with brackets, `if` or `for`, from its plain form. Only for one in which each command looks or makes new files:
 * how a script runs and what is changed in a line depends on where it stands.
 */
function kindsOfUnrolled(
  folder: OpenFolder,
  line: string,
  cwd: string,
  isItsOutput: (file: string) => boolean,
): LineKinds | undefined {
  const found = unrolled(line);
  if (found === undefined) return undefined;
  const kinds = kindsOfForm(folder, line, found, cwd, isItsOutput);
  if (kinds === undefined || kinds.changes.length > 0) return undefined;
  const onlyLooks = kinds.steps.every(({ kind }) => kind === "looks");
  const isRead = onlyLooks
    ? found.values <= MOST_LOOKS
    : !found.isPiped &&
      kinds.steps.some(({ kind }) => kind === "makes") &&
      !kinds.steps.some(({ kind }) => kind === "runs");
  return isRead ? { ...kinds, ratedLine: line } : undefined;
}

/** The yes for the chat to `tar`, `unzip`, `patch` and `rsync` where they would write over a file: the program is the family. */
export const EXTRACTS = /^(?:(?:bsd|g)?tar|unzip|g?patch|cpio|rsync)$/u;
function stepOfExtraction(
  folder: OpenFolder,
  { program, hasForm, loses, makes, files = [] }: Extraction,
): LineStep {
  if (loses === undefined)
    return makes === undefined
      ? { kind: "looks", changed: false }
      : { kind: "makes", files: makes };
  // An option that Omega does not know can do more than write files: each such line is a question of its own.
  if (!hasForm) return { kind: "other", why: loses, program };
  const always = files
    .map(
      (file) =>
        objectionToEdit(folder, path.join(folder.root, file)) ??
        (isLoadedAlone(file)
          ? `${path.basename(file)} is loaded by programs by itself`
          : undefined),
    )
    .find((why) => why !== undefined);
  if (always !== undefined)
    return {
      kind: "other",
      why: loses,
      program,
      no: { why: loses, always: `${loses}; ${always}` },
    };
  const { root } = folder;
  const family = {
    name: program,
    place: root,
    yesFor: root,
    names: [],
    definitions: [],
    reads: [],
    print: "",
    changes: [],
  };
  return { kind: "runs", family, loses };
}

/** The folder after `cd X`, or undefined when Omega cannot follow it: behind a pipe, before `||`, or a folder that asks. */
export function followCd(
  folder: OpenFolder,
  command: PlainCommand,
  dir: string,
): string | undefined {
  const to = command.words[1];
  const plain =
    command.words.length === 2 &&
    command.variables.length === 0 &&
    command.output === undefined &&
    !command.afterPipe &&
    command.endedBy !== "|" &&
    command.endedBy !== "||";
  if (!plain || to === undefined || to.pattern || to.text.startsWith("-") || folder.looksForFolders)
    return undefined;
  if (objectionToPath(folder, dir, to) !== undefined) return undefined;
  const next = realPlace(path.resolve(dir, to.text));
  return next !== undefined && isFolder(next) && mayEnter(next) ? next : undefined;
}

/** A `cd` into a folder nobody may enter fails, and the rest of the line would run where it was. */
function mayEnter(folder: string): boolean {
  try {
    accessSync(folder, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * A place outside the open folder that a line reaches only after `cd`: `cd notes && cat link.txt`, where the link leads
 * out. Undefined when there is none, or when the line is not read; the place of the first `cd` itself is judged elsewhere.
 */
export function outsideBehindCd(folder: OpenFolder, line: string, cwd = "."): string | undefined {
  const commands = readPlainCommandLine(line);
  let dir = realPlace(path.resolve(folder.root, cwd));
  let moved = false;
  for (const { words, output } of commands ?? []) {
    if (dir === undefined) return undefined;
    const at: string = dir;
    if (words[0].text === "cd") {
      const to = words.length === 2 ? words[1] : undefined;
      if (to === undefined || to.pattern || to.text.startsWith("-")) return undefined;
      const next = realPlace(path.resolve(at, to.text));
      if (next !== undefined && placeIn(folder.root, next) === undefined)
        return moved ? `${to.text} -> ${next}` : undefined;
      if (next === undefined || !isFolder(next)) return undefined;
      dir = next;
      moved = true;
      continue;
    }
    if (!moved) continue;
    for (const word of [...words.slice(1), ...(output === undefined ? [] : [output])]) {
      const names = word.pattern ? (namesOfPattern(at, word.text) ?? []) : [word.text];
      for (const name of names) {
        const place = path.resolve(at, name);
        if (name.startsWith("-") || !exists(place)) continue;
        const real = realPlace(place);
        if (real === undefined || placeIn(folder.root, real) === undefined)
          return real === undefined ? name : `${name} -> ${real}`;
      }
    }
  }
  return undefined;
}

// Files and folders ------------------------------------------------------------------------------------------------

/** Hidden files that start nothing and steer nobody. */
const PLAIN_HIDDEN =
  /^\.(?:gitignore|gitkeep|dockerignore|editorconfig|prettierrc(?:\.json|\.ya?ml)?|prettierignore|eslintignore|eslintrc(?:\.\w+)?|env\.(?:example|sample|template)|nvmrc|node-version|python-version)$/u;
/** Files that tell Omega what to do, and places whose files start by themselves. */
const STEERS_OMEGA = new Set(INSTRUCTION_FILE_NAMES.map((name) => name.toLowerCase()));
const GIVES_ORDERS = /^(?:AGENTS|CLAUDE|GEMINI)(?:\.[^/]+)?\.md$/iu;
const STARTS_ALONE =
  /^(?:node_modules|venv|vendor|Jenkinsfile|lefthook\.ya?ml|sitecustomize\.py)$/iu;
/** Names that programs load without being told. */
const LOADED_ALONE =
  /^(?:GNUmakefile|makefile|conftest\.py|package\.json|setup\.py|build\.rs|.*\.config\.[cm]?[jt]s)$/iu;
export const isLoadedAlone = (file: string): boolean =>
  regExpTest(LOADED_ALONE, path.basename(file));
/** Folders of the home folder that belong to the system or hold programs. */
const NOT_FOR_WORK = new Set(["Library", "Applications", "bin"]);

/** Why a change to the file `target` (a real path) is asked about each time; undefined when a yes for edits may cover it. */
export function objectionToEdit(folder: OpenFolder, target: string): string | undefined {
  const place = placeIn(folder.root, target);
  if (place === undefined) return `this is outside ${nameOfFolder(folder, folder.root)}`;
  return (
    objectionToName(folder, place) ??
    (isStartedFrom(folder, target) ? "programs are started from this folder" : undefined)
  );
}
/** The same from the name alone, on the way from the open folder. */
export function objectionToName(folder: OpenFolder, place: string): string | undefined {
  const parts = place.split("/");
  if (folder.home && (parts.length === 1 || NOT_FOR_WORK.has(parts[0]!)))
    return "this lies in your home folder itself";
  for (const [index, part] of parts.entries()) {
    if (STEERS_OMEGA.has(part.toLowerCase()) || regExpTest(GIVES_ORDERS, part))
      return `${part} tells Omega what to do`;
    if (regExpTest(STARTS_ALONE, part)) return `${part} can start programs by itself`;
    if (
      part.startsWith(".") &&
      (folder.home || index < parts.length - 1 || !regExpTest(PLAIN_HIDDEN, part))
    )
      return `${part} is a settings file`;
  }
  return objectionOnWindows(folder.root, place, folder.home);
}
/** Whether `place` lies in a folder of the open one from which programs are started by their name. */
export function isStartedFrom(folder: OpenFolder, place: string): boolean {
  const programs =
    process.platform === "win32"
      ? pathFolders(folder.searchPath)
      : folder.searchPath.split(path.delimiter).filter((entry) => path.isAbsolute(entry));
  return programs.some((entry) => {
    const real = placeOnDisk(entry);
    return (
      real !== undefined &&
      real !== folder.root &&
      placeIn(folder.root, real) !== undefined &&
      placeIn(real, place) !== undefined
    );
  });
}

/** The folder a yes for edits covers when it is given on the card of `target`: the open one, or in the home folder the project or folder of the file. */
export function folderOfEdits(folder: OpenFolder, target: string): string {
  if (!folder.home) return folder.root;
  const own = path.dirname(target);
  for (let at = own; at !== folder.root && path.dirname(at) !== at; at = path.dirname(at))
    if (exists(path.join(at, ".git"))) return at;
  return own;
}

/** Why a rename or copy is asked about; undefined when it makes one new file and replaces nothing. */
export function objectionToMove(
  folder: OpenFolder,
  from: string,
  to: string,
  dir = folder.root,
  earlier: MadeBefore = new Map(),
): string | undefined {
  const source = placeOnDisk(path.resolve(dir, from));
  const sourcePlace = source === undefined ? undefined : placeIn(folder.root, source);
  if (source === undefined || sourcePlace === undefined)
    return `this is outside ${nameOfFolder(folder, folder.root)}`;
  if (regExpTest(/(?:^|\/)\.omega-artifacts(?:\/|$)/u, sourcePlace))
    return "this comes from the web";
  if (regExpTest(NOT_THE_PROJECTS, sourcePlace) || isFolder(source))
    return `${from} is not a file of this project`;
  // A name may say it, or the file it leads to.
  if (regExpTest(HOLDS_SECRETS, from.split(path.sep).join("/")) || holdsSecrets(sourcePlace))
    return "this names a file that holds secrets";
  const named = placeOnDisk(path.resolve(dir, to));
  if (named !== undefined && !isFolder(named) && asFolder(earlier, named) === "perhaps")
    return `this may replace ${path.basename(named)}`;
  const target = moveTarget(dir, from, to, earlier);
  if (path.extname(from) !== path.extname(target)) return "the file would get another ending";
  if (regExpTest(LOADED_ALONE, path.basename(target)))
    return `${path.basename(target)} is loaded by programs by itself`;
  const real = placeOnDisk(target);
  if (exists(target) || (real !== undefined && earlier.has(sameFile(real))))
    return `this replaces ${path.basename(target)}`;
  return (
    objectionToEdit(folder, source) ??
    (real === undefined ? "the place cannot be read" : objectionToEdit(folder, real))
  );
}

/** Where a move or copy to `to` puts the file: a folder keeps the name. */
export function moveTarget(
  dir: string,
  from: string,
  to: string,
  earlier: MadeBefore = new Map(),
): string {
  const target = path.resolve(dir, to);
  const real = placeOnDisk(target);
  const goesInto = isFolder(target) || asFolder(earlier, real) === "folder";
  return goesInto ? path.join(target, path.basename(from)) : target;
}

/** The new file a line writes into, or why that is asked about. */
function newFile(
  folder: OpenFolder,
  word: PlainWord,
  dir: string,
  earlier: MadeBefore,
  isItsOutput: (file: string) => boolean,
  adds: boolean,
): readonly string[] | string {
  if (word.pattern) return "it writes into a pattern";
  const target = path.resolve(dir, word.text);
  const real = realPlace(target);
  if (real !== undefined && earlier.has(sameFile(real))) return `this writes over ${word.text}`;
  if (exists(target) && (real === undefined || adds || !isItsOutput(real)))
    return adds ? `this adds to ${word.text}` : `this writes over ${word.text}`;
  if (regExpTest(LOADED_ALONE, path.basename(target)))
    return `${path.basename(target)} is loaded by programs by itself`;
  const made = madeFile(folder, target);
  if (typeof made !== "string")
    for (const name of made) earlier.set(sameFile(name), { as: "file", name });
  return made;
}
/** Reasons of a line that say what becomes of a file; the card has them in place of the gate's own. */
const ABOUT_A_FILE = /^this (?:adds to|writes over|(?:may )?replaces?) /u;

function madeFile(folder: OpenFolder, target: string): readonly string[] | string {
  const real = realPlace(target);
  return real === undefined
    ? "the place cannot be read"
    : (objectionToEdit(folder, real) ?? [real]);
}

/** What `touch`, `mkdir`, `cp` and `mv` make; a text says why it is asked about, undefined that it is another command. */
function filesMade(
  folder: OpenFolder,
  command: PlainCommand,
  dir: string,
  earlier: MadeBefore,
  runs: Runs,
  untilHere: Set<string>,
): readonly string[] | string | undefined {
  const [program, ...rest] = command.words;
  if (
    command.variables.length > 0 ||
    command.afterPipe ||
    command.endedBy === "|" ||
    program.quoted
  )
    return undefined;
  const words = program.text === "mkdir" ? rest.filter(({ text }) => text !== "-p") : rest;
  if (words.length === 0 || words.some(({ text, pattern }) => pattern || text.startsWith("-")))
    return undefined;
  if (program.text === "touch" || program.text === "mkdir") {
    const made: string[] = [];
    for (const { text } of words) {
      const at = path.resolve(dir, text);
      const one = madeFile(folder, at);
      if (typeof one === "string") return one;
      made.push(...one);
      for (const name of one) {
        const known = earlier.get(sameFile(name));
        if (program.text === "touch") earlier.set(sameFile(name), { as: "file", name });
        else if (known?.as !== "file" && asFolder(earlier, name) !== "folder") {
          const as = whatMkdirMakes(at, text, words.length < rest.length, earlier);
          earlier.set(sameFile(name), {
            as: runs === "perhaps" && as === "folder" ? runs : as,
            name,
          });
          if (as === "folder" && runs === "after the last") untilHere.add(name);
        }
      }
    }
    return made;
  }
  if ((program.text !== "cp" && program.text !== "mv") || words.length !== 2) return undefined;
  const [from, to] = [words[0]!.text, words[1]!.text];
  const found = objectionToMove(folder, from, to, dir, earlier);
  if (found !== undefined) return found;
  const source = realPlace(path.resolve(dir, from));
  const target = realPlace(moveTarget(dir, from, to, earlier));
  if (source === undefined || target === undefined) return "the place cannot be read";
  const made = program.text === "mv" ? [source, target] : [target];
  for (const name of made) earlier.set(sameFile(name), { as: "file", name });
  return made;
}

/** What stands at `at` after a `mkdir` of it that ran. It fails for a name that is taken, and where the folder around it is missing. */
function whatMkdirMakes(
  at: string,
  text: string,
  withParents: boolean,
  earlier: MadeBefore,
): "file" | "folder" | "perhaps" {
  if (exists(at) && !isFolder(at)) return "file";
  const around = path.dirname(at);
  const hasPlace =
    withParents || isFolder(around) || asFolder(earlier, realPlace(around)) === "folder";
  // `mkdir a/../b` and `mkdir a/.` fail without a folder `a`.
  const isPlain =
    !regExpTest(/[^./].*\/\.\.(?:\/|$)/u, text) && (withParents || !regExpTest(/\/\.\/*$/u, text));
  return hasPlace && isPlain ? "folder" : "perhaps";
}

// Does an earlier yes reach this place? -----------------------------------------------------------------------------

/**
 * Why a yes given for `place` does not reach `target`: another place, somebody else's code, another project in it, or a
 * folder this project's git does not know. Undefined when it does.
 */
export function objectionToPlace(place: string, target: string): string | undefined {
  const way = placeIn(place, target);
  if (way === undefined) return "it is another folder than the one you allowed";
  if (way === ".") return undefined;
  if (regExpTest(NOT_THE_PROJECTS, way)) return `${way} is not this project's own code`;
  const dir = isFolder(target) ? target : path.dirname(target);
  if (dir === place) return undefined;
  const between: string[] = [];
  for (let at = dir; at !== place && path.dirname(at) !== at; at = path.dirname(at))
    between.push(at);
  if (between.some((at) => exists(path.join(at, ".git")))) return `${way} is another project`;
  const known = trackedBy(place, dir);
  if (known === undefined) {
    const own = [
      "package.json",
      "Makefile",
      "conftest.py",
      "pyproject.toml",
      "setup.cfg",
      "tox.ini",
      "pytest.ini",
    ];
    return between.some((at) => own.some((file) => exists(path.join(at, file))))
      ? `${way} is another project`
      : undefined;
  }
  return known ? undefined : `${way} is not part of this project`;
}

/** Folders git said it knows, so the question is asked once. */
const knownToGit = new Set<string>();

/** Whether the repository around `place` tracks something in `dir`; undefined when there is none, or it is new and tracks nothing yet. */
function trackedBy(place: string, dir: string): boolean | undefined {
  const top = topOf(place);
  if (
    top === undefined ||
    (isFolder(path.join(top, ".git")) && !exists(path.join(top, ".git", "index")))
  )
    return undefined;
  if (knownToGit.has(dir)) return true;
  const listed = readGit(place, ["ls-files", "-z", "--", dir]);
  if (listed === undefined || listed === "") return false;
  knownToGit.add(dir);
  return true;
}

function topOf(place: string): string | undefined {
  for (let at = place; ; at = path.dirname(at)) {
    if (exists(path.join(at, ".git"))) return at;
    if (path.dirname(at) === at) return undefined;
  }
}

/** A yes to a family, as it was given. */
export interface AllowedFamily {
  readonly name: string;
  /** The real folder the yes is for. */
  readonly place: string;
  /** The real folder it ran in then, and the print of what it ran. */
  readonly ranIn: string;
  readonly print: string;
  /** What it ran then, for the card after a change. */
  readonly runs?: string;
}

export type FamilyMatch =
  { readonly covered: true } | { readonly covered: false; readonly changedFrom?: string };

/** Whether one of the yeses in `given` covers `family`: the same name, a place it reaches, and the same script as then. */
export function matchFamily(given: readonly AllowedFamily[], family: CommandFamily): FamilyMatch {
  let changedFrom: string | undefined;
  for (const yes of given) {
    if (yes.name !== family.name) continue;
    if (
      [family.place, ...family.names].some((one) => objectionToPlace(yes.place, one) !== undefined)
    )
      continue;
    if (yes.print === family.print) return { covered: true };
    const before = yes.runs === family.runs?.text ? "" : (yes.runs ?? "");
    if (yes.ranIn === family.place && (changedFrom ?? "") === "") changedFrom = before;
  }
  return changedFrom === undefined ? { covered: false } : { covered: false, changedFrom };
}

// Words for the card ------------------------------------------------------------------------------------------------

/** `shop` for the open folder, `shop/packages/cli` below it; in the home folder `Pictures` or `work/shop`, and `your home folder` itself. */
export function nameOfFolder(folder: OpenFolder, place: string): string {
  const way = placeIn(folder.root, place);
  if (folder.home) return way === undefined || way === "." ? "your home folder" : way;
  const own = path.basename(folder.root) || folder.root;
  return way === undefined || way === "." ? own : `${own}/${way}`;
}

/** A command that gets new files or new versions of what the project names already: the very same line is worth keeping at once. */
const SAME_LINE_AGAIN = /^(?:cargo fetch|go mod (?:tidy|download))$/u;
export const worthKeepingAtOnce = (line: string): boolean =>
  regExpTest(SAME_LINE_AGAIN, line.trim());

/** An address on this computer or in the person's own network. */
const OWN_NETWORK =
  /^(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.|0\.|\[?::(?:1|ffff:|\])|\[?f[cd][0-9a-f]{2}:|\[?fe80:)|\.(?:local|localhost|internal|lan|home\.arpa)$/iu;
export const inOwnNetwork = (host: string): boolean => regExpTest(OWN_NETWORK, host.toLowerCase());

/** What each stop of the gate means in a sentence that begins with "Always asks: ". */
const BY_FACTOR: ReadonlyMap<string, string> = new Map([
  ["recursive_force_remove", "this deletes files"],
  ["recursive_force_remove_root", "this deletes files"],
  ["confined_file_delete", "this deletes files"],
  ["unknown_destructive_shape", "this deletes or wipes something"],
  ["git_destructive_local", "this throws away changes that are not saved"],
  ["git_force_push", "this sends your code away and can replace what is there"],
  ["git_push", "this sends your code away"],
  ["privilege_escalation", "this needs administrator rights"],
  ["world_writable_chmod", "this lets everybody on this computer change files"],
  ["format_filesystem", "this can erase a disk"],
  ["raw_disk_write", "this can erase a disk"],
  ["write_to_block_device", "this can erase a disk"],
  ["host_power_control", "this can switch this computer off"],
  ["fork_bomb", "this can bring this computer to a stop"],
  ["remote_pipe_to_shell", "this runs a page from the web"],
  ["untrusted_artifact_execution", "this runs a page from the web"],
  [
    "trifecta_egress",
    "after what was read in this message, this could send something of yours away",
  ],
]);
/** Why the gate asks, where the line does not show it; behind "Omega asks because ". */
const BECAUSE: ReadonlyMap<string, string> = new Map([
  ["package_install", "this installs packages, and what they bring can run on this computer"],
  ["opaque_or_egress_shape", "this can run more than the line shows, or send something away"],
  ["network_fetch", "this opens a web address"],
  ["git_network", "this gets changes from another computer"],
  ["git_changes_repository", "this changes the git repository of this project"],
  ["writes_workspace_file", "this writes a file"],
  ["file_write", "this writes a file"],
  ["find_delete", "this deletes files"],
  ["recursive_remove", "this deletes files"],
  ["git_push_egress", "this sends your code away"],
  ["git_remote_network", "this gets changes from another computer"],
  ["network_egress", "this can send something away"],
  ["network_egress_upload", "this sends something to another computer"],
  ["remote_code_execution", "this runs a program from the web"],
  ["inline_code_execution", "this runs program text that Omega cannot read"],
  ["stdin_code_execution", "this runs program text that Omega cannot read"],
  ["arbitrary_command_exec", "this can start any other program"],
  ["rg_command_exec", "rg can start another program with this"],
  ["adhoc_network_server", "this opens a server that other computers can reach"],
  ["credential_access", "this reaches a place where passwords and keys are kept"],
  ["sensitive_credential_path", "this reaches a place where passwords and keys are kept"],
  ["omega_credential_vault", "this reaches the place where Omega keeps your keys"],
  ["deployment_change", "this can change something that other people use"],
  ["nested_too_deep", "Omega cannot read everything this line will run"],
  ["env_command_injection", "this changes which programs are started"],
  ["git_command_hook", "git can start another program with this"],
  [
    "refused_team_changes",
    "you refused the team's changes, so every command asks until your next message",
  ],
]);
/** What some everyday programs show, where the gate's own reason would name something they do not do. */
const SHOWS: ReadonlyMap<string, string> = new Map([
  ["env", "this shows the environment of your programs, which can hold passwords"],
  ["printenv", "this shows the environment of your programs, which can hold passwords"],
  ["ps", "this shows which programs run on this computer, also those of others"],
]);
/** `node -e "…"` and its like. */
const RUNS_ITS_WORDS = /^(?:node|bun|deno|python3?|ruby|perl|php)$/u;
const ITS_WORDS = /^(?:-[a-z]*[ecpr]|--(?:eval|print)|eval)$/u;
/** Undefined when the folder alone is the reason: every command asks there. */
export function whyAsked(
  line: string,
  factor: string | undefined,
  kinds: LineKinds | undefined,
): string | undefined {
  for (const step of kinds?.steps ?? []) {
    if (step.kind === "other" && regExpTest(ABOUT_A_FILE, step.why)) return step.why;
    if (step.kind === "runs" && step.loses !== undefined) return step.loses;
    if (step.kind === "other" && step.why.startsWith(CANNOT_SEE)) return step.why;
  }
  if (factor === "opaque_or_egress_shape") {
    const programs = (readPlainCommandLine(line) ?? []).map(({ words }) => words);
    const shows = programs.find(
      ([{ text }, ...rest]) => SHOWS.has(text) && (text !== "env" || rest.length === 0),
    );
    if (shows !== undefined) return SHOWS.get(shows[0].text);
    // Another command of the line that does more would stay unsaid.
    const isAlone =
      kinds?.steps.filter(({ kind }) => kind === "other").length === 1 &&
      kinds.steps.every(({ kind }) => kind !== "makes");
    if (
      isAlone &&
      programs.some(
        ([{ text }, second]) =>
          regExpTest(RUNS_ITS_WORDS, text) && regExpTest(ITS_WORDS, second?.text ?? ""),
      )
    )
      return "this runs a small program that stands in the line itself, and Omega does not check what it does";
  }
  if (factor === undefined || factor === "reduced_directory" || factor === "unconfined_shell")
    return undefined;
  return BECAUSE.get(factor) ?? describeApprovalFactor(factor);
}

/**
 * Why no yes covers a line ahead, for the card; undefined when the same line may be allowed again. `factor` is the
 * gate's own reason to ask, `kinds` what the line does.
 */
export function whyAlwaysAsked(
  folder: OpenFolder,
  line: string,
  factor: string | undefined,
  kinds: LineKinds | undefined,
): string | undefined {
  if (factor === "outside_workspace_path")
    return `this is outside ${nameOfFolder(folder, folder.root)}`;
  const own = factor === undefined ? undefined : BY_FACTOR.get(factor);
  // `ssh server reboot` does what it does over there.
  const reaches = kinds?.steps.find((step) => step.kind === "other" && step.no?.far !== undefined);
  if (own !== undefined && !(factor === "host_power_control" && reaches !== undefined)) return own;
  if (
    factor !== undefined &&
    (factor.startsWith("unresolvable_") ||
      factor === "command_substitution_shape" ||
      factor === "line_not_fully_checked")
  )
    return whyNotRead(line);
  const form = unrolled(line);
  const commands = readPlainCommandLine(line) ?? readPlainCommandLine(form?.form ?? NOT_READ);
  // `if curl …; then echo up; fi` asks because of its curl, and not because of its `if`.
  if (kinds === undefined && form !== undefined && commands !== undefined) {
    const inner = kindsOfForm(folder, line, form, ".");
    const why = inner === undefined ? undefined : whyAlwaysAsked(folder, form.form, factor, inner);
    if (why !== undefined) return why;
  }
  if (kinds === undefined || commands === undefined) {
    const why = whyNotRead(line);
    // `for f in *; do cp $f out; done`: that it writes is what a person wants to know first.
    return factor === "writes_workspace_file" && why.startsWith("Omega cannot read")
      ? "this writes a file, and Omega cannot read the whole line"
      : why;
  }
  for (const step of kinds.steps) {
    if (step.kind !== "other") continue;
    const outside = `this is outside ${nameOfFolder(folder, folder.root)}`;
    if (step.why.startsWith(LEADS_OUTSIDE) || step.why === outside) return outside;
    if (step.why.startsWith(NAMES_SECRETS)) return "this names a file that holds secrets";
    if (step.no?.always !== undefined) return step.no.always;
    if (step.no?.far !== undefined) return whyFar(step.no.far);
    if (step.no?.act !== undefined) return whyAct(step.no.act, line);
  }
  const far = farAct(line);
  if (far !== undefined) return far;
  if (factor === "package_install" || commands.some(installs))
    return "this installs packages, and what they bring can run on this computer";
  for (const { words } of commands) {
    if (words[0].text !== "curl" && words[0].text !== "wget") continue;
    const rest = words.slice(1).map(({ text }) => text);
    const host = rest.map(hostOf).find((one) => one !== undefined && inOwnNetwork(one));
    if (host !== undefined)
      return `this address is ${regExpTest(/^(?:localhost|127\.|\[?::1|0\.)/u, host) ? `on this computer (${host})` : "inside your own network"}`;
    if (
      !rest.every(
        (one) =>
          regExpTest(/^(?:-[sSLfiIv]+|--(?:silent|fail|location))$/u, one) ||
          (regExpTest(/^https?:\/\//iu, one) && !one.includes("@")),
      )
    )
      return `this sends or saves something (${words[0].text})`;
  }
  return undefined;
}

/** The gate's stops for lines that delete, throw away or replace what cannot be brought back. */
const DESTROYS =
  /^(?:recursive_force_remove(?:_root)?|confined_file_delete|unknown_destructive_shape|git_destructive_local|git_force_push|format_filesystem|raw_disk_write|write_to_block_device)$/u;
/**
 * A line that deletes, publishes, changes something elsewhere, installs packages or pushes over what is there is allowed one
 * time only, also in a trusted folder. A plain `git push origin main` is not one of them.
 */
export function isForOnce(
  line: string,
  factor: string | undefined,
  kinds: LineKinds | undefined,
): boolean {
  if (factor !== undefined && regExpTest(DESTROYS, factor)) return true;
  if (
    regExpTest(
      /\bgit\b.*\spush\b.*\s(?:-[a-zA-Z]*[fd]|--(?:force\S*|delete|mirror|prune)|[+:]\S+)(?:\s|$)/u,
      line,
    )
  )
    return true;
  if (farAct(line) !== undefined || (readPlainCommandLine(line) ?? []).some(installs)) return true;
  return (kinds?.steps ?? []).some(
    (step) =>
      step.kind === "other" &&
      (step.no?.always !== undefined ||
        (step.no?.act !== undefined && !(step.no.act === "push" && step.program === "git"))),
  );
}

/** Package managers, and what they get packages with: the same line can bring something else the next time. */
const INSTALLS: readonly (readonly [program: RegExp, verb: RegExp])[] = [
  [
    /^(?:npm|pnpm|yarn|bun|deno|corepack)$/u,
    /^(?:i|in|ins|inst|insta|instal|install|isnt\w*|ci|ic|clean-install|install-clean|add|a|up|update|upgrade|dedupe|ddp|rebuild|rb|link|ln|import|create|init)$/u,
  ],
  [
    /^(?:pip3?|pipx|uv|poetry|pipenv|pdm|hatch|conda|mamba)$/u,
    /^(?:install|add|sync|update|upgrade|pip|tool|lock)$/u,
  ],
  [
    /^(?:cargo|bundle|composer|go|dotnet|mix|gem)$/u,
    /^(?:install|add|update|upgrade|require|get|restore|tool|deps\.get)$/u,
  ],
  [/^(?:brew|apt|apt-get|dnf|yum|zypper|apk|pacman|port|snap|choco|winget|scoop|nix-env)$/u, /^/u],
];
function installs({ words }: PlainCommand): boolean {
  const plain = words.map(({ text }) => text).filter((text) => !text.startsWith("-"));
  const at = regExpTest(/^python3?$/u, plain[0] ?? "") && words[1]?.text === "-m" ? 1 : 0;
  const [program = "", verb] = plain.slice(at);
  if (program === "yarn" && verb === undefined)
    return !words.some(({ text }) => text === "--version" || text === "-v");
  return INSTALLS.some(
    ([one, verbs]) => regExpTest(one, program) && regExpTest(verbs, verb ?? " "),
  );
}

function hostOf(word: string): string | undefined {
  try {
    if (regExpTest(/^https?:\/\//iu, word)) return new URL(word).hostname;
  } catch {
    return undefined;
  }
  return word.startsWith("-") ? undefined : word.replace(/[:/].*$/u, "");
}

function whyFar(program: string): string {
  return ["docker", "podman", "crontab", "launchctl", "systemctl", "osascript", "sqlite3"].includes(
    program,
  )
    ? `this works where Omega cannot hold it back (${program})`
    : `this can change things on another computer (${program})`;
}

const DELETING = new Set([
  "destroy",
  "delete",
  "remove",
  "rm",
  "drop",
  "purge",
  "prune",
  "flush",
  "flushall",
  "unlink",
  "truncate",
  "rmdir",
  "wipe",
  "nuke",
  "reset",
  "teardown",
]);
function whyAct(word: string, line: string): string {
  const isGits = regExpTest(/\bgit\s/u, line);
  if (word === "push" && isGits) return "this sends your code away";
  if (word === "apply" && isGits) return "this changes the files that the patch names";
  if (["publish", "release", "upload", "push"].includes(word))
    return `this publishes something (${word})`;
  if (DELETING.has(word)) return `this deletes something (${word})`;
  if (["kill", "pkill", "killall"].includes(word)) return `this ends other programs (${word})`;
  return `this can change things outside this computer (${word})`;
}
