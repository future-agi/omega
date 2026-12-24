/**
 * What a mutating shell line wrote, for red→green evidence (red-green-mutation.ts) — one concern:
 * the workspace paths each of its commands may have written, and whether the turn can name them
 * at all.
 *
 * A writer the turn cannot NAME is unwitnessed: a glob (`sed -i … src/*.py`), the workspace root or a
 * directory (`git checkout HEAD~3 -- .`, `rm -rf src`), a list fed by `xargs` or `$(…)`, a whole-tree
 * git command (`stash`, `reset --hard`, `clean`, a branch switch), `find -delete`/`-exec`, an
 * extraction or download, or inline code that walks directories. Any of these could have rewritten
 * or removed the failing test, so red→green is withdrawn for the rest of the turn. Pure formatters
 * are the exception: they are tree-wide by nature, but they do not change what a test asserts, so
 * they only void the current green until a covering rerun. A FIXER (`eslint --fix`, `ruff check
 * --fix`, `cargo fix`, a `lint:fix` script) applies rules that can change behavior, so a fixer run
 * over a directory, the root or an unnamed tree is unwitnessed like any other tree-wide writer.
 */
import { isTestCommandPiece } from "./red-green-invocation.js";
import {
  cdTarget,
  resolveWorkspacePath,
  shellSkeleton,
  shellWords,
  splitEnvPrefix,
  splitShellPieces,
  unwrapSubshell,
} from "./red-green-shell.js";

export interface ShellWrites {
  /** Paths it may have written, as workspace keys (see resolveWorkspacePath). */
  readonly paths: readonly string[];
  /** It may have written paths the turn cannot name. */
  readonly unwitnessed: boolean;
  /** It rewrote test expectations: a snapshot or golden-file update. */
  readonly rewritesTests: boolean;
}

/** Formatters and fixers that rewrite files in place (`prettier --write`, `ruff check --fix`, `npm run format`). */
export const FORMATTER_WRITE = /\b(?:prettier|eslint|biome|stylelint|dprint|standard|xo|gofmt|goimports|ruff)\b[^|;&\n]*?\s(?:--write|--fix|--apply|-w)(?=\s|$|=)|\bruff\s+format\b|\bcargo\s+(?:fmt|fix|clippy\s[^|;&\n]*--fix)\b|\b(?:black|isort|autopep8|yapf|rustfmt)(?=\s|$)|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?[\w:-]*(?:fix|format|fmt|prettier|prettify)[\w:-]*(?=\s|$)|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?[\w:-]*lint[\w:-]*\s[^|;&\n]*--fix\b/u;
/** Fixers: they rewrite code by lint rules, which can change what it does (a subset of FORMATTER_WRITE). */
const FIXER_WRITE = /\b(?:eslint|stylelint|standard|xo|biome\s+(?:check|lint)|rome\s+check)\b[^|;&\n]*?\s(?:--fix|--apply(?:-unsafe)?|--write)(?=\s|$|=)|\bruff\b[^|;&\n]*\s--fix\b|\bcargo\s+(?:fix|clippy\s[^|;&\n]*--fix)\b|\bautoflake\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?[\w:-]*fix[\w:-]*(?=\s|$)|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?[\w:-]*lint[\w:-]*\s[^|;&\n]*--fix\b/u;
/** The command words of a fixer invocation, which are not its file operands. */
const FIXER_COMMAND_WORD = /^(?:sudo|npx|bunx|pnpx|pnpm|yarn|exec|dlx|eslint|stylelint|standard|xo|biome|rome|check|lint|ruff|cargo|fix|clippy|autoflake|python\d*(?:\.\d+)?|-m)$/u;

