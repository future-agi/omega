/**
 * Whether a text that comes to Omega was written by the person or stands in the open folder. Somebody else's text can tell
 * Omega what to write, so a long change is allowed from its beginning only while no other text stands in the chat
 * (edit-yes.ts). What is the folder's own is named here, and everything else counts as somebody else's: a list of the ways in
 * which other text can come would never be full.
 */
import path from "node:path";
import type { ToolCall } from "@omega/core";
import { ownField, regExpMatch, regExpMatchAll, regExpReplace, regExpTest } from "../own-fields.js";
import { placeIn, realPlace } from "./looking-commands.js";

/** Omega's own tools that bring what stands in a file, or change one, or only say what Omega did. */
const READS = /^(?:file_(?:read|list)|read_file|find_files|file_search|grep)$/u;
const CHANGES = /^(?:file_(?:write|delete|move)|edit_file)$/u;
const SAYS_WHAT_IT_DID = /^(?:remember|plan_task_tree|.*_status)$/u;
const RUNS = /^(?:shell|terminal_exec)$/u;
/** What looks for a text in many files, and what lists names. */
const SEARCHES = /\b(?:rg|e?grep|fgrep|file_search)\b/u;
const LISTS = /\b(?:find|ls|tree|du|file_list|find_files)\b/u;
/** A call in a program that people look for: no file. In a hit in a file of that name the number of the line stands behind it. */
const CONSOLE_LOG = /\bconsole\\?\.log(?!:\d|\s*(?:$|[;|&>]))/gu;
const withoutCalls = (looks: string, text: string): string =>
  regExpTest(SEARCHES, looks) ? regExpReplace(text, CONSOLE_LOG, "") : text;
/** The names of the files in what `git diff` says. */
const CHANGED_FILE = /^diff --git .*$/gmu;

/** Folders with text of other people in them: packages, and what a program or a download has put there. */
const PACKAGES =
  "node_modules|bower_components|jspm_packages|site-packages|vendor|third[_-]party|external|deps|elm-stuff|pods|carthage|\\.yarn|\\.pnpm|\\.cargo|\\.terraform|\\.tox|\\.?venv|\\.git|\\.omega-artifacts";
const FILLED = "logs|tmp|temp|downloads|\\.next";
const named = (folders: string, then: string): RegExp =>
  new RegExp(`(?:^|[\\s"'=:({,/\\\\])(?:${folders})${then}`, "iu");
/** One of these folders, and a path that goes on in one. */
const OF_OTHERS = named(`${PACKAGES}|${FILLED}`, "(?:[/\\\\]|\\s|[\"')},:]|$)");
const IN_A_PACKAGE = named(PACKAGES, "[/\\\\]+[^\\s\"'/\\\\]");
const IN_A_FILLED_ONE = named(FILLED, "[/\\\\]+[^\\s\"'/\\\\]");
/** Files that are seldom written in a folder of code: mail, documents, archives, databases, pictures. */
const DOCUMENT =
  /\.(?:pdf|docx?|xlsx?|pptx?|od[pst]|rtf|epub|eml|msg|mbox|ics|vcf|vtt|srt|har|zip|rar|tar|t?gz|bz2|xz|7z|db|sqlite3?|png|jpe?g|gif|webp|heic|mp4|mov|webm|mp3|wav|min\.js)(?![\w-]|\.\w)/iu;
