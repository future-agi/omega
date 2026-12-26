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
import { storeOf } from "./git-store.js";
import { regExpTest } from "./own-fields.js";
import { gitCleanDeletes, gitSubcommandWritesRepository } from "./shell-line-git-writes.js";

/** A word as the command gets it, and as it stands in a line for a shell. */
export interface GitWord {
  readonly text: string;
  readonly shown: string;
}

/** One git command of a line. */
export interface GitAct {
  /** It would put another version of files into the folder, which could write over what git ignores there. */
  readonly brings: boolean;
  /** How it does that, where it can be looked at; and the branch, the commit or the stash it names. */
  readonly way?: GitWay;
  readonly from?: string;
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
  /** Why it does not run, whatever a person answers. */
  readonly never?: string;
  /** It changes nothing, and still runs with the words written here. */
  readonly shows?: boolean;
  /** The remote that it makes or changes, and its address from then on. */
  readonly remote?: readonly [name: string, address: string];
}

/** The ways to another version of the files that somebody can look at before a yes. */
export type GitWay =
  /** To another branch: all its files. */
  | "switch"
  /** What a branch, a commit or a stash changed comes here, or the changes of a commit go. */
  | "merge"
  | "pick"
  | "revert"
  | "apply"
  /** The files as a commit has them. `keep` stops at a file that is changed here, `hard` writes over it. */
  | "keep"
  | "hard"
  | "abort"
  | "files"
  /** The changes here go into a stash. */
  | "aside"
  /** Only the branch moves, and no file. */
  | "moves";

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
  "clean -i": "d f|force x X q|quiet n|dry-run e|exclude: i|interactive",
};
/** Asked for its answers it deletes too, so `-i` counts as `-f` does. */
const ALL_OF_CLEAN = "clean -i";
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
    const settings = readFileSync(path.join(storeOf(root)!.common, "config"), "utf8");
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

export const SAVED = "changes in your files that are not in a commit";
export const THERE = "commits that are only on that branch";
export const UNKNOWN = "files that are in no commit";
export const PUT_ASIDE = "what is in that stash";
export const lose = (...what: readonly string[]): string => `this can lose ${what.join(", and ")}`;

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
  readonly way?: GitWay;
  readonly from?: string;
  /** The plain words were taken for files, so git gets them as files: behind `--`. */
  readonly asFiles?: true;
  readonly says: readonly string[];
  readonly reads?: true;
  readonly takesAll?: boolean;
  readonly never?: string;
  readonly shows?: boolean;
  readonly takesKnown?: boolean;
  readonly to?: string | undefined;
  readonly remote?: GitAct["remote"];
  /** The files it names, where they are not all of its plain words. */
  readonly files?: readonly GitWord[];
  /** Words that have to stand right behind the command, and the plain words that are left then. */
  readonly first?: readonly string[];
  readonly plain?: readonly GitWord[];
}
const READS: Done = { says: [], reads: true };
const BRINGS: Done = { says: [], brings: true };
/** One way to another version, when no other option is there than `known`. */
const only = (
  { given }: Read,
  known: readonly string[],
  way: GitWay,
  from = "HEAD",
  more: Partial<Done> = {},
): Done =>
  [...given.keys()].every((one) => known.includes(one))
    ? { says: [], brings: true, way, from, ...more }
    : BRINGS;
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

/** The changes of one branch or commit, or the way back out of a work that is not finished. */
const comes = (found: Read, known: readonly string[], way: GitWay): Done => {
  const { given, plain, hasEnd } = found;
  if (given.has("abort") && plain.length === 0) return only(found, ["abort"], "abort");
  return plain.length === 1 && !hasEnd ? only(found, known, way, plain[0]!.text) : BRINGS;
};

const CLEARS =
  "Sandbox command is refused: git stash clear deletes everything that was put aside at once, and that is not in the chat yet. What works after one yes is `git stash drop`, one at a time. For everything else say so, and that the person can run this command in a terminal of their own.";
