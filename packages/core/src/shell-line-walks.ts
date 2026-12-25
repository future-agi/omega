/**
 * @module shell-line-walks
 *
 * Which folders a command goes through, and whether it opens what a link in one of them leads to: `grep -R`, `cp -rL`, `tar -h`,
 * `find DIR | xargs cat`. No word of such a command names the file behind the link, so the check of its words cannot see it.
 */
import path from "node:path";
import { isSurelyLike, isUncertain, mayBeLike } from "./name-patterns.js";
import { regExpTest } from "./own-fields.js";
import { printsNames, readFind, takesOnlyNames, type WalkPlace } from "./shell-line-find.js";

export interface FolderWalk {
  /**
   * The folders as the command names them, each with the folder it is read from when that is another one (`tar -C DIR`). `isGuess`:
   * another program gives the names, and they lie somewhere in this one.
   */
  readonly folders: readonly {
    readonly name: string;
    readonly from?: string;
    readonly isGuess?: true;
  }[];
  /** Which of the places below them it may open, or go into; without it all. */
  readonly rule?: PlaceRule;
  /** It does not go into a folder behind a link. */
  readonly staysOut?: true;
  /** It passes by files for a reason that is not known here, such as a `.gitignore`: a link may be the only way to one. */
  readonly passesSome?: true;
  /** It is known to open what a link leads to. Otherwise a person is asked. */
  readonly isSure: boolean;
  /** It only prints the names; `xargs` is known to hand them to a program, any other reader may. */
  readonly isHandedOn?: true;
  /** It names more folders than are looked at. */
  readonly isCut?: true;
  /** How to run it without following links. */
  readonly instead: string;
}

export interface PlaceRule {
  readonly opens: (place: WalkPlace) => boolean;
  /** The same text for the same rule. */
  readonly key: string;
  /** It goes by the whole way to a place, and not only by the names in it. */
  readonly dependsOnPath?: true;
}

/** A word with a pattern of file names: the shell, or the program itself, puts the names in its place. */
export interface PatternFolder {
  /** The part before the first name with a sign of a pattern. */
  readonly folder: string;
  /** That name and the ones behind it. */
  readonly parts: readonly string[];
}
const HAS_PATTERN = /[*?[]/;
export function patternFolder(name: string): PatternFolder | undefined {
  const parts = /\s/.test(name) ? [] : name.split("/");
  const first = parts.findIndex((part) => HAS_PATTERN.test(part));
  if (first < 0) return undefined;
  const folder = parts.slice(0, first).join("/");
  return {
    folder: folder === "" ? (first > 0 ? "/" : ".") : folder,
    parts: parts
      .slice(first)
      .filter((part, index) => part !== "" || index === 0)
      .slice(0, 64),
  };
}

/** Whether the parts of a pattern may stand for a place, for a folder on the way to it or for one around it. `**` stands for any number of names. */
export function isInPattern(
  parts: readonly string[],
  { below, isFolder, isLink }: WalkPlace,
): boolean {
  const withMany = (states: ReadonlySet<number>): Set<number> => {
    const all = new Set(states);
    for (const at of all) if (parts[at] === "**") all.add(at + 1);
    return all;
  };
  let states = withMany(new Set([0]));
  for (const name of namesIn(below)) {
    if (states.has(parts.length)) return true;
    const next = new Set<number>();
    for (const at of states)
      if (parts[at] === "**") next.add(at);
      else if (mayBeLike(parts[at]!, name)) next.add(at + 1);
    states = withMany(next);
  }
  return states.has(parts.length) || (isFolder && !isLink && states.size > 0);
}

/** The options of a program as far as they matter here. A letter or a long name that is not listed takes no value. */
interface OptionValues {
  readonly letters: string;
  readonly long: RegExp;
}

interface ReadWords {
  readonly letters: string;
  readonly long: ReadonlyMap<string, readonly string[]>;
  /** The long ones that have a value, as they stand. */
  readonly inOrder: readonly { readonly name: string; readonly value: string }[];
  readonly given: ReadonlyMap<string, readonly string[]>;
  readonly operands: readonly string[];
  /** Letters and long names as they stand, a letter with its `-`. */
  readonly steps: readonly string[];
}

/** The words of a command apart: letters, long options, the values of both, and what is left. A `--` ends the options. */
function readWords(words: readonly string[], values: OptionValues): ReadWords {
  const long = new Map<string, string[]>();
  const inOrder: { name: string; value: string }[] = [];
  const given = new Map<string, string[]>();
  const operands: string[] = [];
  const steps: string[] = [];
  let letters = "";
  const note = (map: Map<string, string[]>, name: string, value?: string): void => {
    const known = map.get(name) ?? [];
    map.set(name, value === undefined ? known : [...known, value]);
    if (map === long && value !== undefined) inOrder.push({ name, value });
  };
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "--") {
      operands.push(...words.slice(index + 1));
      break;
    }
    if (word.startsWith("--")) {
      const equals = word.indexOf("=");
      const name = word.slice(2, equals < 0 ? undefined : equals);
      steps.push(name);
      if (equals >= 0) note(long, name, word.slice(equals + 1));
      else if (regExpTest(values.long, name)) note(long, name, words[(index += 1)] ?? "");
      else note(long, name);
    } else if (word.startsWith("-") && word !== "-") {
      for (let at = 1; at < word.length; at += 1) {
        const letter = word[at]!;
        letters += letter;
        steps.push(`-${letter}`);
        if (!values.letters.includes(letter)) continue;
        note(
          given,
          letter,
          at + 1 < word.length ? word.slice(at + 1) : (words[(index += 1)] ?? ""),
        );
        break;
      }
    } else operands.push(word);
  }
  return { letters, long, inOrder, given, operands, steps };
}

