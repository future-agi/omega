/**
 * Which files `tar -x`, `unzip -o`, `patch` and `rsync` would write over, for the question before they run. Omega reads the
 * list itself and starts no program for it. Only a form that is known word by word is read. For any other one the list is not
 * known, and then a person is asked once, unless the command writes into a new or an empty folder.
 *
 * This is for a trusted folder. In one that is not trusted each command asks already.
 */
import { createHash } from "node:crypto";
import {
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createGunzip } from "node:zlib";
import { commandsWrittenIn } from "@omega/core";
import { regExpExec, regExpMatchAll, regExpTest } from "../own-fields.js";
import { readGit } from "./git-reads.js";
import {
  cannotBeMadeAgain,
  exists,
  holdsSecrets,
  isFolder,
  isSecretForGit,
  lookOf,
  objectionToPath,
  openFolder,
  placeIn,
  realPlace,
  repositoryOf,
  type OpenFolder,
} from "./looking-commands.js";
import {
  readPlainCommandLine,
  withoutWrapper,
  withReplacedParts,
  type PlainCommand,
  type PlainWord,
} from "./plain-command-line.js";
import { followCd, isLoadedAlone, isStartedFrom, objectionToName } from "./yes-kinds.js";

/** One command of the line that takes files out of a list. */
export interface Extraction {
  readonly program: string;
  /** Where its first word stands in {@link Extractions.line}, and where the command ends. */
  readonly start: number;
  readonly end: number;
  /** Omega knows each option and word of it. */
  readonly hasForm: boolean;
  /** Behind "Omega asks because "; undefined when nothing can be lost. */
  readonly loses?: string;
  /** The files it is asked about, from the open folder on: those that would be lost, and those that start or steer something. */
  readonly files?: readonly string[];
  /** The files that it writes, by their real places, where nothing is lost: `rsync a b` is asked about as `cp a b` is. */
  readonly makes?: readonly string[];
}
export interface Extractions {
  /** The line without the text or the file that goes into `patch`, so that the rest of it can be read. */
  readonly line: string;
  readonly all: readonly Extraction[];
}

const PROGRAMS = /^(?:(?:bsd|g)?tar|unzip|g?patch|cpio|rsync)$/;
const NAMES_ONE = /(?<![\w./-])(?:[\w./-]*\/)?(?:(?:bsd|g)?tar|unzip|g?patch|cpio|rsync)(?![\w.-])/;
/** Where the programs of the system lie. `./tools/patch` only has the name. */
const OF_SYSTEM = /^\/(?:usr\/(?:local\/)?|opt\/(?:homebrew|local)\/)?s?bin\/[^/]+$/;
/** They start the command that stands behind them. Of each: its options with a value of their own, and those without one. */
const STARTERS: Readonly<Record<string, readonly [withValue: RegExp, alone: RegExp]>> = {
  xargs: [
    /^(?:-[nIPdLsaE]|--(?:max-args|replace|max-procs|delimiter|max-lines|max-chars|arg-file))$/,
    /^(?:-[0rtpxo]+|-[nPLs]\d+|-[Iid]\S*|--(?:null|no-run-if-empty|verbose|interactive|exit)|--[\w-]+=\S*)$/,
  ],
  parallel: [
    /^(?:-[jnINXL]|--(?:jobs|max-args))$/,
    /^(?:-[0kq]|-[jn]\d+|--[\w-]+=\S*|--(?:will-cite|null|keep-order))$/,
  ],
  setsid: [/^$/, /^(?:-[cfw]+|--(?:fork|wait|ctty))$/],
  stdbuf: [/^-[ioe]$/, /^(?:-[ioe]\S+|--\w+=\S*)$/],
  ionice: [/^-[cn]$/, /^(?:-[cn]\d+|-t)$/],
  watch: [/^(?:-n|--interval)$/, /^(?:-n\S+|-[bcdegptx]+)$/],
  sudo: [/^-[ugCDhpRT]$/, /^-[AbEHnPSk]+$/],
  doas: [/^-[uC]$/, /^-n$/],
  strace: [/^-[eopsu]$/, /^-[fqtvy]+$/],
  busybox: [/^$/, /^$/],
  toybox: [/^$/, /^$/],
  unbuffer: [/^$/, /^-p$/],
};
/** `tar -xf` in `xargs tar -xf`, `busybox tar -xf a.tar` and `find . -exec tar -xf {} +`. A word that is only looked for is none. */
function behindStarter(words: readonly string[]): string | undefined {
  const names = (word: string | undefined): boolean =>
    regExpTest(PROGRAMS, path.posix.basename(word ?? ""));
  const program = path.posix.basename(words[0] ?? "");
  if (program === "find") {
    const at = words.findIndex(
      (word, index) => regExpTest(/^-(?:exec|ok)(?:dir)?$/, word) && names(words[index + 1]),
    );
    return at < 0 ? undefined : words.slice(at + 1).join(" ");
  }
  const options = Object.hasOwn(STARTERS, program) ? STARTERS[program] : undefined;
  if (options === undefined) return undefined;
  let at = 1;
  while (words[at]?.startsWith("-") === true) {
    if (regExpTest(options[0], words[at]!)) at += 2;
    else if (regExpTest(options[1], words[at]!)) at += 1;
    else {
      // An option that is not known here can have a value: the next of these names counts then.
      const next = words.findIndex((word, index) => index > at && names(word));
      return next < 0 ? undefined : words.slice(next).join(" ");
    }
  }
  return names(words[at]) ? words.slice(at).join(" ") : behindStarter(words.slice(at));
}
/** Variables that change what these programs do. */
const CHANGES_THEM =
  /(?<!\w)(?:TAR_\w+|UNZIP|UNZIPOPT|PATCH_\w+|POSIXLY_CORRECT|VERSION_CONTROL|SIMPLE_BACKUP_SUFFIX|RSYNC_\w+)(?!\w)/;
/** Files that give the options of `rsync` another meaning. */
const POPT = [path.join(homedir(), ".popt"), "/etc/popt"];
/** In front of the command they can put another folder in the place of the one that was looked at. */
const MOVES = /^(?:mv|ln)$/;

/** What Omega needs to know of a command: the names it writes, from `dir` on, or why they are not known. */
type Written = { readonly names: readonly string[] } | { readonly why: string };
interface Form {
  /** The folder it writes into. */
  readonly dir: string;
  /** It writes over nothing, whatever is there. */
  readonly spares?: true;
  /** It names the files that it writes, as `cp` does, so a new one is a question as well. */
  readonly names?: true;
  readonly list: (limits: Limits) => Promise<Written> | Written;
}
const none = (why: string): { readonly why: string } => ({ why });
const UNKNOWN_FORM = "it has an option or a word that Omega does not know here";