const DOES: Readonly<Record<string, Does>> = {
  add: ({ given, plain }) => ({
    says: [],
    takesAll: plain.length > 0 || hasOne(given, "all", "update"),
  }),
  branch: ({ given, plain }) => {
    if (hasOne(given, "force", "D", "M", "C"))
      return { says: [hasOne(given, "D", "delete") ? lose(THERE) : OVER] };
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
  checkout: (found, place) => {
    const { given, plain, hasEnd, before } = found;
    if (given.has("b") && startsHere(given, plain, place)) return { says: [] };
    const isOther = hasOne(given, "b", "B", "orphan", "detach", "track", "merge", "conflict");
    const isFiles =
      plain.length > 0 && before === 0 && (hasEnd || !isCommit(plain[0]!.text, place));
    if (isFiles && !isOther) return { says: [lose(SAVED)], takesAll: true };
    return plain.length > 1 && (before === 1 || !hasEnd)
      ? only(found, [], "files", plain[0]!.text, { files: plain.slice(1) })
      : BRINGS;
  },
  "cherry-pick": (found) => comes(found, ["no-edit", "x"], "pick"),
  clean: ({ given }) => (given.has("dry-run") ? READS : { says: [lose(UNKNOWN)], takesAll: true }),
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
      ...(hasOne(found.given, "prune")
        ? ["this forgets the branches that the other side does not have any more"]
        : []),
    ],
  }),
  init: ({ plain }) => (plain.every(({ text }) => text === ".") ? { says: [] } : undefined),
  "ls-remote": ({ plain }, place) => ({ ...READS, says: goesTo(plain[0]?.text, place) }),
  merge: (found) => comes(found, ["no-edit", "ff", "ff-only", "no-ff", "message"], "merge"),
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
  reset: (found, place) => {
    const { given, plain, hasEnd, before } = found;
    const isFiles = (hasEnd && before === 0) || plain.every(({ text }) => !isCommit(text, place));
    const isHere = isFiles || /^(?:HEAD|@)$/.test(plain[0]!.text);
    if (!isHere || hasOne(given, "hard", "merge", "keep", "soft")) {
      if (plain.length > 1 || (hasEnd && before === 0)) return BRINGS;
      const way = given.has("hard") ? "hard" : given.has("keep") ? "keep" : "moves";
      const known = ["quiet", way === "moves" ? "soft" : way, "mixed"];
      return only(found, known, way, plain[0]?.text);
    }
    return isFiles && plain.length > 0 ? { says: [], asFiles: true } : { says: [] };
  },
  restore: (found) => {
    const { given, plain } = found;
    if (given.has("source") || (given.has("staged") && given.has("worktree"))) {
      const from = given.get("source")?.at(-1);
      return only(found, ["source", "staged", "worktree"], "files", from, { files: plain });
    }
    return given.has("staged") ? { says: [] } : { says: [lose(SAVED)], takesAll: true };
  },
  revert: (found) => comes(found, ["no-edit"], "revert"),
  rm: ({ given }) =>
    given.has("cached") ? { says: [] } : { says: [lose("the files it deletes")], takesAll: true },
  stash: (found) => {
    const [action = "push", which = "0", more] = found.plain.map(({ text }) => text);
    if (action === "list" || action === "show") return READS;
    const order = { first: [action], plain: found.plain.slice(1) };
    if (action === "clear") return { says: [], never: CLEARS, ...order };
    if (action === "push" && order.plain.length === 0)
      return only(found, ["message", "include-untracked", "quiet"], "aside", "HEAD", order);
    const name = /^(?:stash@\{)?(\d{1,4})\}?$/.exec(which)?.[1];
    if (name === undefined || more !== undefined) return BRINGS;
    if (action === "drop") return { says: [lose(PUT_ASIDE)], ...order };
    return action === "apply" || action === "pop"
      ? only(found, ["quiet"], "apply", `stash@{${name}}`, order)
      : BRINGS;
  },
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
    .map(inAnyCase)
    .flatMap((entry) => [entry, `${entry}/*`])
    .map((entry) => ({ text: `:!/:${entry}`, shown: `':!/:${entry}'` }));
