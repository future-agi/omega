/**
 * @module git-commands
 *
 * What one git command does, for {@link gitWorkOf}. The lists are closed: a command, an option or an address that is not named
 * here makes the command unknown, and an unknown one stays refused where `.git` is protected. No option on the lists starts a
 * program, and none is taken in a shortened form, as git would take it.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isOnThisComputer } from "./disk-paths.js";
import { regExpTest } from "./own-fields.js";
import { gitSubcommandWritesRepository } from "./shell-line-git-writes.js";

/** A word as the command gets it, and as it stands in a line for a shell. */
export interface GitWord {
  readonly text: string;
  readonly shown: string;
}

/** One git command of a line. */
export interface GitAct {
  /** It would put another version of files into the folder, which could write over what git ignores there. */
  readonly brings: boolean;
  /** The one word behind `git switch` or `git checkout`, where nothing else stands there: a branch, or `-`. */
  readonly branch?: string;
  /** `git commit`; undefined for one that only reads. */
  readonly name?: string;
  /** What a person should know before a yes: what can be lost, and where it goes. Sentences without a full stop. */
  readonly says: readonly string[];
  /** The folder it looks for its repository from. */
  readonly target: string;
  /** It makes a repository where there is none. */
  readonly makes: boolean;
  /** The command written anew, each value apart from its option, and without the protected files. */
  readonly words: readonly GitWord[];
  /** The same with nothing said about the protected files. */
  readonly bare: readonly GitWord[];
  /** It takes, writes over or deletes every file it finds, but for the protected ones. */
  readonly takesAll: boolean;
  /** The files and folders it names. */
  readonly files: readonly GitWord[];
  /** It takes the changes of every file that git knows, protected ones too. */
  readonly takesKnown: boolean;
  /** The files its message is read from. */
  readonly texts: readonly string[];
  /** The remote or the address that a push names. */
  readonly to?: string;
  /** The remote that it makes or changes, and its address from then on. */
  readonly remote?: readonly [name: string, address: string];
}

export interface GitPlace {
  /** The top of the repository, a real path. */
  readonly root: string;
  /** The folder the command starts in. */
  readonly cwd: string;
  /** What is protected in the repository: from its top, and by name in every folder. */
  readonly paths: readonly string[];
  readonly names: readonly string[];
}