const valuesOf = (read: ReadWords, letter: string, ...names: readonly string[]): string[] => [
  ...(read.given.get(letter) ?? []),
  ...names.flatMap((name) => read.long.get(name) ?? []),
];
/** The names come from a file or another program, and lie somewhere in the folder that the command runs in. */
const SOMEWHERE_HERE = { name: ".", isGuess: true } as const;
const plainFolders = (names: readonly string[]) => names.map((name) => ({ name }));
/** So many patterns of a command are looked at. The names that a later one leaves out count as opened. */
const MAX_PATTERNS = 256;
const ruleOf = (
  patterns: readonly string[],
  opens: PlaceRule["opens"],
): Pick<FolderWalk, "passesSome" | "rule"> =>
  patterns.length === 0
    ? {}
    : {
        rule: { opens, key: JSON.stringify(patterns) },
        ...(patterns.some(isUncertain) ? PASSES_SOME : {}),
      };
const PASSES_SOME = { passesSome: true } as const;
const BY_PATH = { dependsOnPath: true } as const;
/** The same rule, for a program that goes by the whole way to a place. */
const byPath = (walk: ReturnType<typeof ruleOf>): ReturnType<typeof ruleOf> =>
  walk.rule === undefined ? walk : { ...walk, rule: { ...walk.rule, ...BY_PATH } };
const namesIn = (below: string): string[] => below.split(/[\\/]/).filter(Boolean);
/** Whether one of `patterns` is a name on the way to a place. `onlyFolders`: only where it is the name of a folder. */
const isOnTheWay = (
  patterns: readonly string[],
  { below, isFolder }: WalkPlace,
  onlyFolders = false,
): boolean => {
  const names = namesIn(below);
  if (onlyFolders && !isFolder) names.pop();
  return names.some((name) => patterns.some((pattern) => isSurelyLike(pattern, name)));
};
const isHidden = ({ below }: WalkPlace): boolean =>
  namesIn(below).some((name) => name.startsWith("."));
/** A long option, also cut short, as many programs allow it. */
const hasLong = (read: ReadWords, name: string): boolean =>
  [...read.long.keys()].some((given) => given.length > 1 && name.startsWith(given));

/** `handsOn`: what the program prints goes to another one that may open the names. */
type Reader = (words: readonly string[], handsOn: boolean) => FolderWalk | undefined;

const GREP_VALUES: OptionValues = {
  letters: "ABCDdefm",
  long: /^(?:after-context|before-context|binary-files|context|devices|directories|exclude|exclude-dir|exclude-from|file|include|label|max-count|regexp)$/,
};
const RIPGREP_VALUES: OptionValues = {
  letters: "ABCEMTdefgjmrt",
  long: /^(?:after-context|before-context|color|colors|context|encoding|engine|file|glob|iglob|ignore-file|max-columns|max-count|max-depth|max-filesize|pre|pre-glob|regexp|replace|sort|sortr|threads|type|type-add|type-clear|type-not)$/,
};
const RSYNC_VALUES: OptionValues = {
  letters: "BMTef",
  long: /^(?:backup-dir|block-size|bwlimit|chmod|compare-dest|copy-dest|exclude|exclude-from|files-from|filter|include|include-from|link-dest|log-file|max-delete|max-size|min-size|out-format|partial-dir|password-file|port|rsh|rsync-path|suffix|temp-dir|timeout)$/,
};
const TAR_VALUES: OptionValues = {
  letters: "CFHIKNTVXbfg",
  long: /^(?:directory|exclude|exclude-from|file|files-from|format|group|mode|mtime|owner|transform|use-compress-program)$/,
};

/**
 * Whether a search program takes a file by its name. The last option that fits says so; where none does, every file is searched,
 * unless the first option is an `--include`.
 */
function searchesFile(read: ReadWords, name: string): boolean {
  const options = read.inOrder.filter((option) => /^(?:ex|in)clude$/.test(option.name));
  if (options.length > MAX_PATTERNS) return true;
  for (const { name: kind, value } of [...options].reverse()) {
    if (kind === "include" && mayBeLike(value, name)) return true;
    if (kind === "exclude" && isSurelyLike(value, name)) return false;
  }
  return options[0]?.name !== "include";
}

// A name alone, with a `/` behind it or with `**` before it stands at any depth. `NAME/*` stands for what is in the folder NAME where the
// command runs, and nowhere else.
const GLOB = /^(\*\*\/)?([^/]+)(\/(?:\*\*?)?)?$/;

/** The files that `rg -g` takes: the last pattern that fits says so. One with more names in it is not looked at. */
function takesGlob(globs: readonly string[], place: WalkPlace): boolean {
  if (globs.length > MAX_PATTERNS) return true;
  const last = globs.map((glob) => glob.startsWith("!")).lastIndexOf(false);
  const isLeftOut = globs.slice(last + 1).some((glob) => {
    const [, anywhere, name, tail = ""] = GLOB.exec(glob.slice(1)) ?? [];
    if (name === undefined) return false;
    if (anywhere !== undefined || tail.length < 2) return isOnTheWay([name], place, tail !== "");
    const way = [...namesIn(place.folder), ...namesIn(place.below)].filter((step) => step !== ".");
    const isHere = !/^[/\\~]|^$|\.\.|:/.test(place.folder);
    return isHere && (way.length > 1 || place.isFolder) && isSurelyLike(name, way[0] ?? "");
  });
  if (isLeftOut) return false;
  const taken = globs.filter((glob) => !glob.startsWith("!"));
  return (
    taken.length === 0 ||
    place.isFolder ||
    taken.some((glob) => glob.includes("/") || mayBeLike(glob, namesIn(place.below).at(-1) ?? ""))
  );
}