const inAnyCase = (entry: string): string =>
  entry.replace(/[a-z]/gi, (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`);
/**
 * The same for `git clean`, as patterns of what git leaves alone. Told a place, also one to leave out, it deletes whole folders
 * without `-d`, and one that git does not know with everything in it. They stand behind those of the line: the last one counts.
 */
const keptByClean = ({ paths, names }: GitPlace): GitWord[] =>
  [...paths.map((entry) => `${FROM_THE_TOP}${entry}`), ...names].flatMap((entry) => [
    gitWord("-e"),
    gitWord(inAnyCase(entry)),
  ]);
/** On Windows a shell makes the way of a file out of a word with `/` in front; there the name counts in every folder. */
const FROM_THE_TOP = process.platform === "win32" ? "" : "/";
/**
 * `git clean -n` shows what the same line without it deletes, so it runs with the same words. `-X` turns the patterns round: it
 * deletes what they name. Nobody can promise there that the protected files stay and that nothing goes which git alone leaves.
 */
function otherClean({ given }: Read, { paths, names }: GitPlace): Done | undefined {
  const isShown = given.has("dry-run");
  const turned = given.has("X")
    ? "with -X"
    : given.get("exclude")?.some((pattern) => pattern.startsWith("!")) === true
      ? "with a pattern that starts with !"
      : undefined;
  if (turned === undefined) return isShown ? { says: [], takesAll: true, shows: true } : undefined;
  if (isShown) return READS;
  const kept = [...new Set([...paths, ...names])].filter((entry) => entry !== ".git").join(", ");
  const never = `Sandbox command is refused: Omega cannot promise that git clean ${turned} leaves the protected files (${kept}) alone. Say so, and that the person can run this command in a terminal of their own.`;
  return { says: [], takesAll: true, never };
}

/** `git clean` in `words`, whatever else they hold and also where a word is not known: whether it deletes, or only shows. */
export function cleanOf(words: readonly (GitWord | undefined)[]): "deletes" | "shows" | undefined {
  const texts = words.map((word) => word?.text);
  let at = 1;
  while (texts[at]?.startsWith("-") === true) at += regExpTest(TAKES_THE_NEXT, texts[at]!) ? 2 : 1;
  const rest = texts.slice(at + 1);
  if (texts[at] !== "clean" || rest.includes("-h") || rest.includes("--help")) return undefined;
  return gitCleanDeletes(rest) ? "deletes" : "shows";
}
export const TAKES_THE_NEXT =
  /^(?:-[cC]|--(?:git-dir|work-tree|namespace|super-prefix|config-env|attr-source))$/;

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
  const found = read(verb === "clean" ? ALL_OF_CLEAN : verb, rest);
  if (found === undefined || found.plain.some(({ text }) => text.includes("::"))) return undefined;
  const other = verb === "clean" ? otherClean(found, place) : undefined;
  const done = other ?? DOES[verb]!(found, { ...place, cwd: target });
  if (done === undefined) return undefined;
  if (done.reads === true) return writes ? undefined : { ...reading, says: done.says };
  const takesAll = done.takesAll === true;
  const files = done.plain ?? found.plain;
  const isFiles = takesAll || done.asFiles === true;
  const isBranch =
    done.way === undefined &&
    done.brings === true &&
    /^(?:checkout|switch)$/.test(verb) &&
    words.length === 3;
  const from = isBranch && /^(?:-$|[^-])/.test(texts[0]!) ? texts[0]! : done.from;
  const before = isFiles ? 0 : Math.max(0, found.before - (found.plain.length - files.length));
  const front = [
    ...words.slice(0, at),
    gitWord(verb),
    ...(done.first ?? []).map(gitWord),
    ...found.options,
  ];
  const back = [
    ...files.slice(0, before),
    ...(found.hasEnd || isFiles ? [gitWord("--")] : []),
    ...files.slice(before),
  ];
  const bare = [...front, ...back];
  const all =
    verb === "clean"
      ? [...front, ...keptByClean(place), ...back]
      : [...bare, ...withoutProtected(place)];
  return {
    ...reading,
    name: `git ${verb}`,
    says: done.says,
    makes: verb === "init",
    brings: done.brings === true,
    ...(from === undefined ? {} : { way: done.way ?? "switch", from }),
    takesAll,
    files: done.files ?? files,
    takesKnown: done.takesKnown === true,
    texts: found.given.get("file") ?? [],
    ...(done.to === undefined ? {} : { to: done.to }),
    ...(done.remote === undefined ? {} : { remote: done.remote }),
    ...(done.never === undefined ? {} : { never: done.never }),
    ...(done.shows === true ? { shows: true } : {}),
    words: takesAll ? all : bare,
    bare,
  };
}

/** Whether `word` is the branch that is checked out. */
function isCheckedOut(word: string, { root }: GitPlace): boolean {
  try {
    const head = readFileSync(path.join(storeOf(root)!.own, "HEAD"), "utf8");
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
  const store = storeOf(root)?.common ?? path.join(root, ".git");
  const refs = path.join(store, "refs");
  let remotes: string[] = [];
  let packed = "";
  try {
    remotes = readdirSync(path.join(refs, "remotes"));
  } catch {
    // There is no remote.
  }
  try {
    packed = readFileSync(path.join(store, "packed-refs"), "utf8");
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