/** How a word is written for a shell so that it stays as it is. A `=` in front would be the way to a program in zsh. */
export const gitWord = (text: string): GitWord => ({
  text,
  shown: /^[\w@%+:,./-][\w@%+=:,./-]*$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`,
});

// Options -----------------------------------------------------------------------------------------------------------

/**
 * The options of each command: `a|all` is a flag, `m|message:` takes a text, `F|file@` a file, `s|strategy!` one of git's own
 * ways to merge, `S|gpg-sign?` a value only when it hangs on it.
 */
const QUIET = "q|quiet v|verbose";
const MERGES = "s|strategy! X|strategy-option:";
const FETCHES =
  "all append atomic f|force p|prune prune-tags t|tags no-tags unshallow progress no-progress 4|ipv4 6|ipv6 no-recurse-submodules " +
  "set-upstream depth: deepen: shallow-since: shallow-exclude: j|jobs: server-option: filter:";
const COMMITS = "signoff no-signoff no-verify verify edit no-edit S|gpg-sign? no-gpg-sign cleanup:";
const OPTIONS: Readonly<Record<string, string>> = {
  add: "A|all no-all u|update n|dry-run v|verbose f|force N|intent-to-add refresh ignore-errors ignore-missing renormalize sparse chmod:",
  branch: `${QUIET} d|delete D m|move M c|copy C f|force l|list a|all r|remotes t|track? no-track show-current unset-upstream i|ignore-case u|set-upstream-to: contains: no-contains: merged? no-merged? points-at: sort: format: color? no-color column? no-column`,
  checkout:
    "q|quiet f|force b: B: t|track? no-track d|detach orphan: m|merge ours theirs 2 3 conflict: progress no-progress guess no-guess overlay no-overlay",
  "cherry-pick": `${MERGES} ${COMMITS} n|no-commit x s e ff allow-empty allow-empty-message keep-redundant-commits abort continue skip quit m|mainline:`,
  clean: "d f|force x X q|quiet n|dry-run e|exclude:",
  commit: `${QUIET} ${COMMITS} a|all s n e o|only i|include amend allow-empty allow-empty-message dry-run short long porcelain status no-status reset-author no-post-rewrite m|message: F|file@ C|reuse-message: c|reedit-message: author: date: trailer: fixup: squash:`,
  config: "local unset get get-all get-regexp l|list",
  fetch: `${QUIET} ${FETCHES} a o: k|keep n multiple dry-run`,
  init: "q|quiet b|initial-branch:",
  "ls-remote": "h|heads t|tags refs q|quiet exit-code symref o|server-option: sort:",
  merge: `${QUIET} ${MERGES} ${COMMITS} n e ff no-ff ff-only squash no-squash commit no-commit stat no-stat log? no-log allow-unrelated-histories abort continue quit autostash no-autostash progress no-progress m|message: F|file@ into-name:`,
  mv: "f|force k n|dry-run v|verbose",
  pull: `${QUIET} ${FETCHES} ${MERGES} ${COMMITS} a o: k|keep n r|rebase? no-rebase ff no-ff ff-only squash no-squash commit no-commit stat no-stat allow-unrelated-histories autostash no-autostash dry-run`,
  push: `${QUIET} f|force force-with-lease? force-if-includes u|set-upstream n|dry-run d|delete all branches mirror tags follow-tags no-follow-tags atomic no-atomic porcelain prune progress no-progress thin no-thin no-verify verify no-signed 4|ipv4 6|ipv6 no-recurse-submodules o|push-option: repo:`,
  rebase: `${QUIET} ${MERGES} f|force-rebase n k|keep-empty no-keep-empty r|rebase-merges? no-rebase-merges abort continue skip quit autostash no-autostash autosquash no-autosquash fork-point no-fork-point no-ff root stat no-stat no-verify verify signoff update-refs no-update-refs committer-date-is-author-date reset-author-date ignore-date apply m|merge onto: empty: S|gpg-sign? no-gpg-sign`,
  remote: "v|verbose f",
  reset: "q|quiet soft mixed hard merge keep N|intent-to-add refresh no-refresh",
  restore:
    "q|quiet S|staged W|worktree m|merge ours theirs 2 3 ignore-unmerged overlay no-overlay progress no-progress s|source: conflict:",
  revert: `${MERGES} ${COMMITS} n|no-commit s e abort continue skip quit reference m|mainline:`,
  rm: "f|force r q|quiet n|dry-run cached ignore-unmatch sparse",
  stash:
    "u|include-untracked a|all q|quiet k|keep-index no-keep-index S|staged index only-untracked p|patch stat name-only name-status oneline m|message:",
  switch:
    "q|quiet f|force discard-changes c|create: C|force-create: d|detach t|track? no-track orphan: m|merge conflict: progress no-progress guess no-guess ignore-other-worktrees",
  tag: "a|annotate s|sign no-sign d|delete f|force l|list n? i|ignore-case create-reflog m|message: F|file@ u|local-user: sort: format: contains: no-contains: merged? no-merged? points-at: cleanup: color? column? no-column",
};
type Kind = "" | ":" | "@" | "!" | "?";
interface Spec {
  /** The name it is known by here: the long one where it has one. */
  readonly name: string;
  readonly kind: Kind;
}
const specs = new Map<string, ReadonlyMap<string, Spec>>();
function specsOf(verb: string): ReadonlyMap<string, Spec> | undefined {
  const known = specs.get(verb);
  if (known !== undefined || !Object.hasOwn(OPTIONS, verb)) return known;
  const made = new Map<string, Spec>();
  for (const one of OPTIONS[verb]!.split(" ")) {
    const kind = /[:@!?]$/.exec(one)?.[0] ?? "";
    const names = one.slice(0, one.length - kind.length).split("|");
    for (const name of names) made.set(name, { name: names.at(-1)!, kind: kind as Kind });
  }
  specs.set(verb, made);
  return made;
}

const STRATEGY = /^(?:octopus|ort|ours|recursive|resolve|subtree)$/;

interface Read {
  /** Each option that is there, with its values. */
  readonly given: ReadonlyMap<string, readonly string[]>;
  /** The words that are neither an option nor its value. */
  readonly plain: readonly GitWord[];
  /** Whether a `--` stands before some of them. */
  readonly hasEnd: boolean;
  /** How many of them stand before it: `git checkout other -- file`. */
  readonly before: number;
  /** The options written anew, each value a word of its own. */
  readonly options: readonly GitWord[];
}

/** The words behind the command, taken apart as git does it. Undefined when one of the options is not on its list. */
function read(verb: string, rest: readonly GitWord[]): Read | undefined {
  const known = specsOf(verb);
  if (known === undefined) return undefined;
  const given = new Map<string, string[]>();
  const plain: GitWord[] = [];
  const options: GitWord[] = [];
  let hasEnd = false;
  let before = 0;
  const note = (name: string, value?: string): void => {
    given.set(name, [...(given.get(name) ?? []), ...(value === undefined ? [] : [value])]);
  };
  for (let at = 0; at < rest.length; at += 1) {
    const { text } = rest[at]!;
    if (hasEnd || !text.startsWith("-") || text === "-") {
      plain.push(rest[at]!);
      continue;
    }
    if (text === "--") {
      hasEnd = true;
      before = plain.length;
      continue;
    }
    // `--name`, `--name=value`, or letters of which the last one may take a value: `-am TEXT`, `-qF FILE`, `-qFFILE`.
    const long = /^--([^=]*)(?:=(.*))?$/s.exec(text);
    for (let letter = 1; letter < text.length; letter += 1) {
      const name = long === null ? text[letter]! : long[1]!;
      const spec = long === null || name.length > 1 ? known.get(name) : undefined;
      if (spec === undefined) return undefined;
      const sign = long === null ? `-${name}` : `--${name}`;
      const hung = long === null ? text.slice(letter + 1) || undefined : long[2];
      if (spec.kind === "") {
        if (long !== null && hung !== undefined) return undefined;
        note(spec.name);
        options.push(gitWord(sign));
        if (long === null) continue;
        break;
      }
      if (spec.kind === "?") {
        note(spec.name, hung);
        const join = long === null || hung === undefined ? "" : "=";
        options.push(gitWord(`${sign}${join}${hung ?? ""}`));
        break;
      }
      const value = hung ?? rest[(at += 1)]?.text;
      if (value === undefined || (spec.kind === "!" && !STRATEGY.test(value))) return undefined;
      note(spec.name, value);
      options.push(gitWord(sign), gitWord(value));
      break;
    }
  }
  return { given, plain, hasEnd, before, options };
}

// Settings and addresses --------------------------------------------------------------------------------------------

/** Settings that hold a name, a number or a yes, and start nothing. */
export const PLAIN_SETTING =
  /^(?:user\.(?:name|email)|(?:advice|color)\.[\w.-]+|commit\.gpgsign|core\.(?:autocrlf|eol|filemode|ignorecase|quotepath|safecrlf)|fetch\.prune|init\.defaultbranch|merge\.(?:conflictstyle|ff)|pull\.(?:ff|rebase)|push\.(?:autosetupremote|default|followtags)|rebase\.autostash|tag\.gpgsign)$/i;
export const PLAIN_ADDRESS =
  /^(?:(?:https?|ssh|git):\/\/[^\s'"\\]+|[\w.-]+@[\w.-]+:[^\s'"\\:][^\s'"\\]*)$/;
const REMOTE_NAME = /^\w[\w.-]*$/;

/** Whether `name` is a remote in the settings of the repository. Any other word is an address or a folder to git. */
function isRemote(root: string, name: string): boolean {
  if (!regExpTest(REMOTE_NAME, name)) return false;
  try {
    const settings = readFileSync(path.join(root, ".git", "config"), "utf8");
    return settings.split("\n").some((line) => line.trim() === `[remote "${name}"]`);
  } catch {
    return false;
  }
}
const goesTo = (to: string | undefined, { root }: GitPlace): readonly string[] =>
  to === undefined || isRemote(root, to)
    ? []
    : [`this goes to ${to}, which is no remote of this project`];

// What each command does --------------------------------------------------------------------------------------------

/** Commands that only read. Their many options are judged as in every other line. */
const ONLY_READS =
  /^(?:blame|cat-file|check-ignore|describe|diff|for-each-ref|log|ls-files|ls-tree|merge-base|name-rev|reflog|rev-list|rev-parse|shortlog|show|show-ref|status)$/;
/** Of those options, the ones that start a program or write a file. git takes the first letters of one for all of it. */
const NOT_ONLY_READS = ["exec", "ext-diff", "textconv", "output", "filters"];

const SAVED = "changes in your files that are not in a commit";
const THERE = "commits that are only on that branch";
const lose = (...what: readonly string[]): string => `this can lose ${what.join(", and ")}`;

export const REPLACES = lose("commits on the other side that this push replaces or deletes");
export const OVER = lose("commits that are only on the branch it writes over");
export const LEFT = lose("commits that no branch holds");

export const TAGS = lose("the place that a tag stood for");
/** Whether tags of this repository are moved or deleted. */
const movesTags = ({ given, plain }: Read): readonly string[] =>
  hasOne(given, "force", "prune-tags") ||
  plain.some(({ text }) => /^\+(?:refs\/)?tags\//.test(text))
    ? [TAGS]
    : [];

interface Done {
  readonly brings?: boolean;
  /** The plain words were taken for files, so git gets them as files: behind `--`. */
  readonly asFiles?: true;
  readonly says: readonly string[];
  readonly reads?: true;
  readonly takesAll?: boolean;
  readonly takesKnown?: boolean;
  readonly to?: string | undefined;
  readonly remote?: GitAct["remote"];
  /** Words that have to stand right behind the command, and the plain words that are left then. */
  readonly first?: readonly string[];
  readonly plain?: readonly GitWord[];
}
const READS: Done = { says: [], reads: true };
const BRINGS: Done = { says: [], brings: true };
type Does = (found: Read, place: GitPlace) => Done | undefined;

const hasOne = (given: Read["given"], ...names: readonly string[]): boolean =>
  names.some((name) => given.has(name));
/** Whether a branch here is written over or removed: `+main:other`, or `main:other` with `--force` or `--prune`. */
const overwrites = ({ given, plain }: Read): readonly string[] => {
  const always = hasOne(given, "force", "prune", "prune-tags");
  return plain.slice(1).some(({ text }) => /^\+?[^:]*:./.test(text) && (always || text[0] === "+"))
    ? [OVER]
    : [];
};

/** Whether a new branch starts where one stands, so that no file changes. */
const startsHere = (given: Read["given"], plain: Read["plain"], place: GitPlace): boolean =>
  plain.every(({ text }) => /^(?:HEAD|@)$/.test(text) || isCheckedOut(text, place)) &&
  [...given.keys()].every((one) => /^(?:b|create|quiet)$/.test(one));

const DOES: Readonly<Record<string, Does>> = {
  add: ({ given, plain }) => ({
    says: [],
    takesAll: plain.length > 0 || hasOne(given, "all", "update"),
  }),
  branch: ({ given, plain }) => {
    if (hasOne(given, "force", "D", "M", "C")) return { says: [lose(THERE)] };
    const changes = hasOne(given, "delete", "move", "copy", "set-upstream-to", "unset-upstream");
    const lists = hasOne(given, "list", "contains", "no-contains", "merged", "no-merged");
    if (!changes) return plain.length === 0 || lists ? READS : { says: [] };
    const what = given.has("delete")
      ? "deletes a branch whose commits another one has too"
      : given.has("move")
        ? "gives a branch another name"
        : given.has("copy")
          ? "copies a branch"
          : "changes which branch of the other side a branch follows";
    return { says: [`this ${what}`] };
  },
  // A new branch from here, or files as the index has them.
  checkout: ({ given, plain, hasEnd, before }, place) => {
    if (given.has("b") && startsHere(given, plain, place)) return { says: [] };
    const isOther = hasOne(given, "b", "B", "orphan", "detach", "track", "merge", "conflict");
    const isFiles =
      plain.length > 0 && before === 0 && (hasEnd || !isCommit(plain[0]!.text, place));
    return isFiles && !isOther ? { says: [lose(SAVED)], takesAll: true } : BRINGS;
  },
  "cherry-pick": () => BRINGS,
  clean: ({ given }) =>
    given.has("dry-run") ? READS : { says: [lose("files that are in no commit")], takesAll: true },
  commit: ({ given, plain }) => ({
    says: [
      ...(given.has("amend") ? ["this writes your last commit anew"] : []),
      ...(given.has("dry-run") && given.has("verbose")
        ? ["this shows what stands in the files it would take"]
        : []),
    ],
    takesKnown: given.has("all") || plain.length > 0,
  }),
  config: ({ given, plain }) => {
    if (hasOne(given, "get", "get-all", "get-regexp", "list")) return READS;
    const [action, ...others] = plain.map(({ text }) => text);
    if (action === "get" || action === "list") return READS;
    const isWord = action === "set" || action === "unset";
    const [key, value, more] = isWord ? others : [action, ...others];
    if (value === undefined && !given.has("unset") && action !== "unset") return READS;
    return more === undefined && regExpTest(PLAIN_SETTING, key ?? "") ? { says: [] } : undefined;
  },
  fetch: (found, place) => ({
    says: [
      ...(found.given.has("multiple") ? found.plain : found.plain.slice(0, 1)).flatMap(({ text }) =>
        goesTo(text, place),
      ),
      ...overwrites(found),
      ...movesTags(found),
      ...(hasOne(found.given, "depth", "shallow-since", "shallow-exclude")
        ? ["this can cut off the older history that is known here"]
        : []),
    ],
  }),
  init: ({ plain }) => (plain.every(({ text }) => text === ".") ? { says: [] } : undefined),
  "ls-remote": ({ plain }, place) => ({ ...READS, says: goesTo(plain[0]?.text, place) }),
  merge: () => BRINGS,
  mv: ({ given }) => ({ says: given.has("force") ? [lose("the file it writes over")] : [] }),
  pull: () => BRINGS,
  push: ({ given, plain }) => {
    const replaces =
      hasOne(
        given,
        "force",
        "force-with-lease",
        "force-if-includes",
        "mirror",
        "prune",
        "delete",
      ) || plain.slice(1).some(({ text }) => /^[+:]/.test(text));
    return {
      says: replaces ? [REPLACES] : [],
      to: plain[0]?.text ?? given.get("repo")?.at(-1),
    };
  },
  rebase: () => BRINGS,
  remote: ({ given, plain }) => {
    const [action, name = "", address = "", more] = plain.map(({ text }) => text);
    if (action === undefined) return READS;
    const order = { first: [action], plain: plain.slice(1) };
    if (!regExpTest(REMOTE_NAME, name) || more !== undefined || given.has("verbose"))
      return undefined;
    if (action === "get-url" && address === "") return READS;
    if (action === "add" || action === "set-url")
      return regExpTest(PLAIN_ADDRESS, address)
        ? {
            says: [`"${name}" stands for ${address} in this project from now on`],
            remote: [name, address],
            ...order,
          }
        : undefined;
    if (action === "rename")
      return regExpTest(REMOTE_NAME, address)
        ? { says: [`"${name}" is called "${address}" in this project from now on`], ...order }
        : undefined;
    return (action === "remove" || action === "rm") && address === ""
      ? { says: [lose("what is known here of the branches of that remote")], ...order }
      : undefined;
  },
  // It takes an `add` back. A commit to go to, or `--hard`, is another matter.
  reset: ({ given, plain, hasEnd, before }, place) => {
    const isFiles = (hasEnd && before === 0) || plain.every(({ text }) => !isCommit(text, place));
    const isHere = isFiles || /^(?:HEAD|@)$/.test(plain[0]!.text);
    if (!isHere || hasOne(given, "hard", "merge", "keep", "soft")) return BRINGS;
    return isFiles && plain.length > 0 ? { says: [], asFiles: true } : { says: [] };
  },
  restore: ({ given }) => {
    if (given.has("source") || (given.has("staged") && given.has("worktree"))) return BRINGS;
    return given.has("staged") ? { says: [] } : { says: [lose(SAVED)], takesAll: true };
  },
  revert: () => BRINGS,
  rm: ({ given }) =>
    given.has("cached") ? { says: [] } : { says: [lose("the files it deletes")], takesAll: true },
  stash: ({ plain }) => (/^(?:list|show)$/.test(plain[0]?.text ?? "") ? READS : BRINGS),
  switch: ({ given, plain }, place) =>
    given.has("create") && startsHere(given, plain, place) ? { says: [] } : BRINGS,
  tag: ({ given, plain }) => {
    if (plain.length === 0 || given.has("list")) return READS;
    return {
      says: hasOne(given, "delete", "force") ? [lose("the place that tag stood for")] : [],
    };
  },
};

/**
 * What takes every file it finds leaves the protected ones where they are, from the top of the repository, wherever it starts. As
 * patterns (`.[eE][nN][vV]`), because git calls a plain name that `.gitignore` has as well a mistake, and then says it failed.
 */
const withoutProtected = ({ paths, names }: GitPlace): GitWord[] =>
  [...paths, ...names, ...names.map((name) => `*/${name}`)]
    .map((entry) =>
      entry.replace(/[a-z]/gi, (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`),
    )
    .flatMap((entry) => [entry, `${entry}/*`])
    .map((entry) => ({ text: `:!/:${entry}`, shown: `':!/:${entry}'` }));