/** A search program: its first operand is the text to look for, unless an option gives one, and it searches here when it is given nothing. */
const search =
  (
    values: OptionValues,
    follows: (read: ReadWords) => boolean,
    instead: string,
    /** For a program that passes by hidden files and those of a `.gitignore`: the options that show hidden ones. */
    showsHidden?: (read: ReadWords) => boolean,
  ): Reader =>
  (words, handsOn) => {
    const read = readWords(words, values);
    if (!follows(read)) return undefined;
    const onlyLists = values === RIPGREP_VALUES && read.long.has("files");
    if (onlyLists && !handsOn) return undefined;
    const hasText =
      onlyLists || valuesOf(read, "e", "regexp").length + valuesOf(read, "f", "file").length > 0;
    const folders = hasText ? read.operands : read.operands.slice(1);
    const leftOutFolders = read.long.has("include-dir")
      ? []
      : valuesOf(read, "", "exclude-dir", "ignore-dir").map((name) =>
          process.platform === "darwin" ? name : name.replace(/\/+$/, ""),
        );
    const leftOut = valuesOf(read, "", "ignore");
    const globs = values === RIPGREP_VALUES ? valuesOf(read, "g", "glob") : [];
    const files = read.inOrder.filter(({ name }) => /^(?:ex|in)clude$/.test(name));
    const skipsHidden = showsHidden?.(read) === false;
    const isFromFile = [...read.long.keys()].some((name) =>
      /^(?:exclude-from|ignore-file|path-to-ignore)/.test(name),
    );
    return {
      folders: plainFolders(folders.length > 0 ? folders : ["."]),
      ...ruleOf(
        [
          ...leftOutFolders,
          ...leftOut,
          ...globs,
          ...files.map(({ value }) => value),
          ...(files[0] === undefined ? [] : [files[0].name]),
          ...(skipsHidden ? ["."] : []),
        ],
        (place) =>
          !(skipsHidden && isHidden(place)) &&
          !isOnTheWay(leftOutFolders.slice(0, MAX_PATTERNS), place, true) &&
          !isOnTheWay(leftOut.slice(0, MAX_PATTERNS), place) &&
          takesGlob(globs, place) &&
          (place.isFolder ||
            files.length === 0 ||
            searchesFile(read, namesIn(place.below).at(-1) ?? "")),
      ),
      ...(showsHidden !== undefined || isFromFile ? PASSES_SOME : {}),
      isSure: !onlyLists,
      ...(onlyLists ? { isHandedOn: true as const } : {}),
      instead,
    };
  };

const copy: Reader = (words) => {
  const read = readWords(words, { letters: "St", long: /^(?:backup|suffix|target-directory)$/ });
  if (!/[Rra]/.test(read.letters) && !hasLong(read, "recursive") && !hasLong(read, "archive"))
    return undefined;
  // Git's `cp` makes no links on Windows: it copies what they lead to, whatever its options say.
  const onWindows = process.platform === "win32";
  // On macOS and BSD a small `-r` alone means `-RL`.
  const onMac = process.platform === "darwin" && !/[Ra]/.test(read.letters);
  // The last of these counts: `-a` keeps links as they are. A long name may be cut short.
  const links = read.steps.filter((step) => /^(?:-[HLPad]|ar.*|de.*|no-d.*)$/.test(step)).at(-1);
  const follows =
    links === "-L" || links?.startsWith("de") === true || (onMac && links === undefined);
  if (!follows && !onWindows) return undefined;
  const target = valuesOf(read, "t", "target-directory").length > 0;
  return {
    folders: plainFolders(target ? read.operands : read.operands.slice(0, -1)),
    isSure: true,
    instead: onWindows
      ? "use `robocopy SOURCE TARGET /e /xj`, which leaves links out"
      : "use `cp -R` without `-L`, which copies a link as a link",
  };
};

const rsync: Reader = (words) => {
  const read = readWords(words, RSYNC_VALUES);
  const follows =
    /[Lk]/.test(read.letters) ||
    ["copy-links", "copy-unsafe-links", "copy-dirlinks"].some((name) => read.long.has(name));
  if (!follows) return undefined;
  // The first pattern that fits counts, so an `--include` may take back what is excluded behind it.
  const isPlain =
    ![...read.long.keys()].some((name) =>
      /^(?:cvs-exclude|exclude-from|filter|include)/.test(name),
    ) &&
    !/[CFf]/.test(read.letters) &&
    // `+ NAME` in it takes a name in again, `!` takes back what stood before.
    !valuesOf(read, "", "exclude").some((name) => /^(?:!|[-+][^ ]* )/.test(name));
  const leftOut = isPlain ? valuesOf(read, "", "exclude").slice(0, MAX_PATTERNS) : [];
  const folders = leftOut.filter((name) => name.endsWith("/")).map((name) => name.slice(0, -1));
  return {
    folders: [
      ...plainFolders(read.operands.slice(0, -1).filter((name) => !isElsewhere(name))),
      ...(read.long.has("files-from") ? [SOMEWHERE_HERE] : []),
    ],
    ...ruleOf(leftOut, (place) => !isOnTheWay(leftOut, place) && !isOnTheWay(folders, place, true)),
    ...(isPlain ? {} : PASSES_SOME),
    isSure: true,
    instead: "use `rsync -a` without `-L`, `-k` and the `--copy-…links` options",
  };
};

/** `host:folder`, and no drive of Windows. */
const isElsewhere = (name: string): boolean => regExpTest(/^[^/\\]{2,}:/, name);