/** So much is looked at before a question, in small pieces. */
interface Limits {
  readonly folder: OpenFolder;
  readonly until: number;
  names: number;
  bytes: number;
}
const MOST_NAMES = 20_000;
const MOST_BYTES = 64_000_000;
const LOOK_MS = 500;
const HOLDS_SECRETS = none("it copies a file that holds secrets");
const TOO_MUCH = none("it holds too much to look through");
const isOver = (limits: Limits): boolean =>
  limits.names > MOST_NAMES || limits.bytes > MOST_BYTES || performance.now() > limits.until;
const pause = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The commands of `line` that take files out of a list, each with what it could write over. Undefined when there is none. */
export async function extractionsOf(
  folder: OpenFolder,
  line: string,
  cwd = ".",
  env: NodeJS.ProcessEnv = process.env,
  lookMs = LOOK_MS,
): Promise<Extractions | undefined> {
  if (!regExpTest(NAMES_ONE, line)) return undefined;
  const { line: plain, inputs } = withoutInput(line);
  const commands = readPlainCommandLine(plain);
  let dir = realPlace(path.resolve(folder.root, cwd));
  if (commands === undefined) {
    const program = commandsWrittenIn(line)
      .commands.flatMap((command) => [command, behindStarter(command.split(/\s+/)) ?? command])
      .map((command) => extracts(command, regExpTest(/[<|]/, line)))
      .find((name) => name !== undefined);
    if (program === undefined) return undefined;
    const loses = unseen(program, "the line has a part that Omega does not read");
    return { line, all: [{ program, start: -1, end: -1, hasForm: false, loses }] };
  }
  const limits = { folder, until: performance.now() + lookMs, names: 0, bytes: 0 };
  const isChanged = [...Object.keys(env), line].some((text) => regExpTest(CHANGES_THEM, text));
  /** What the first command finds is what Omega sees. Behind another one it can be a new archive, and other files. */
  let isAsSeen = true;
  let isMoved = false;
  /** The folders that the line itself makes. */
  const made = new Set<string>();
  const all: Extraction[] = [];
  for (const command of commands) {
    if (command.words[0].text === "cd" && !command.words[0].quoted) {
      const to = path.resolve(dir ?? folder.root, command.words[1]?.text ?? "");
      if (dir !== undefined)
        dir = followCd(folder, command, dir) ?? (made.has(to) ? to : undefined);
      continue;
    }
    const own = withoutWrapper(command);
    const program = path.posix.basename(own.words[0].text);
    if (!regExpTest(PROGRAMS, program)) {
      const inner = behindStarter(own.words.map(({ text }) => text));
      const started = inner === undefined ? undefined : extracts(inner, true);
      if (started !== undefined) {
        const why = `${program} starts it, with words that are not in the line`;
        const { end } = command.words.at(-1)!;
        const start = command.words[0].start;
        all.push({ program: started, start, end, hasForm: false, loses: unseen(started, why) });
        isAsSeen = false;
        continue;
      }
      const changesNothing =
        program === "mkdir" || lookOf(folder, command, dir ?? folder.root).looks;
      isAsSeen &&= changesNothing;
      if (program === "mkdir")
        for (const { text } of own.words.slice(1)) made.add(path.resolve(dir ?? folder.root, text));
      isMoved ||= regExpTest(MOVES, program);
      continue;
    }
    const wasAsSeen = isAsSeen;
    isAsSeen = false;
    const end = command.words.at(-1)!.end;
    const place = { program, start: command.words[0].start, end };
    const written = own.words[0].text;
    if (written.includes("/") && !regExpTest(OF_SYSTEM, written)) {
      const loses = unseen(program, `${written} is a program that only has this name`);
      all.push({ ...place, hasForm: false, loses });
      continue;
    }
    const form = formOf(own, dir ?? folder.root, inputs.get(end), folder);
    // Not one of the commands that take files out: `tar czf`, `unzip -l`.
    if (form === undefined) {
      const loses = await lostToArchive(own, dir, limits);
      if (loses !== undefined) all.push({ ...place, hasForm: false, ...loses });
      continue;
    }
    if (!("why" in form) && form.spares === true) isAsSeen = wasAsSeen;
    if ("why" in form || isChanged || dir === undefined) {
      const why =
        "why" in form
          ? form.why
          : isChanged
            ? "a variable changes what it does"
            : "Omega cannot follow where the line goes";
      all.push({ ...place, hasForm: false, loses: unseen(program, why) });
      continue;
    }
    const isFresh = !isMoved && isNewOrEmpty(form.dir);
    const steers = steersIn(folder);
    const into = steers(form.dir);
    if (
      form.spares === true ||
      (isFresh && into === undefined && !regExpTest(NAMES_FILES, program))
    ) {
      all.push({
        ...place,
        hasForm: true,
        ...(form.names === true ? { makes: [realPlace(form.dir) ?? form.dir] } : {}),
      });
      continue;
    }
    const names = wasAsSeen
      ? await form.list(limits)
      : none("a command in front of it can change what it finds");
    let acting: string | undefined;
    for (const [index, name] of ("why" in names ? [] : names.names).entries()) {
      acting ??= steers(path.join(form.dir, name));
      if (acting !== undefined || isOver(limits)) break;
      if (index % 500 === 499) await pause();
    }
    acting ??= into;
    const lost =
      "why" in names
        ? isFresh
          ? NOTHING_LOST
          : names
        : await lostOf(form.dir, names.names, limits);
    if (acting !== undefined && ("why" in lost || lost.names.length === 0))
      all.push({ ...place, hasForm: true, loses: `this writes ${acting}`, files: [acting] });
    else if ("why" in lost) all.push({ ...place, hasForm: true, loses: unseen(program, lost.why) });
    else if (lost.names.length === 0)
      all.push({
        ...place,
        hasForm: true,
        ...(form.names === true ? { makes: madeBy(form.dir, names) } : {}),
      });
    else
      all.push({
        ...place,
        hasForm: true,
        loses: `this writes over ${someOf(lost.names)}${lost.isKept ? ", which git cannot give back" : ""}`,
        files: [...lost.names, ...(acting === undefined ? [] : [acting])],
      });
  }
  return all.length === 0 ? undefined : { line: plain, all };
}
/** `tar -czf notes.txt src` writes over notes.txt as `cp` does. Undefined where git gives that file back, or does not count it. */
async function lostToArchive(
  { words }: PlainCommand,
  dir: string | undefined,
  limits: Limits,
): Promise<Pick<Extraction, "loses" | "files"> | undefined> {
  if (!path.posix.basename(words[0].text).endsWith("tar")) return undefined;
  const texts = words.slice(1).map(({ text }) => text);
  // tar takes the beginning of a name for the whole.
  if (texts.some((text) => regExpTest(/^--(?:checkpoint-a|to-c|info-s|new-volume-s|rsh-c)/, text)))
    return { loses: "this has tar start another program" };
  if (texts.some((text) => regExpTest(/^--rem[a-z-]*$/, text)))
    return { loses: "this deletes the files that go into the archive" };
  let file: string | undefined;
  for (const [at, text] of texts.entries()) {
    const long = regExpExec(/^--file(?:=(.*))?$/, text);
    if (long !== null) file = long[1] ?? texts[at + 1];
    // `czf a.tgz`, `-czf a.tgz` and `-fa.tgz`.
    const short = regExpExec(
      at === 0 ? /^-?(?!-)[A-Za-z]*?f(.*)$/ : /^-(?!-)[A-Za-z]*?f(.*)$/,
      text,
    );
    if (short !== null && long === null)
      file = short[1] !== "" && text.startsWith("-") ? short[1] : texts[at + 1];
  }
  if (file === undefined || file === "-" || file.includes(":") || dir === undefined)
    return undefined;
  const target = path.resolve(dir, file);
  const lost = await lostOf(path.dirname(target), [path.basename(target)], limits);
  if ("why" in lost || lost.names.length === 0) return undefined;
  const loses = `this writes over ${someOf(lost.names)}${lost.isKept ? ", which git cannot give back" : ""}`;
  return { loses, files: lost.names };
}
/** The program of a command that takes files out, from its text alone. `hasInput`: something may answer its questions. */
function extracts(command: string, hasInput: boolean): string | undefined {
  const [first, ...rest] = command
    .split(/\s+/)
    .map((text) => ({ text, quoted: false, pattern: false, start: 0, end: 0 }));
  if (first === undefined) return undefined;
  const own = withoutWrapper({
    variables: [],
    words: [first, ...rest],
    afterPipe: hasInput,
    endedBy: "",
  });
  const program = path.posix.basename(own.words[0].text);
  const form = regExpTest(PROGRAMS, program) ? formOf(own, "/", undefined) : undefined;
  return form !== undefined && ("why" in form || form.spares !== true) ? program : undefined;
}
/** The same for a call of the chat, whose folder is `root`. */
export async function extractionsOfCall(
  root: string | undefined,
  line: string,
  cwd: string | undefined,
): Promise<Extractions | undefined> {
  const folder = root === undefined || !regExpTest(NAMES_ONE, line) ? undefined : openFolder(root);
  return folder === undefined ? undefined : extractionsOf(folder, line, cwd);
}
/** The line for the lists that rate it by its text: a command whose form is known says all there itself. */
export const ratedWithout = (found: Extractions | undefined): string | undefined =>
  found === undefined
    ? undefined
    : withReplacedParts(
        found.line,
        found.all
          .filter(({ hasForm }) => hasForm)
          .map(({ start, end }) => ({ start, end, text: "true" })),
      );
