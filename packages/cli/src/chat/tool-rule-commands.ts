/** The commands of a tool call, for the `tools.deny` and `tools.ask` rules of the managed settings and of a permission profile. */
import path from "node:path";
import {
  builtInToolCallName,
  commandsStartedBy,
  commandsWrittenIn,
  parseYouTubeVideoId,
  terminalExecSpawnArgv,
  type CommandsForRules,
  type JsonObject,
  type LocalSandbox,
  type ToolAnnotations,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import type { PermissionProfile } from "./permission-profiles.js";
import {
  type CallAddress,
  type CallFile,
  callAddress,
  callFile,
  evaluateManagedToolPolicy,
  EDIT_TOOLS,
  isAboutFilesOf,
  isFileOfRule,
  isPageTool,
  loadManagedSettings,
  type ManagedPolicyDecision,
  type ManagedToolPolicy,
  matchesPolicyPattern,
  patternNamed,
  namesACommand,
  NOT_READ_TO_ITS_END,
  placesNamed,
  readToolRule,
} from "./managed-settings.js";
import { withPlainProgramNames } from "./program-names.js";
import {
  filesChangedByText,
  filesNamedBy,
  foldersReadThrough,
  foundBelow,
  holds,
  holdsTooMany,
  isIn,
  isThere,
  lookedOnce,
  onlyUses,
  placesFindGoesPast,
  reachOf,
  type SoftReach,
  segmentsOf,
  shortLine,
} from "./rule-places.js";
import { terminalExecPlanOf } from "./terminal-exec-plan.js";
import { commandLineFromArgs, stringField } from "./utils.js";
import { extractWebFetchTargets } from "./web-fetch-egress-gate.js";

const SHELL_TOOL = "shell";
/** The shell that a line is read for. Which one Omega starts it with changes nothing here. */
const SHELL = "bash";

type Policies = readonly (ManagedToolPolicy | undefined)[];

/** Whether one of them denies or asks. Without such a rule no command line has to be read. */
function denyOrAsk(policies: Policies): boolean {
  return policies.some((policy) => (policy?.deny?.length ?? 0) + (policy?.ask?.length ?? 0) > 0);
}

/** The addresses that a call of `toolName` goes to, one for each page; none for a tool that reads no page. */
function readAddresses(toolName: string, args: unknown): readonly CallAddress[] {
  if (SHELL_NAMES.includes(toolName))
    return addressesOfLine(asRead(commandLineFromArgs(args as JsonObject)));
  const opens =
    toolName === "browser_open" ? "url" : toolName === "browser_read_record" ? "href" : undefined;
  if (opens !== undefined) {
    const url = stringField(args as JsonObject, opens);
    return url === undefined ? [] : [callAddress(url)];
  }
  if (!isPageTool(toolName)) return [];
  if (toolName === "fetch_url") return [callAddress(stringField(args as JsonObject, "url") ?? "")];
  const urls = extractWebFetchTargets(toolName, args).map(({ rawUrl }) => rawUrl);
  const page = toolName === "video_transcript" ? youTubePage(urls[0] ?? "") : undefined;
  return [...new Set([...urls, ...(page === undefined ? [] : [page])])].map(callAddress);
}

/** Commands that only keep the text of a here-document, or send it as a message. Every other one may read it as a list of files, addresses or commands. */
const ONLY_KEEPS =
  /^[\s({]*(?:(?:then|do|else|sudo)\s+)*(?:(?:cat|tee|wc|sort)(?:\s[^$`]*)?$|git\s+(?:-\S+\s+)*(?:commit|tag|notes)\s|(?:gh|hub|glab)\s)/u;
const MOST_WRITTEN = 20;
/** Whether a text that goes into a file is run behind it: `cat > s.sh <<EOF … EOF`, then `bash s.sh`. */
function isRunLater(front: string, later: string): boolean {
  const [, file] = /(?:>{1,2}\s*|\btee\s+(?:-a\s+)?)["']?([^\s"';|&<>]{1,300})/u.exec(front) ?? [];
  const name = file === undefined ? "" : path.posix.basename(file);
  if (name === "" || !later.includes(name)) return false;
  if (later.length > IN_FRONT) return true;
  const written = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(
    `(?:(?:^|[\\s;&|(/])(?:[a-z]*sh|python[\\d.]*|node|ruby|perl|php|bun|deno|tsx|source|\\.|make|g?awk)\\s(?:[^;&|\\n]*[\\s/])?|(?:^|[;&|(\\n])\\s*\\S*/)${written}(?=[\\s;&|)]|$)`,
    "u",
  ).test(later);
}
const HERE_BEGINS = /<<-?[ \t]*(["']?)([\w.-]+)\1/gu;
/** How far in front of a here-document is read what it is given to. */
const IN_FRONT = 2_000;
/** The text of a here-document that goes into a file is left out. One walk over the line, however long it is. */
function withoutHereTexts(line: string): string {
  if (!line.includes("<<")) return line;
  const kept: string[] = [];
  const neverEnds = new Set<string>();
  let from = 0;
  let seen = 0;
  for (const begins of line.matchAll(HERE_BEGINS)) {
    const [all, , end] = begins;
    const at = begins.index;
    if (at < from || neverEnds.has(end!)) continue;
    const lineEnds = line.indexOf("\n", at);
    if (lineEnds < 0) break;
    if (end!.includes("-")) throw new RuleNotRead(END_WORD_NOT_READ);
    const ends = new RegExp(`\\n[ \\t]*${end!.replace(/\./gu, "\\.")}(?=\\n|$)`, "gu");
    ends.lastIndex = lineEnds;
    const close = ends.exec(line);
    if (close === null) {
      neverEnds.add(end!);
      continue;
    }
    const before = line
      .slice(Math.max(from, at - IN_FRONT), at)
      .split(/[\n;&|]/u)
      .at(-1)!;
    const behind = line.slice(at + all.length, lineEnds);
    const isKept =
      (seen += 1) <= MOST_WRITTEN &&
      ONLY_KEEPS.test(before) &&
      !behind.includes("|") &&
      !isRunLater(before + behind, line.slice(ends.lastIndex));
    if (isKept) kept.push(line.slice(from, at), behind);
    else kept.push(line.slice(from, ends.lastIndex));
    from = ends.lastIndex;
  }
  return kept.join("") + line.slice(from);
}
const MESSAGE =
  /(\s(?:-[a-zA-Z]*m|--message|--body|--title|--notes)(?:=|\s+|(?=["'])))(?:"(?:[^"\\]|\\[\s\S])*"|'[^']*')/gu;
/**
 * A command line without what it only says: the text of a here-document that goes into a file, the message of a commit, the words of `echo`. A file
 * or an address in there is neither read nor asked for. What another command takes over stays.
 */
function withoutTexts(line: string): string {
  const short = withoutHereTexts(line);
  const said = /^[^\S\n]*(?:git|gh|hub|glab)\s/mu.test(short)
    ? short.replace(MESSAGE, "$1x")
    : short;
  if (/[|`]|\$\(/u.test(said.replace(/\|\|/gu, ";"))) return said;
  return said.replace(
    /((?:^|[;&\n])[^\S\n]*(?:echo|printf)\s)(?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|[^;&<>\n"'])*/gu,
    "$1",
  );
}

/** A word of the shell with quotes or `\\` in it. */
const IN_PIECES = /(?:[^\s'"\\;|&()<>`$]|\$?'[^']*'|"[^"$`]*"|\\[^\n])+/gu;
const PLAIN = /^[\w./@:+,%~=*?[\]{}#^-]*$/u;
const ESCAPED = /\\(?:x([\da-f]{1,2})|u([\da-f]{1,4})|([0-7]{1,3})|([\s\S]))/giu;
/** `.e""nv`, `.e\\nv` and `$'\\x2eenv'` are the name `.env`. A word that needs its quotes keeps them. */
function withWholeNames(line: string): string {
  if (!/['"\\]/u.test(line)) return line;
  const isWindows = process.platform === "win32"; // there `\\` stands between folders
  return line.replace(IN_PIECES, (word) => {
    if (!/['"\\]/u.test(word)) return word;
    const name = word.replace(
      /\$'([^']*)'|'([^']*)'|"([^"]*)"|\\([^\n])/gu,
      (all, coded?: string, single?: string, double?: string, one?: string) =>
        coded !== undefined
          ? coded.replace(
              ESCAPED,
              (_, hex?: string, unicode?: string, octal?: string, sign = "") =>
                (hex ?? unicode)
                  ? String.fromCharCode(Number.parseInt((hex ?? unicode)!, 16))
                  : octal === undefined
                    ? sign
                    : String.fromCharCode(Number.parseInt(octal, 8)),
            )
          : one === undefined
            ? (single ?? double ?? "")
            : isWindows
              ? all
              : one,
    );
    return PLAIN.test(name) ? name : word;
  });
}
const GIVES_VALUE = /(?:^|[\s;&|(])([A-Za-z_]\w{0,60})=([^\s;&|()<>`$"']{1,500})(?=$|[\s;&|)])/gu;
const TAKES_VALUE = /\$(?:(\w{1,60})(?!\w)|\{(\w{1,60})(?::?[-=]([^{}$`]{0,500}))?\})/gu;
/** `H=example.com; curl https://$H/`: a value that the line gives itself is known. */
function withOwnValues(line: string): string {
  if (!line.includes("$")) return line;
  const values = new Map([...line.matchAll(GIVES_VALUE)].map(([, name, value]) => [name!, value!]));
  let room = line.length + 20_000;
  return line.replace(TAKES_VALUE, (all, bare?: string, inBrackets?: string, other?: string) => {
    const value = values.get((bare ?? inBrackets)!) ?? other;
    if (value === undefined || value.length > room) return all;
    room -= value.length;
    return value;
  });
}
const lastRead = new Map<string, string>();
/** The line as the rules about files and addresses read it. */
function asRead(line: string): string {
  const known = lastRead.get(line);
  if (known !== undefined) return known;
  const read = shortLine(withOwnValues(withWholeNames(withoutTexts(line))));
  if (lastRead.size >= 4) lastRead.clear();
  lastRead.set(line, read);
  return read;
}

/** Programs that take a host without `https://`. */
const LOGS_IN = /(?:^|[\s;&|(/])(?:ssh|scp|sftp|rsync|mosh|sshfs|ftp)(?=\s)/u;
const READS_PAGES =
  /(?:^|[\s;&|(/])(?:curl|wget|httpie|https?|xh|aria2c|lynx|w3m|links|nc|ncat|netcat|telnet)(?=\s)/u;
const REACHES =
  /(?:^|[\s;&|(/])(?:curl|wget|httpie|https?|xh|aria2c|lynx|w3m|links|nc|ncat|netcat|telnet|ssh|scp|sftp|rsync|ftp|ping|git|openssl|socat|(?:docker|podman|nerdctl)\s+(?:pull|push|run|login|search)|skopeo)(?=\s)/u;
/** Parts of a line that only say or look for an address. */
const ONLY_SAYS =
  /^\s*(?:echo|printf|grep|rg|git\s+(?:add|commit|tag|log|show|diff|grep|status|blame))(?=\s|$)/u;
/** The addresses that a command line goes to, as far as they stand in it. */
function addressesOfLine(line: string): readonly CallAddress[] {
  const isWhole = /[|`]|\$\(/u.test(line.replace(/\|\|/gu, ";")); // what one part says, another can take
  const parts = isWhole ? [line] : segmentsOf(line).filter((part) => !ONLY_SAYS.test(part));
  return parts
    .flatMap((part) => {
      const written = [
        ...(part
          .replace(/\b(https?):\/(?=[^\s/])/giu, "$1://") // curl takes one `/`, too
          .match(/\b[a-z][a-z+.-]{0,20}:\/\/[^\s'"`;|&()<>\\]+/giu) ?? []),
        ...Array.from(
          part.matchAll(/\/dev\/(?:tcp|udp)\/([^\s/'"`;|&()<>]+)/gu),
          ([, host]) => `http://${host}/`,
        ),
      ];
      const hosts = REACHES.test(part)
        ? part
            .split(/[\s'"`;|&()<>=]+/u)
            .filter((word) => !word.includes("://"))
            .map((word) =>
              /^(?:[\w.+-]+@)?((?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,}|localhost|\p{L}[\p{L}\p{N}-]*(?=:\d{2,5}(?:[/?#]|$)))(?=[:/?#]|$)(.*)$/iu.exec(
                word,
              ),
            )
            // `git config user.email me@example.com`: a mail address is a host only for a program that logs in there.
            .filter((found) => found?.[2] !== "" || !found[0].includes("@") || LOGS_IN.test(part))
            // `docker pull node:20` names no computer.
            .filter((found) => /[.]|^localhost$/iu.test(found?.[1] ?? "") || READS_PAGES.test(part))
            .flatMap((found) =>
              found === null ? [] : [`http://${found[1]}${found[2]!.replace(/^:(?!\d)/u, "/")}`],
            )
        : [];
      return [...written, ...hosts];
    })
    .map((url) => callAddress(url))
    .filter(({ host }) => host !== undefined);
}

/** Where the words of a video are read, for every way to write its address: `https://youtu.be/ID` is asked at www.youtube.com. */
export function youTubePage(url: string): string | undefined {
  try {
    return `https://www.youtube.com/watch?v=${parseYouTubeVideoId(url)}`;
  } catch {
    return undefined;
  }
}

/** A call as the rules see it. `root`: the folder that its paths start from. */
export type RuledCall = Pick<Call, "toolName" | "arguments"> & {
  readonly root?: string | undefined;
};

/** The files and folders that a call names, whatever the tool calls the argument: one that moves a file has two, and a search can name them in `glob`. */
function filesOfCall(call: RuledCall): readonly CallFile[] {
  const { toolName, arguments: args } = call;
  const given = (name: string): readonly string[] => {
    const written = stringField(args, name);
    return written === undefined || written === "" ? [] : [written];
  };
  const [folder] = given("path");
  const looksFor = given(
    toolName === "find_files" ? "name" : toolName === "workspace_glob" ? "pattern" : "glob",
  );
  const files = [
    ...["path", "from", "to"].flatMap(given),
    ...looksFor.flatMap((one) => (folder === undefined ? [one] : [one, `${folder}/${one}`])),
  ];
  return files.map((one) => callFile(one, ownField(call, "root")));
}

/** The call as the gate gets it. */
interface Call {
  readonly toolName: string;
  readonly arguments: JsonObject;
  readonly annotations?: ToolAnnotations | undefined;
}

/**
 * Every command that a call starts; undefined where the call runs none, or no rule denies or asks. `sandbox` runs the commands of
 * Omega's own tools and says which variables they get. Which ones a command of another tool gets is not known,
 * nor where the sandbox cannot say (a test double).
 */
async function readCommands(
  call: Call,
  policies: Policies,
  sandbox: Partial<Pick<LocalSandbox, "environmentOf">>,
  root: string = process.cwd(),
): Promise<CommandsForRules | undefined> {
  if (commandLineFromArgs(call.arguments) === "" || !denyOrAsk(policies)) return undefined;
  return commandsStartedByCall(call, sandbox, root);
}

/** The same for a call that carries a command, whatever the rules say. */
export async function commandsStartedByCall(
  call: Call,
  sandbox: Partial<Pick<LocalSandbox, "environmentOf">>,
  root: string = process.cwd(),
): Promise<CommandsForRules> {
  const line = commandLineFromArgs(call.arguments);
  // `terminal_exec` starts a program with its arguments where the text needs no shell. Every other tool gets a line.
  const plan = call.toolName === "terminal_exec" ? terminalExecPlanOf(call.arguments) : undefined;
  const stdin = stringField(call.arguments, "stdin");
  return commandsStartedBy({
    argv: plan === undefined ? [SHELL, "-lc", line] : terminalExecSpawnArgv(plan, SHELL),
    ...(plan === undefined ? { line } : plan.kind === "shell" ? { line: plan.line } : {}),
    cwd: path.resolve(root, stringField(call.arguments, "cwd") ?? "."),
    env: builtInToolCallName(call) === undefined ? {} : (sandbox.environmentOf?.({}) ?? {}),
    ...(stdin === undefined ? {} : { stdin }),
  });
}

const MOST_FORMS = 32;
const SAYS_WHICH =
  /\$\(\s*(?:command\s+-v|which|type\s+-[pP])\s+([\w.+-]+)\s*\)|`\s*(?:command\s+-v|which|type\s+-[pP])\s+([\w.+-]+)\s*`/gu;
/**
 * The commands as a rule is likely to have them too: `git push` for `git -C . push`, and `npm publish` for `/usr/bin/npm publish` and for
 * `$(command -v npm) publish`. Where another command says which program starts, nobody can say it from the line.
 */
function asRulesSay({ commands, unread }: CommandsForRules, line?: string): CommandsForRules {
  const known =
    line === undefined
      ? commands
      : [line.replace(SAYS_WHICH, "$1$2"), ...linesHandedOn(line)].flatMap(
          (one) => commandsWrittenIn(one).commands,
        );
  // So core writes a program that another command names; `$(npm bin)/eslint` has its name at the end.
  const isUnread = unread || known.some((command) => /^\$\(…\)(?=\s|$)/u.test(command));
  const forms = new Set([...commands, ...known]);
  // What `npx npm publish` starts comes behind it, so it is read in the same way.
  const toRead = [...forms];
  for (let next = 0; next < toRead.length; next += 1) {
    if (next > MOST_COMMANDS) return { commands: [...forms], unread: true };
    const [first = "", ...rest] = toRead[next]!.split(/\s+/u);
    const program = first.slice(first.search(/[^\\/]*$/u));
    for (const started of [...startedBy(program, rest), ...byOtherName(program, rest)])
      if (!forms.has(started)) {
        forms.add(started);
        toRead.push(started);
      }
    const words = program === "npm" ? [npmCommand(rest[0]), ...rest.slice(1)] : rest;
    forms.add([program, ...words].join(" ").trimEnd());
    // Behind its options; one that has a value is read both ways.
    for (let at = 0; at < words.length && at < MOST_FORMS; at += 1) {
      const isOption = words[at]!.startsWith("-");
      if (!isOption && (at === 0 || !words[at - 1]!.startsWith("-"))) break;
      forms.add([program, ...words.slice(at + 1)].join(" "));
    }
  }
  return { commands: [...forms], unread: isUnread };
}
/** More commands than this are not held against each rule. */
const MOST_COMMANDS = 5_000;
const STARTS_OTHERS = /^(?:npx|bunx|pnpx|corepack|uvx)$/u;
const STARTS_WITH = new Map([
  ["npm", /^(?:exec|x)$/u],
  ["pnpm", /^(?:exec|dlx)$/u],
  ["yarn", /^(?:exec|dlx|run)$/u],
  ["bun", /^x$/u],
  ["pipx", /^run$/u],
]);
/** The command that such a program starts: `npm publish` for `npx --yes npm publish`. An option can have a value, so it is read both ways. */
function startedBy(program: string, words: readonly string[]): readonly string[] {
  const at = STARTS_OTHERS.test(program)
    ? 0
    : STARTS_WITH.get(program)?.test(words[0] ?? "") === true
      ? 1
      : undefined;
  if (at === undefined) return [];
  const found: string[] = [];
  for (let next = at; next < words.length && next < at + 8; next += 1) {
    if (words[next]!.startsWith("-")) continue;
    found.push(words.slice(next).join(" "));
    if (words[next - 1]?.startsWith("-") !== true) break;
  }
  return found;
}
/** `node …/npm-cli.js publish` is npm, and `git -c alias.p=push p` is `git push`. */
function byOtherName(program: string, words: readonly string[]): readonly string[] {
  if (program === "node") {
    const name = /(?:^|[\\/])(npm|npx|pnpm|yarn)(?:-cli)?(?:\.[cm]?js)?$/u.exec(
      words[0] ?? "",
    )?.[1];
    return name === undefined ? [] : [[name, ...words.slice(1)].join(" ")];
  }
  if (program !== "git") return [];
  const sends = words.findIndex((word) => /^(?:send-pack|http-push)$/u.test(word));
  if (sends >= 0 && words.slice(0, sends).every((word, at) => word.startsWith("-") || at > 0))
    return [["git push", ...words.slice(sends + 1)].join(" ")];
  const given = words.findIndex((word) => word.startsWith("alias.") && word.includes("="));
  const [name = "", ...value] = (words[given] ?? "").slice("alias.".length).split("=");
  const used = given < 0 ? -1 : words.indexOf(name, given + 1);
  if (used < 0) return [];
  const means = [value.join("="), ...words.slice(given + 1, used), ...words.slice(used + 1)].join(
    " ",
  );
  return [means.startsWith("!") ? means.slice(1) : `git ${means}`];
}
const NPM_COMMANDS =
  "access adduser audit bugs cache ci completion config dedupe deprecate diff dist-tag docs doctor edit exec explain explore find-dupes fund get help help-search hook init install install-ci-test install-test link ll login logout ls org outdated owner pack ping pkg prefix profile prune publish query rebuild repo restart root run-script sbom search set shrinkwrap star stars start stop team test token undeprecate uninstall unpublish unstar update version view whoami".split(
    " ",
  );
/** npm takes the beginning of a command for the command when no other begins so: `npm publi`. */
function npmCommand(word = ""): string {
  const begin = NPM_COMMANDS.filter((one) => one.startsWith(word));
  return word.length > 1 && begin.length === 1 ? begin[0]! : word;
}
const LONGEST_HANDED_ON = 20_000;
/** What a line hands to a shell or to `xargs` as text: `echo 'git push' | sh`, `echo push | xargs git`. */
function linesHandedOn(given: string): readonly string[] {
  if (given.length > LONGEST_HANDED_ON) return [];
  // `xargs git <<< push`
  const line = given.replace(
    /([^;&|\n]*)<<<\s*("[^"\n]*"|'[^'\n]*'|[^\s;&|"']+)/gu,
    "echo $2 | $1",
  );
  if (!line.includes("|")) return [];
  const parts = line.split("|");
  return parts.slice(1).flatMap((part, at) => {
    const [, said] =
      /(?:^|[;&\n(])\s*(?:echo|printf)\s+(?:-\w+\s+)*([^;&\n]*)$/u.exec(parts[at]!) ?? [];
    if (said === undefined) return [];
    const text = said.replace(/['"]/gu, " ").replace(/\\n/gu, "\n").trim();
    if (/^\s*(?:sudo\s+)?(?:\S*\/)?(?:ba|z|da|k)?sh(?=\s|$)/u.test(part)) return [text];
    const [, before] = /^\s*(?:\S*\/)?xargs\s+((?:-\S+\s+(?:\d+\s+)?)*)/u.exec(part) ?? [];
    if (before === undefined) return [];
    const command = part
      .replace(/^\s*\S+\s+/u, "")
      .slice(before.length)
      .split(/[;&\n)]/u)[0]!;
    return [`${command.trim()} ${text}`];
  });
}

/** The commands written in the line of a call, where nothing can be waited for. */
export function commandsWrittenInCall(
  line: string,
  policies: Policies,
): CommandsForRules | undefined {
  return line === "" || !denyOrAsk(policies) ? undefined : commandsWrittenIn(line);
}

/** What a rule decides, and whether it named such a call before rules could see a path, an address and the form of another tool. */
export type RuleOnCall = ManagedPolicyDecision & {
  readonly isNew?: true;
  /** How a command line meets a rule about files. */
  readonly because?: string;
  /** A place in a folder that the line goes through to read it. */
  readonly through?: {
    readonly place: string;
    readonly search: "alone" | "with more" | undefined;
  };
  /** What the line does with `place`, where that is not to show it. */
  readonly by?: SoftReach | "search" | "cut" | undefined;
  readonly place?: string | undefined;
  /** The ask that named the call before, beside a deny that is new. */
  readonly held?: ManagedPolicyDecision;
  /** It stands in `tools.deny` of the person's own profile and only asks about this call. */
  readonly isDeny?: true;
};

/** What the rules of one policy say of this call: of the tool, its command line, its path and the pages that it opens. */
function readRuleOnCall(
  policy: ManagedToolPolicy | undefined,
  call: RuledCall,
  commands: CommandsForRules | undefined = commandsWrittenInCall(
    commandLineFromArgs(call.arguments),
    [policy],
  ),
  /** Of a person's own profile: what the line does with a closed place counts. */
  isOwn = false,
): RuleOnCall {
  if (!denyOrAsk([policy]) && policy?.allow === undefined) return { decision: "defer" };
  const { toolName } = call;
  const line = commandLineFromArgs(call.arguments);
  const file = line === "" ? stringField(call.arguments, "path") : undefined;
  const plain =
    line === ""
      ? file === undefined
        ? undefined
        : path.posix.normalize(file.replaceAll("\\", "/"))
      : withPlainProgramNames(line);
  const decision = evaluateManagedToolPolicy(
    policy,
    toolName,
    line === "" ? file : line,
    plain,
    // A program that is given its arguments one by one gets no line: a `;` in one of them ends nothing.
    commands === undefined
      ? undefined
      : asRulesSay(commands, ownField(call.arguments, "args") === undefined ? line : undefined),
    addressesOfCall(toolName, call.arguments),
    () => filesOfCall(call),
  );
  if (decision.decision === "deny") return decision;
  const denied = ruleOnFiles(policy?.deny, call, "deny", true, isOwn);
  if (denied !== undefined) return denied;
  // What held before holds on, also where a rule that is new names the same call: a job that ran yesterday runs, and one that was refused is refused.
  const before = ruleAsBefore(policy, call, commands);
  if (before.decision === "deny" || before.decision === "ask") return before;
  if (decision.decision === "ask") return { ...decision, isNew: true };
  return ruleOnFiles(policy?.ask, call, "ask") ?? decision;
}
const SHELL_NAMES = ["shell", "terminal_exec"];
const SHOWS_LINES = /(?:^|[\s;&|(/])(?:[ef]?grep|zgrep|rg|ag|ack|ripgrep)\s/u;
const IS_SEARCH =
  /^\s*(?:(?:[ef]?grep|zgrep|rg|ag|ack|ripgrep)\s|git\s+(?:--no-pager\s+)?grep\s|find\s[^;]*\s-exec\s+(?:[ef]?grep|rg)\s)/u;
const SHORTENS = /^\s*(?:head|tail|sort|uniq|wc|cut|less|more|cat)(?:\s|$)/u;
/** Whether a line searches in files, and whether it does anything else. What only shortens the answer is nothing else: `grep -rn x . | head`. */
function searchIn(line: string): "alone" | "with more" | undefined {
  if (!SHOWS_LINES.test(line)) return undefined;
  const [first = "", ...more] = line.trim().split("|");
  const isAlone =
    IS_SEARCH.test(first) &&
    !/[;&\n`<]|\$\(/u.test(line.replace(/\\;|\d?>\s*(?:&\d|\/dev\/null)/gu, " ")) &&
    more.every((part) => SHORTENS.test(part));
  return isAlone ? "alone" : "with more";
}
/** With the patch in the line, that one says which files change ({@link filesChangedByText}). */
const GIT_READS_PATCH =
  /(^|[\s;&|(/])git\s+(?:-[Cc]\s+\S+\s+|-(?![Cc]\s)\S+\s+)*apply(?=(?:\s+-\S+)*\s*(?:-\s*)?<<)/gu;
const SEARCHES = ["grep", "file_search"];
/** The tool by which a rule about changing files counts. `Read(…)` names `edit_file` and `file_move` too, because these show what is in a file. */
const toolOfChange = (rule: string): string | undefined =>
  isAboutFilesOf("file_write", rule)
    ? "file_write"
    : isAboutFilesOf("file_read", rule)
      ? undefined
      : EDIT_TOOLS.find((one) => isAboutFilesOf(one, rule));

/**
 * A rule about files that a call meets by another way than the tool it names: a command line that reads or changes such a file, as far as the line
 * can be read, and a search of a folder with such a place in it. What a denied search would have shown is left out instead (call-cannot-run.ts in core).
 */
function ruleOnFiles(
  rules: readonly string[] | undefined,
  call: RuledCall,
  decision: "deny" | "ask",
  /** What a search may not show is left out of its answer. */
  isLeftOut = decision === "deny",
  isOwn = false,
): RuleOnCall | undefined {
  const met = metByFiles(rules, call, decision, isLeftOut, isOwn);
  if (!isOwn) {
    const [first] = met;
    return first;
  }
  const all = [...met];
  return all.find(({ by }) => by === "search") ?? all.find(({ by }) => by === undefined) ?? all[0];
}
function* metByFiles(
  rules: readonly string[] | undefined,
  call: RuledCall,
  decision: "deny" | "ask",
  isLeftOut: boolean,
  isOwn: boolean,
): Generator<RuleOnCall, undefined> {
  const { toolName } = call;
  const isCommand = SHELL_NAMES.includes(toolName);
  if (rules === undefined || (!isCommand && (isLeftOut || !SEARCHES.includes(toolName))))
    return undefined;
  const root = path.resolve(ownField(call, "root") ?? process.cwd());
  const command = stringField(call.arguments, "command");
  const request = {
    toolName,
    arguments:
      command === undefined ? call.arguments : { ...call.arguments, command: asRead(command) },
  };
  let isCut = isCommand && holdsTooMany(commandLineFromArgs(request.arguments));
  const once = <Value>(find: () => Value): (() => Value) => {
    let found: { readonly value: Value } | undefined;
    return () => {
      if (found === undefined) {
        const looked = lookedOnce(find);
        isCut ||= looked.isCut;
        found = looked;
      }
      return found.value;
    };
  };
  const named = once(() => filesNamedBy(request, root));
  const passes = once(() => foldersReadThrough(request, root));
  const reach = once(() => {
    if (command === undefined) return reachOf(request, root);
    const line = asRead(command);
    // rsync writes where cp does: to its last word.
    const changing = (
      line.includes("--remove-source") ? line : line.replace(/(^|[\s;&|(/])rsync(?=\s)/gu, "$1cp")
    ).replace(GIT_READS_PATCH, "$1patch");
    return reachOf({ toolName, arguments: { ...call.arguments, command: changing } }, root);
  });
  const goesPast = once(() => placesFindGoesPast(request, root));
  const found = (
    rule: string,
    what: string,
    by?: RuleOnCall["by"],
    place?: string,
  ): RuleOnCall => ({
    decision,
    rule,
    because: what,
    ...(by === undefined ? {} : { by, place }),
    reason: `Tool "${toolName}" ${decision === "deny" ? "is denied" : "requires approval"} by managed policy rule "${rule}": ${what}.`,
    ...(decision === "ask" ? { isNew: true as const } : {}),
  });
  const shown = (file: string): string => {
    const inside = path.relative(root, file);
    return inside === "" || inside.startsWith("..") ? file : inside;
  };
  /** A file below `folder` that only a pattern of the rule says. */
  const below = (
    rule: string,
    folder: string,
    leavesOut: (place: string) => boolean = () => false,
  ): string | undefined => {
    const name = patternNamed(rule);
    return name === undefined
      ? undefined
      : foundBelow(
          folder,
          name,
          (file) => isFileOfRule(rule, "file_read", callFile(file, root)) && !leavesOut(file),
        );
  };
  /** What a patch in the line, or the code of an interpreter in it, says that it changes. */
  const says = once(() =>
    filesChangedByText(command ?? "").map((file) => path.resolve(root, file)),
  );
  for (const rule of rules) {
    if (!isCommand) {
      const folder = path.resolve(root, stringField(call.arguments, "path") ?? ".");
      const met = isAboutFilesOf("file_read", rule)
        ? (placesNamed(rule)
            .map((place) =>
              place.path === undefined
                ? path.join(folder, place.name!)
                : path.resolve(root, place.path),
            )
            .find((place) => isIn(place, folder) && isThere(place)) ?? below(rule, folder))
        : undefined;
      if (met !== undefined) yield found(rule, `the search goes through ${shown(met)}`);
      continue;
    }
    if (isAboutFilesOf("file_read", rule)) {
      const places = placesNamed(rule).map((place) =>
        place.path === undefined ? place.name! : path.resolve(root, place.path),
      );
      const isMine = (file: string): boolean =>
        isFileOfRule(rule, "file_read", callFile(file, root)) ||
        places.some((place) => isIn(file, place));
      const { files, byWord } = named();
      const read = files.find(isMine);
      if (read !== undefined) {
        const uses =
          isOwn &&
          onlyUses(
            commandLineFromArgs(call.arguments),
            commandLineFromArgs(request.arguments),
            (word) => byWord.get(word)?.some(isMine) === true,
          );
        yield found(
          rule,
          `the command names ${shown(read)}`,
          uses ? "use" : undefined,
          uses ? shown(read) : undefined,
        );
      }
      for (const { folder, leavesOut, by } of [...named().partly, ...passes()]) {
        const through =
          places.find(
            (place) =>
              !leavesOut(path.isAbsolute(place) ? place : path.join(folder, place)) &&
              (path.isAbsolute(place)
                ? isIn(place, folder) && isThere(place)
                : holds(folder, place)),
          ) ?? below(rule, folder, leavesOut);
        if (through !== undefined)
          yield {
            ...found(
              rule,
              `the command goes through ${shown(through)}, too. Omega's own tools for a search leave it out`,
              by,
              shown(through),
            ),
            through: {
              place: shown(through),
              search: searchIn(commandLineFromArgs(request.arguments)),
            },
          };
      }
    }
    const tool = toolOfChange(rule);
    if (tool === undefined) continue;
    const { written = [], touched = [], started = [], whole = [], partly = [] } = reach() ?? {};
    const changed = [
      ...written,
      ...whole,
      ...says(),
      ...(decision === "ask" ? [...touched, ...started] : []),
    ].find((file) => isFileOfRule(rule, tool, callFile(file, root)));
    if (changed !== undefined) yield found(rule, `the command can change ${shown(changed)}`);
    const above = placesNamed(rule)
      .map((place) => (place.path === undefined ? place.name! : path.resolve(root, place.path)))
      .find(
        (place) =>
          ([...whole, ...written].some((folder) => holds(folder, place)) && !goesPast()(place)) ||
          partly.some(
            ({ folder, leavesOut }) =>
              !leavesOut(path.resolve(folder, place)) && holds(folder, place),
          ),
      );
    if (above !== undefined)
      yield found(
        rule,
        `the command can also change ${shown(above)}. With a narrower path, one without it, it runs`,
        "change",
        shown(above),
      );
  }
  const first = rules.find(
    (rule) => isAboutFilesOf("file_read", rule) || toolOfChange(rule) !== undefined,
  );
  if (isCut && first !== undefined)
    yield found(
      first,
      "the command is too long to be read to its end. Split it into shorter ones",
      "cut",
    );
  return undefined;
}

/** Whether one of these rules named a call before rules could see an address and the form of another tool. `texts`: its line and what else was held against them. */
function namedBefore(
  rules: readonly string[] | undefined,
  toolName: string,
  texts: readonly string[],
): boolean {
  const names = SHELL_NAMES.includes(toolName) ? SHELL_NAMES : [toolName];
  const targets = [
    ...names,
    ...texts,
    ...names.flatMap((name) => texts.map((text) => `${name}:${text}`)),
  ];
  return (
    rules?.some((rule) => targets.some((target) => matchesPolicyPattern(rule, target))) === true
  );
}

/** Whether a rule of the profile asks about this file or denies it. With nobody there one of the person's own says what it said before: a pattern for the tool and its path. */
export function namesPath(
  profile: RulesOfChat["profile"],
  toolName: string,
  file: string,
  personIsThere: boolean,
): boolean {
  if (personIsThere || isOfCompany(profile))
    return ["ask", "deny"].includes(
      profileRule(profile, { toolName, arguments: { path: file } }).decision,
    );
  return namedBefore([...(profile?.tools?.deny ?? []), ...(profile?.tools?.ask ?? [])], toolName, [
    file,
  ]);
}

/** Whether a rule brings a call to the gate that nobody can answer, and that would go on without it: a deny, and an ask that always did. */
export function isHeldUnattended(call: RuledCall, { company, profile }: RulesOfChat): boolean {
  const line = commandLineFromArgs(call.arguments);
  const commands = commandsWrittenInCall(line, [company, profile?.tools]);
  if (
    ruleForCall(call, { company, profile }, commands, true)?.decision === "deny" ||
    commands?.unread === true
  )
    return true;
  // Here the path of a file counted, too.
  const file = stringField(call.arguments, "path");
  const texts =
    line === ""
      ? file === undefined
        ? []
        : [file]
      : [line, withPlainProgramNames(line), ...(commands?.commands ?? [])];
  return [company, profile?.tools].some((policy) =>
    namedBefore([...(policy?.deny ?? []), ...(policy?.ask ?? [])], call.toolName, texts),
  );
}

/** Why a search may not run where nothing leaves the forbidden files out of its answer. */
export function refusedSearch(
  deny: readonly string[] | undefined,
  call: RuledCall,
): string | undefined {
  const found = ruleOnFiles(deny, call, "deny", false);
  return found?.decision === "deny" && SEARCHES.includes(call.toolName) ? found.reason : undefined;
}

/** The rule that decides about a call, and whose it is. A deny comes before an ask, and the company before the profile. */
export interface CallRule {
  readonly decision: "deny" | "ask";
  readonly reason: string;
  readonly rule: string;
  readonly of: "company" | "profile";
  /** Until now nothing asked because of it ({@link RuleOnCall}). */
  readonly isNew: boolean;
  /** The rule, or the call, could not be read to its end: `reason` says so. */
  readonly isUnread: boolean;
  /** As on {@link RuleOnCall}. */
  readonly by?: RuleOnCall["by"];
  readonly place?: string | undefined;
  readonly isDeny?: true | undefined;
}

/** The rules of a chat. A profile that the company wrote is as strict as its file. */
export interface RulesOfChat {
  readonly company: ManagedToolPolicy | undefined;
  readonly profile?:
    | (Pick<PermissionProfile, "tools"> & Partial<Pick<PermissionProfile, "source">>)
    | undefined;
}

function readRuleForCall(
  call: RuledCall,
  { company, profile }: RulesOfChat,
  commands?: CommandsForRules,
  /** Of the person's own rules only what already held: nobody is there, and an update stops no job that ran the day before. */
  asBefore = false,
): CallRule | undefined {
  if (!denyOrAsk([company, profile?.tools])) return undefined;
  const found = [
    { of: "company" as const, rule: ruleOnCall(company, call, commands) },
    {
      of: "profile" as const,
      rule:
        asBefore && !isOfCompany(profile)
          ? ruleWithNobodyThere(profile, call, commands)
          : profileRule(profile, call, commands),
    },
  ].flatMap(({ of, rule }): CallRule[] =>
    rule.decision === "deny" || rule.decision === "ask"
      ? [
          {
            of,
            decision: rule.decision,
            reason: rule.reason,
            rule: rule.rule,
            isNew: rule.isNew === true,
            isUnread: rule.unread === true || rule.unreadRule === true,
            by: rule.by,
            place: rule.place,
            isDeny: rule.isDeny,
          },
        ]
      : [],
  );
  return found.find(({ decision }) => decision === "deny") ?? found[0];
}

/**
 * What the rules of a policy said of a call before they could see a path, an address and the form of another tool: each is a pattern for the tool and
 * its command, and one that names a command holds for a line that nobody can read to its end.
 */
function ruleAsBefore(
  policy: ManagedToolPolicy | undefined,
  { toolName, arguments: args }: RuledCall,
  commands: CommandsForRules | undefined = commandsWrittenInCall(commandLineFromArgs(args), [
    policy,
  ]),
): RuleOnCall {
  const line = commandLineFromArgs(args);
  // The path of a file did not count here.
  const texts =
    line === "" ? [] : [line, withPlainProgramNames(line), ...(commands?.commands ?? [])];
  const names = SHELL_NAMES.includes(toolName) ? SHELL_NAMES : [toolName];
  for (const decision of ["deny", "ask"] as const) {
    const says = `Tool "${toolName}" ${decision === "deny" ? "is denied" : "requires approval"}`;
    const rule = policy?.[decision]?.find((one) => namedBefore([one], toolName, texts));
    if (rule !== undefined)
      return { decision, rule, reason: `${says} by managed policy rule "${rule}".` };
    const mayBe =
      commands?.unread === true
        ? policy?.[decision]?.find((one) => namesACommand(one, names, line))
        : undefined;
    if (mayBe !== undefined)
      return {
        decision,
        rule: mayBe,
        reason: `${says}: ${NOT_READ_TO_ITS_END}, so managed policy rule "${mayBe}" may name a command in it.${decision === "deny" ? " Split it into shorter commands, which can each be checked." : ""}`,
        unread: true,
      };
  }
  return { decision: "defer" };
}

/** Whether the company wrote the profile. Then it is as strict as the company's file. */
export const isOfCompany = (profile: RulesOfChat["profile"]): boolean =>
  profile?.source === "managed";

/** Whether a rule can be read to its end. */
const isRead = (rule: string): boolean => {
  const meant = readToolRule(rule);
  return meant.kind !== "unread" || meant.tools.length === 0;
};
/** The rules of a person's own profile that can be read to their end. */
export const readRules = (tools: ManagedToolPolicy): ManagedToolPolicy => ({
  ...tools,
  deny: (tools.deny ?? []).filter(isRead),
});

/**
 * The same for a profile. In one of the person's own, a rule that named the call before decides first: beside it a rule that is new takes nothing back.
 * A deny asks where the line does not show what it closes ({@link RuleOnCall.by}), and where it cannot be read to its end: they are there to say.
 */
export function profileRule(
  profile: RulesOfChat["profile"],
  call: RuledCall,
  given?: CommandsForRules,
): RuleOnCall {
  const tools = profile?.tools;
  if (tools === undefined || isOfCompany(profile)) return ruleOnCall(tools, call, given);
  const commands = given ?? commandsWrittenInCall(commandLineFromArgs(call.arguments), [tools]);
  const before = ruleAsBefore(tools, call, commands);
  if (before.decision === "deny") return before;
  const found = ruleOnCall(readRules(tools), call, commands, true);
  const rule =
    found.decision === "deny" || found.decision === "ask"
      ? { ...found, reason: found.reason.replace("managed policy rule", "permission profile rule") }
      : found;
  if (rule.decision === "deny" && (rule.by === undefined || rule.by === "search"))
    return { ...rule, isNew: true, ...(before.decision === "ask" ? { held: before } : {}) };
  if (before.decision === "ask") return before;
  if (rule.decision === "deny")
    return {
      ...rule,
      decision: "ask",
      reason: rule.reason.replace(" is denied by ", " requires approval by "),
      isNew: true,
      isDeny: true,
    };
  if (rule.decision === "ask") return rule;
  const unread = ruleOnCall(
    { ask: (tools.deny ?? []).filter((one) => !isRead(one)) },
    call,
    commands,
  );
  return unread.decision === "ask" ? { ...unread, isDeny: true } : rule;
}

/**
 * What a rule of the person's own profile says where nobody can be asked: what it said before, because an update stops no job that ran the day before.
 * Only a search by a command is refused there too. Omega's own search leaves the closed files out, so the run goes on with that one.
 */
function ruleWithNobodyThere(
  profile: RulesOfChat["profile"],
  call: RuledCall,
  commands?: CommandsForRules,
): RuleOnCall {
  const rule = profileRule(profile, call, commands);
  return rule.decision === "deny" && rule.by === "search"
    ? rule
    : ruleAsBefore(profile?.tools, call, commands);
}

/** Why the tool rules refuse a command that no tool call carries, or why they ask about it. */
export interface ToolRuleAnswer {
  readonly denied?: string;
  readonly asked?: string;
}

/** What the tool rules say of a `command` that a schedule runs by itself: the same as of a call of the `shell` tool. */
async function readRulesForSchedule(
  command: string,
  sandbox: Partial<Pick<LocalSandbox, "environmentOf">>,
  root: string,
  env: Parameters<typeof loadManagedSettings>[0],
  profile: (Pick<PermissionProfile, "name" | "tools"> & RulesOfChat["profile"]) | undefined,
): Promise<ToolRuleAnswer> {
  const { failClosed, settings } = loadManagedSettings(env);
  if (failClosed === true) return { denied: "the managed settings could not be read" };
  const read = denyOrAsk([settings.tools, profile?.tools])
    ? await commandsStartedBy({
        argv: ["sh", "-c", command],
        line: command,
        cwd: root,
        env: sandbox.environmentOf?.({}) ?? {},
      })
    : undefined;
  const call = { toolName: SHELL_TOOL, arguments: { command }, root };
  const found = ruleWithStarted(
    (some) => ruleOnCall(settings.tools, call, some),
    read,
    call.arguments,
  );
  // A question that is new stops no schedule that ran before.
  const managed: RuleOnCall =
    found.decision === "ask" && found.isNew === true
      ? ruleOnCall(settings.tools, call, read)
      : found;
  if (managed.decision === "deny")
    return { denied: `Blocked by managed settings: ${managed.reason}` };
  // Nobody is there when it runs: a rule of the person's own stops there what it stopped before.
  const own = isOfCompany(profile)
    ? ruleOnCall(profile?.tools, call, read)
    : ruleAsBefore(profile?.tools, call, read);
  if (own.decision === "deny")
    return { denied: `Blocked by permission profile "${profile!.name}"` };
  const asked = [managed, own].find(({ decision }) => decision === "ask");
  return asked?.decision === "ask" ? { asked: asked.reason } : {};
}

/** What the rules say about a call is not known, because it could not be read. The message is for the person and the model. It never runs then. */
export class RuleNotRead extends Error {}
/** The sentence for a call whose rules could not be read, whatever went wrong. */
export const whyNotRead = (error: unknown): string =>
  error instanceof RuleNotRead || error instanceof ShellResolutionError ? error.message : NOT_READ;
/** Whatever goes wrong while a rule is read is a {@link RuleNotRead}. A missing shell keeps its own sentence. */
const asNotRead = (error: unknown): Error =>
  error instanceof RuleNotRead || error instanceof ShellResolutionError
    ? error
    : new RuleNotRead(NOT_READ, { cause: error });
export function readingRules<Read>(read: () => Read): Read {
  try {
    return read();
  } catch (error) {
    throw asNotRead(error);
  }
}
export const addressesOfCall: typeof readAddresses = (...given) =>
  readingRules(() => readAddresses(...given));
export const ruleOnCall: typeof readRuleOnCall = (...given) =>
  readingRules(() => readRuleOnCall(...given));
export const ruleForCall: typeof readRuleForCall = (...given) =>
  readingRules(() => readRuleForCall(...given));
export const commandsOfCall: typeof readCommands = async (...given) => {
  try {
    return await readCommands(...given);
  } catch (error) {
    throw asNotRead(error);
  }
};
export const toolRulesForSchedule: typeof readRulesForSchedule = async (...given) => {
  try {
    return await readRulesForSchedule(...given);
  } catch (error) {
    return { denied: whyNotRead(error) };
  }
};
import { ShellResolutionError } from "@omega/core"; // last, so the lines above keep their numbers
import { END_WORD_NOT_READ, NOT_READ } from "./rule-not-read.js";
import { ruleWithStarted } from "./company-rules.js";