const remoteCopy: Reader = (words) => {
  const read = readWords(words, { letters: "DFJPSXcilo", long: /^(?!)/ });
  // From folder to folder on one computer it is `cp -r`, which keeps links.
  if (!read.letters.includes("r") || !read.operands.some(isElsewhere)) return undefined;
  return {
    folders: plainFolders(read.operands.slice(0, -1).filter((name) => !isElsewhere(name))),
    isSure: true,
    instead: "use `rsync -a`, which copies a link as a link",
  };
};

/** `tar --exclude`: a pattern stands for a name on the way to a place, or for more of them in a row, such as `./dist` and `a/b*`. */
function isPartLike(patterns: readonly string[], { folder, below }: WalkPlace): boolean {
  const names = [...folder.replace(/\\/g, "/").replace(/\/+$/, "").split("/"), ...namesIn(below)];
  return names.some((_, from) =>
    names.some(
      (__, to) =>
        to >= from &&
        patterns.some((pattern) => isSurelyLike(pattern, names.slice(from, to + 1).join("/"))),
    ),
  );
}

const tar: Reader = (given) => {
  // The old way to write the options, `tar chf A DIR`: each letter that takes a value takes one of the next words.
  const old = given[0] !== undefined && /^[A-Za-z]+$/.test(given[0]) ? given[0] : "";
  let rest = old === "" ? given : given.slice(1);
  const taken: string[] = [];
  for (const letter of old)
    if (TAR_VALUES.letters.includes(letter)) {
      taken.push(`-${letter}`, rest[0] ?? "");
      rest = rest.slice(1);
    } else taken.push(`-${letter}`);
  const words = [...taken, ...rest];
  const read = readWords(words, TAR_VALUES);
  const writes =
    /[cru]/.test(read.letters) ||
    ["append", "create", "update"].some((name) => hasLong(read, name));
  // `-L` follows links in the tar of BSD and macOS; in GNU's it is a length.
  const follows = /[hL]/.test(read.letters) || hasLong(read, "dereference");
  if (!writes || !follows) return undefined;
  const folders: { name: string; from?: string; isGuess?: true }[] = [];
  let from: string | undefined;
  let front: readonly string[] | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const directory = /^(?:-[A-Za-z]*C|--directory)$/.test(word)
      ? words[(index += 1)]
      : /^(?:-C|--directory=)(.+)$/s.exec(word)?.[1];
    if (directory !== undefined)
      from =
        from === undefined || path.isAbsolute(directory) || directory.startsWith("~")
          ? directory
          : path.join(from, directory);
    else if (!word.startsWith("-") && read.operands.includes(word)) {
      folders.push({ name: word, ...(from === undefined ? {} : { from }) });
      front ??= words.slice(0, index);
    }
  }
  if (/[TI]/.test(read.letters) || read.long.has("files-from")) folders.push(SOMEWHERE_HERE);
  const isPlain =
    ![...read.long.keys()].some((name) => /^(?:anchored|exclude-|no-)/.test(name)) &&
    !read.letters.includes("X");
  // GNU's tar leaves a pattern out only of the folders that stand behind it.
  const leftOut = isPlain
    ? valuesOf(readWords(front ?? words, TAR_VALUES), "", "exclude").slice(0, MAX_PATTERNS)
    : [];
  return {
    folders,
    ...byPath(ruleOf(leftOut, (place) => !isPartLike(leftOut, place))),
    ...(isPlain ? {} : PASSES_SOME),
    isSure: true,
    instead:
      isPlain && valuesOf(read, "", "exclude").length > leftOut.length
        ? "put `--exclude` in front of the folder, or use `tar -c` without `-h`"
        : "use `tar -c` without `-h`, which keeps a link as a link",
  };
};

const zip: Reader = (given) => {
  // `-x` and `-i` take the words up to the next option or a `@`.
  const words: string[] = [];
  const leftOut: string[] = [];
  let isPlain = true;
  let list: string[] | undefined;
  for (const word of given) {
    if (/^(?:-[ix].*|--(?:ex|in)clude)$/.test(word)) {
      list = word.startsWith("-x") || word === "--exclude" ? leftOut : [];
      if (word !== "-x" && word !== "--exclude") isPlain = false;
    } else if (word === "@") list = undefined;
    else {
      if (word.startsWith("-")) list = undefined;
      (list ?? words).push(word);
    }
  }
  const read = readWords(words, { letters: "bnt", long: /^(?:temp-path)$/ });
  const isDeep = /[Rr]/.test(read.letters) || read.long.has("recurse-paths");
  if (!isDeep || read.letters.includes("y") || read.long.has("symlinks")) return undefined;
  return {
    folders: [
      ...plainFolders(read.operands.slice(1)),
      ...(read.letters.includes("@") ? [SOMEWHERE_HERE] : []),
    ],
    // Its patterns are held against the whole path.
    ...byPath(
      ruleOf(leftOut.slice(0, MAX_PATTERNS), ({ folder, below, isFolder }) => {
        const place = [folder.replace(/^(?:\.\/+)*\.?/, "").replace(/\/+$/, ""), ...namesIn(below)]
          .filter(Boolean)
          .join("/");
        return !leftOut
          .slice(0, MAX_PATTERNS)
          .some((pattern) =>
            isFolder
              ? pattern.endsWith("*") && isSurelyLike(pattern, `${place}/`)
              : isSurelyLike(pattern, place),
          );
      }),
    ),
    ...(isPlain ? {} : PASSES_SOME),
    isSure: true,
    instead: "use `zip -ry`, which keeps a link as a link",
  };
};