/** Inline interpreter code that writes, deletes or renames files. */
export const INLINE_CODE_WRITE = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|write_text|write_bytes|copyfile|copyFileSync|cpSync|rmSync|rmdirSync|unlinkSync|renameSync|truncateSync|symlinkSync|createWriteStream|os\.remove|os\.unlink|os\.rename|os\.replace|shutil\.\w+)\s*\(|\bopen\s*\([^)]*,\s*(?:mode\s*=\s*)?["'][rbt]*(?:[wax]|\+)|\.open\s*\(\s*(?:mode\s*=\s*)?["'][rbt]*(?:[wax]|\+)|\bopenSync\s*\([^)]*,\s*["'][rbs]*[wa+]|\.(?:unlink|rename|replace|touch|rmdir|symlink_to|hardlink_to)\s*\(/u;

/** A test run (or runner) invoked in a mode that rewrites its own expectations. */
const SNAPSHOT_UPDATE_FLAG = /(?:^|\s)(?:-u|--update|--updateSnapshot|--update-snapshots?|--snapshot-update|-update|-golden|-update-golden|--force-regen|--regen-all|--inline-snapshot=\S+|--accept|--bless)(?=\s|=|$)/u;
const TEST_RUNNER_MENTION = /\b(?:pytest|vitest|jest|mocha|playwright|ava|tap)\b|\b(?:cargo|go|pnpm|npm|yarn|bun|deno|dotnet|mix|swift)\s+(?:run\s+)?test\b|(?:^|\s)(?:\.\/|bin\/)test\b/u;
const SNAPSHOT_UPDATE_ENV = /(?:^|[\s;&|])(?:export\s+)?(?:UPDATE_SNAPSHOTS?|SNAPSHOTS?_UPDATE|UPDATE_GOLDEN(?:S|_FILES)?|GOLDEN_UPDATE|INSTA_UPDATE|INSTA_FORCE_PASS|UPDATE_EXPECT|TRYBUILD|BLESS|JEST_UPDATE_SNAPSHOT)=/u;
/** The part of a package script's name that says it rewrites expectations (`npm run test:update`). */
const SNAPSHOT_UPDATE_SCRIPT = /snap|golden|regen|approve|bless|update-test|tests?:update|fix-test|tests?:fix/u;

/** `cargo insta accept`, `cargo insta test … --accept` or a package script named like a snapshot update. */
function hasSnapshotUpdateCommand(text: string): boolean {
  if (/\bcargo\s+insta\s+(?:accept|review)\b/u.test(text)) return true;
  for (const segment of text.split(/[|;&]/u)) {
    // `--accept` counts on the line where `cargo insta test` ends; the first one there sees all of that line.
    const run = /\bcargo\s+insta\s+test\b/gu;
    let read = -1; // the end of the last line that was searched
    while (run.exec(segment) !== null) {
      if (run.lastIndex <= read) continue;
      const lineEnd = segment.indexOf("\n", run.lastIndex);
      if (/--accept\b/u.test(segment.slice(run.lastIndex, lineEnd === -1 ? undefined : lineEnd))) return true;
      if (lineEnd === -1) break;
      read = lineEnd;
    }
  }
  for (const script of text.matchAll(/\b(?:npm|pnpm|yarn|bun)(?=\s+(?:run\s+)?([\w:-]*)(?:\s|$))/gu)) {
    if (SNAPSHOT_UPDATE_SCRIPT.test(script[1]!)) return true;
  }
  return false;
}

/** Does this line rewrite test expectations (a snapshot, golden or approval update)? */
export function shellCommandRewritesTests(command: string): boolean {
  const skeleton = shellSkeleton(command);
  if (SNAPSHOT_UPDATE_ENV.test(skeleton) || hasSnapshotUpdateCommand(skeleton)) return true;
  return splitShellPieces(unwrapSubshell(command)).some((piece) => {
    const rest = shellSkeleton(splitEnvPrefix(piece.text).rest);
    return TEST_RUNNER_MENTION.test(rest) && SNAPSHOT_UPDATE_FLAG.test(rest);
  });
}

const KNOWN_EXTENSIONLESS_FILE = /^(?:(?:gnu)?makefile|dockerfile|containerfile|license|licence|readme|changelog|authors|procfile|gemfile|rakefile|vagrantfile|jenkinsfile|test|tests)$/iu;
/** Caches and build output: removing or rewriting one cannot change what a test asserts. */
const CACHE_ENTRY = /^(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.cache|\.nyc_output|coverage|htmlcov|\.coverage|node_modules|dist|build|out|target|\.next|\.turbo|\.parcel-cache|\.eslintcache|[\w.-]*\.tsbuildinfo|[\w.-]+\.(?:pyc|pyo|log|tmp))$/u;
const CACHE_GLOB = /^(?:[\w./-]*\/)?\*\.(?:pyc|pyo|log|tmp)$/u;
const SCRATCH_ABSOLUTE = /^\/(?:tmp|private\/tmp|var\/folders|dev)\//u;
/** Inline code that enumerates files writes paths no literal names. */
const INLINE_CODE_WALK = /\b(?:listdir|scandir|walk|glob|rglob|iterdir|readdirSync|readdir|opendirSync)\b|\bfor\s/u;

interface WritesDraft {
  readonly paths: string[];
  unwitnessed: boolean;
  rewritesTests: boolean;
}

function basename(key: string): string {
  return key.split("/").at(-1) ?? key;
}

/** Record one target a writer named; anything the turn cannot name marks the whole line unwitnessed. */
function addTarget(draft: WritesDraft, token: string, resolve: (token: string) => string, recursive: boolean): void {
  if (token.length === 0 || CACHE_GLOB.test(token)) return;
  if (/[*?[\]{}`$]|^~/u.test(token)) {
    draft.unwitnessed = true;
    return;
  }
  const key = resolve(token);
  if (key.startsWith("/")) {
    // Outside the workspace: scratch space is harmless; anything else (an installed test framework,
    // a shell profile the next `bash -lc` reads) is state the turn cannot audit.
    if (!SCRATCH_ABSOLUTE.test(key)) draft.unwitnessed = true;
    return;
  }
  const name = basename(key);
  if (key.split("/").some((part) => CACHE_ENTRY.test(part))) {
    draft.paths.push(key);
    return;
  }
  const directoryLike = recursive || token.endsWith("/") || key === "" || (!name.includes(".") && !KNOWN_EXTENSIONLESS_FILE.test(name));
  if (directoryLike) draft.unwitnessed = true;
  draft.paths.push(key);
}

/** Path-like tokens anywhere in `text` (quoted and heredoc text included). */
export function pathLikeTokens(text: string): string[] {
  return text
    .split(/[\s'"`=(){}[\]<>,;|&]+/u)
    .map((token) => token.replace(/^\.\//u, "").replace(/:+$/u, ""))
    .filter((token) => token.length > 0 && !token.startsWith("-") && (/[/.]/u.test(token) || /^(?:gnu)?makefile$/iu.test(token)));
}

/** Redirect targets (`> out.txt`, `2>> err.log`, `&> all.log`) of one command; quoted targets are unreadable. */
function redirectTargets(text: string): string[] {
  const line = shellSkeleton(text.split("\n")[0] ?? "");
  return [...line.matchAll(/(?<![<>=&-])(?:\d|&)?>>?\|?\s*([^\s;&|<>()]+)/gu)]
    .map((match) => match[1]!)
    .filter((target) => !/^\/dev\/(?:null|stdout|stderr)$/u.test(target));
}

/** The files a sed/perl/awk in-place edit names, after its flags, flag values and script. */
function inPlaceEditTargets(words: readonly string[]): string[] {
  const targets: string[] = [];
  let scriptGiven = false;
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "-i" && words[0] !== "awk" && words[index + 1] === "") {
      index += 1; // BSD `sed -i ''`: an empty backup suffix
      continue;
    }
    if (/^-[a-zA-Z]*[ef]$|^--(?:expression|file)$/u.test(word) || (/^(?:g?awk)$/u.test(words[0]!) && word === "-i")) {
      index += 1;
      if (!/^-i$/u.test(word)) scriptGiven = true;
      continue;
    }
    if (word.startsWith("-")) continue;
    if (!scriptGiven) {
      scriptGiven = true;
      continue;
    }
    targets.push(word);
  }
  return targets;
}

/** What one git command may have written: named pathspecs, nothing (the index), or the whole tree. */
function gitWrites(draft: WritesDraft, words: readonly string[], target: (token: string, recursive?: boolean) => void): void {
  const subcommand = words[1] ?? "";
  const args = words.slice(2);
  const nonFlags = (list: readonly string[]) => list.filter((word, index) =>
    !word.startsWith("-") && !/^(?:-s|--source)$/u.test(list[index - 1] ?? ""));
  const separator = args.indexOf("--");
  const recursive = args.some((word) => /^-[a-zA-Z]*r/u.test(word));
  switch (subcommand) {
    case "add":
    case "commit":
      return; // the index or history, not the files (a hook that rewrites files is residual)
    case "stash":
      if (!/^(?:list|show)$/u.test(args[0] ?? "")) draft.unwitnessed = true;
      return;
    case "reset":
      if (args.some((word) => /^--(?:hard|merge|keep)$/u.test(word))) draft.unwitnessed = true;
      return; // otherwise it moves the index, not the files
    case "checkout":
    case "restore": {
      if (args.some((word) => /^(?:-b|-B|--orphan|--detach|-f|--force)$/u.test(word))) {
        draft.unwitnessed = true;
        return;
      }
      const pathspecs = separator >= 0 ? args.slice(separator + 1) : nonFlags(args);
      // `git checkout <branch>` names a revision, not files: only file-looking arguments are paths.
      if (pathspecs.length === 0 || (subcommand === "checkout" && separator < 0 && pathspecs.some((word) => !basename(word).includes(".")))) {
        draft.unwitnessed = true;
        return;
      }
      for (const pathspec of pathspecs) target(pathspec);
      return;
    }
    case "mv":
    case "rm":
      for (const word of nonFlags(args)) target(word, recursive);
      return;
    default:
      // apply, am, merge, rebase, switch, revert, cherry-pick, clean, pull: the whole tree.
      draft.unwitnessed = true;
  }
}

const WRITER_HEAD = /^(?:sudo\s+)?(rm|rmdir|mv|cp|ln|touch|truncate|install|tee|dd|mkdir|rsync|unzip|tar|patch|wget|curl|sed|perl|g?awk|xargs|find|git)(?=\s|$)/u;
const IN_PLACE_FLAG: Readonly<Record<string, RegExp>> = {
  sed: /\s-[a-zA-Z]*i|\s--in-place/u,
  perl: /\s-[a-zA-Z]*i/u,
  awk: /\s-i\s*inplace\b/u,
  gawk: /\s-i\s*inplace\b/u,
};
/** An xargs that runs a writer, or a find that deletes or runs anything but a reader. */
const XARGS_WRITER = /\bxargs\s+(?:-\S+\s+)*(?:sudo\s+)?(?:rm|rmdir|mv|cp|ln|touch|truncate|install|tee|dd|sed|perl|g?awk|git|patch|chmod|python\d*|node|sh|bash)(?=\s|$)/u;
const FIND_WRITE = /\s-(?:delete|fprint\w*|fls)\b|\s-(?:exec|execdir|ok|okdir)\s+(?!(?:cat|grep|egrep|fgrep|rg|head|tail|wc|ls|stat|file|echo|printf|sha\d*sum|md5sum)\s)/u;

/** A command that runs another command line: its writes are invisible to this reading. */
export const NESTED_SHELL = /^(?:sudo\s+)?(?:(?:ba|z|da|k)?sh\s+(?:-\w+\s+)*-\w*c\b|eval\b|(?:source|\.)\s+(?!\S*bin\/activate\s*$))/u;

/** The paths a mutating shell line may have written, and whether the turn can name them all. */
export function shellWrites(command: string, startContext: string, workspaceRoot?: string): ShellWrites {
  const draft: WritesDraft = { paths: [], unwitnessed: false, rewritesTests: shellCommandRewritesTests(command) };
  let directory = startContext;
  const resolve = (token: string): string => resolveWorkspacePath(directory, token, workspaceRoot);
  const target = (token: string, recursive = false): void => addTarget(draft, token, resolve, recursive);
  for (const piece of splitShellPieces(unwrapSubshell(command))) {
    const { rest } = splitEnvPrefix(piece.text);
    const cd = cdTarget(rest);
    if (cd !== undefined) {
      directory = resolve(cd);
      draft.paths.push(directory);
      continue;
    }
    for (const redirect of redirectTargets(rest)) target(redirect);
    // A test run reads its files; only its redirects write.
    if (isTestCommandPiece(rest)) continue;
    const words = shellWords(rest);
    if (words[0] === "sudo") words.shift();
    const head = WRITER_HEAD.exec(rest)?.[1];
    if (NESTED_SHELL.test(rest)) {
      draft.unwitnessed = true; // `bash -c '…'`, `eval …`: a command line this reading never parses
    } else if (FIXER_WRITE.test(rest)) {
      // A fixer is witnessed only over files it names; a script's targets are never named.
      const operands = /^(?:npm|pnpm|yarn|bun)\s/u.test(rest)
        ? []
        : words.filter((word) => !word.startsWith("-") && !FIXER_COMMAND_WORD.test(word));
      if (operands.length === 0) draft.unwitnessed = true;
      for (const operand of operands) target(operand);
    } else if (FORMATTER_WRITE.test(rest)) {
      draft.paths.push(...pathLikeTokens(rest).map(resolve));
    } else if (head !== undefined && /\$\(|`/u.test(rest)) {
      draft.unwitnessed = true; // a writer fed a command substitution
    } else if (head === "git") {
      gitWrites(draft, words, target);
    } else if ((head === "xargs" && XARGS_WRITER.test(rest)) || (head === "find" && FIND_WRITE.test(rest))) {
      draft.unwitnessed = true; // paths from stdin or a tree walk
    } else if ((head === "tar" && !/^-?[a-zA-Z]*t/u.test(words[1] ?? "")) || (head === "unzip" && !words.includes("-l"))
      || head === "patch" || head === "rsync" || (head === "wget" && !words.some((word) => /^-[a-zA-Z]*O$/u.test(word)))) {
      draft.unwitnessed = true; // an archive, a patch, a mirror or a URL names no path
    } else if (head === "wget" || head === "curl") {
      const output = words.findIndex((word) => /^(?:-[a-zA-Z]*[oO]|--output)$/u.test(word));
      if (output >= 0 && words[output]!.endsWith("O") && head === "curl") draft.unwitnessed = true; // curl -O: remote name
      else if (output >= 0 && words[output + 1] !== undefined && words[output + 1] !== "-") target(words[output + 1]!);
    } else if (head !== undefined && IN_PLACE_FLAG[head] !== undefined) {
      if (IN_PLACE_FLAG[head]!.test(` ${rest}`)) for (const file of inPlaceEditTargets(words)) target(file);
    } else if (head === "dd") {
      for (const word of words) if (word.startsWith("of=")) target(word.slice(3));
    } else if (head === "mkdir") {
      draft.paths.push(...words.slice(1).filter((word) => !word.startsWith("-")).map(resolve));
    } else if (head !== undefined && head !== "xargs" && head !== "find" && head !== "tar" && head !== "unzip") {
      const recursive = head !== "tee" && head !== "touch" && words.some((word) => /^-[a-zA-Z]*[rRa]|^--recursive$|^--archive$/u.test(word));
      const operands = words.slice(1).filter((word, index, list) =>
        !word.startsWith("-") && !/^-(?:s|m|o|g|t|S)$/u.test(list[index - 1] ?? ""));
      for (const operand of operands) target(operand, recursive);
    } else if (INLINE_CODE_WRITE.test(rest)) {
      const literals = [...rest.matchAll(/'([^'\n]*)'|"([^"\n]*)"/gu)].map((match) => match[1] ?? match[2] ?? "");
      if (INLINE_CODE_WALK.test(rest) || literals.length === 0 || literals.some((literal) => /[*?[\]]/u.test(literal))) draft.unwitnessed = true;
      draft.paths.push(...[...literals.filter((literal) => literal.length > 0 && !/\s/u.test(literal)), ...pathLikeTokens(rest)].map(resolve));
    } else {
      draft.paths.push(...pathLikeTokens(rest).map(resolve));
    }
  }
  return draft;
}