/** What `words` do, `git` first. Undefined for a command that is not known here to be harmless for what starts programs. */
export function gitActOf(words: readonly GitWord[], place: GitPlace): GitAct | undefined {
  let at = 1;
  let target = place.cwd;
  for (; words[at]?.text.startsWith("-") === true; at += 1) {
    const option = words[at]!.text;
    if (option === "--no-pager") continue;
    const value = words[(at += 1)]?.text;
    if (value === undefined) return undefined;
    if (option === "-C") target = path.resolve(target, value);
    else if (option !== "-c" || !regExpTest(PLAIN_SETTING, value.split("=")[0]!)) return undefined;
  }
  const word = words[at]?.text;
  if (word === undefined) return undefined;
  // `git stage` is another name for it.
  const verb = word === "stage" ? "add" : word;
  const rest = words.slice(at + 1);
  const texts = rest.map(({ text }) => text);
  const reading = {
    says: [],
    target,
    makes: false,
    brings: false,
    words,
    bare: words,
    takesAll: false,
    files: [],
    takesKnown: false,
    texts: [],
  };
  const writes = gitSubcommandWritesRepository(verb, texts);
  if (regExpTest(ONLY_READS, verb)) {
    const starts = texts.some((text) => {
      const name = /^--([\w-]+)/.exec(text)?.[1];
      return name !== undefined && NOT_ONLY_READS.some((one) => one.startsWith(name));
    });
    return starts || writes ? undefined : reading;
  }
  const found = read(verb, rest);
  if (found === undefined || found.plain.some(({ text }) => text.includes("::"))) return undefined;
  const done = DOES[verb]!(found, { ...place, cwd: target });
  if (done === undefined) return undefined;
  if (done.reads === true) return writes ? undefined : { ...reading, says: done.says };
  const takesAll = done.takesAll === true;
  const files = done.plain ?? found.plain;
  const isFiles = takesAll || done.asFiles === true;
  const isBranch = done.brings === true && /^(?:checkout|switch)$/.test(verb) && words.length === 3;
  const before = isFiles ? 0 : Math.max(0, found.before - (found.plain.length - files.length));
  const bare = [
    ...words.slice(0, at),
    gitWord(verb),
    ...(done.first ?? []).map(gitWord),
    ...found.options,
    ...files.slice(0, before),
    ...(found.hasEnd || isFiles ? [gitWord("--")] : []),
    ...files.slice(before),
  ];
  return {
    ...reading,
    name: `git ${verb}`,
    says: done.says,
    makes: verb === "init",
    brings: done.brings === true,
    ...(isBranch && /^(?:-$|[^-])/.test(texts[0]!) ? { branch: texts[0]! } : {}),
    takesAll,
    files,
    takesKnown: done.takesKnown === true,
    texts: found.given.get("file") ?? [],
    ...(done.to === undefined ? {} : { to: done.to }),
    ...(done.remote === undefined ? {} : { remote: done.remote }),
    words: takesAll ? [...bare, ...withoutProtected(place)] : bare,
    bare,
  };
}