const sevenZip: Reader = (words) => {
  if (!/^[au]$/.test(words[0] ?? "") || words.some((word) => /^-snl/.test(word))) return undefined;
  return {
    folders: plainFolders(
      words
        .slice(1)
        .filter((word) => !word.startsWith("-"))
        .slice(1),
    ),
    isSure: true,
    instead: "add `-snl`, which keeps a link as a link",
  };
};

const diff: Reader = (words) => {
  const read = readWords(words, {
    letters: "CDFILSUWXx",
    long: /^(?:exclude|exclude-from|from-file|label|starting-file|to-file)$/,
  });
  const isDeep = read.letters.includes("r") || hasLong(read, "recursive");
  const leftOut = valuesOf(read, "x", "exclude").slice(0, MAX_PATTERNS);
  if (
    !isDeep ||
    read.long.has("no-dereference") ||
    /q/.test(read.letters) ||
    read.long.has("brief")
  )
    return undefined;
  return {
    folders: plainFolders([...read.operands, ...valuesOf(read, "", "from-file", "to-file")]),
    ...ruleOf(leftOut, (place) => !isOnTheWay(leftOut, place)),
    ...(read.letters.includes("X") || read.long.has("exclude-from") ? PASSES_SOME : {}),
    // Without `-N` it opens a file only where the other folder has one of that name.
    isSure:
      /[NP]/.test(read.letters) ||
      hasLong(read, "new-file") ||
      hasLong(read, "unidirectional-new-file"),
    instead: "use `diff -r --no-dereference`, which compares a link as a link",
  };
};

const READERS: ReadonlyMap<string, Reader> = new Map<string, Reader>([
  ...["grep", "egrep", "fgrep", "ggrep"].map(
    (name) =>
      [
        name,
        search(
          GREP_VALUES,
          // With `-S` for the grep of BSD and macOS, whose `-R` alone keeps to the folder.
          ({ letters, long }) =>
            /R/.test(letters) ||
            [...long.keys()].some(
              (name) => name.length > 2 && "dereference-recursive".startsWith(name),
            ) ||
            (/S/.test(letters) && (letters.includes("r") || long.has("recursive"))),
          "use `grep -r`, which does not follow links",
        ),
      ] as const,
  ),
  [
    "rg",
    search(
      RIPGREP_VALUES,
      ({ letters, long }) => letters.includes("L") || long.has("follow"),
      "leave out `-L`",
      ({ letters, long }) => /[.u]/.test(letters) || long.has("hidden") || long.has("unrestricted"),
    ),
  ],
  [
    "ag",
    search(
      { letters: "ABCGgmp", long: /^(?:ignore|ignore-dir)$/ },
      ({ letters, long }) => letters.includes("f") || long.has("follow"),
      "leave out `-f`",
      ({ letters, long }) => /[au]/.test(letters) || long.has("hidden") || long.has("unrestricted"),
    ),
  ],
  [
    "ack",
    search(
      { letters: "ABCgm", long: /^(?:ignore-dir)$/ },
      ({ long }) => long.has("follow"),
      "leave out `--follow`",
      () => true,
    ),
  ],
  ["cp", copy],
  ["gcp", copy],
  ["rsync", rsync],
  ["scp", remoteCopy],
  ...["tar", "gtar", "bsdtar"].map((name) => [name, tar] as const),
  ["zip", zip],
  ...["7z", "7za", "7zz", "7zr"].map((name) => [name, sevenZip] as const),
  ["diff", diff],
]);

/**
 * Programs that open nothing behind a link in a folder they are given, or start another program that is looked at by itself. For any
 * other program a person is asked, when the folder has a link to a protected path.
 */
const FOLLOWS_NO_LINKS = new Set(
  (
    "alias basename bash base64 builtin cat cd chgrp chmod chown cksum cmp code comm command cut dash date dirname doas docker echo env eval exec expand export " +
    "false file fold head hexdump join jq kill ksh less ln md5sum mkdir more mv nice nl nohup od open paste podman popd printf ps " +
    "pushd pwd readlink realpath rev rm rmdir sed set setsid sh sha1sum sha256sum sha512sum shred sleep sort source split stat stdbuf strings sudo " +
    "tac tail tee test time timeout touch tr true truncate type umask uniq unlink unset wait wc which xargs xxd yq zsh . [ :"
  ).split(" "),
);

/** `find`, when it hands names on to a program that may open them. Links are among the names, unless it takes only files. */
function find(words: readonly string[], handsOn: boolean): FolderWalk | undefined {
  const command = readFind(words, handsOn);
  if (command === undefined) return undefined;
  const { follows, startsReader } = command;
  return {
    folders: plainFolders(command.folders),
    rule: {
      opens: command.opens,
      key: JSON.stringify(words),
      ...(words.some((word) => /^-(?:i?path|i?wholename|maxdepth)$/.test(word)) ? BY_PATH : {}),
    },
    ...(follows ? {} : { staysOut: true as const }),
    ...(command.isCertain ? {} : PASSES_SOME),
    isSure: startsReader,
    ...(startsReader ? {} : { isHandedOn: true as const }),
    instead: follows ? "leave out `-L` and add `-type f`" : "add `-type f`, which takes no links",
  };
}

