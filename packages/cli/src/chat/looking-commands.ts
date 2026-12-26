/**
 * Which commands only look: they print something and change, start and send nothing. Every list here is closed, so an
 * option or a program that is not named is not one of them. This file reads names in the folder and starts nothing but git,
 * to ask whether a name is a commit.
 */
import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { lookupSpelling } from "@omega/core";
import { regExpExec, regExpReplace, regExpTest } from "../own-fields.js";
import { NO_GIT_PROGRAMS } from "./git-programs.js";
import { isCommit } from "./git-reads.js";
import { placeElsewhere } from "./other-computer.js";
import type { PlainCommand, PlainWord } from "./plain-command-line.js";

/** The folder that is open, with links followed. */
export interface OpenFolder {
  readonly root: string;
  /** It is the person's home folder. */
  readonly home: boolean;
  /** Where the shell looks for programs. */
  readonly searchPath: string;
  /** `cd name` can lead to a folder of that name somewhere else (CDPATH), so Omega cannot follow it. */
  readonly looksForFolders: boolean;
}

/** The open folder as the shell of this process sees it; undefined where command lines are not read (Windows) or it cannot be found. */
export function openFolder(
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): OpenFolder | undefined {
  return process.platform === "win32" ? undefined : folderForEdits(root, env);
}

/** The same for what needs no command line to be read, so on Windows too: the answer to edits. */
export function folderForEdits(
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): OpenFolder | undefined {
  const real = placeOnDisk(path.resolve(root));
  if (real === undefined || !isFolder(real)) return undefined;
  const home = placeOnDisk(homedir());
  return {
    root: real,
    home: home !== undefined && placeIn(real, home) !== undefined,
    searchPath: env.PATH ?? "",
    looksForFolders: (env.CDPATH ?? "") !== "",
  };
}

/** The two objections the card has a sentence for. */
export const NAMES_SECRETS = "it names a file that holds secrets";
export const LEADS_OUTSIDE = "it leads outside this folder";

/** Names that hold secrets or decide what git and Omega do. Templates such as `.env.example` are not among them. */
export const HOLDS_SECRETS = new RegExp(
  `(?:^|/)(?:${[
    "\\.git|\\.omega",
    "\\.env(?!\\.(?:example|sample|template|dist)$)[^/]*|(?!(?:example|sample|template)\\.)[^/]*\\.env",
    "\\.(?:ssh|aws|azure|kube|gnupg|docker|dockercfg|npmrc|pypirc|git-credentials|pgpass|my\\.cnf|vault-token|htpasswd|s3cfg|boto|terraformrc|terraform\\.d)",
    "[._]netrc|\\.config/(?:gh|gcloud|hub|doctl|op)",
    "id_(?:rsa|dsa|ed25519|ecdsa)[^/]*|[^/]*\\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ovpn|ppk)|[^/]*\\.tfstate[^/]*",
    "credentials$|(?:credentials[^/]*|secrets?|service[-_]?account[^/]*|client_secret[^/]*)\\.(?:json|ya?ml|toml|ini|txt|properties)",
  ].join("|")})(?:/|$)`,
  "iu",
);
/** The folder `secrets` of the open one is closed to the chat as a whole. */
const SECRETS_FOLDER = /^secrets(?:\/|$)/iu;
/** Whether a file of the open folder, or a folder on the way to it, holds secrets. */
export const holdsSecrets = (place: string): boolean =>
  regExpTest(HOLDS_SECRETS, place) || regExpTest(SECRETS_FOLDER, place);
/** A folder of that name further down holds them too, or the program text that reads them. */
const IN_SECRETS = /\/secrets\/(?:.*\/)?[^/]+$/iu;
const PROGRAM_TEXT =
  /\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|kts?|rb|php|cs|swift|scala|c|cc|cpp|h|hpp|sh|mdx?|html?|css)$/iu;
/** Whether a person should know that git takes this file. */
export const isSecretForGit = (place: string): boolean =>
  holdsSecrets(place) || (regExpTest(IN_SECRETS, `/${place}`) && !regExpTest(PROGRAM_TEXT, place));
/** What no build makes again. The card of `git clean` has the same line (sandbox-git-work.ts). */
const DATABASE = /\.(?:sqlite3?|db3?)$/iu;
/** Whether a file is lost for good when something writes over it, also when git ignores it. */
export const cannotBeMadeAgain = (place: string): boolean =>
  isSecretForGit(place) || regExpTest(DATABASE, place);
/** The same names for the searches Omega runs itself, as `grep` and `rg` take them. */
const SECRET_FILES = [
  ".env*",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  "id_rsa*",
  "id_ed25519*",
  "id_ecdsa*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.env",
  "*.tfstate*",
  "*.jks",
  "*.keystore",
  "*.kdbx",
  "*.ovpn",
  "*.ppk",
  "id_dsa*",
  "_netrc",
  ".dockercfg",
  ".pgpass",
  ".my.cnf",
  ".vault-token",
  ".htpasswd",
  ".s3cfg",
  ".boto",
  ".terraformrc",
  "credentials",
  ...["credentials*", "secret", "secrets", "service*account*", "client_secret*"].flatMap((name) =>
    ["json", "y*ml", "toml", "ini", "txt", "properties"].map((ending) => `${name}.${ending}`),
  ),
];
const SECRET_FOLDERS = [
  ".git",
  ".omega",
  ".ssh",
  ".aws",
  ".azure",
  ".kube",
  ".gnupg",
  ".docker",
  ".config",
  ".terraform.d",
];
/** The same for git, which is told to leave them out. No name stands there in full: the sandbox refuses a line that names one. */
const LEFT_OUT_OF_GIT = [
  ...SECRET_FILES,
  ...SECRET_FOLDERS.flatMap((name) => (name === ".git" ? [] : [`${name}/**`])),
]
  .map(
    (name) => `':(top,exclude,icase,glob)**/${regExpReplace(name, /[a-z](?=[^a-z]*$)/u, "[$&]")}'`,
  )
  .concat("':(top,exclude,icase,glob)secret[s]/**'")
  .join(" ");