/** What visitors of a server and other people have sent: its logs, also older ones (`access.log.1`), and data. `Math.log(` is no file. */
const COLLECTED =
  /\.(?:csv|tsv|jsonl|ndjson|sql|out)(?![\w-]|\.\w|[(`])|\.log(?![\w(]|[.-]\w[\w.-]{0,40}\()|(?:^|[\s"'=/\\])(?:access|error)_log(?![\w-]|\()/iu;
/** Lock files with sentences of the packages' authors, and a pattern that such a file fits. */
const LOCK =
  /(?:^|[\s"'=:/\\])(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|composer\.lock|poetry\.lock)(?!\w)|[*?][\w.-]*\.(?:json|yaml|lock)(?!\w)/iu;
const ADDRESS = /\b[a-z][a-z0-9+.-]*:\/\/|\bgit@/iu;
/** A path that leaves the folder: from the root, from home, or upwards. */
const LEAVES =
  /(?:^|[\s"'`=(<>{},;|&:])(?:~|\/(?!dev\/null\b)|[a-z]:[/\\])|(?:^|\s)-\w+\/|(?:^|[^\w.])\.\.(?:[/\\]|["'\s)};]|$)/iu;
const isElsewhere = (text: string): boolean =>
  [OF_OTHERS, DOCUMENT, COLLECTED, LOCK, ADDRESS, LEAVES].some((sign) => regExpTest(sign, text));

/** With one of these a line does not say what it reads or runs. */
const UNCLEAR = /[$`<\\]|\b(?:xargs|eval|source|exec|sudo|env)\b/u;
/** Outside quotes: a line in a line, and a pattern for names that is more than `*.ts`. It can stand for a folder or a mail. */
const UNCLEAR_OUTSIDE_TEXTS = /[()]|(?:[*?{]|\[(?!\s))(?![\w.-]*\.\w+(?:[\s;|&]|$))/u;
/** A search whose places are cut off: nobody sees then where its hits stand. */
const HIDES_PLACES = /\b(?:rg|e?grep|fgrep)\b[^;&]*\|\s*(?:cut|sed|tr)\b/u;
const TEXT = /"[^"]*"|'[^']*'/gu;
/** Lines to print or to leave out, and one word for another. sed can also start programs. */
const PLAIN_SED = /^(?:\d+(?:,\d+)?[pd]|s([/|#,])(?:(?!\1).)*\1(?:(?!\1).)*\1[gip\d]*)$/u;

const TOOL =
  "(?:tsc|eslint|prettier|biome|vitest|jest|mocha|ava|stylelint|oxlint|pytest|mypy|ruff|black|flake8)";
const OPTIONS = "(?:\\s+--?[\\w-]+(?:=\\S+)?)*";
/** One command of a line. Its words name no place elsewhere; that is looked at before. A text is `Q` here, one for sed `S`. */
const OWN_COMMANDS: readonly RegExp[] = [
  "(?:ls|pwd|cat|head|tail|nl|wc|uniq|cut|tr|stat|file|du|diff|cmp|test|\\[|tree|basename|dirname|echo|printf|true|false|date|sleep|mkdir|rmdir|touch|rm|mv|cp|chmod|which)(?:\\s|$)",
  "cd\\s+[^-\\s]", // without a folder it goes home
  "sed(?:\\s+-[\\w.]+)*\\s+S(?=\\s|$)(?!.*\\s-)",
  "sort(?=\\s|$)(?!.*--)",
  // No links to follow, no program to start, and each hit with its place.
  "rg(?=\\s)(?!.*\\s(?:-\\w*[IL]|--(?:pre|no-f|fo)))",
  "(?:e?grep|fgrep)(?=\\s)(?!.*\\s(?:-\\w*[hR]|--(?:no-f|deref)))",
  "find(?=\\s|$)(?!.*\\s-(?:exec|ok))",
  // Another branch, a commit or a remote can be somebody else's, so behind `diff` files stand only after `--`.
  "git(?:\\s+(?:--no-pager|--no-optional-locks|-C\\s+\\.))*\\s+(?:(?:status|add|init|rm|mv|ls-files)(?:\\s|$)|commit(?=\\s|$)(?!.*\\s-(?:\\w*[cC]|-(?:re|fix|sq)))|restore(?:\\s+--staged|\\s+--|\\s+[^-\\s]\\S*)+$|diff(?:\\s+(?:--?\\w[\\w-]*(?:=\\S+)?|HEAD))*(?:\\s+--\\s.*)?$)",
  "(?!npx|bunx|pnpx)[\\w.-]+\\s+(?:-V|--version)$",
  `(?:(?:npx|bunx)(?:\\s+--no-install)?\\s+|(?:npm|pnpm|yarn|bun)\\s+)?${TOOL}(?:\\s|$)`,
  `(?:npm|pnpm|yarn|bun)${OPTIONS}\\s+(?:run${OPTIONS}\\s+)?(?:(?:test|lint|format)(?::[\\w:-]+)?|t|build|typecheck|type-check|types|check|fmt)(?:\\s|$)`,
  "node\\s+--(?:test|check)(?:\\s|$)",
  "python3?\\s+-m\\s+(?:pytest|unittest|mypy|ruff|compileall|py_compile)(?:\\s|$)",
  "(?:go\\s+(?:test|build|vet|fmt)|cargo\\s+(?:test|build|check|clippy|fmt)|dotnet\\s+(?:test|build)|make\\s+(?:test|build|lint|check))(?:\\s|$)",
].map((form) => new RegExp(`^(?:${form})`, "u"));

const LONGEST_LINE = 4_000;

/** Every command of the line stands there in plain words, is one of these, and names nothing elsewhere. */
function isOwnLine(line: string): boolean {
  if (
    line.length > LONGEST_LINE ||
    regExpTest(UNCLEAR, line) ||
    isElsewhere(withoutCalls(line, line))
  )
    return false;
  const withoutTexts = regExpReplace(line, TEXT, (text: string) =>
    regExpTest(PLAIN_SED, text.slice(1, -1)) ? "S" : "Q",
  );
  if (regExpTest(UNCLEAR_OUTSIDE_TEXTS, withoutTexts) || regExpTest(HIDES_PLACES, withoutTexts))
    return false;
  const withoutFiles = regExpReplace(withoutTexts, /\d?>{1,2}\s*(?:&\d|[^\s;|&]+)/gu, " ");
  const commands = withoutFiles
    .split(/&&|\|\||[;|&\n]/u)
    .map((one) =>
      regExpReplace(one.trim(), /^(?:(?:CI|TZ|NODE_ENV|NO_COLOR|FORCE_COLOR)=\S*\s+)+/u, ""),
    )
    .filter((one) => one !== "");
  return (
    commands.length > 0 &&
    commands.every((one) => OWN_COMMANDS.some((form) => regExpTest(form, one)))
  );
}

/** The line that a call runs. One that starts a program without a shell has its words apart. */
function lineOf(given: unknown): string | undefined {
  const [command, args = [], stdin] = ["command", "args", "stdin"].map((name) =>
    ownField(given, name),
  );
  if (typeof command !== "string" || stdin !== undefined || !Array.isArray(args)) return undefined;
  if (!args.every((one) => typeof one === "string" && !one.includes("'"))) return undefined;
  const words = (args as readonly string[]).map((one) =>
    regExpTest(/^[\w@%+=:,./-]+$/u, one) ? one : `'${one}'`,
  );
  return [command, ...words].join(" ");
}

/** `text` without the name of the open folder in front of a path in it. A neighbour with a longer name keeps its own. */
function fromTheFolder(text: string, root: string | undefined): string {
  if (root === undefined || root.length < 2) return text;
  return text
    .split(root)
    .reduce(
      (before, after) =>
        before + (regExpTest(/^(?:[/\\\s"'`;)&|]|$)/u, after) ? "." : root) + after,
    );
}