/** A program that prints the names in a folder, links among them. */
const lists =
  (
    values: string,
    isDeep: (read: ReadWords) => boolean | undefined,
    showsHidden: (read: ReadWords) => boolean,
  ): Reader =>
  (words, handsOn) => {
    const read = readWords(words, { letters: values, long: /^(?!)/ });
    const isAsked = handsOn ? isDeep(read) : undefined;
    if (isAsked === undefined) return undefined;
    // A pattern stands for names further below.
    const deep = isAsked || read.operands.some((name) => patternFolder(name) !== undefined);
    const isAll = showsHidden(read);
    return {
      folders: plainFolders(read.operands.length > 0 ? read.operands : ["."]),
      rule: {
        opens: (place) =>
          (isAll || !isHidden(place)) &&
          (deep || (namesIn(place.below).length < 2 && (place.isLink || !place.isFolder))),
        key: `${deep} ${isAll}`,
      },
      staysOut: true,
      ...PASSES_SOME,
      isSure: false,
      isHandedOn: true,
      instead: "use `find DIR -type f`, which takes no links",
    };
  };

/** `git ls-files` prints the links that git knows. */
const gitLists: Reader = (words, handsOn) => {
  const at = words.indexOf("ls-files");
  return at < 0 ||
    !words
      .slice(0, at)
      .every((word, index) => /^-|=/.test(word) || /^-[Cc]$/.test(words[index - 1] ?? ""))
    ? undefined
    : lists(
        "xX",
        () => true,
        () => true,
      )(words.slice(at + 1), handsOn);
};

/** `compgen -G PATTERN` and `compgen -f START` print the names that fit. */
const completions: Reader = (words, handsOn) => {
  const read = readWords(words, { letters: "ACFGPSWXo", long: /^(?!)/ });
  const starts = read.operands.map((name) => name.slice(0, name.lastIndexOf("/") + 1) || ".");
  return lists(
    "",
    () => false,
    () => true,
  )([...valuesOf(read, "G"), ...starts], handsOn);
};

/** `fd` starts a program for what it finds with `-x` and `-X`, or prints the names. Links are among them, unless it takes only files. */
const fd: Reader = (words, handsOn) => {
  const at = words.findIndex((word) => /^(?:-[xX]|--exec(?:-batch)?)$/.test(word));
  const front = at < 0 ? words : words.slice(0, at);
  const read = readWords(front, {
    letters: "EScdejot",
    long: /^(?:base-directory|changed-before|changed-within|color|exact-depth|exclude|extension|max-depth|max-results|min-depth|owner|search-path|size|threads|type)$/,
  });
  const started = words.slice(at + 1);
  const startsReader = at >= 0 && !takesOnlyNames(started);
  if (!startsReader && !(handsOn && (at < 0 || printsNames(started)))) return undefined;
  const follows = read.letters.includes("L") || read.long.has("follow");
  const types = valuesOf(read, "t", "type");
  const takesLinks =
    types.length === 0 ||
    types.some((type) => !/^(?:d|directory|e|empty|f|file|x|executable)$/.test(type));
  if (!follows && !takesLinks) return undefined;
  const folders = [
    ...read.operands.slice(1),
    ...valuesOf(read, "", "base-directory", "search-path"),
  ];
  const skipsHidden =
    !/[Hu]/.test(read.letters) && !read.long.has("hidden") && !read.long.has("unrestricted");
  return {
    folders: plainFolders(folders.length > 0 ? folders : ["."]),
    ...ruleOf(skipsHidden ? ["."] : [], (place) => !isHidden(place)),
    ...PASSES_SOME,
    ...(follows ? {} : { staysOut: true as const }),
    isSure: startsReader,
    ...(startsReader ? {} : { isHandedOn: true as const }),
    instead: follows ? "leave out `-L` and add `-t f`" : "add `-t f`, which takes no links",
  };
};

/** Programs that go through a folder by names; with links in them where another program opens what they print. */
const LISTERS: ReadonlyMap<string, Reader> = new Map<string, Reader>([
  [
    "ls",
    lists(
      "ITw",
      ({ letters, long }) =>
        /d/.test(letters) || long.has("directory")
          ? undefined
          : /R/.test(letters) || long.has("recursive"),
      ({ letters, long }) => /[Aaf]/.test(letters) || long.has("all") || long.has("almost-all"),
    ),
  ],
  [
    "tree",
    lists(
      "HILPTo",
      () => true,
      ({ letters }) => letters.includes("a"),
    ),
  ],
  [
    "du",
    lists(
      "BXdt",
      ({ letters, long }) => /a/.test(letters) || long.has("all") || undefined,
      () => true,
    ),
  ],
  ["git", gitLists],
  ["compgen", completions],
  ["fd", fd],
  ["fdfind", fd],
]);

const INTERPRETER = /^(?:bun|deno|node|perl|php|python[\d.]*|ruby|tsx)$/;
const AWK = /^[gmn]?awk$/;
const CODE_OPTION = /^-(?:[A-Za-z]*[ceEpr]|-eval|-print)$/;
/** Code that goes through a folder and into its links, and code that may. */
const FOLLOWS_LINKS =
  /followlinks\s*=\s*(?:True|1)|\bcopytree\s*\((?![^)]*symlinks\s*=\s*True)|\bdereference\s*:\s*true/;
const ITS_OWN_FOLDER = /\b(?:cwd|getcwd|pwd)\b/;
const LISTS_A_FOLDER =
  /\b(?:children|copytree|cp|cpSync|Dir|each_child|expandGlob|Find|fwalk|glob|globSync|iglob|iterdir|listdir|make_archive|opendir|opendirSync|read[Dd]ir|read[Dd]irSync|rglob|scandir|walk|\w{1,64}DirectoryIterator)\b|<[^<>\s]{0,1024}[*?][^<>\s]{0,1024}>/;