/**
 * `.gi[t]` for `.git`: the same name to `grep` and `rg`, and no path to the sandbox, which refuses a line that names a
 * protected one, also where the line leaves it out.
 */
const asPattern = (name: string): string =>
  name.includes("*") ? name : `${name.slice(0, -1)}[${name.at(-1)}]`;

/** `target` with links followed, also when its last parts do not exist yet; undefined for a link that leads nowhere. */
export function realPlace(
  target: string,
  look: (place: string) => string = realpathSync,
): string | undefined {
  let at = target;
  const rest: string[] = [];
  for (;;) {
    try {
      if (lookupSpelling(at) !== at) return undefined; // on another computer
      // A link that leads there says where in its text, and nobody follows it.
      return path.join(placeElsewhere(at) ?? look(at), ...rest);
    } catch {
      if (path.dirname(at) === at || exists(at)) return undefined;
      rest.unshift(path.basename(at));
      at = path.dirname(at);
    }
  }
}

/** The same place in the one spelling the disk has for it: on Windows without short names, and with its own capitals. */
export const placeOnDisk = (target: string): string | undefined =>
  realPlace(target, process.platform === "win32" ? realpathSync.native : undefined);

/** Something of this name is there, also a link that leads nowhere. */
export function exists(target: string): boolean {
  if (isBehindFarLink(path.dirname(target))) return true; // nobody looks there, so it counts as there
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

/** Whether a link on the way to a place leads to another computer. */
const isBehindFarLink = (place: string): boolean =>
  lookupSpelling(place) !== undefined && placeElsewhere(place) !== undefined;

export function isFolder(target: string): boolean {
  if (isBehindFarLink(target)) return false;
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** `target` seen from `folder`: "." for the folder itself, undefined for a place outside it. */
export function placeIn(folder: string, target: string): string | undefined {
  const way = path.relative(folder, target);
  if (way === "") return ".";
  return way === ".." || way.startsWith(`..${path.sep}`) || path.isAbsolute(way)
    ? undefined
    : way.split(path.sep).join("/");
}

/** The names a pattern in the last part of a path stands for, as the shell would put them; undefined when Omega does not open it. */
export function namesOfPattern(dir: string, pattern: string): readonly string[] | undefined {
  const cut = pattern.lastIndexOf("/");
  const head = cut < 0 ? "" : pattern.slice(0, cut + 1);
  const last = pattern.slice(cut + 1);
  if (regExpTest(/[*?[]/u, head) || regExpTest(/[[\]]/u, last) || last.includes("**"))
    return undefined;
  const plain = regExpReplace(last, /[.+^${}()|\\]/gu, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".");
  const names = new RegExp(`^${plain}$`, "u");
  try {
    return readdirSync(path.resolve(dir, head))
      .filter((name) => regExpTest(names, name) && (last.startsWith(".") || !name.startsWith(".")))
      .map((name) => head + name);
  } catch {
    return [];
  }
}

/**
 * Why a word that names a file or a folder needs a question; undefined when it does not. The place is the real one,
 * from the folder the line has reached, and a pattern is opened here before the shell opens it.
 */
export function objectionToPath(
  folder: OpenFolder,
  dir: string,
  word: Pick<PlainWord, "text" | "pattern">,
): string | undefined {
  const one = (text: string): string | undefined => {
    if (regExpTest(HOLDS_SECRETS, text)) return NAMES_SECRETS;
    const real = realPlace(path.resolve(dir, text));
    const place = real === undefined ? undefined : placeIn(folder.root, real);
    if (place === undefined) return `${LEADS_OUTSIDE}: ${text}`;
    return holdsSecrets(place) ? NAMES_SECRETS : undefined;
  };
  if (!word.pattern) return one(word.text);
  const names = namesOfPattern(dir, word.text);
  if (names === undefined) return "it has a pattern Omega does not open";
  for (const name of names) {
    if (name.startsWith("-"))
      return `a file here is called ${name}, and the command would read that as an option`;
    const found = one(name);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** What may stand behind a program that only looks. */
interface Looker {
  readonly options: RegExp;
  /** Options that take the next word along. */
  readonly takesValue?: RegExp;
  /** What the first plain word must be, when it is not a file. */
  readonly first?: RegExp;
  /** What the other plain words are: files, any text, or nothing. */
  readonly words: "files" | "text" | "none";
  /** It would wait for input without a pipe (or without a file). */
  readonly needs?: "pipe" | "pipe or file";
}
const NOTHING = /^$/u;
const COUNT_OF = {
  options: /^-(?:\d+|[nc]\d*)$/u,
  takesValue: /^-[nc]$/u,
  words: "files",
} as const;
const LOOKERS: ReadonlyMap<string, Looker> = new Map<string, Looker>([
  ["echo", { options: /^-/u, words: "text" }],
  // Not `-v NAME`, which sets a variable.
  ["printf", { options: /^-(?!v)/u, words: "text" }],
  ["pwd", { options: /^-P$/u, words: "none" }],
  ["true", { options: NOTHING, words: "none" }],
  ["whoami", { options: NOTHING, words: "none" }],
  ["id", { options: /^-[ugGn]+$/u, words: "none" }],
  ["uname", { options: /^-[asmr]+$/u, words: "none" }],
  ["date", { options: NOTHING, first: /^\+/u, words: "none" }],
  ["basename", { options: NOTHING, words: "text" }],
  ["dirname", { options: NOTHING, words: "text" }],
  ["which", { options: /^-a$/u, words: "text" }],
  ["ls", { options: /^-[laAhtrS1dRFp]+$/u, words: "files" }],
  ["tree", { options: /^-[adL]$/u, takesValue: /^-L$/u, words: "files" }],
  ["file", { options: /^-b$/u, words: "files" }],
  ["cat", { options: /^-[nb]+$/u, words: "files" }],
  ["head", COUNT_OF],
  ["tail", COUNT_OF],
  ["wc", { options: /^-[lwcm]+$/u, words: "files" }],
  ["nl", { options: /^-(?:ba|b)$/u, takesValue: /^-b$/u, words: "files" }],
  ["du", { options: /^(?:-[shkac]+|-d|--max-depth=\d+)$/u, takesValue: /^-d$/u, words: "files" }],
  ["df", { options: /^-[hk]+$/u, words: "files" }],
  ["stat", { options: /^-[cf]$/u, takesValue: /^-[cf]$/u, words: "files" }],
  ["diff", { options: /^-[uqwby]+$/u, words: "files" }],
  ["sort", { options: /^-(?:[nrhu]+|k\S*|t\S?)$/u, takesValue: /^-[kt]$/u, words: "files" }],
  ["uniq", { options: /^-[cdu]+$/u, words: "none", needs: "pipe" }],
  ["cut", { options: /^-[dfc]\S*$/u, takesValue: /^-[dfc]$/u, words: "files" }],
  ["tr", { options: /^-[ds]+$/u, words: "text", needs: "pipe" }],
  [
    "sed",
    {
      options: /^-[nEr]+$/u,
      // Some lines, or one replacement. Not the flags `w` and `e`, which write a file and start a program.
      first:
        /^(?:\d+(?:,(?:\d+|\$))?p|s([/#|,@])(?:(?!\1)[^\\\n]|\\[^\n])*\1(?:(?!\1)[^\\\n]|\\[^\n])*\1[gpI\d]*)$/u,
      words: "files",
      needs: "pipe or file",
    },
  ],
  [
    "jq",
    {
      options: /^-[rc]+$/u,
      first: /^\.(?:[\w.]|\[\d*\]|\["[\w.-]*"\])*$/u,
      words: "files",
      needs: "pipe or file",
    },
  ],
]);
/**
 * Programs whose `--version` starts nothing of the project. Not yarn, pnpm, cargo, rustc and go: a file of the project
 * can name the program that answers.
 */
const SAY_THEIR_VERSION = /^(?:node|npm|bun|python3?|pip3?|git|java|ruby|php|deno|make|omega)$/u;
/** Whether a format of `printf` asks for text and numbers, and for nothing else. */
const onlyPrints = (format: string): boolean =>
  !regExpTest(/%[-+ #0'*.,\d]*[hjlLqtz]*n/u, format.replaceAll("%%", ""));
/** Words the shell answers itself, wherever a program of that name lies. */
const OF_THE_SHELL = new Set("echo printf pwd true cd test [ set exit command".split(" "));
/** `set -e` and its like, which only say when a line stops. */
const STOPS_THE_LINE = /^(?:-[eu]+|-[eu]*o pipefail)$/u;
/** What a test of the shell asks about a file or a text. Not what reads its words once more, such as `-v` and `-eq`. */
const ASKS = /^(?:!|-[abcdefghknoprstuwxzGLNOS]|-(?:nt|ot|ef)|==?|!=)$/u;
/** The longest that all pauses of a line may last together, in seconds. */
export const LONGEST_PAUSE_S = 30;
/** The seconds of a `sleep` with one plain number; undefined for every other command. */
export function pauseOf({ words }: Pick<PlainCommand, "words">): number | undefined {
  const [program, time, ...more] = words;
  return program.text === "sleep" &&
    more.length === 0 &&
    regExpTest(/^\d{1,3}(?:\.\d{1,3})?s?$/u, time?.text ?? "")
    ? Number.parseFloat(time!.text)
    : undefined;
}

/** What git shows, and how it may be asked. */
interface GitLook {
  readonly options: RegExp;
  /** Options whose value may be the next word. */
  readonly takesValue?: RegExp;
  /** What its plain words are: commits and files, or text that opens neither. Absent: it takes none. */
  readonly words?: "places" | "text";
  /** Words are allowed beside one of these options only: without one, `git tag NAME` makes a tag. */
  readonly listsWith?: RegExp;
  /** The option that says what it looks for. Without it the first plain word does. */
  readonly seeks?: string;
  /** Without one of these options it does more than look: `git clean` deletes, `git clean -n` only says what it would. */
  readonly onlyWith?: RegExp;
}
const gitLook = (
  options: string,
  words?: GitLook["words"],
  more: Omit<GitLook, "options" | "words"> = {},
): GitLook => ({
  options: new RegExp(`^(?:${options})$`, "u"),
  ...(words === undefined ? {} : { words }),
  ...more,
});
const COLOUR = "--no-color|--color=never";
const STATS = "--(?:stat|name-only|name-status|numstat|shortstat|summary)";
const SHAPE = "--oneline|--(?:format|pretty|date)=.*|--(?:no-)?decorate|--decorate=\\w+";
/** How `diff`, `show` and `log` show changes. */
const CHANGES =
  "-p|-U\\d*|-W|-M\\d*%?|--(?:patch|function-context|minimal|patience|histogram|no-renames|no-ext-diff|no-textconv|no-prefix|full-index)|--(?:unified|find-renames|abbrev)(?:=\\d+%?)?";
const CHOSEN = "since|until|after|before|author|committer|grep|max-count|skip";
const COMMITS = `-\\d+|-n\\d*|--(?:all|merges|no-merges|first-parent|reverse)|--(?:${CHOSEN})(?:=.*)?`;
const COUNTED = new RegExp(`^(?:-[nSG]|--(?:${CHOSEN}))$`, "u");
/** What a format of `branch`, `tag` and `for-each-ref` may ask about a name. Not `raw`: a tag can stand at a file. */
const ABOUT =
  "\\*?(?:refname|objectname|objecttype|HEAD|upstream|push|symref|subject|contents:subject|worktreepath|ahead-behind|align|end|if|then|else|color|(?:author|committer|tagger|creator)(?:name|email|date)?)";
const SORTED = `--sort=[\\w:*,-]+|--format=(?:[^%]|%(?!\\()|%\\(${ABOUT}(?::[^)]*)?\\))*`;
/** Options with which `branch` and `tag` show some of their names, and never make one. */
const FILTERS = "--(?:no-)?(?:merged|contains)(?:=.*)?|--points-at(?:=.*)?";
const FILTER = /^--(?:(?:no-)?(?:merged|contains)|points-at)$/u;
const GIT_LOOKS: ReadonlyMap<string, GitLook> = new Map([
  [
    "status",
    gitLook(
      "-s|-b|-sb|--short|--branch|--long|--porcelain(?:=\\w+)?|-u(?:no|normal|all)?|--untracked-files(?:=\\w+)?|--ignored(?:=\\w+)?",
      "places",
    ),
  ],
  [
    "diff",
    gitLook(
      `${STATS}|${COLOUR}|${CHANGES}|--(?:cached|staged|check|word-diff|quiet|exit-code|merge-base|ignore-all-space|ignore-space-change|ignore-blank-lines)|--diff-filter=\\w+|-[wb]`,
      "places",
    ),
  ],
  [
    "log",
    gitLook(
      `${COMMITS}|${STATS}|${COLOUR}|${SHAPE}|${CHANGES}|-[siSG]|--(?:graph|follow|abbrev-commit|no-patch|date-order|topo-order)|--(?:branches|tags|remotes)(?:=.*)?`,
      "places",
      { takesValue: COUNTED },
    ),
  ],
  [
    "show",
    gitLook(
      `${STATS}|${COLOUR}|${SHAPE}|${CHANGES}|-s|--(?:no-patch|abbrev-commit|no-notes)`,
      "places",
    ),
  ],
  // Without `-p` it names the files of a commit and prints none of their lines.
  ["diff-tree", gitLook(`${STATS}|-r|--(?:no-commit-id|root|no-renames)`, "places")],
  ["show-ref", gitLook("-[qhs]|--(?:verify|quiet|head|heads|tags|hash)", "text")],
  [
    "clean",
    gitLook("-[ndfxXq]+|--(?:dry-run|force|quiet)", "places", {
      onlyWith: /^(?:-[dfxXq]*n[ndfxXq]*|--dry-run)$/u,
    }),
  ],
  // Not `-l`: an older git makes a branch then.
  [
    "branch",
    gitLook(
      `-a|-r|-v|-vv|--(?:all|remotes|list|show-current)|${COLOUR}|${SORTED}|${FILTERS}`,
      "text",
      { takesValue: FILTER, listsWith: new RegExp(`^(?:--list|${FILTERS})$`, "u") },
    ),
  ],
  [
    "tag",
    gitLook(`-l|--list|-n\\d*|${COLOUR}|${SORTED}|${FILTERS}`, "text", {
      takesValue: FILTER,
      listsWith: new RegExp(`^(?:-l|--list|${FILTERS})$`, "u"),
    }),
  ],
  ["blame", gitLook("-[wes]|-L|-L\\d+,\\+?\\d+|--date=.*", "places", { takesValue: /^-L$/u })],
  [
    "ls-files",
    gitLook(
      "-[cdiomstu]|--(?:cached|deleted|ignored|modified|others|stage|unmerged|exclude-standard|full-name|error-unmatch)",
      "places",
    ),
  ],
  [
    "rev-parse",
    gitLook(
      "--(?:short(?:=\\d+)?|abbrev-ref|show-toplevel|show-prefix|verify|quiet|symbolic-full-name|git-dir|is-inside-work-tree)",
      "places",
    ),
  ],
  ["rev-list", gitLook(`${COMMITS}|--count|--left-right`, "places", { takesValue: COUNTED })],
  ["merge-base", gitLook("--(?:all|is-ancestor|fork-point)", "places")],
  // Not `--dirty`: git looks into the repositories inside the project then.
  ["describe", gitLook("--(?:tags|always|all|long|exact-match|abbrev=\\d+|match=.*)", "places")],
  ["shortlog", gitLook(`${COMMITS}|-[sne]+`, "places", { takesValue: COUNTED })],
  ["for-each-ref", gitLook(`--count=\\d+|${SORTED}|${FILTERS}`, "text", { takesValue: FILTER })],
  [
    "grep",
    gitLook(
      "-[nilcwEFPhHI]+|-[nilcwEFPhHI]*e|-[ABC]\\d*|--(?:line-number|ignore-case|files-with-matches|count|word-regexp|untracked|cached)",
      "places",
      { takesValue: /^-(?:[ABC]|[nilcwEFPhHI]*e)$/u, seeks: "e" },
    ),
  ],
  ["check-ignore", gitLook("-[vqn]+|--(?:verbose|quiet|no-index)", "text")],
  ["remote", gitLook("-v|--verbose")],
  [
    "stash list",
    gitLook(`${COMMITS}|${COLOUR}|${SHAPE}|--stat`, undefined, { takesValue: COUNTED }),
  ],
  ["stash show", gitLook(STATS, "text")],
  ["worktree list", gitLook("-v|--porcelain")],
  ["remote get-url", gitLook("--push|--all", "text")],
  ["reflog show", gitLook(`${COMMITS}|${COLOUR}|${SHAPE}`, "text", { takesValue: COUNTED })],
]);
/** Settings that hold no secret. One word behind `git config` reads a setting, two would write it. */
const SHOWN_SETTINGS =
  /^(?:user\.(?:name|email)|init\.defaultbranch|core\.(?:autocrlf|editor|eol|filemode|ignorecase)|branch\.[\w./-]+\.(?:remote|merge)|remote\.[\w.-]+\.url|pull\.(?:rebase|ff)|push\.default|commit\.gpgsign)$/iu;
/**
 * Keys of a project's own git settings that start nothing. Any other key (a program for differences, a filter, another
 * settings file, submodules) and the line asks. Hooks, the file monitor and the pager may be set: Omega switches them
 * off for a line that only looks ({@link LOOKING_GIT}).
 */
const PLAIN_GIT_KEYS =
  /^(?:core\.(?:hookspath|fsmonitor|pager|repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol)|remote\.[^=]*\.(?:url|fetch|gh-resolved)|branch\.[^=]*\.(?:remote|merge|rebase)|user\.(?:name|email)|init\.defaultbranch|pull\.(?:rebase|ff))$/iu;
/** What Omega puts behind `git` in a line that only looks. */
const LOOKING_GIT = ` --no-optional-locks ${NO_GIT_PROGRAMS.join(" ")}`;
/** What it puts behind `status` and `diff`: a repository inside the project has settings of its own, so git stays out of it. */
const NOT_INTO_REPOSITORIES = " --ignore-submodules=all";

/** Whether the settings of the repository in `top` name no program git would start when somebody only looks. */
function gitStartsNothing(top: string): boolean {
  let text: string;
  try {
    if (!statSync(path.join(top, ".git")).isDirectory()) return false;
    if (exists(path.join(top, ".git", "commondir"))) return false; // its settings lie in another folder
    text = readFileSync(path.join(top, ".git", "config"), "utf8");
  } catch {
    return false;
  }
  let section = "";
  for (const row of text.split("\n")) {
    const entry = row.trim();
    if (entry === "" || entry.startsWith("#") || entry.startsWith(";")) continue;
    const head = regExpExec(/^\[([\w.-]+)(?:\s+"([^"\\]*)")?\]$/u, entry);
    if (head !== null) {
      section = head[2] === undefined ? head[1]! : `${head[1]}.${head[2]}`;
      continue;
    }
    const key = regExpExec(/^([\w-]+)\s*(?:=|$)/u, entry);
    if (key === null || entry.endsWith("\\") || !regExpTest(PLAIN_GIT_KEYS, `${section}.${key[1]}`))
      return false;
    if (regExpTest(/ext::|^-/u, entry.slice(entry.indexOf("=") + 1).trim())) return false;
  }
  return true;
}

/** Text that goes into the line when Omega runs it, at a place in the line. */
export interface LineChange {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** A command that only looks, with what Omega changes in it when it runs; or why it is not one. */
export type LookResult =
  | { readonly looks: true; readonly changes: readonly LineChange[] }
  | { readonly looks: false; readonly why: string };

const LOOKS: LookResult = { looks: true, changes: [] };
const not = (why: string): LookResult => ({ looks: false, why });

/**
 * `node --check a.js` and `bash -n a.sh` read a text and say whether it is right; nothing in it is started. Not ruby and perl, which
 * run a part of it for that, and not Python's: it would load a file of the folder that has the name of one of its own.
 */
const ONLY_CHECKS: ReadonlyMap<string, string> = new Map([
  ["node", "--check"],
  ["bash", "-n"],
  ["sh", "-n"],
]);

export function lookOf(folder: OpenFolder, command: PlainCommand, dir: string): LookResult {
  const [program, ...rest] = command.words;
  if (command.variables.length > 0) return not("it sets a variable");
  if (command.output !== undefined) return not("it writes a file");
  // `[ -f a.txt ]` is `test -f a.txt`; its bracket is read as the begin of a pattern.
  if (program.text === "[" && !program.quoted)
    return rest.at(-1)?.text === "]"
      ? lookOfTest(folder, rest.slice(0, -1), dir)
      : not("a bracket is missing");
  if (program.quoted || program.pattern) return not("it names no plain program");
  for (const word of rest) {
    const found = word.pattern ? objectionToPath(folder, dir, word) : undefined;
    if (found !== undefined) return not(found);
  }
  const name = program.text;
  if (programOfTheFolder(folder, name, dir)) return not(`${name} is a program of this folder`);
  if (name === "test") return lookOfTest(folder, rest, dir);
  if (name === "sleep") {
    const pause = pauseOf(command);
    return pause !== undefined && pause <= LONGEST_PAUSE_S ? LOOKS : not("it waits for long");
  }
  const said = rest.map(({ text }) => text).join(" ");
  if (name === "set" && regExpTest(STOPS_THE_LINE, said)) return LOOKS;
  if (name === "exit" && regExpTest(/^\d{0,3}$/u, said)) return LOOKS;
  if (name === "command" && rest.length > 1 && rest[0]!.text === "-v") return LOOKS;
  if (
    rest.length === 1 &&
    regExpTest(SAY_THEIR_VERSION, name) &&
    (["--version", "-V"].includes(rest[0]!.text) ||
      (rest[0]!.text === "-v" && !name.startsWith("python")) ||
      (rest[0]!.text === "version" && ["git", "npm"].includes(name)))
  )
    return LOOKS;
  if (rest.length === 2 && ONLY_CHECKS.get(name) === rest[0]!.text) {
    const file = rest[1]!;
    if (file.text.startsWith("-") || file.pattern) return not("it names no plain file");
    const found = objectionToPath(folder, dir, file);
    return found === undefined ? LOOKS : not(found);
  }
  if (name === "npm" && ["ls", "list"].includes(rest[0]?.text ?? "")) {
    const plain = rest
      .slice(1)
      .every(({ text }) => regExpTest(/^(?:--depth(?:=\d+)?|\d+|-a|--all)$/u, text));
    return plain ? LOOKS : not("npm ls has an option Omega does not know");
  }
  if (name === "find") return lookOfFind(folder, rest, dir);
  if (name === "grep" || name === "rg")
    return lookOfSearch(folder, name, program, rest, command.afterPipe, dir);
  if (name === "git") return lookOfGit(folder, program, rest, dir);
  if (name === "printf") {
    // The words up to the format have to stand there as they are.
    const format = rest.findIndex(({ text }) => !text.startsWith("-"));
    const first = format < 0 ? rest : rest.slice(0, format + 1);
    if (first.some(({ pattern }) => pattern) || rest.some(({ text }) => !onlyPrints(text)))
      return not("printf does more than look here");
  }
  const looker = LOOKERS.get(name);
  return looker === undefined
    ? not(`${name} does more than look`)
    : lookOfPlain(folder, name, looker, rest, command.afterPipe, dir);
}

/** A test of the shell. Its words are files or texts, and a text counts as a place too. */
function lookOfTest(folder: OpenFolder, words: readonly PlainWord[], dir: string): LookResult {
  for (const word of words) {
    if (word.pattern) return not("it has a pattern in a test");
    if (!word.quoted && regExpTest(ASKS, word.text)) continue;
    if (word.text.startsWith("-")) return not(`a test has the option ${word.text}`);
    const found = objectionToPath(folder, dir, word);
    if (found !== undefined) return not(found);
  }
  return LOOKS;
}

/**
 * The program the shell would start for `name` in the folder `dir` lies in the open folder. In the home folder it is one
 * the person installed, unless PATH names its place from the folder the line has reached (`./node_modules/.bin`).
 */
function programOfTheFolder(folder: OpenFolder, name: string, dir: string): boolean {
  if (OF_THE_SHELL.has(name)) return false;
  if (name.includes("/")) return !folder.home;
  for (const entry of folder.searchPath.split(path.delimiter)) {
    const file = path.resolve(dir, entry, name);
    if (!mayStart(file)) continue;
    if (!path.isAbsolute(entry)) return true;
    if (folder.home) return false;
    const real = realPlace(file);
    return (
      real === undefined ||
      placeIn(folder.root, real) !== undefined ||
      placeIn(folder.root, file) !== undefined
    );
  }
  return false;
}

function mayStart(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return !isFolder(file);
  } catch {
    return false;
  }
}

function lookOfPlain(
  folder: OpenFolder,
  name: string,
  looker: Looker,
  rest: readonly PlainWord[],
  afterPipe: boolean,
  dir: string,
): LookResult {
  let files = 0;
  let wantsFirst = looker.first !== undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i]!;
    const isOption = word.text.startsWith("-") && word.text.length > 1;
    if (looker.words === "text") {
      if (i === 0 && isOption && !regExpTest(looker.options, word.text))
        return not(`${name} has the option ${word.text}`);
      continue;
    }
    if (isOption) {
      if (!regExpTest(looker.options, word.text)) return not(`${name} has the option ${word.text}`);
      if (looker.takesValue !== undefined && regExpTest(looker.takesValue, word.text)) {
        i += 1;
        const value = rest[i];
        if (value === undefined || value.pattern)
          return not(`${name} has an option without its value`);
        if (name === "stat" && value.text.includes("/"))
          return not("stat names a file behind an option");
      }
      continue;
    }
    if (wantsFirst) {
      const isFiles = name === "sed" && word.pattern;
      if (isFiles || !regExpTest(looker.first!, word.text))
        return not(`${name} does more than look here`);
      wantsFirst = false;
      continue;
    }
    if (looker.words === "none") return not(`${name} has the word ${word.text}`);
    const found = objectionToPath(folder, dir, word);
    if (found !== undefined) return not(found);
    if (name === "diff" && (word.pattern || isFolder(path.resolve(dir, word.text))))
      return not("diff would show every file of a folder");
    files += 1;
  }
  if (wantsFirst && name !== "date") return not(`${name} does more than look here`);
  if (looker.needs !== undefined && !afterPipe && (looker.needs === "pipe" || files === 0))
    return not(`${name} would wait for input`);
  return LOOKS;
}

function lookOfFind(folder: OpenFolder, rest: readonly PlainWord[], dir: string): LookResult {
  let places = true;
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i]!;
    if (regExpTest(/^(?:[!()]|-(?:empty|print|print0|not|a|o|prune))$/u, word.text)) {
      places = false;
      continue;
    }
    if (
      regExpTest(
        /^-(?:maxdepth|mindepth|type|name|iname|path|size|mtime|mmin|newermt|printf|newer)$/u,
        word.text,
      )
    ) {
      places = false;
      i += 1;
      const value = rest[i];
      if (value === undefined || value.pattern)
        return not("find has an option without a plain value");
      const found = word.text === "-newer" ? objectionToPath(folder, dir, value) : undefined;
      if (found !== undefined) return not(found);
      continue;
    }
    if (word.text.startsWith("-") || !places) return not(`find has the option ${word.text}`);
    const found = objectionToPath(folder, dir, word);
    if (found !== undefined) return not(found);
  }
  return LOOKS;
}

const NAMED_ENDING = /^(?:!?\*\.)(?!env|pem|key|p12|pfx|jks|kdbx|ovpn|ppk)[a-z0-9]{1,5}$/iu;

/**
 * `grep` and `rg`. A search through whole folders is changed when it runs: the files that hold secrets are left out, and
 * links are not followed (`-R` runs as `-r`).
 */
function lookOfSearch(
  folder: OpenFolder,
  name: "grep" | "rg",
  program: PlainWord,
  rest: readonly PlainWord[],
  afterPipe: boolean,
  dir: string,
): LookResult {
  const changes: LineChange[] = [];
  let hasPattern = false;
  let files = 0;
  let wholeFolders = name === "rg";
  let listsFiles = false;
  let optionsEnd = program.end;
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i]!;
    const option = word.text;
    if (!option.startsWith("-") || option.length === 1) {
      if (!hasPattern && !listsFiles) {
        hasPattern = true;
        continue;
      }
      const found = objectionToPath(folder, dir, word);
      if (found !== undefined) return not(found);
      files += 1;
      continue;
    }
    optionsEnd = word.end;
    const value = (): PlainWord | undefined => {
      i += 1;
      if (rest[i] !== undefined) optionsEnd = rest[i]!.end;
      return rest[i];
    };
    if (["-A", "-B", "-C", "-m", "-e"].includes(option)) {
      if (value() === undefined) return not(`${name} has an option without its value`);
      if (option === "-e") hasPattern = true;
      continue;
    }
    if (regExpTest(/^(?:-[ABCm]\d+|--color(?:=\w+)?)$/u, option)) continue;
    if (name === "rg") {
      if (option === "--files") listsFiles = true;
      else if (option === "-t") {
        if (!regExpTest(/^\w+$/u, value()?.text ?? ""))
          return not("rg has an option without its value");
      } else if (option === "-g") {
        if (!regExpTest(NAMED_ENDING, value()?.text ?? ""))
          return not("rg has a pattern that can name files with secrets");
      } else if (!regExpTest(/^-[nilcwFSvosH]+$/u, option))
        return not(`rg has the option ${option}`);
      continue;
    }
    const only = regExpExec(/^--(include|exclude|exclude-dir)=(.*)$/u, option);
    if (only !== null) {
      if (only[1] === "include" && !regExpTest(NAMED_ENDING, only[2]!))
        return not("grep has a pattern that can name files with secrets");
      continue;
    }
    if (!regExpTest(/^-[niEFGclvwoqHhsrR]+$/u, option)) return not(`grep has the option ${option}`);
    if (option.includes("r") || option.includes("R")) wholeFolders = true;
    if (option.includes("R"))
      changes.push({ start: word.start, end: word.end, text: option.replaceAll("R", "r") });
  }
  if (!hasPattern && !listsFiles) return not(`${name} has nothing to search for`);
  if (files === 0 && !afterPipe && !wholeFolders) return not(`${name} would wait for input`);
  if (wholeFolders) {
    const leftOut =
      name === "rg"
        ? [...SECRET_FILES, ...SECRET_FOLDERS].map((one) => `-g '!${asPattern(one)}'`)
        : [
            ...SECRET_FILES.map((one) => `'--exclude=${asPattern(one)}'`),
            ...SECRET_FOLDERS.map((one) => `'--exclude-dir=${asPattern(one)}'`),
          ];
    changes.push({ start: optionsEnd, end: optionsEnd, text: ` ${leftOut.join(" ")}` });
    if (exists(path.join(folder.root, "secrets")))
      changes.push({
        start: optionsEnd,
        end: optionsEnd,
        text: name === "rg" ? " -g '!secret[s]'" : " '--exclude-dir=secret[s]'",
      });
  }
  return { looks: true, changes };
}

function lookOfGit(
  folder: OpenFolder,
  program: PlainWord,
  rest: readonly PlainWord[],
  from: string,
): LookResult {
  // `git --no-pager` and `git -C FOLDER` stand in front of what it does.
  let dir = from;
  let at = 0;
  for (; ["--no-pager", "-C"].includes(rest[at]?.text ?? ""); at += 1) {
    if (rest[at]!.text !== "-C") continue;
    at += 1;
    const to = rest[at];
    if (to === undefined || to.pattern) return not("git has an option without its value");
    const found = objectionToPath(folder, dir, to);
    if (found !== undefined) return not(found);
    dir = realPlace(path.resolve(dir, to.text))!;
    if (!isFolder(dir)) return not(`${to.text} is no folder`);
  }
  const [verb, ...all] = rest.slice(at);
  const [second] = all;
  const isShort = verb?.text === "reflog" && (second === undefined || second.text.startsWith("-"));
  const two = `${verb?.text} ${isShort ? "show" : second?.text}`;
  const what = GIT_LOOKS.has(two) ? two : (verb?.text ?? "");
  const more = what === two && !isShort ? all.slice(1) : all;
  const look = GIT_LOOKS.get(what);
  if (look === undefined && what !== "config") return not(`git ${what} does more than look`);
  const top = repositoryOf(folder.root, dir);
  if (top === undefined || !gitStartsNothing(top))
    return not("the git settings of this project can start a program");
  if ((what.startsWith("remote") || what === "config") && namesPassword(top))
    return not(NAMES_SECRETS);
  const names: PlainWord[] = [];
  let lists = look?.listsWith === undefined;
  let onlySays = look?.onlyWith === undefined;
  let seeks = look?.seeks;
  let isOption = true;
  for (let i = 0; look !== undefined && i < more.length; i += 1) {
    const word = more[i]!;
    if (word.text === "--") {
      isOption = false;
      continue;
    }
    if (isOption && word.text.startsWith("-")) {
      if (!regExpTest(look.options, word.text))
        return not(`git ${what} has the option ${word.text}`);
      lists ||= regExpTest(look.listsWith!, word.text);
      onlySays ||= regExpTest(look.onlyWith!, word.text);
      const takesNext = look.takesValue !== undefined && regExpTest(look.takesValue, word.text);
      if (takesNext && more[i + 1]?.text.startsWith("-") === false) i += 1;
      if (seeks !== undefined && word.text.endsWith(seeks)) seeks = undefined;
      continue;
    }
    if (seeks !== undefined) {
      seeks = undefined;
      continue;
    }
    if (look.words === undefined) return not(`git ${what} has the word ${word.text}`);
    names.push(word);
    if (look.words === "text") continue;
    // `HEAD:notes.txt` and `:0:notes.txt` are the file `notes.txt` of a commit and of the next one.
    const file = { ...word, text: regExpReplace(word.text, /^[^:]*:(?:\d:)?/u, "") };
    const found = file.text === "" ? undefined : objectionToPath(folder, dir, file);
    if (found !== undefined) return not(found);
  }
  if (!onlySays || (names.length > 0 && !lists)) return not(`git ${what} does more than look`);
  if (what === "config") {
    const keys = more.filter(({ text }) => !["--get", "--global", "--local"].includes(text));
    if (keys.length !== 1 || !regExpTest(SHOWN_SETTINGS, keys[0]!.text))
      return not("git config does more than look");
  }
  const lines = linesOfGit(what, more, names, dir, rest.at(-1)?.end ?? program.end);
  if (typeof lines === "string") return not(lines);
  const changes: LineChange[] = [{ start: program.end, end: program.end, text: LOOKING_GIT }];
  if (verb !== undefined && (what === "status" || what === "diff"))
    changes.push({ start: verb.end, end: verb.end, text: NOT_INTO_REPOSITORIES });
  if (verb !== undefined && what === "grep")
    changes.push({ start: verb.end, end: verb.end, text: " --no-recurse-submodules" });
  // A setting of the person can make it show the lines of the files.
  if (second !== undefined && what === "stash show")
    changes.push({ start: second.end, end: second.end, text: " --stat" });
  return { looks: true, changes: [...changes, ...lines] };
}

/** Options with which git prints no line of a file. */
const NO_LINES = /^(?:--(?:stat|name-only|name-status|numstat|shortstat|summary|no-patch)|-s)$/u;
/** Options that bring them back, also beside one of those. */
const LINES = /^(?:-p|-U\d*|-W|--(?:patch|unified(?:=\d+)?|function-context|word-diff|check))$/u;

/**
 * What Omega puts into a git command that prints lines of files, so that it leaves out the files that hold secrets; or why
 * it asks instead. A plain file that the command names was looked at by its name.
 */
function linesOfGit(
  what: string,
  words: readonly PlainWord[],
  names: readonly PlainWord[],
  dir: string,
  end: number,
): readonly LineChange[] | string {
  const prints =
    ["grep", "log", "diff", "show"].includes(what) &&
    (what === "grep" ||
      words.some(({ text }) => regExpTest(LINES, text)) ||
      (what !== "log" && !words.some(({ text }) => regExpTest(NO_LINES, text))));
  // `git show` prints a whole file when a name stands for one, whatever stands beside it.
  if (!prints && what !== "show") return [];
  if (words.some(({ text }) => text === "--follow"))
    return "a file can have held secrets under another name";
  const cut = words.find(({ text }) => text === "--");
  const isFile = (word: PlainWord): boolean =>
    word.pattern ||
    (cut !== undefined && word.start > cut.start) ||
    exists(path.resolve(dir, word.text));
  const files = names.filter(isFile);
  const others = names.filter((word) => !isFile(word));
  // `git show HEAD:notes.txt`: files of a commit, each looked at by its name.
  if (others.some(({ text }) => text.includes(":")))
    return names.every(({ text }) => text.includes(":")) && what === "show"
      ? []
      : "it names a file of a commit";
  const commits = others.flatMap(({ text }) => text.split(/\.{2,3}/u));
  if (!commits.every((one) => one === "" || isCommit(dir, one)))
    return "it names something git has that is no commit";
  if (!prints) return [];
  const plain = files.every(
    (word) =>
      !word.pattern &&
      exists(path.resolve(dir, word.text)) &&
      !isFolder(path.resolve(dir, word.text)),
  );
  if (files.length > 0 && plain) return [];
  const first = files[0];
  if (cut !== undefined || first === undefined)
    return [{ start: end, end, text: `${cut === undefined ? " --" : ""} ${LEFT_OUT_OF_GIT}` }];
  if (others.some((word) => word.start > first.start)) return "a file stands in front of a commit";
  return [
    { start: first.start, end: first.start, text: "-- " },
    { start: end, end, text: ` ${LEFT_OUT_OF_GIT}` },
  ];
}

/** Whether an address in the settings of the repository in `top` holds a name with a password. */
function namesPassword(top: string): boolean {
  try {
    return regExpTest(/:\/\/[^/\s]*@/u, readFileSync(path.join(top, ".git", "config"), "utf8"));
  } catch {
    return true;
  }
}

/** The repository git would use in `dir`, not above `root`; undefined when there is none, or one that is only its data. */
export function repositoryOf(root: string, dir: string): string | undefined {
  for (let at = dir; ; at = path.dirname(at)) {
    if (exists(path.join(at, ".git"))) return at;
    if (exists(path.join(at, "HEAD")) && exists(path.join(at, "objects"))) return undefined;
    if (at === root || path.dirname(at) === at) return undefined;
  }
}