/** Whether `word` is the branch that is checked out. */
function isCheckedOut(word: string, { root }: GitPlace): boolean {
  try {
    const head = readFileSync(path.join(root, ".git", "HEAD"), "utf8");
    return head.trim() === `ref: refs/heads/${word}`;
  } catch {
    return false;
  }
}

/** Whether git knows `word` as a commit and no file has that name: then `git checkout WORD` goes there and leaves your files alone. */
function isCommit(word: string, { root, cwd }: GitPlace): boolean {
  if (word === "-") return true;
  const place = path.resolve(cwd, word);
  if (!isOnThisComputer(place) || existsSync(place)) return false;
  const name = word.replace(/(?:[~^]\d*|@\{[^{}]*\})+$/, "");
  if (name === "" || /^(?:HEAD|@|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD)$/.test(name)) return true;
  if (/^[0-9a-f]{7,64}$/.test(name)) return true;
  if (!/^\w[\w./@+#-]*$/.test(name) || name.split("/").includes("..")) return false;
  const refs = path.join(root, ".git", "refs");
  let remotes: string[] = [];
  let packed = "";
  try {
    remotes = readdirSync(path.join(refs, "remotes"));
  } catch {
    // There is no remote.
  }
  try {
    packed = readFileSync(path.join(root, ".git", "packed-refs"), "utf8");
  } catch {
    // Every branch stands in a file of its own.
  }
  const places = ["heads", "tags", "remotes", ...remotes.map((remote) => `remotes/${remote}`)];
  return places.some((one) => {
    if (packed.includes(` refs/${one}/${name}\n`)) return true;
    try {
      const file = path.join(refs, one, name);
      return !isOnThisComputer(file) || statSync(file).isFile();
    } catch {
      return false;
    }
  });
}