/** Code that may open a file, or start a program that does. Other code only has the names. */
const OPENS_FILES =
  /\b(?:(?!read(?:_?dir|link))read\w*|binread|check_output|copy\w*|cp\w*|createReadStream|eval|exec\w*|file|file_get_contents|fileinput|get(?:status)?output|load\w*|make_archive|open|popen|run|slurp|spawn\w*|system|tar\w*|zip\w*)\b|<\s?\$?\w{0,64}\s?>|`/i;
const MAX_NAMES = 1_024;

/** The commands that stand in the texts of some code, whole (`"grep -R x DIR"`) or word by word (`["grep", "-R", "x", "DIR"]`). */
function startedInCode(texts: readonly string[]): FolderWalk[] {
  const isKnown = (word: string | undefined): boolean =>
    /^(?:\w*\/)*g?find$/.test(word ?? "") || READERS.has(path.basename(word ?? ""));
  return texts.flatMap((text, index) => {
    const inText = text.trim().split(/\s+/);
    const words = inText.length > 1 ? inText : texts.slice(index, index + 64);
    const walk = isKnown(words[0]) ? folderWalk(words, true) : undefined;
    return walk === undefined ? [] : [walk];
  });
}

/** Code in a word that goes through a folder: the folders are the texts in quotes in it. Without code it is a program like any other. */
function inCode(words: readonly string[], handsOn: boolean): FolderWalk | undefined {
  const isAwk = AWK.test(path.basename(words[0] ?? ""));
  const at = words.findIndex((word, index) => index > 0 && CODE_OPTION.test(words[index - 1]!));
  // `python -m MODULE` is a program, whatever its own options are.
  const isModule = words.findIndex((word) => /^-m/.test(word)) === 1 && !isAwk;
  if ((at < 0 && !isAwk) || (isModule && /python/.test(words[0]!)))
    return mayWalk(words.slice(1), handsOn);
  const code = words.slice(1).join("\n");
  const texts = [
    ...code.matchAll(
      /(["'`])((?:(?!\1)[^\\\n]){1,1024})\1|<([^<>\s]{0,1024}[*?][^<>\s]{0,1024})>/g,
    ),
  ].map((found) => found[2] ?? found[3]!);
  const started = startedInCode(texts.slice(0, MAX_NAMES)).flatMap(({ folders }) => folders);
  const opens = regExpTest(OPENS_FILES, code);
  const goesThrough = !isAwk && regExpTest(LISTS_A_FOLDER, code) && (opens || handsOn);
  const given = words.slice(at + 1).filter((word) => !word.startsWith("-"));
  // Code that names no folder goes through the one it runs in.
  const own = regExpTest(ITS_OWN_FOLDER, code) || texts.length + given.length === 0 ? ["."] : [];
  const names = goesThrough ? [...new Set([...texts, ...given, ...own])] : [];
  return {
    folders: [...started, ...plainFolders(names.slice(0, MAX_NAMES))],
    ...(Math.max(texts.length, names.length) > MAX_NAMES ? { isCut: true as const } : {}),
    isSure: goesThrough && regExpTest(FOLLOWS_LINKS, code),
    ...(opens || started.length > 0 ? {} : { isHandedOn: true as const }),
    instead: "leave links out in the code",
  };
}

/** An option of a program of Windows. In a text for bash its `/` stands twice. */
const isSlashOption = (word: string): boolean => regExpTest(/^\/{1,2}[a-z?-]+(?::.*)?$/i, word);
const hasSlashOption = (words: readonly string[], names: RegExp): boolean =>
  words.some((word) => isSlashOption(word) && regExpTest(names, word.replace(/^\/+/, "")));

/** In a folder and not below it: what a program opens that is not told to go on. */
const ONLY_HERE: PlaceRule = {
  opens: ({ below, isFolder }) => !isFolder && namesIn(below).length < 2,
  key: "here",
};

/** `xcopy` and `robocopy` copy what a link leads to. */
const windowsCopy: Reader = (words) => {
  const source = words.find((word) => !isSlashOption(word));
  const isDeep = hasSlashOption(words, /^(?:e|mir|s)$/i);
  if (source === undefined || hasSlashOption(words, /^(?:sl|xj)$/i)) return undefined;
  return {
    folders: plainFolders([withoutPattern(source)]),
    ...(isDeep ? {} : { rule: ONLY_HERE }),
    isSure: true,
    instead: "use `robocopy SOURCE TARGET /e /xj`, which leaves links out",
  };
};

const withoutPattern = (word: string): string =>
  regExpTest(/[*?]/, word) ? path.win32.dirname(word) : word;

/** The programs of Windows that open each file a pattern finds, `findstr /s` in every folder below as well. */
const windowsPatterns =
  (hasText: boolean): Reader =>
  (words) => {
    const isDeep = hasSlashOption(words, /^[a-z]*s[a-z]*$/i);
    const operands = words.filter((word) => !isSlashOption(word));
    const isTextGiven = hasSlashOption(words, /^[cg]:/i);
    const files = (hasText && !isTextGiven ? operands.slice(1) : operands).filter(
      (word) => isDeep || regExpTest(/[*?]/, word),
    );
    if (files.length === 0) return undefined;
    // Windows also holds a pattern against the short name of a file, which has three letters at most behind its dot.
    const patterns = files
      .map((word) => path.win32.basename(word))
      .map((name) => (name.includes("~") ? "" : name.replace(/(\.[^.*?]{3})$/, "$1*")));
    return {
      folders: plainFolders([...new Set(files.map((word) => path.win32.dirname(word)))]),
      rule: {
        opens: (place) =>
          (isDeep || ONLY_HERE.opens(place)) &&
          (place.isFolder ||
            patterns.some((pattern) => mayBeLike(pattern, namesIn(place.below).at(-1) ?? ""))),
        key: JSON.stringify([isDeep, patterns]),
      },
      isSure: true,
      instead: "name the files you want",
    };
  };

