/**
 * "Never change a file in the folder prod" has to hold also when the model forgets it: a step that would change something in a place that a rule names
 * asks first, at every level, with No marked, and the card says which rule it is.
 *
 * What is seen here: the files that Omega's own tools and the tools of a server name; the files that a command line writes as far as it can be read; a
 * command that names something in the place, by a pattern too, and is not known to only read; and one that changes files and is given a folder with the
 * place in it, or searches below one; and one that is started in the place and may do more than look. What a program does there by itself is not.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { type Dirent, existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  approvalWriteTargets,
  lookupSpelling,
  shellWriteEffectsAreKnown,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolCall,
  type ToolDefinition,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { resolveGitRoot } from "./directory-trust.js";
import { openFolder } from "./looking-commands.js";
import { placeElsewhere } from "./other-computer.js";
import type { ChatConfirmRequest } from "./types.js";
import { kindsOfLine } from "./yes-kinds.js";

export interface PlaceRule {
  readonly words: string;
  /** The folders and files that the rule says not to change, as the person wrote them. */
  readonly places?: readonly string[];
}

/** The rules of this chat with a place, as they were read last. */
let inForce: readonly PlaceRule[] = [];
let folderOfChat: string | undefined;
export function holdPlaces(rules: readonly PlaceRule[], folder: string): void {
  folderOfChat = folder;
  forgetSeen();
  inForce = rules.filter(({ places }) => places !== undefined && places.length > 0);
}

/** How deep a list in a call, or a pattern in a pattern, is read. */
const DEEPEST = 4;
/** On the card for a rule with places, and behind one that was saved. It says no more than is true. */
export const asksBeforeChanges = (places: readonly string[]): string =>
  `Omega asks before a change ${places.length === 1 ? `in ${places[0]}` : "there"} that it can see coming; a script or program that it runs can still change files there.`;