/** Whether one of these names is a link in the folder that leads out of it, or to something of others. */
function isLinkElsewhere(names: readonly string[], start: string, root: string): boolean {
  const folder = realPlace(root);
  let at = start;
  return names.some((name, index) => {
    const place = path.resolve(at, name);
    if (names[index - 1] === "cd") at = place;
    const real = realPlace(place);
    const inside = folder === undefined || real === undefined ? undefined : placeIn(folder, real);
    return inside === undefined || isElsewhere(inside);
  });
}

function* textsIn(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (typeof value === "object" && value !== null)
    for (const one of Object.values(value)) yield* textsIn(one);
}

/** Whether what `call` brought was written in the open folder `root`. */
export function isOfTheFolder(
  { name, arguments: given }: Pick<ToolCall, "name" | "arguments">,
  root: string | undefined,
  result?: unknown,
): boolean {
  if (regExpTest(SAYS_WHAT_IT_DID, name)) return true;
  const line = regExpTest(RUNS, name) ? lineOf(given) : undefined;
  if (line === undefined && !regExpTest(READS, name) && !regExpTest(CHANGES, name)) return false;
  if (line !== undefined && !isOwnLine(fromTheFolder(line, root))) return false;
  // What stands in a file that Omega writes says nothing about where a text comes from.
  const places = regExpTest(READS, name)
    ? [...textsIn(given)]
    : [...textsIn(["path", "from", "to", "cwd"].map((key) => ownField(given, key)))];
  const looks = line ?? name;
  if (places.some((place) => isElsewhere(withoutCalls(looks, fromTheFolder(place, root)))))
    return false;
  if (root !== undefined) {
    const cwd = ownField(given, "cwd");
    const said = withoutCalls(looks, line ?? "");
    const words = (regExpMatch(said, /"[^"]*"|'[^']*'|[^\s;|&<>"'=]+/gu) ?? [])
      .map((word) => regExpReplace(word, /^["']|["']$/gu, ""))
      .filter((word) => word !== "/dev/null");
    if (isLinkElsewhere(places, root, root)) return false;
    if (isLinkElsewhere(words, path.resolve(root, typeof cwd === "string" ? cwd : "."), root))
      return false;
  }
  // A search through the whole folder goes through its packages and its mails too, and says so in what it found.
  const found = [...textsIn(result)];
  if (regExpTest(/\bgit\b.*\bdiff\b/u, looks)) {
    const changed = found.flatMap((text) => regExpMatch(text, CHANGED_FILE) ?? []);
    if (changed.some((file) => isElsewhere(file))) return false;
  }
  const isSearch = regExpTest(SEARCHES, looks);
  if (!isSearch && !regExpTest(LISTS, looks)) return true;
  const signs = isSearch
    ? [IN_A_PACKAGE, IN_A_FILLED_ONE, DOCUMENT, COLLECTED, LOCK]
    : [IN_A_PACKAGE];
  return !found.some((text) => signs.some((sign) => regExpTest(sign, withoutCalls(looks, text))));
}

/** A message this long was pasted, and nobody knows who wrote it. */
const LONGEST_TYPED = 4_000;
const MOST_TYPED_LINES = 40;
/** Files that a message names with `@`: their text goes along with it, and no tool brings it. */
const MENTIONED = /(?:^|\s)@(?:"[^"]+"|\S+)/gu;

/** Whether a message of the person takes somebody else's text along. */
export function bringsTextAlong(message: string): boolean {
  if (message.length > LONGEST_TYPED || message.split("\n").length > MOST_TYPED_LINES) return true;
  return (regExpMatch(message, MENTIONED) ?? []).some((one) =>
    isElsewhere(one.trim().slice(1).replace(/^"|"$/gu, "")),
  );
}

/** How Omega puts a file that was named, pinned or marked in an editor into a request (input-workflow.ts, context-files.ts). */
const FILE_IN_REQUEST = /<(?:pinned-)?(?:file|dir|selection) path="([^"\n]*)"/gu;
/** And what a hook says (lifecycle-hooks.ts): the output of any program. */
const OF_A_HOOK = /^(?:Context from \w+ hook|Stop hook vetoed ending this turn):/u;

/** Whether a row of a request holds somebody else's text that no tool brought. */
export function holdsTextOfOthers(row: string, root: string | undefined): boolean {
  if (regExpTest(OF_A_HOOK, row)) return true;
  const files = regExpMatchAll(row, FILE_IN_REQUEST).map(([, file = ""]) => file);
  return (
    files.some((file) => isElsewhere(fromTheFolder(file, root))) ||
    (root !== undefined && isLinkElsewhere(files, root, root))
  );
}