/** Programs with another meaning in a text for cmd. */
const CMD_READERS: ReadonlyMap<string, Reader> = new Map<string, Reader>([
  ["xcopy", windowsCopy],
  ["robocopy", windowsCopy],
  ["copy", windowsCopy],
  ["findstr", windowsPatterns(true)],
  ["find", windowsPatterns(true)],
  ...["type", "more", "sort", "print", "fc", "comp"].map(
    (name) => [name, windowsPatterns(false)] as const,
  ),
]);
/** Programs that only Windows has, also when a bash starts them. */
const NATIVE_READERS: ReadonlyMap<string, Reader> = new Map<string, Reader>([
  ["xcopy", windowsCopy],
  ["robocopy", windowsCopy],
  ["findstr", windowsPatterns(true)],
]);
/** Those that only show, change or remove names, or start what is looked at by itself. */
const CMD_FOLLOWS_NO_LINKS = new Set(
  (
    "assoc attrib call cd chdir cls cmd color date del dir echo endlocal erase exit for ftype gc get-childitem get-content get-item get-location gci goto icacls if ls md " +
    "mkdir mklink move path pause popd powershell prompt pushd pwd pwsh rd rem ren rename rmdir set setlocal start takeown time title tree ver verify vol where write-host write-output"
  ).split(" "),
);

/** A program that nobody here knows: each word of it may be a folder that it goes through. */
const mayWalk: Reader = (words) => {
  const names = words
    .map((word) => (word.startsWith("-") ? (/^--?[\w-]+=(.+)$/s.exec(word)?.[1] ?? "") : word))
    .filter((word) => word !== "" && word.length < 4_096);
  return {
    folders: plainFolders(names),
    isSure: false,
    instead: "",
  };
};

/** Tools of a project: in a folder they are given they pass by hidden names such as `.env`, and by the packages installed there. */
const isOfTheProject = (place: WalkPlace): boolean =>
  !isHidden(place) && !namesIn(place.below).includes("node_modules");
const PASSES_BY_HIDDEN = new Set(
  (
    "ava biome black bun cargo cypress esbuild eslint flake8 go golangci-lint gradle isort jest lerna mocha mvn mypy next npm nx phpunit playwright pnpm " +
    "prettier pylint pyright pytest rollup rspec rubocop ruff stylelint terraform ts-node tsc turbo vite vitest vue-tsc webpack yarn"
  ).split(" "),
);
/** `npx PROGRAM`, `pnpm exec PROGRAM`, `python3 -m pytest`: the words from the program on. */
function runBy(words: readonly string[]): readonly string[] {
  const isModule = words[1] === "-m" && /^python[\d.]*$/.test(path.basename(words[0] ?? ""));
  if (isModule && PASSES_BY_HIDDEN.has(words[2] ?? "")) return words.slice(2);
  const isShort = /^(?:bunx|npx|pnpx)$/.test(words[0] ?? "");
  if (!isShort && !/^(?:bun|npm|pnpm|yarn)$/.test(words[0] ?? "")) return words;
  const operands = words.flatMap((word, index) =>
    index > 0 && !word.startsWith("-") ? [index] : [],
  );
  const at = isShort
    ? operands[0]
    : /^(?:dlx|exec|x)$/.test(words[operands[0] ?? 0]!)
      ? operands[1]
      : undefined;
  return at === undefined ? words : words.slice(at);
}

/**
 * The folders a program goes through with its links. `words`: the program and its words. `handsOn`: what it prints goes to a program
 * that may open the names. `inCmd`: it stands in a text for cmd or PowerShell. `isGiven`: `xargs` or `find` gives it more names.
 * Undefined for a program that opens nothing behind a link, or is not known to go through folders.
 */
export function folderWalk(
  given: readonly string[],
  handsOn: boolean,
  inCmd = false,
  isGiven = false,
): FolderWalk | undefined {
  const words = runBy(given);
  const name = path.basename(words[0] ?? "").replace(/\.exe$/i, "");
  // Both systems have a `find`; that of Windows takes no option with a `-`.
  const isUnixFind =
    (name === "find" || name === "gfind") && (!inCmd || words.some((word) => word.startsWith("-")));
  if (isUnixFind) return find(words.slice(1), handsOn);
  if (INTERPRETER.test(name) || AWK.test(name)) {
    const walk = inCode(words, handsOn);
    return walk === undefined || walk.folders.length === 0 ? undefined : walk;
  }
  const read =
    (inCmd ? CMD_READERS.get(name) : undefined) ??
    READERS.get(name) ??
    NATIVE_READERS.get(name) ??
    LISTERS.get(name);
  if (
    read === undefined &&
    (name === "" || FOLLOWS_NO_LINKS.has(name) || (inCmd && CMD_FOLLOWS_NO_LINKS.has(name)))
  )
    return undefined;
  const found = (read ?? mayWalk)(words.slice(1), handsOn);
  if (found === undefined) return undefined;
  const walk =
    read === undefined && PASSES_BY_HIDDEN.has(name)
      ? { ...found, rule: { opens: isOfTheProject, key: "of the project" } }
      : found;
  // The names that it is given lie in the folder of the line, and take the place of the one it goes through when it gets none.
  const folders =
    isGiven && read !== undefined
      ? [
          ...walk.folders.filter(
            ({ name: folder }) => words.includes(folder) && !folder.includes("{}"),
          ),
          { name: ".", isGuess: true as const },
        ]
      : walk.folders;
  return folders.length === 0 ? undefined : { ...walk, folders };
}