const LONGEST_PLACE = 200;
/** The places out of the model's list that the rule itself names: nothing else is kept. */
export function placesNamed(words: string, given: unknown): readonly string[] {
  if (!Array.isArray(given)) return [];
  const said = words.toLowerCase();
  const names = given
    .filter((one): one is string => typeof one === "string")
    // `prod/**/*.yaml` counts by the folder in front of the pattern.
    .map((one) =>
      one
        .trim()
        .replace(/(?:^|[\\/])[^\\/]*[*?[{].*$/u, "")
        .replace(/[\\/]+$/u, ""),
    )
    .filter(
      (one) =>
        partsOf(one).length > 0 && one.length <= LONGEST_PLACE && said.includes(one.toLowerCase()),
    );
  return [...new Set(names)];
}

const partsOf = (text: string): readonly string[] =>
  text
    .normalize("NFC")
    .toLowerCase()
    .split(/[\\/]+/u)
    .filter((part) => part !== "" && part !== ".");

const atHome = (text: string, env: NodeJS.ProcessEnv = process.env): string => {
  const home = env["HOME"] ?? env["USERPROFILE"];
  return home !== undefined && /^~(?=$|[\\/])/u.test(text) ? path.join(home, text.slice(1)) : text;
};

/** Whether `file`, a whole path, is the place or stands in it. A name such as `prod` or `deploy/prod` means every folder and file of that name. */
function isIn(file: string, place: string): boolean {
  const [target, wanted] = [partsOf(file), partsOf(atHome(place))];
  const from = path.isAbsolute(atHome(place)) ? 0 : target.length - wanted.length;
  for (let at = 0; at <= from; at += 1)
    if (wanted.every((part, nth) => target[at + nth] === part)) return true;
  return false;
}

/**
 * Where a place lies on another computer, by the words of the path and of the links on its way. Windows signs in there as soon as somebody asks about
 * it, and nobody has said yes yet. So such a place counts by its words, as if everything that they name were there.
 */
const elsewhere = (place: string): string | undefined => {
  if (process.platform !== "win32") return undefined; // there every path is on this computer
  if (performance.now() - seenAt > SEEN_MS) forgetSeen();
  if (seen.has(place)) return seen.get(place);
  const folder = path.dirname(place);
  const far = foldersHere.has(folder) && isNoLink(place) ? undefined : lookForPlace(place);
  if (far === undefined) foldersHere.add(folder);
  seen.set(place, far);
  return far;
};
function lookForPlace(place: string): string | undefined {
  const opened = folderOfChat === undefined ? [] : [folderOfChat];
  const isUnasked = lookupSpelling(place, opened) === undefined; // also a computer without a share, as in `\\?\UNC\server`
  return placeElsewhere(place, opened) ?? (isUnasked ? place : undefined);
}
function isNoLink(place: string): boolean {
  try {
    return lstatSync(place, { throwIfNoEntry: false })?.isSymbolicLink() !== true;
  } catch {
    return false;
  }
}
/** So long an answer counts, as in {@link placeElsewhere}: a pattern can stand for thousands of files in a few folders. */
const SEEN_MS = 100;
const seen = new Map<string, string | undefined>();
const foldersHere = new Set<string>();
let seenAt = 0;
function forgetSeen(): void {
  seen.clear();
  foldersHere.clear();
  seenAt = performance.now();
}

const isThere = (place: string): boolean => elsewhere(place) !== undefined || existsSync(place);
/** The same for `name` in a folder of this computer. Most folders have nothing of that name, and then one look is enough. */
const hasInside = (folder: string, name: string): boolean => {
  const [first = ""] = name.split(/[\\/]/u);
  try {
    if (lstatSync(path.join(folder, first), { throwIfNoEntry: false }) === undefined) return false;
  } catch {
    return false;
  }
  return isThere(path.join(folder, name));
};

const isFolder = (file: string): boolean => {
  if (elsewhere(file) !== undefined) return false;
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
};

/** How many folders are looked into below one that goes as a whole. */
const MOST_FOLDERS = 500;
/** Whether the place stands somewhere below `folder`: who deletes or moves that, changes the place too. */
function holds(folder: string, place: string): boolean {
  const wanted = atHome(place);
  const isFar = elsewhere(folder) !== undefined;
  if (!isFar && !isFolder(folder)) return false;
  if (path.isAbsolute(wanted)) return isIn(wanted, folder);
  if (isFar) return false;
  if (isThere(path.join(folder, wanted))) return true;
  const open = [folder];
  for (let looked = 0; looked < MOST_FOLDERS && open.length > 0; looked += 1) {
    const at = open.shift()!;
    // Only folders that are no links come here, so they are on this computer too.
    for (const entry of namesHere(at)) {
      if (!entry.isDirectory() || entry.name === "node_modules" || entry.name === ".git") continue;
      const below = path.join(at, entry.name);
      if (isIn(below, place) || hasInside(below, wanted)) return true;
      open.push(below);
    }
  }
  return false;
}

/** The path as it is written, and where it really is when a link stands in it. */
function spellings(file: string): readonly string[] {
  const far = elsewhere(file);
  if (far !== undefined) return [file, far];
  let there = file;
  const rest: string[] = [];
  while (!existsSync(there) && path.dirname(there) !== there) {
    rest.unshift(path.basename(there));
    there = path.dirname(there);
  }
  try {
    const real = path.join(realpathSync(there), ...rest);
    return real === file ? [file] : [file, real];
  } catch {
    return [file];
  }
}

const FILE_FIELDS = new Set([
  "path",
  "paths",
  "file",
  "files",
  "filePath",
  "file_path",
  "filename",
  "from",
  "to",
  "source",
  "destination",
  "target",
  "targetPath",
  "oldPath",
  "newPath",
]);
const PATCH_FIELDS = new Set(["patch", "diff", "input"]);
/** The files that a patch changes, by its own headings. */
const filesOfPatch = (patch: string): readonly string[] =>
  [
    ...patch.matchAll(
      /^(?:\*\*\* (?:Add File|Update File|Delete File|Move to): |\+\+\+ (?:b\/)?|--- (?:a\/)?)([^\t\r\n]+)/gmu,
    ),
  ].map(([, file]) => file!.trim());
/** The files that the arguments of a tool name, also in a list of changes. */
function filesOf(value: unknown, isFile = false, depth = 0): readonly string[] {
  if (typeof value === "string") return isFile && value.trim() !== "" ? [value] : [];
  if (value === null || typeof value !== "object" || depth > DEEPEST) return [];
  if (Array.isArray(value)) return value.flatMap((one) => filesOf(one, isFile, depth + 1));
  return Object.entries(value).flatMap(([field, one]) =>
    typeof one === "string" && PATCH_FIELDS.has(field)
      ? filesOfPatch(one)
      : filesOf(one, FILE_FIELDS.has(field), depth + 1),
  );
}

/** `{dev,prod}/a.txt` is two files. */
function unfolded(word: string, depth = 0): readonly string[] {
  const [, before, inside, behind] = /^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/su.exec(word) ?? [];
  return inside === undefined || depth > DEEPEST
    ? [word]
    : inside.split(",").flatMap((one) => unfolded(`${before}${one}${behind}`, depth + 1));
}
/** Each word of a command line that can be a path; what an option is given with `=` counts as well. */
const wordsOf = (line: string): readonly string[] =>
  line
    .split(/[\s'"`;|&()<>=]+/u)
    .flatMap((word) => (/\{[^{}]*,/u.test(word) ? unfolded(word) : word.split(",")))
    // `-v ./prod:/data`
    .flatMap((word) => (/[\\/].*:|:.*[\\/]/u.test(word) ? [word, ...word.split(":")] : [word]))
    .filter((word) => word !== "" && !word.startsWith("-"));

const IS_PATTERN = /[*?[]/u;
/** One part of a path with signs of a pattern in it. */
function partPattern(part: string): RegExp {
  const source = part.replace(/\[(!?)([^\]]+)\]|[\s\S]/gu, (sign, not?: string, set?: string) =>
    set !== undefined
      ? `[${not === "!" ? "^" : ""}${set.replace(/[\\[\]]/gu, "\\$&")}]`
      : sign === "*"
        ? ".*"
        : sign === "?"
          ? "."
          : sign.replace(/[\\^$.*+?()[\]{}|/]/u, "\\$&"),
  );
  try {
    return new RegExp(`^${source}$`, "iu");
  } catch {
    return /^/u; // not readable: every name counts
  }
}
const namesIn = (folder: string): readonly Dirent[] =>
  elsewhere(folder) === undefined ? namesHere(folder) : [];
const namesHere = (folder: string): readonly Dirent[] => {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return []; // no folder, or not readable: nothing can be said about it
  }
};

interface ReadOut {
  readonly files: readonly string[];
  /** There is too much to look at all of it: the folders that are left. */
  readonly left: readonly string[];
}
/** What a pattern of the shell stands for in the folders as they are now. */
function readOut(pattern: string): ReadOut {
  const { root } = path.parse(pattern);
  let found: readonly string[] = [root];
  let looked = 0;
  for (const part of pattern.slice(root.length).split(/[\\/]+/u)) {
    if (part === "") continue;
    if (!IS_PATTERN.test(part)) {
      found = found.map((one) => path.join(one, part)).filter(isThere);
      continue;
    }
    const isDeep = part === "**";
    const wanted = isDeep ? /^[^.]/u : partPattern(part);
    const next: string[] = isDeep ? [...found] : [];
    const open = [...found];
    while (open.length > 0) {
      if ((looked += 1) > MOST_FOLDERS) return { files: next, left: [...found] };
      const folder = open.shift()!;
      for (const entry of namesIn(folder)) {
        if (!wanted.test(entry.name) || (entry.name.startsWith(".") && !part.startsWith(".")))
          continue;
        const one = path.join(folder, entry.name);
        next.push(one);
        if (isDeep && entry.isDirectory()) open.push(one);
      }
    }
    found = next;
  }
  return { files: found, left: [] };
}

interface Changed {
  readonly files: readonly string[];
  /** Only named by the line: nobody can say whether they are changed. */
  readonly named: readonly string[];
  /** Where the line goes with `cd`. */
  readonly folders: readonly string[];
  /** Where it starts something that may do more than look. */
  readonly works?: readonly string[];
  /** The line changes files, so a folder that it names changes as a whole. */
  readonly changes?: boolean;
  /** Which files it changes is found by the line itself, below the folders that it names or below its own. */
  readonly searches?: boolean;
  readonly repository?: boolean;
}

/** Commands of Windows that only show; a line with more in it than one of them is not read there. */
const SHOWS_ON_WINDOWS =
  /^(?:type|dir|more|findstr|where|tree|get-content|gc|get-childitem|gci|select-string|sls|test-path|resolve-path)\s[^;&|<>`$(){}]*$/iu;

/** What is written to a link later changes the file in the place. */
const MAKES_LINKS =
  /(?:^|[\s;&|(])(?:ln\s|cp\s[^;&|]*?\s?-(?:-link|-symbolic-link|[a-zA-Z]*[ls]))/u;

/** Git's own list of what goes into the next commit, and what it shows: the files stay as they are. */
const LEAVES_FILES =
  /^\s*git\s+(?:-C\s+[^\s$`]+\s+)?(?:add|commit|diff|log|show|status|blame)(?=\s|$)(?!.*\s--output)/u;

/** Whether a line only looks, but for a file that its output goes into: then nothing happens to what it names. */
function isRead(line: string, root: string, cwd: string): boolean {
  if (MAKES_LINKS.test(line)) return false;
  if (shellWriteEffectsAreKnown(line) || SHOWS_ON_WINDOWS.test(line.trim())) return true;
  if (LEAVES_FILES.test(line) && !/[;&|<>`$\n]/u.test(line)) return true;
  const folder = openFolder(root);
  const steps = folder && kindsOfLine(folder, line, cwd)?.steps;
  return (
    steps !== undefined &&
    steps.every((step) => step.kind === "looks" || (step.kind === "makes" && step.output === true))
  );
}

/** A search by name; a pattern in it says how the files are called, not where they are. */
const FINDS = /(?:^|[\s;&|(`"'])(?:find|fd|fdfind)\s/u;
/** A copy changes only where it goes to: its last word, which core reads, unless `-t` names it. */
const COPIES = /^\s*cp\s(?!(?:.*\s)?-(?:-target-directory|[a-zA-Z]*t))/u;
/** A new folder in the place is a change there. */
const MAKES_FOLDERS = /^\s*mkdir\s/u;
const segmentsOf = (line: string): readonly string[] =>
  line
    .replace(/\d*[<>]&\d+/gu, " ")
    .replace(/&(?=>)/gu, " ")
    .split(/&&|\|\||[;|&\n]/u);
const foldersMade = (line: string): readonly string[] =>
  segmentsOf(line)
    .filter((part) => MAKES_FOLDERS.test(part))
    .flatMap((part) => wordsOf(part).slice(1));

const ONE_WORD = "(?:\"[^\"$`]*\"|'[^']*'|[^\\s\"'`;|&()<>]+)";
const BY_NAME = `-i?(?:path|wholename|name)\\s+${ONE_WORD}`;
/** `find . ! -path './prod/*'`, read only where nothing else of the search turns it round: no other branch and no group. */
const NOT_THERE = new RegExp(`(?:^|\\s)(?:\\\\?!|-not)\\s+${BY_NAME}`, "gu");
const HAS_BRANCHES = /\s-(?:o|or)\s|[()]/u;
/** `find . -path ./prod -prune -o …`: what comes behind the `-o` never sees it. */
const PRUNED = new RegExp(
  `(?:\\\\\\(\\s*)?${BY_NAME}(?:\\s+-o\\s+${BY_NAME})*(?:\\s*\\\\\\))?(?:\\s+-type\\s+d)?\\s+-prune\\s+-(?:o|or)(?=\\s)`,
  "gu",
);
const EXCLUDED = new RegExp(`(^|\\s)--exclude(?:-dir)?(?:=|\\s+)${ONE_WORD}`, "gu");
/**
 * The line without the places that it leaves out itself: it names them in order not to touch them. Only for what the line names. One that changes
 * files and searches below a folder with the place in it asks all the same.
 */
function withoutLeftOut(part: string): string {
  const rest = part.replace(EXCLUDED, "$1");
  if (!FINDS.test(rest)) return rest;
  const pruned = rest.replace(PRUNED, " ");
  return HAS_BRANCHES.test(pruned) ? pruned : pruned.replace(NOT_THERE, " ");
}
const namedIn = (line: string, isLook: (part: string) => boolean): readonly string[] =>
  segmentsOf(line)
    // Where it goes is followed by itself (foldersOfWork).
    .filter((part) => !GOES_TO.test(part.replace(/^[\s(]+|[\s)]+$/gu, "")))
    .filter((part) => (!COPIES.test(part) || MAKES_LINKS.test(part)) && !isLook(part))
    .map(withoutLeftOut)
    .flatMap(wordsOf);
/** Works on the folder that it runs in when it is told no other. */
const WHOLE_TREE =
  /(?:^|[\s;&|(])(?:git\s+(?:-C\s+\S+\s+)?(?:clean|reset\s[^;&|]*--hard|stash(?!\s+(?:list|show)))|(?:cargo|deno|go|terraform)\s+fmt|(?:ruff|dart|dotnet)\s+format)(?=\s|$)/u;
/** Of git these work on the whole repository, also from a folder below; `:/` is its top. */
const WHOLE_REPOSITORY =
  /(?:^|[\s;&|(])git\s(?:[^;&|]*?\s)?(?:reset\s[^;&|]*--hard|stash(?!\s+(?:list|show))|(?:checkout|restore|clean|rm)\s[^;&|]*?:\/)(?=\s|$)/u;
/** Programs and options that change the files they are given, and all below a folder. */
const CHANGES = new RegExp(
  [
    "(?:^|[\\s;&|('\"/])(?:rm|mv|rmdir|unlink|shred|trash|rsync|cp|tee|touch|truncate|patch|chmod|chown|chgrp|sd|black|isort|autopep8|yapf|rustfmt|jscodeshift|git\\s+(?:mv|rm|checkout|restore|apply))(?=\\s|$)",
    "(?:^|[\\s;&|('\"/])(?:g?sed|perl|ruby|yq)\\s(?:[^;&|]*?\\s)?-(?:[a-zA-Z]*i|-in-?place)",
    "(?:^|[\\s;&|(/])(?:gofmt|goimports|shfmt)\\s(?:[^;&|]*?\\s)?-w",
    "\\s(?:--write|--fix|--in-place|-delete)(?=[\\s=]|$)",
    // `> "$f"` in a loop.
    ">\\s*[\"']?\\$",
    WHOLE_TREE.source,
  ].join("|"),
  "u",
);
/** The line finds the files itself and hands them on: `find … -exec`, `… | xargs`, a loop, `$(…)`. */
const SEARCHES = /(?:^|[\s;&|(`])(?:find|fd|fdfind|xargs|parallel|for|while)\s|\$\(|`/u;
/** `cd dev && …`: the rest runs there or not at all. */
const GOES_FIRST = /^\s*cd\s+(?:--\s+)?("[^"$`*?]*"|'[^']*'|[^\s;&|()$`*?"']+)\s*&&\s*/u;

/** Words of the shell that start nothing. */
const STARTS_NOTHING =
  /^(?:(?:exit|return|set|unset|export|local|true|false|wait|fi|done|esac)\b[^$`]*|:|\}|[a-zA-Z_]\w*=[^\s$`]*)?$/u;
const GOES_TO =
  /^(?:(?:do|then|else|\{)\s+)?(cd|pushd)(?:\s+--)?(?:\s+("[^"]*"|'[^']*'|[^\s"']+))?$/u;

/** The folders in which a part of the line starts something that may do more than look: `cd prod && npm install`. */
function foldersOfWork(line: string, root: string, cwd: string): readonly string[] {
  if (isRead(line, root, cwd)) return [];
  const found: string[] = [];
  const groups: string[] = [];
  const pushed: string[] = [];
  let at = cwd;
  for (const segment of segmentsOf(line)) {
    let part = segment.trim();
    for (; part.startsWith("("); part = part.slice(1).trimStart()) groups.push(at);
    let ended = 0;
    for (; ended < groups.length && part.endsWith(")"); part = part.slice(0, -1).trimEnd())
      ended += 1;
    const [, how, to] = GOES_TO.exec(part) ?? [];
    if (how !== undefined) {
      if (how === "pushd") pushed.push(at);
      at = path.resolve(at, atHome(to?.replace(/^["']|["']$/gu, "") ?? "~"));
    } else if (part === "popd") at = pushed.pop() ?? at;
    else if (!STARTS_NOTHING.test(part) && !isRead(part, root, at)) found.push(at);
    for (; ended > 0; ended -= 1) at = groups.pop()!;
  }
  return found;
}

const COMMANDS = new Set(["shell", "bash", "exec", "run_command", "terminal_exec"]);

const lineOf = (args: Readonly<Record<string, unknown>>): string => {
  const more = ownField(args, "args");
  return [ownField(args, "command"), ...(Array.isArray(more) ? more : [])]
    .filter((one) => typeof one === "string")
    .join(" ")
    .replace(/\$(?:PWD\b|\{PWD\}|\(pwd\))/gu, ".")
    .replace(/\$(?:HOME\b|\{HOME\})/gu, "~");
};

function changedBy(request: Call, root: string, cwd: string): Changed {
  const args = (request.arguments ?? {}) as Readonly<Record<string, unknown>>;
  if (!COMMANDS.has(String(request.toolName))) {
    const onlyReads = ownField(ownField(request, "annotations") ?? {}, "readOnly") === true;
    return {
      files: onlyReads
        ? []
        : [...approvalWriteTargets(request as ToolApprovalRequest), ...filesOf(args)],
      named: [],
      folders: [],
    };
  }
  const line = lineOf(args);
  let rest = line;
  while (GOES_FIRST.test(rest)) rest = rest.replace(GOES_FIRST, "");
  const folders = [
    ...rest.matchAll(/(?:^|[\s;&|(])(?:cd|pushd)\s+(?:--\s+)?("[^"]*"|'[^']*'|[^\s;&|)]+)/gu),
  ].map(([, folder]) => folder!.replace(/^["']|["']$/gu, ""));
  const handsOn = SEARCHES.test(rest);
  return {
    files: [...approvalWriteTargets(request as ToolApprovalRequest), ...foldersMade(rest)],
    // What a part of the line only shows goes nowhere, unless the line hands it on.
    named: isRead(line, root, cwd)
      ? []
      : namedIn(rest, (part) => !handsOn && isRead(part, root, cwd)),
    folders,
    works: foldersOfWork(line, root, cwd),
    changes: CHANGES.test(rest),
    repository: WHOLE_REPOSITORY.test(rest),
    searches: CHANGES.test(rest) && (handsOn || WHOLE_TREE.test(rest)),
  };
}

type Call = Pick<ToolApprovalRequest, "toolName" | "arguments" | "annotations">;

/** The rule in whose place this call would change something, as far as that can be seen. */
export function ruleOver(request: Call, root = folderOfChat): PlaceRule | undefined {
  if (inForce.length === 0 || root === undefined) return undefined;
  const given: unknown = ownField(request.arguments as Readonly<Record<string, unknown>>, "cwd");
  const cwd = path.resolve(root, typeof given === "string" ? atHome(given) : ".");
  const {
    files,
    named,
    folders,
    works = [],
    changes,
    searches,
    repository,
  } = changedBy(request, root, cwd);
  if (files.length + named.length + works.length === 0 && searches !== true) return undefined;
  const started = works.flatMap(spellings);
  const finds =
    COMMANDS.has(String(request.toolName)) &&
    FINDS.test(lineOf(request.arguments as Readonly<Record<string, unknown>>));
  let start = cwd;
  if (COMMANDS.has(String(request.toolName))) {
    let rest = lineOf(request.arguments as Readonly<Record<string, unknown>>);
    for (let to = GOES_FIRST.exec(rest); to !== null; to = GOES_FIRST.exec(rest)) {
      start = path.resolve(start, atHome(to[1]!.replace(/^["']|["']$/gu, "")));
      rest = rest.slice(to[0].length);
    }
  }
  const starts = [start];
  for (const folder of folders) starts.push(path.resolve(starts.at(-1)!, atHome(folder)));
  /** Folders that change as a whole. */
  const whole: string[] = [];
  /** The line says itself where it searches: a folder, or a pattern that fits something. */
  let isTold = false;
  const at = (names: readonly string[]): readonly string[] =>
    names
      .flatMap((name) => starts.map((from) => path.resolve(from, atHome(name))))
      .flatMap((file) => {
        if (!IS_PATTERN.test(file)) return [file];
        const { files: read, left } = readOut(file);
        whole.push(...left);
        isTold ||= read.length > 0;
        return [file, ...read];
      })
      .flatMap(spellings);
  const written = at(files);
  // A word that only looks like the place, as the `prod` of `--stage prod`, counts when there is such a file or folder. A path can be new.
  const touched = [
    ...at(named).filter(isThere),
    ...at(named.filter((one) => /[\\/]/u.test(one))).filter((one) => isFolder(path.dirname(one))),
  ];
  if (changes === true) whole.push(...touched);
  if (searches === true && !(isTold && !finds) && !touched.some(isFolder)) whole.push(...starts);
  if (repository === true)
    whole.push(
      ...starts.map((from) =>
        elsewhere(from) === undefined ? (resolveGitRoot(from) ?? from) : from,
      ),
    );
  return inForce.find(({ places = [] }) =>
    places.some(
      (place) =>
        written.some((file) => isIn(file, place) || holds(file, place)) ||
        [...touched, ...started].some((file) => isIn(file, place)) ||
        whole.some((folder) => isIn(folder, place) || holds(folder, place)),
    ),
  );
}

interface Held {
  readonly rule: PlaceRule;
  /** The person has seen a card for it. */
  wasShown: boolean;
}
const asked = new AsyncLocalStorage<Held>();
/** Runs the gate for a call that a rule holds: no earlier answer counts for it, and its card names the rule. */
export const underRule = <T>(rule: PlaceRule | undefined, gate: () => T): T =>
  rule === undefined ? gate() : asked.run({ rule, wasShown: false }, gate);
/** The same for the decision itself. A way through the gate that says yes without a card does not count here: `ask` brings one. */
export async function decidedUnderRule(
  rule: PlaceRule | undefined,
  gate: () => Promise<ToolApprovalDecision>,
  ask: () => Promise<boolean>,
): Promise<ToolApprovalDecision> {
  return underRule(rule, async () => {
    const decision = await gate();
    if (rule === undefined || !decision.approved || asked.getStore()?.wasShown === true)
      return decision;
    return (await ask())
      ? decision
      : { approved: false, reason: "Not done: nobody said yes to it." };
  });
}
export const isUnderRule = (): boolean => asked.getStore() !== undefined;

export function withRuleOnCard(request: ChatConfirmRequest): ChatConfirmRequest {
  const held = asked.getStore();
  if (held === undefined) return request;
  held.wasShown = true;
  const { rule } = held;
  const mine = `your rule: “${rule.words}”`;
  const {
    again: _again,
    brief: _brief,
    chatFirst: _chatFirst,
    note: _note,
    onlyReads: _onlyReads,
    ...yes
  } = request.yes ?? {};
  const isDelete = (yes.title ?? "").startsWith("delete");
  // What the step does stays on the card: who asks for more care is not told less.
  const warns = yes.always === mine ? undefined : isDelete ? yes.because : yes.always;
  return {
    ...request,
    grants: [],
    yes: {
      ...yes,
      always: mine,
      ...(warns === undefined ? {} : { warns }),
      // The card for a delete says only this one.
      ...(isDelete ? { because: `of your rule “${rule.words}”` } : {}),
    },
  };
}

/** The gate has to see such a call also when its tool has no question of its own. */
export const inPlaceOfRule = (
  tool: ToolDefinition | undefined,
  call: ToolCall,
): string | undefined => {
  const annotations = tool === undefined ? undefined : ownField(tool, "annotations");
  const rule = ruleOver({
    toolName: call.name,
    arguments: call.arguments,
    ...(annotations === undefined ? {} : { annotations }),
  });
  return rule === undefined ? undefined : `A rule of the user names this place: ${rule.words}`;
};

/** What the model hears of a step in such a place that did not run. */
export function withRuleNamed(
  decision: ToolApprovalDecision,
  { words }: PlaceRule,
): ToolApprovalDecision {
  if (decision.approved || ownField(decision.metadata ?? {}, "posture") !== undefined)
    return decision;
  return {
    ...decision,
    reason: `${decision.reason} The user has a rule for this place: ${JSON.stringify(words)}. Leave the place as it is, and do not try it another way.`,
  };
}