export const CANNOT_SEE = "Omega cannot see which files ";
const unseen = (program: string, why: string): string =>
  `${CANNOT_SEE}${program} writes over: ${why}`;
const someOf = (names: readonly string[]): string => {
  const shown = names.slice(0, 3).join(", ");
  return names.length > 3 ? `${shown} and ${names.length - 3} more` : shown;
};
const NOTHING_LOST = { names: [], isKept: true } as const;
/** The real places of the files below `dir`; the folder itself where they are not known. */
function madeBy(dir: string, written: Written): readonly string[] {
  const home = realPlace(dir) ?? dir;
  const files = "why" in written ? [] : written.names.filter((name) => !name.endsWith("/"));
  return files.length === 0 ? [home] : files.map((name) => path.join(home, name));
}
/** These take their files by name from this folder, so their names are looked at also where nothing can be lost. */
const NAMES_FILES = /^(?:g?patch|rsync)$/;
/**
 * The part of `target` that a `cp` to it would be asked about each time, because it steers Omega or starts by itself: `AGENTS.md`,
 * `.husky`, `package.json`. In a folder that is new with it nothing does so yet.
 */
function steersIn(folder: OpenFolder): (target: string) => string | undefined {
  /** Each folder of an archive is looked up once, and holds many files. */
  const places = new Map<string, { readonly real: string; readonly starts: boolean }>();
  return (target) => {
    const parent = path.dirname(target);
    let home = places.get(parent);
    if (home === undefined) {
      const real = realPlace(parent) ?? parent;
      places.set(parent, (home = { real, starts: isStartedFrom(folder, real) }));
    }
    const place = placeIn(folder.root, path.join(home.real, path.basename(target)));
    if (place === undefined || place === ".") return undefined;
    const isWhole = !target.endsWith("/");
    if (
      !home.starts &&
      objectionToName(folder, place) === undefined &&
      !(isWhole && isLoadedAlone(place))
    )
      return undefined;
    const parts = place.split("/");
    const isThere = (count: number): boolean =>
      exists(path.join(folder.root, ...parts.slice(0, count)));
    const missing = parts.findIndex((_part, index) => !isThere(index + 1));
    if (missing < 0 || missing === parts.length - 1) return parts.join("/");
    // The first folder that is new: only its own name counts.
    const fresh = parts.slice(0, missing + 1).join("/");
    return objectionToName(folder, fresh) === undefined ? undefined : fresh;
  };
}
function isNewOrEmpty(dir: string): boolean {
  if (!exists(dir)) return true;
  try {
    return isFolder(dir) && readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

// What goes into `patch` -------------------------------------------------------------------------------------------------

type Input = { readonly text: string } | { readonly file: string };
/** `patch -p1 < fix.diff` and `patch -p1 <<'EOF'`: the line without these, and what they are, by the place where they stood. */
function withoutInput(line: string): {
  readonly line: string;
  readonly inputs: ReadonlyMap<number, Input>;
} {
  const inputs = new Map<number, Input>();
  const here = regExpExec(
    /^(.*\bpatch\b[^\n|;&<>"'`$\\]*?)[ \t]*<<[ \t]*(['"]?)(\w+)\2([ \t]*(?:(?:&&|;)[^\n<>|]*)?)\n([\s\S]*?\n)?\3[ \t]*(?:\n([\s\S]*))?$/,
    line,
  );
  if (here !== null) {
    const [, head, quote, , tail, text = "", rest = ""] = here;
    // Without quotes the shell puts other text in place of these.
    if (quote === "" && regExpTest(/[$`\\]/, text)) return { line, inputs };
    inputs.set(head!.length, { text });
    return { line: `${head}${tail}${rest.trim() === "" ? "" : `\n${rest}`}`, inputs };
  }
  let plain = "";
  let at = 0;
  for (const found of regExpMatchAll(
    line,
    /(\bpatch\b[^\n|;&<>"'`$\\]*?)[ \t]*<[ \t]*([\w./@%+,-]+)(?=[ \t]*(?:[;&\n]|$))/g,
  )) {
    plain += line.slice(at, found.index) + found[1]!;
    at = found.index + found[0].length;
    inputs.set(plain.length, { file: found[2]! });
  }
  return { line: plain + line.slice(at), inputs };
}

// The forms that Omega knows ----------------------------------------------------------------------------------------------

function formOf(
  command: PlainCommand,
  dir: string,
  input: Input | undefined,
  folder?: OpenFolder,
): Form | ReturnType<typeof none> | undefined {
  const program = path.posix.basename(command.words[0].text);
  const words = command.words.slice(1);
  if (program.endsWith("tar")) return tarForm(words, dir, command.afterPipe);
  if (program === "unzip") return unzipForm(words, dir, command.afterPipe);
  if (program.endsWith("patch"))
    return patchForm(words, dir, command.afterPipe ? undefined : input);
  if (program === "rsync") return rsyncForm(words, dir, folder);
  return cpioForm(words);
}
const isPlainWord = ({ pattern, text }: PlainWord): boolean => !pattern && !text.startsWith("~");

function tarForm(
  words: readonly PlainWord[],
  dir: string,
  afterPipe: boolean,
): ReturnType<typeof formOf> {
  if (words.length === 1 && regExpTest(/^--(?:version|help|usage|show-defaults)$/, words[0]!.text))
    return undefined;
  let mode = "";
  let file: string | undefined;
  let to = dir;
  let strip = 0;
  let spares = false;
  let isKnown = words.every(isPlainWord);
  let targets = 0;
  /** It prints the files, and writes none. */
  let prints = false;
  let onlySome = false;
  for (let at = 0; at < words.length; at += 1) {
    const { text } = words[at]!;
    const next = (): string => words[(at += 1)]?.text ?? "";
    if (text.startsWith("--")) {
      const [name, value] = text.includes("=")
        ? [text.slice(0, text.indexOf("=")), text.slice(text.indexOf("=") + 1)]
        : [text];
      if (name === "--extract" || name === "--get") mode += "x";
      else if (["--list", "--diff", "--compare", "--test-label"].includes(name!)) mode += "t";
      else if (name === "--create" || name === "--append" || name === "--update") mode += "c";
      else if (name === "--file") file = value ?? next();
      else if (name === "--directory")
        [to, targets] = [path.resolve(dir, value ?? next()), targets + 1];
      else if (name === "--strip-components" && regExpTest(/^\d+$/, value ?? ""))
        strip = Number(value);
      else if (name === "--to-stdout") prints = true;
      else if (name === "--keep-old-files" || name === "--skip-old-files") spares = true;
      else if (!["--gzip", "--gunzip", "--verbose", "--no-same-owner"].includes(name!))
        isKnown = false;
    } else if (text === "-C") [to, targets] = [path.resolve(dir, next()), targets + 1];
    else if (at === 0 || text.startsWith("-")) {
      const letters = text.replace(/^-/, "");
      // The value of `f` is the next word only when `f` is the last letter, or when no `-` stands in front.
      if (letters === "" || (text.startsWith("-") && letters.slice(0, -1).includes("f")))
        isKnown = false;
      for (const letter of letters) {
        if (letter === "x" || letter === "t") mode += letter;
        else if (letter === "d") mode += "t";
        else if ("cruAd".includes(letter)) mode += "c";
        else if (letter === "f") file = next();
        else if (letter === "O") prints = true;
        else if (letter === "k") spares = true;
        else if (!"vzpjJa".includes(letter)) isKnown = false;
      }
    } else onlySome = true;
  }
  if (isKnown && prints && mode === "x") return showsOnly(to);
  isKnown &&= !onlySome;
  if (mode === "t" && isKnown) return showsOnly(to);
  if (!mode.includes("x")) return mode === "" && !isKnown ? none(UNKNOWN_FORM) : undefined;
  // `a:b.tar` is a file of the computer `a`.
  if (!isKnown || mode !== "x" || targets > 1 || file?.includes(":")) return none(UNKNOWN_FORM);
  if (spares) return showsOnly(to);
  if (file === undefined || file === "-") return through(to, afterPipe);
  return { dir: to, list: (limits) => namesOfTar(path.resolve(dir, file), strip, limits) };
}
/** It writes over no file, whatever is there. */
const showsOnly = (dir: string): Form => ({ dir, spares: true, list: () => ({ names: [] }) });
const through = (dir: string, afterPipe: boolean): Form => ({
  dir,
  list: () => none(afterPipe ? "its files come through a pipe" : "it names no file to read from"),
});

function unzipForm(
  words: readonly PlainWord[],
  dir: string,
  afterPipe: boolean,
): ReturnType<typeof formOf> {
  let file: string | undefined;
  let to = dir;
  let letters = "";
  let isKnown = words.every(isPlainWord);
  for (let at = 0; at < words.length; at += 1) {
    const { text } = words[at]!;
    if (text === "-d") to = path.resolve(dir, words[(at += 1)]?.text ?? "");
    else if (text.startsWith("-")) letters += text.slice(1);
    else if (file === undefined) file = text;
    else isKnown = false; // only some of the files
  }
  if (file === undefined) return isKnown ? undefined : none(UNKNOWN_FORM);
  if (regExpTest(/^[lptvZqz]*[lptvZz][lptvZqz]*$/, letters)) return showsOnly(to);
  if (!isKnown || !regExpTest(/^[oqn]*$/, letters)) return none(UNKNOWN_FORM);
  // Without `-o` it asks before it writes over a file, and nobody answers, unless something comes in: `yes | unzip a.zip`.
  if (letters.includes("n") || (!letters.includes("o") && !afterPipe)) return showsOnly(to);
  const archive = path.resolve(dir, file);
  return { dir: to, list: (limits) => namesOfZip(archive, limits) };
}

/** The letters of `patch` that take a value: the rest of the word, or the next one. */
const VALUED = "BdDFgiprVxYz";
/** The words behind which nothing but an option or a file can stand. */
const NO_VALUE =
  /^--(?:dry-run|check|version|help|reverse|silent|quiet|verbose|forward|backup|batch|force|posix|binary|merge|unified|context|normal|ed|ignore-whitespace|no-backup-if-mismatch|backup-if-mismatch|remove-empty-files|follow-symlinks|set-time|set-utc)$/;
const TAKES_NEXT = new RegExp(`^-[^-${VALUED}o]*[${VALUED}o]$`);
const TRIES = new RegExp(`^(?:--dr[a-z-]*|--(?:check|version|help)|-v|-[^-${VALUED}o]*C.*)$`);
const PUTS_OUT = new RegExp(`^(?:--o[a-z]*(?:=(?<long>.*))?|-[^-${VALUED}o]*o(?<short>.*))$`, "s");
/** `patch --dry-run` writes no file, whatever stands beside it, but for the one behind `-o`. */
function onlyTries(texts: readonly string[]): boolean {
  const tries = texts.some((text, at) => {
    if (!regExpTest(TRIES, text) || texts.slice(0, at).includes("--")) return false;
    // `-D --dry-run` gives a name to -D, and tries nothing.
    const before = texts[at - 1] ?? "";
    return before.startsWith("--")
      ? before.includes("=") || regExpTest(NO_VALUE, before)
      : !regExpTest(TAKES_NEXT, before);
  });
  return (
    tries &&
    texts.every((text, at) => {
      const put = regExpExec(PUTS_OUT, text)?.groups;
      return put === undefined || (put.long ?? (put.short || texts[at + 1])) === "-";
    })
  );
}
function patchForm(
  words: readonly PlainWord[],
  dir: string,
  input: Input | undefined,
): ReturnType<typeof formOf> {
  if (words.every(isPlainWord) && onlyTries(words.map(({ text }) => text))) return showsOnly(dir);
  let strip: number | undefined;
  let from = input;
  /** It writes `a.txt.orig` as well, and that can be there. */
  let keepsOld = false;
  const files: string[] = [];
  for (let at = 0; at < words.length; at += 1) {
    const { text } = words[at]!;
    if (!isPlainWord(words[at]!)) return none(UNKNOWN_FORM);
    if (text === "-b" || text === "--backup") keepsOld = true;
    else if (regExpTest(/^-p\d+$/, text)) strip = Number(text.slice(2));
    else if (text === "-p") strip = Number(words[(at += 1)]?.text ?? "");
    else if (text === "-i" || text === "--input") from = { file: words[(at += 1)]?.text ?? "" };
    else if (text.startsWith("--input=")) from = { file: text.slice("--input=".length) };
    else if (text.startsWith("-")) {
      if (
        ![
          "-R",
          "--reverse",
          "-s",
          "--silent",
          "--quiet",
          "-N",
          "--verbose",
          "--forward",
          "-f",
          "-u",
        ].includes(text)
      )
        return none(UNKNOWN_FORM);
    } else files.push(text);
  }
  if (keepsOld || files.length > 2 || Number.isNaN(strip ?? 0)) return none(UNKNOWN_FORM);
  if (files[1] !== undefined) from = { file: files[1] };
  const [only] = files;
  // Without either it takes the last part of a name, or looks for the file under more than one.
  if (only === undefined && strip === undefined) return none(UNKNOWN_FORM);
  if (from === undefined) return through(dir, true);
  const source = from;
  const list = async (limits: Limits): Promise<Written> =>
    namesOfPatch(source, dir, strip, only, limits);
  return only === undefined ? { dir, list } : { dir, list, names: true };
}

/** Letters that change nothing about which files are written, and `n`, which only shows. */
const RSYNC = /^-[avrtpogDlhPzucin]+$/;
function rsyncForm(
  words: readonly PlainWord[],
  dir: string,
  folder: OpenFolder | undefined,
): ReturnType<typeof formOf> {
  if (words.length === 1 && regExpTest(/^--(?:version|help)$/, words[0]!.text)) return undefined;
  const places: string[] = [];
  let spares = false;
  let onlyShows = false;
  /** It names the files of one place. */
  let lists = false;
  for (const word of words) {
    const { text } = word;
    // An option counts only in front of the places.
    if (places.length > 0 && text.startsWith("-")) return none(UNKNOWN_FORM);
    if (!isPlainWord(word) || text.includes("::") || regExpTest(/^[^/]*:/, text))
      return none(UNKNOWN_FORM);
    if (text === "--dry-run" || (regExpTest(RSYNC, text) && text.includes("n"))) onlyShows = true;
    else if (text === "--list-only") lists = true;
    else if (text === "--ignore-existing") spares = true;
    else if (text.startsWith("-")) {
      if (
        !regExpTest(RSYNC, text) &&
        !["--progress", "--stats", "--archive", "--verbose", "--recursive"].includes(text) &&
        !text.startsWith("--exclude=")
      )
        return none(UNKNOWN_FORM);
    } else places.push(text);
  }
  if (places.length !== (lists ? 1 : 2) || POPT.some(exists)) return none(UNKNOWN_FORM);
  // As for `cp`: nothing from outside, and no file with secrets.
  const objection = places
    .map((text) => folder && objectionToPath(folder, dir, { text, pattern: false }))
    .find((why) => why !== undefined);
  if (objection !== undefined) return none(objection);
  if (lists) return showsOnly(dir);
  const [from, to] = places as [string, string];
  const target = path.resolve(dir, to);
  if (onlyShows) return showsOnly(target);
  if (spares) return { ...showsOnly(target), names: true };
  const source = path.resolve(dir, from);
  // Without a `/` at its end the folder itself goes there, with its name.
  const own =
    from.endsWith("/") || from === "." || from.endsWith("/.") ? "" : path.basename(source);
  if (exists(source) && !isFolder(source)) {
    const isInto = to.endsWith("/") || isFolder(target);
    const place = isInto ? target : path.dirname(target);
    return {
      dir: place,
      names: true,
      list: () => ({ names: [isInto ? own : path.basename(target)] }),
    };
  }
  return { dir: target, names: true, list: (limits) => namesBelow(source, own, limits) };
}

function cpioForm(words: readonly PlainWord[]): ReturnType<typeof formOf> {
  const letters = words
    .filter(({ text }) => regExpTest(/^-\w/, text))
    .map(({ text }) => text.slice(1))
    .join("");
  const isShown = letters.includes("t") || words.some(({ text }) => text === "--list");
  const takesOut =
    regExpTest(/[ip]/, letters) ||
    words.some(({ text }) => regExpTest(/^--(?:extract|pass-through)$/, text));
  return takesOut && !isShown ? none("Omega does not read archives of cpio") : undefined;
}

// The lists ---------------------------------------------------------------------------------------------------------------

/** A plain file of the open folder that is no protected one, opened for reading; undefined for any other: a pipe would never end. */
async function openPlain(file: string, { folder }: Limits): Promise<FileHandle | undefined> {
  const real = realPlace(file);
  const place = real === undefined ? undefined : placeIn(folder.root, real);
  if (real === undefined || place === undefined || holdsSecrets(place)) return undefined;
  try {
    const handle = await open(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    if ((await handle.stat()).isFile()) return handle;
    await handle.close();
  } catch {
    // not there, or not for Omega to read
  }
  return undefined;
}
const notThere = (file: string): { readonly why: string } =>
  none(
    exists(file)
      ? `it cannot read ${path.basename(file)}`
      : `${path.basename(file)} is not there yet`,
  );
const NOT_READ = none("its archive is packed in a way that Omega does not read");
const ODD_NAME = none("its archive holds a name that leads elsewhere");
const ODD_SIGNS = none("its archive holds a name that Omega does not read");
/** Some programs leave such signs out of a name, or end it there. */
const hasOddSigns = (name: string): boolean =>
  [...name].some((sign) => sign < " " || sign === "\u007f");
/** Whether two programs can count the parts of a name in different ways: `./a`, `a//b`, `a/./b`. */
const hasEmptyParts = (name: string): boolean =>
  name
    .replace(/\/$/, "")
    .split("/")
    .some((part) => part === "" || part === ".");

/** A name of an archive as a way below the folder it goes into; undefined for one that could lead out of it. */
function wayOf(name: string): string | undefined {
  if (name === "" || name.startsWith("/") || regExpTest(/[\\\0:]/, name)) return undefined;
  const parts = name.split("/").filter((part) => part !== "" && part !== ".");
  return parts.includes("..") ? undefined : parts.join("/");
}

const BLOCK = 512;
/** Fails for bytes that are no text: two names must not look the same here and be two on the disk. */
const plainText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const textIn = (block: Buffer, from: number, length: number): string => {
  const end = block.indexOf(0, from);
  return plainText.decode(
    block.subarray(from, end < 0 || end > from + length ? from + length : end),
  );
};
/** A number of a head, in the only way in which every tar reads it alike; NaN for any other. */
const numberIn = (head: Buffer, from: number, length: number): number =>
  Number.parseInt(
    regExpExec(/^ *([0-7]+)[ \0]*$/, head.toString("latin1", from, from + length))?.[1] ?? "",
    8,
  );
/** What stands in a head behind the name of a link: the usual form, and the one of GNU tar, which has no second part of a name. */
const USTAR = "ustar\u000000";
const GNU = "ustar  \0";
/** The names of a tar file, plain or packed with gzip, from the heads in front of each file. */
async function namesOfTar(file: string, strip: number, limits: Limits): Promise<Written> {
  const handle = await openPlain(file, limits);
  if (handle === undefined) return notThere(file);
  const first = Buffer.alloc(2);
  await handle.read(first, 0, 2, 0);
  const isPacked = first[0] === 0x1f && first[1] === 0x8b;
  const sign = Buffer.alloc(5);
  await handle.read(sign, 0, 5, 257);
  const packed = handle.createReadStream({ start: 0, autoClose: true });
  const stream = isPacked ? packed.pipe(createGunzip()) : packed;
  packed.on("error", (error) => stream.destroy(error));
  // A file can be packed and a plain head at once, and then programs do not agree about it.
  if (isPacked && sign.toString("latin1") === "ustar") {
    stream.destroy();
    packed.destroy();
    return NOT_READ;
  }
  const names: string[] = [];
  let isEnding = false;
  let kept: Buffer = Buffer.alloc(0);
  let skip = 0;
  /** A name that stands in a block of its own, for the file behind it. With two such blocks programs do not agree. */
  let longName: string | undefined;
  let hasBlock = false;
  let wanted: { readonly type: string; readonly size: number } | undefined;
  try {
    for await (const piece of stream) {
      const chunk = piece as Buffer;
      limits.bytes += chunk.length;
      if (isOver(limits)) return TOO_MUCH;
      kept = kept.length === 0 ? chunk : Buffer.concat([kept, chunk]);
      for (;;) {
        const gone = Math.min(skip, kept.length);
        kept = kept.subarray(gone);
        skip -= gone;
        if (skip > 0) break;
        if (wanted !== undefined) {
          const whole = Math.ceil(wanted.size / BLOCK) * BLOCK;
          if (kept.length < whole) break;
          const text = plainText.decode(kept.subarray(0, wanted.size));
          const found = wanted.type === "L" ? text.replace(/\0.*$/s, "") : pathOfPax(text);
          if (found === null || (wanted.type === "g" && found !== undefined)) return NOT_READ;
          longName = found ?? longName;
          kept = kept.subarray(whole);
          wanted = undefined;
          continue;
        }
        if (kept.length < BLOCK) break;
        const head = kept.subarray(0, BLOCK);
        kept = kept.subarray(BLOCK);
        // Two empty blocks end the archive. One alone does not for every tar.
        if (head.every((byte) => byte === 0)) {
          if (isEnding) return { names };
          isEnding = true;
          continue;
        }
        if (isEnding) return NOT_READ;
        const size = numberIn(head, 124, 12);
        const form = head.toString("latin1", 257, 265);
        if (!isHead(head) || Number.isNaN(size) || (form !== USTAR && form !== GNU))
          return NOT_READ;
        const type = String.fromCharCode(head[156]!);
        if (type === "L" || type === "x" || type === "g") {
          if (size > 1_000_000 || hasBlock) return NOT_READ;
          hasBlock = type !== "g";
          wanted = { type, size };
          continue;
        }
        hasBlock = false;
        skip = Math.ceil(size / BLOCK) * BLOCK;
        // A link can lead what comes behind it to another place.
        if (!["\0", "0", "5"].includes(type) || head[157] !== 0) return NOT_READ;
        const prefix = form === USTAR ? textIn(head, 345, 155) : "";
        const full = longName ?? `${prefix === "" ? "" : `${prefix}/`}${textIn(head, 0, 100)}`;
        longName = undefined;
        const isFolderHead = type === "5" || full.endsWith("/");
        // Some programs take what stands behind the head of a folder for the next head.
        if (isFolderHead && size !== 0) return NOT_READ;
        if (hasOddSigns(full) || (strip > 0 && hasEmptyParts(full))) return ODD_SIGNS;
        const way = wayOf(full);
        if (way === undefined) return ODD_NAME;
        const own = way.split("/").slice(strip).join("/");
        if (own === "") continue;
        names.push(isFolderHead ? `${own}/` : own);
        limits.names += 1;
      }
      await pause();
    }
  } catch {
    return NOT_READ;
  } finally {
    stream.destroy();
    packed.destroy();
  }
  return kept.length === 0 && skip === 0 && wanted === undefined && names.length > 0
    ? { names }
    : NOT_READ;
}
/** The sum over the head of a file stands in it. */
function isHead(head: Buffer): boolean {
  let sum = 0;
  for (let at = 0; at < BLOCK; at += 1) sum += at >= 148 && at < 156 ? 32 : head[at]!;
  return sum === numberIn(head, 148, 8);
}
/** What a pax head may say beside the name without a change of what is written, and where. A `size` counts instead of the one in the head. */
const PLAIN_RECORD =
  /^(?:[acm]time|[ug]id|[ug]name|comment|LIBARCHIVE\.(?:creationtime|xattr\..+)|SCHILY\.(?:dev|ino|nlink|fflags|(?:acl|xattr)\..+)|RHT\.security\.selinux)$/;
/** The `path` of a pax head; undefined without one, null when it is not read. */
function pathOfPax(text: string): string | undefined | null {
  let found: string | undefined;
  for (let rest = text; rest !== ""; ) {
    const [, length, key] = regExpExec(/^(\d+) ([^=\n]+)=/, rest) ?? [];
    if (length === undefined) return null;
    // The length counts bytes, and a name can hold letters of more than one.
    const record = Buffer.from(rest).toString("utf8", 0, Number(length));
    if (!record.endsWith("\n")) return null;
    if (key === "path" && found === undefined) found = record.slice(record.indexOf("=") + 1, -1);
    else if (!regExpTest(PLAIN_RECORD, key!)) return null;
    rest = rest.slice(record.length);
  }
  return found;
}

/** The names of a zip file, when the directory at its end and the heads in front of the files say the same. */
async function namesOfZip(file: string, limits: Limits): Promise<Written> {
  const handle = await openPlain(file, limits);
  if (handle === undefined) return notThere(file);
  const read = async (from: number, length: number): Promise<Buffer> => {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, from);
    return buffer.subarray(0, bytesRead);
  };
  try {
    const { size } = await handle.stat();
    const tail = await read(Math.max(0, size - 65_557), Math.min(size, 65_557));
    const at = tail.lastIndexOf(Buffer.from("PK\u0005\u0006", "latin1"));
    if (at < 0 || at + 22 > tail.length) return NOT_READ;
    const [count, length, from] = [
      tail.readUInt16LE(at + 10),
      tail.readUInt32LE(at + 12),
      tail.readUInt32LE(at + 16),
    ];
    const end = size - tail.length + at;
    if (count === 0xffff || from + length !== end || length > 16_000_000) return NOT_READ;
    const rows = await read(from, length);
    const names: string[] = [];
    let row = 0;
    for (let index = 0; index < count; index += 1) {
      if (row + 46 > rows.length || rows.readUInt32LE(row) !== 0x02014b50) return NOT_READ;
      const [flags, long] = [rows.readUInt16LE(row + 8), rows.readUInt16LE(row + 28)];
      const raw = rows.subarray(row + 46, row + 46 + long);
      const start = rows.readUInt32LE(row + 42);
      const isLink = ((rows.readUInt32LE(row + 38) >>> 16) & 0o170000) === 0o120000;
      const more = rows.readUInt16LE(row + 30);
      const extra = rows.subarray(row + 46 + long, row + 46 + long + more);
      row += 46 + long + more + rows.readUInt16LE(row + 32);
      const head = await read(start, 30 + long);
      const isSame =
        head.length === 30 + long &&
        head.readUInt32LE(0) === 0x04034b50 &&
        head.readUInt16LE(26) === long &&
        head.subarray(30).equals(raw);
      const inFront = isSame ? await read(start + 30 + long, head.readUInt16LE(28)) : extra;
      // Without this sign the letters beyond ASCII can be any.
      if (
        !isSame ||
        isLink ||
        hasSecondName(extra) ||
        hasSecondName(inFront) ||
        ((flags & 0x800) === 0 && raw.some((byte) => byte > 127))
      )
        return NOT_READ;
      const name = plainText.decode(raw);
      // `unzip` cuts off the number of a version, as in `a.txt;1`.
      if (hasOddSigns(name) || regExpTest(/;\d*\/?$/, name)) return ODD_SIGNS;
      const way = wayOf(name);
      if (way === undefined) return ODD_NAME;
      names.push(name.endsWith("/") ? `${way}/` : way);
      limits.names += 1;
      if (isOver(limits)) return TOO_MUCH;
    }
    return row === rows.length ? { names } : NOT_READ;
  } catch {
    return NOT_READ;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** An extra field with another name for the file, which `unzip` takes; also for fields that cannot be read. */
function hasSecondName(extra: Buffer): boolean {
  let at = 0;
  while (at + 4 <= extra.length) {
    if (extra.readUInt16LE(at) === 0x7075) return true;
    at += 4 + extra.readUInt16LE(at + 2);
  }
  return at !== extra.length;
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
/** The rows outside of the pieces that Omega knows. Any other can begin another form of patch, or a program (`ed`). */
const KNOWN_ROW =
  /^(?:|\\ No newline at end of file|diff --git \S+ \S+|index [\da-f]+\.\.[\da-f]+(?: 100(?:644|755))?|(?:new|deleted) file mode 100(?:644|755)|(?:old|new) mode 100(?:644|755)|(?:---|\+\+\+) .+)$/;
const NO_NAME = none("the patch does not say in the usual way which files it changes");
/** The files that a patch in the usual form names, and what `patch` leaves beside them. */
async function namesOfPatch(
  from: Input,
  dir: string,
  strip: number | undefined,
  only: string | undefined,
  limits: Limits,
): Promise<Written> {
  let text: string;
  if ("text" in from) text = from.text;
  else {
    const file = path.resolve(dir, from.file);
    const handle = await openPlain(file, limits);
    if (handle === undefined) return notThere(file);
    try {
      if ((await handle.stat()).size > 4_000_000) return TOO_MUCH;
      text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  }
  const found = new Set<string>();
  let [old, fresh] = [0, 0];
  let isPatch = false;
  /** Names that only such a row has said, of a file that is made or deleted. */
  const others = new Set<string>();
  /** The names in the row that git puts in front of a file. `patch` can take them as well. */
  let byGit: readonly string[] | undefined;
  /** What the rows in front of a piece have said: nothing, the old name, or both. */
  let said: "nothing" | "old" | "both" = "nothing";
  for (const row of text.split(/\r?\n/)) {
    if (old > 0 || fresh > 0) {
      if (!row.startsWith("+") && !row.startsWith("\\")) old -= 1;
      if (!row.startsWith("-") && !row.startsWith("\\")) fresh -= 1;
      continue;
    }
    const counts = regExpExec(HUNK, row);
    if (counts !== null) {
      if (said !== "both") return NO_NAME;
      [old, fresh] = [Number(counts[1] ?? 1), Number(counts[2] ?? 1)];
      isPatch = true;
      continue;
    }
    if (!regExpTest(KNOWN_ROW, row)) return none("the patch has a form that Omega does not read");
    const git = regExpExec(/^diff --git (\S+) (\S+)$/, row);
    if (git !== null) [byGit, said] = [git.slice(1), "nothing"];
    // An empty file that comes or goes has no other rows.
    if (regExpTest(/^(?:new|deleted) file mode /, row))
      for (const name of byGit ?? []) others.add(name);
    const [, name, tab] = regExpExec(/^(?:---|\+\+\+) ([^\t]+)(\t)?/, row) ?? [];
    if (name === undefined) continue;
    const isOld = row.startsWith("---");
    if (isOld ? said === "old" : said !== "old") return NO_NAME;
    said = isOld ? "old" : "both";
    if (name === "/dev/null") continue;
    if (byGit !== undefined && name !== byGit[isOld ? 0 : 1]) return NO_NAME;
    others.delete(name);
    // Without a tab behind it the name ends at its first blank. How empty parts count is not the same for every `patch`.
    const isPlain = tab !== undefined || !regExpTest(/\s/, name);
    const parts = name.split("/");
    if (!isPlain || hasOddSigns(name) || hasEmptyParts(name) || parts.length <= (strip ?? 0))
      return none("the patch has a name that Omega does not read");
    if (name.startsWith('"') || wayOf(name) === undefined)
      return none("the patch has a name that leads elsewhere");
    found.add(parts.slice(strip ?? 0).join("/"));
    limits.names += 1;
  }
  if (!isPatch) return none("the patch has a form that Omega does not read");
  if (others.size > 0) return NO_NAME;
  const names = (only === undefined ? [...found] : [only]).filter((name) => name !== "");
  return { names: names.flatMap((name) => [name, `${name}.orig`, `${name}.rej`]) };
}

/** Everything below `source`, by its way from there and with `own` in front. Links are not followed. */
async function namesBelow(source: string, own: string, limits: Limits): Promise<Written> {
  if (!isFolder(source)) return notThere(source);
  const names: string[] = [];
  const open = [""];
  for (let at = open.pop(); at !== undefined; at = open.pop()) {
    let found;
    try {
      found = readdirSync(path.join(source, at), { withFileTypes: true });
    } catch {
      return none(`it cannot read ${path.basename(source)}`);
    }
    for (const entry of found) {
      const way = at === "" ? entry.name : `${at}/${entry.name}`;
      if (isSecretForGit(way)) return HOLDS_SECRETS;
      if (entry.isDirectory()) open.push(way);
      names.push(`${own === "" ? "" : `${own}/`}${way}${entry.isDirectory() ? "/" : ""}`);
      limits.names += 1;
    }
    if (isOver(limits)) return TOO_MUCH;
    await pause();
  }
  return { names };
}

// What can be lost ----------------------------------------------------------------------------------------------------------

/**
 * Of `names` below `dir`, the files that are there and that nobody can give back: changed against what git has, not known to it
 * and not ignored either, or of a name that Omega keeps safe. A build makes the ignored ones again.
 */
async function lostOf(
  dir: string,
  names: readonly string[],
  limits: Limits,
): Promise<
  { readonly names: readonly string[]; readonly isKept: boolean } | ReturnType<typeof none>
> {
  const { root } = limits.folder;
  const there = new Set<string>();
  const homes = new Map<string, Home | undefined>();
  for (const [index, name] of withFolders(names).entries()) {
    if (index % 500 === 499) await pause();
    if (isOver(limits)) return TOO_MUCH;
    const target = path.join(dir, name.replace(/\/$/, ""));
    const found = statOf(target);
    // A file that stands where a folder has to be goes as well.
    if (found === undefined || found.isDirectory() || (name.endsWith("/") && isFolder(target)))
      continue;
    const parent = path.dirname(target);
    if (!homes.has(parent)) homes.set(parent, homeOf(parent));
    const home = homes.get(parent);
    // By the name on the disk: README and readme are one file on some. A link that is written over goes itself.
    const own = home?.names.get(sameName(path.basename(target))) ?? path.basename(target);
    const place = home === undefined ? undefined : placeIn(root, path.join(home.place, own));
    if (place === undefined) return none("it writes into another folder than this one");
    there.add(place);
  }
  const top = there.size === 0 ? undefined : repositoryOf(root, realPlace(dir) ?? dir);
  if (top === undefined) return { names: [...there], isKept: false };
  const below = placeIn(top, realPlace(dir) ?? dir) ?? ".";
  const listed = readGit(top, ["ls-files", "-s", "-z", "--", below]);
  const unknown = readGit(top, ["ls-files", "-o", "--exclude-standard", "-z", "--", below]);
  if (listed === undefined || unknown === undefined) return { names: [...there], isKept: true };
  const kept = new Map(
    rowsOf(listed).map((row) => [row.slice(row.indexOf("\t") + 1), row.split(" ")[1]!]),
  );
  const others = new Set(rowsOf(unknown));
  /** For each folder: whether another repository begins in it or on the way to it. The outer one says nothing about its files. */
  const isOthers = new Map<string, boolean>();
  const liesInAnother = (at: string): boolean => {
    if (at === top || path.dirname(at) === at) return false;
    const known =
      isOthers.get(at) ?? (exists(path.join(at, ".git")) || liesInAnother(path.dirname(at)));
    isOthers.set(at, known);
    return known;
  };
  const lost: string[] = [];
  for (const place of there) {
    const file = path.join(root, place);
    const way = placeIn(top, file) ?? "";
    const id = kept.get(way);
    if (
      cannotBeMadeAgain(place) ||
      liesInAnother(path.dirname(file)) ||
      (id === undefined ? others.has(way) : id !== idOf(file, id.length, limits))
    )
      lost.push(place);
  }
  return { names: lost, isKept: true };
}
function statOf(target: string): Stats | undefined {
  try {
    return lstatSync(target);
  } catch {
    return undefined;
  }
}
/** `a/b/c` needs the folders `a/` and `a/b/`. */
function withFolders(names: readonly string[]): readonly string[] {
  const all = new Set<string>();
  for (const name of names) {
    for (
      let at = name.indexOf("/");
      at >= 0 && at < name.length - 1;
      at = name.indexOf("/", at + 1)
    )
      all.add(name.slice(0, at + 1));
    all.add(name);
  }
  return [...all];
}
const rowsOf = (text: string): string[] => text.split("\0").filter((row) => row !== "");

interface Home {
  readonly place: string;
  /** The names in it as they are written there, by {@link sameName}: only where a disk takes two spellings for one. */
  readonly names: ReadonlyMap<string, string>;
}
const sameName = (name: string): string => name.normalize("NFC").toLowerCase();
function homeOf(folder: string): Home | undefined {
  try {
    const place = realpathSync.native(folder);
    const names = process.platform === "linux" ? [] : readdirSync(place);
    return { place, names: new Map(names.map((name) => [sameName(name), name])) };
  } catch {
    return undefined;
  }
}
/** The id that git gives to the content of a file. A setting that changes line ends gives another one, and then it counts as changed. */
function idOf(file: string, length: number, limits: Limits): string | undefined {
  try {
    const found = lstatSync(file);
    limits.bytes += found.size;
    if (isOver(limits) || !(found.isFile() || found.isSymbolicLink())) return undefined;
    const content = found.isFile() ? readFileSync(file) : Buffer.from(readlinkSync(file));
    return createHash(length === 64 ? "sha256" : "sha1")
      .update(`blob ${content.length}\0`)
      .update(content)
      .digest("hex");
  } catch {
    return undefined;
  }
}
