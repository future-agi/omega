/**
 * A closed list of commands that publish something, change another computer or delete data outside the project, where nothing
 * here can take it back. A chat asks a person before each of them, every time, also where a fence holds commands: a fence
 * keeps the files of this computer, not what is sent. The scripts that a line starts are read in far-scripts.ts.
 */
import { commandsWrittenIn, type CommandsForRules } from "@omega/core";
import { ownField, regExpExec, regExpReplace, regExpTest } from "../own-fields.js";

/** The factor of a card that is there because of this list alone. */
export const FAR_ACT_FACTOR = "far_act";

type Act = "publishes" | "deletes" | "changes" | "wipes" | "ends";

interface FarCommand {
  readonly program: string;
  /** The words behind the program, options left out; `a|b` for either and `*` for any one. Empty: the program or `needs` decides. */
  readonly words: string;
  readonly act: Act;
  /** The arguments have to match as well. */
  readonly needs?: RegExp;
  /** Or the rest of the line, which a pipe or a here-document can bring to the program. */
  readonly alsoInLine?: true;
  /** The first word is one of these: the command does something else. */
  readonly not?: string;
  /** `--dry-run` makes it harmless. */
  readonly dryRun?: true;
  /** On Linux a fence keeps a command from the processes of other programs, so nobody is asked there. */
  readonly notOnLinux?: true;
  /** What the card says behind the program, when no word of the line does. */
  readonly shown?: string;
}

const PUSH =
  /(?:^| )(?:--push(?:=true)?(?= |$)|(?:-o|--output)[= ]?\S*(?:push=true|type=registry))/u;
const TO_PRODUCTION = /(?:^| )(?:--prod(?:=true)?|--target[= ]production)(?: |$)/u;
const PUBLIC = /(?:^| )(?:--public|--visibility[= ]public)(?: |$)/u;
const VOLUMES = /(?:^| )(?:-v|--volumes)(?: |$)/u;
const PUT_OR_DELETE = /(?:^| )(?:-X|--method)[= ]?(?:DELETE|PUT)(?: |$)/iu;
const SQL = /(?:^|[\s;"'`(])(?:drop|truncate)\s/iu;
/** Rows are changed or deleted in a database whose host has a full name or an address. */
const SQL_ELSEWHERE =
  /^(?=[\s\S]*(?:(?:^|[\s"';&])(?:-h ?|--host[= ]|host=|PGHOST=|MYSQL_HOST=)|:\/\/(?:[^\s"'/]*@)?(?![^\s"'/]*@))["']?(?!localhost|127\.|0\.0\.0\.0|host\.docker\.)[\w-]+(?:\.[\w-]+)+)(?=[\s\S]*(?:^|[\s;"'`(])(?:delete\s+from|update\s+\S+\s+set)\s)/iu;
/** Another Docker than the one of this computer: its option stands before the command, its variable anywhere in the line. */
const DOCKER_ELSEWHERE =
  /^(?:-\S+ (?:[^-\s]\S* )?)*?(?:(?:--context[= ]|-c )["']?(?!default\b|desktop-|colima|orbstack|rancher-)[\w-]|(?:-H ?|--host[= ])["']?(?:ssh|tcp|https?):\/\/(?!localhost|127\.))(?!.*\bcompose (?:ps|logs|config|images|ls|top|events|port|version)\b)|(?:^|[\s;&])DOCKER_(?:HOST=["']?(?:ssh|tcp|https?):\/\/(?!localhost|127\.)|CONTEXT=["']?(?!default\b|desktop-|colima|orbstack|rancher-)[\w-])/u;
const DOCKER_READS =
  "ps|images|logs|inspect|info|version|stats|top|port|diff|events|search|history|context";

const LIST: readonly FarCommand[] = [
  // Packages. npm takes the first letters of a command as well.
  { program: "npm|pnpm|bun|yarn", words: "publish", act: "publishes", dryRun: true },
  { program: "npm", words: "publis|publi|publ|pub", act: "publishes", dryRun: true },
  { program: "yarn", words: "npm publish", act: "publishes", dryRun: true },
  { program: "yarn", words: "workspace * publish", act: "publishes", dryRun: true },
  { program: "yarn", words: "workspace|workspaces * npm publish", act: "publishes", dryRun: true },
  {
    program: "npm|pnpm",
    words: "unpublish|unpublis|unpubli|unpubl|unpub",
    act: "deletes",
    dryRun: true,
  },
  { program: "cargo|uv|poetry|pdm|hatch|deno", words: "publish", act: "publishes", dryRun: true },
  { program: "pnpm", words: "recursive|multi publish", act: "publishes", dryRun: true },
  { program: "lerna|changeset", words: "publish", act: "publishes" },
  { program: "cargo|gem", words: "yank", act: "deletes" },
  { program: "gem", words: "push", act: "publishes" },
  { program: "twine", words: "upload", act: "publishes" },
  // Images and volumes
  { program: "docker|podman|docker-compose", words: "push", act: "publishes" },
  { program: "docker|podman", words: "image|compose|manifest push", act: "publishes" },
  { program: "docker|podman|docker-compose", words: "build", needs: PUSH, act: "publishes" },
  { program: "docker|podman", words: "buildx|compose build|bake", needs: PUSH, act: "publishes" },
  { program: "docker|podman", words: "system|volume prune", act: "wipes" },
  { program: "docker|podman", words: "volume rm|remove", act: "wipes" },
  { program: "docker|podman", words: "compose down", needs: VOLUMES, act: "wipes" },
  { program: "docker-compose", words: "down", needs: VOLUMES, act: "wipes" },
  {
    program: "docker",
    words: "context use",
    needs: / use (?!default\b|desktop-|colima|orbstack|rancher-)[\w-]/u,
    act: "changes",
  },
  {
    program: "docker|podman|docker-compose",
    words: "",
    needs: DOCKER_ELSEWHERE,
    alsoInLine: true,
    not: DOCKER_READS,
    act: "changes",
    shown: "on another host",
  },
  // Databases
  { program: "psql|mysql|mariadb", words: "", needs: SQL, alsoInLine: true, act: "wipes" },
  {
    program: "psql|mysql|mariadb",
    words: "",
    needs: SQL_ELSEWHERE,
    alsoInLine: true,
    act: "changes",
    shown: "on another host",
  },
  { program: "dropdb", words: "", act: "wipes" },
  { program: "mysqladmin", words: "drop", act: "wipes" },
  {
    program: "mongosh|mongo",
    words: "",
    needs: /\.drop(?:Database)?\s*\(/u,
    alsoInLine: true,
    act: "wipes",
  },
  {
    program: "redis-cli|valkey-cli",
    words: "",
    needs: /(?:^|[\s"'])flush(?:all|db)(?![\w-])/iu,
    alsoInLine: true,
    act: "wipes",
  },
  { program: "kill|pkill|killall", words: "", notOnLinux: true, act: "ends" },
  // GitHub. git push is rated by the line itself.
  { program: "gh", words: "repo delete|archive", act: "deletes" },
  { program: "gh", words: "repo create|edit", needs: PUBLIC, act: "publishes" },
  { program: "gh", words: "pr merge|close", act: "changes" },
  { program: "gh", words: "workflow run", act: "changes" },
  { program: "gh", words: "release delete|delete-asset", act: "deletes" },
  { program: "gh", words: "release create|upload|edit", act: "publishes" },
  { program: "gh", words: "gist create", act: "publishes" },
  { program: "gh", words: "api", needs: PUT_OR_DELETE, act: "changes" },
  // Infrastructure
  { program: "terraform|tofu|terragrunt", words: "destroy", act: "deletes" },
  { program: "terraform|tofu|terragrunt", words: "apply", act: "changes" },
  { program: "terragrunt", words: "run-all apply|destroy", act: "changes" },
  { program: "pulumi", words: "destroy", act: "deletes" },
  { program: "pulumi", words: "up|update", act: "changes" },
  { program: "kubectl", words: "delete", act: "deletes", dryRun: true },
  { program: "kubectl", words: "apply", act: "changes", dryRun: true },
  { program: "cdk", words: "destroy", act: "deletes" },
  { program: "cdk", words: "deploy", act: "changes" },
  { program: "serverless|sls", words: "remove", act: "deletes" },
  { program: "serverless|sls", words: "deploy", act: "changes" },
  { program: "helm", words: "uninstall|delete", act: "deletes", dryRun: true },
  { program: "helm", words: "install|upgrade|rollback", act: "changes", dryRun: true },
  // Hosting
  { program: "fly|flyctl", words: "deploy", act: "changes" },
  { program: "fly|flyctl", words: "destroy", act: "deletes" },
  {
    program: "fly|flyctl",
    words: "apps|app|machine|machines|volume|volumes|postgres|redis destroy|delete",
    act: "deletes",
  },
  {
    program: "vercel|vc",
    words: "",
    needs: TO_PRODUCTION,
    not: "build|dev|pull|env|ls|list|inspect|logs|link",
    act: "changes",
    shown: "to production",
  },
  { program: "vercel|vc", words: "remove|rm", act: "deletes" },
  { program: "vercel|vc", words: "promote|rollback", act: "changes" },
  {
    program: "netlify|ntl",
    words: "deploy",
    needs: /(?:^| )(?:--prod(?:=true)?|-p)(?: |$)/u,
    act: "changes",
  },
  { program: "wrangler", words: "deploy|publish", act: "changes", dryRun: true },
  { program: "wrangler", words: "pages|versions deploy", act: "changes" },
  { program: "wrangler", words: "delete", act: "deletes", dryRun: true },
  { program: "wrangler", words: "d1 delete", act: "deletes" },
  { program: "railway", words: "up|redeploy", act: "changes" },
  { program: "railway", words: "down", act: "deletes" },
  { program: "firebase", words: "deploy", act: "changes", dryRun: true },
  { program: "firebase", words: "firestore:delete|functions:delete", act: "deletes" },
  { program: "supabase", words: "db push", act: "changes", dryRun: true },
  { program: "supabase", words: "functions deploy", act: "changes" },
  {
    program: "supabase",
    words: "db reset",
    needs: /(?:^| )(?:--linked|--db-url)(?:[= ]|$)/u,
    act: "deletes",
  },
  {
    program: "heroku",
    words: "destroy|apps:destroy|addons:destroy|pg:reset|domains:remove",
    act: "deletes",
  },
  { program: "heroku", words: "apps|addons destroy", act: "deletes" },
  { program: "heroku", words: "pg:psql", needs: SQL, alsoInLine: true, act: "deletes" },
  {
    program: "heroku",
    words: "container:release|pipelines:promote|releases:rollback|rollback",
    act: "changes",
  },
];

/** What a person reads behind "Always asks: ". A cluster can also run on this computer, so it says "can". */
const WORDS: Readonly<Record<Act, string>> = {
  publishes: "this publishes something",
  deletes: "this can delete something on another computer",
  changes: "this can change things on another computer",
  wipes: "this deletes data outside this project",
  ends: "this ends other programs",
};

const PROGRAM_NAMES = LIST.map(({ program }) => program).join("|");
/** Programs that start the command behind them: package runners, containers, and tools that bring secrets or variables. */
const STARTERS =
  "npx|bunx|pnpx|uvx|pipx|npm|pnpm|yarn|bun|corepack|volta|poetry|uv|pdm|hatch|bundle|mise|docker|podman|docker-compose|kubectl|heroku|cross-env|dotenv|dotenvx|env-cmd|direnv|op|doppler|aws-vault|infisical";

const wordOf = (names: readonly string[]): RegExp =>
  new RegExp(`(?<![\\w-])(?:${names.join("|")})(?![\\w-])`, "iu");
const PROGRAMS = wordOf(PROGRAM_NAMES.split("|"));
const LAST_WORDS = wordOf([
  ..."dropdb|drop|truncate|dropDatabase|flushall|flushdb|production|PUT|kill|pkill|killall".split(
    "|",
  ),
  ...LIST.flatMap(({ words }) => words.split(" ").at(-1)!.split("|")).filter((word) => word !== ""),
]);
/** Whether `line` names a program of the list and a word of a row: most lines name no such pair and are not read a second time. */
const namesBoth = (line: string): boolean => {
  const plain = withoutQuotes(line);
  const has = (names: RegExp): boolean => regExpTest(names, line) || regExpTest(names, plain);
  return has(PROGRAMS) && (has(LAST_WORDS) || has(/--(?:push|prod|output)|-o/u));
};
/** `pub''lish` and `np\m` are the words that the shell makes of them. */
const withoutQuotes = (line: string): string => regExpReplace(line, /['"\\]/gu, "");

/** Whether `line` can hold a command of the list at all. A variable can hold the program or the word. */
export const mayActFar = (line: string): boolean =>
  namesBoth(line) ||
  (regExpTest(/docker|podman/iu, line) &&
    regExpTest(/--context|--host|-[Hc]|DOCKER_(?:HOST|CONTEXT)=/u, line)) ||
  (regExpTest(/[$`]/u, line) &&
    (regExpTest(PROGRAMS, withoutQuotes(line)) || regExpTest(LAST_WORDS, withoutQuotes(line))));

/** Why a command of `line` is asked about each time, or undefined. `read` holds the commands that the line starts. */
export function farAct(
  line: string,
  read: CommandsForRules = commandsWrittenIn(line),
): string | undefined {
  for (const command of read.commands) {
    const found = actOf(command.split(/\s+/u), line);
    if (found !== undefined) return found;
  }
  return read.unread && namesBoth(line)
    ? "Omega cannot read everything this line will run"
    : undefined;
}

/**
 * The same for the text of a script. Only a command that is on the list for sure counts here, and none that only clears up on
 * this computer: a test script that throws its own containers away asks nobody.
 */
export function farActOfScript(text: string): string | undefined {
  const read = commandsWrittenIn(text);
  const rows = read.unread ? text.split("\n") : [];
  const all = [
    ...read.commands,
    ...(rows.length > 1 ? rows.flatMap((row) => commandsWrittenIn(row).commands) : []),
  ];
  for (const command of all) {
    // The line itself is asked about where git is read.
    if (
      regExpTest(/^git (?:-\S+ (?:[^-\s]\S* )?)*push(?: |$)/u, command) &&
      !regExpTest(/ (?:--dry-run|-n)(?: |$)/u, command)
    )
      return `${WORDS.publishes} (git push)`;
    const found = actOf(command.split(/\s+/u), text);
    if (found !== undefined && !found.startsWith(WORDS.wipes) && !found.startsWith(WORDS.ends))
      return found;
  }
  return undefined;
}

const ASSIGNMENT = /^[A-Za-z_]\w*=/u;

function actOf(all: readonly string[], line: string): string | undefined {
  const start = all.findIndex((word) => word !== "" && !regExpTest(ASSIGNMENT, word));
  if (start < 0) return undefined;
  const program = programOf(all[start]!);
  const args = all.slice(start + 1);
  for (const row of LIST) {
    if (!isOneOf(row.program, program)) continue;
    if (
      row.notOnLinux === true &&
      (process.platform === "linux" || !endsOthers(program, args, line))
    )
      continue;
    const words = row.words === "" ? [] : row.words.split(" ");
    const end = endOf(words, args, program);
    if (end < 0) continue;
    if (
      row.needs !== undefined &&
      !regExpTest(row.needs, args.join(" ")) &&
      !(row.alsoInLine === true && regExpTest(row.needs, line))
    )
      continue;
    if (row.not !== undefined && isOneOf(row.not, firstWord(args))) continue;
    // `-h` is the host of a database.
    if (
      regExpTest(words.length === 0 ? /^--help$/u : /^(?:--help|-help|-h|help)$/u, args[end] ?? "")
    )
      return undefined;
    if (ownField(row, "dryRun") === true && isDryRun(args, line)) return undefined;
    if (words.length === 0)
      return `${WORDS[row.act]} (${program}${row.shown === undefined ? "" : ` ${row.shown}`})`;
    const before = words.length > 1 ? ` ${args.find((arg) => isOneOf(words[0]!, arg)) ?? ""}` : "";
    return `${WORDS[row.act]} (${program}${before} ${args[end - 1]!})`;
  }
  return startedBy(program, args, line);
}

/** A word whose value nobody knows, in the list of what a line starts: the line as it is written says what stood there. */
const UNKNOWN = "<unknown>";

/** Whether the command can end a process that the line did not start itself. */
function endsOthers(program: string, args: readonly string[], line: string): boolean {
  if (program !== "kill")
    return args.some((arg) => !arg.startsWith("-")) || regExpTest(/\bxargs\b/u, line);
  const targets = targetsOf(args);
  if (targets === undefined) return false;
  if (targets.length === 0) return regExpTest(/\bxargs\b/u, line);
  if (targets.includes(UNKNOWN)) {
    if (line.includes(UNKNOWN)) return true;
    const written = commandsWrittenIn(line)
      .commands.map((command) => command.split(/\s+/u))
      .filter(([first]) => programOf(first ?? "") === "kill");
    return (
      written.length === 0 || written.some((words) => endsOthers("kill", words.slice(1), line))
    );
  }
  return targets.some((target) => !isOwnProcess(target, line));
}

/** What `kill` ends; undefined for `kill -l` and `kill -0`, which end nothing. `-1` is every program, `-4242` a whole group. */
function targetsOf(args: readonly string[]): readonly string[] | undefined {
  if (regExpTest(/^-[lL]/u, args[0] ?? "")) return undefined;
  const targets: string[] = [];
  let signal: string | undefined;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === "--") return [...targets, ...args.slice(at + 1)];
    if (signal === undefined && regExpTest(/^(?:-[sn]|--signal)$/u, arg))
      signal = args[(at += 1)] ?? "";
    else if (signal === undefined && arg !== "-1" && arg.startsWith("-")) signal = arg.slice(1);
    else targets.push(arg);
  }
  return signal === "0" ? undefined : targets;
}

/** `%1`, `$!`, `$PID` behind `PID=$!`, `$(jobs -p)`, and `0`, the group of the line itself. */
function isOwnProcess(target: string, line: string): boolean {
  if (target === "0" || regExpTest(/^%|^\$!$/u, target)) return true;
  if (target.startsWith("$("))
    return (
      !regExpTest(/\bkill\b[^;&|\n]*\$\((?!\s*jobs\b)/u, line) && regExpTest(/\$\(\s*jobs\b/u, line)
    );
  const name = regExpExec(/^\$\{?(\w+)\}?$/u, target)?.[1];
  return (
    name !== undefined &&
    regExpTest(new RegExp(`(?<!\\w)${name}\\+?=["'(]?(?:\\$\\{?${name}\\}?\\s)?\\$!`, "u"), line)
  );
}

/** The command that `program` starts: behind its options, `exec`, `run`, `workspace NAME`, a container's name or `--`. */
function startedBy(program: string, args: readonly string[], line: string): string | undefined {
  if (!isOneOf(STARTERS, program) && !regExpTest(/^python[\d.]*$/u, program)) return undefined;
  // `docker exec -it -e X=1 db psql`: options with values, and then the container's name.
  const inside = isOneOf("docker|podman|docker-compose|kubectl", program)
    ? args.findIndex((arg) => arg === "exec" || arg === "run")
    : -1;
  for (const [at, arg] of args.entries()) {
    if (isOneOf(PROGRAM_NAMES, programOf(arg))) {
      const found = actOf(args.slice(at), line);
      if (found !== undefined) return found;
    }
    const before = args[at - 1] ?? "";
    const mayStandBefore =
      (inside >= 0 && at >= inside) ||
      arg.startsWith("-") ||
      before.startsWith("-") ||
      regExpTest(ASSIGNMENT, arg) ||
      isOneOf("exec|x|dlx|run|tool|workspace|compose", arg) ||
      isOneOf("exec|workspace", before) ||
      args.indexOf("--", at) > at;
    if (!mayStandBefore) return undefined;
  }
  return undefined;
}

/** Behind which argument the wanted words end; -1 when they are not there. A word behind an option can be its value. */
function endOf(wanted: readonly string[], args: readonly string[], program: string): number {
  if (wanted.length === 0) return 0;
  let next = 0;
  let mayBeValue = false;
  for (const [at, arg] of args.entries()) {
    if (arg.startsWith("+")) continue; // cargo +nightly
    if (arg.startsWith("-")) {
      // A letter has a value for one program and none for the next: `gh -R me/shop pr merge`, `kubectl -v 6 delete`.
      mayBeValue = !arg.includes("=") && !(arg.startsWith("--") && regExpTest(FLAGS, arg));
      continue;
    }
    if (isOneOf(wanted[next]!, arg)) next += 1;
    else if (!mayBeValue || isScriptVerb(program, arg)) return -1;
    if (next === wanted.length) return at + 1;
    mayBeValue = false;
  }
  return -1;
}

/** `npm --loglevel run publish` names a script of the project. */
const isScriptVerb = (program: string, word: string): boolean =>
  isOneOf("npm|pnpm|yarn|bun", program) && isOneOf("run|run-script|exec|test|install", word);

/** The first word that is no option and no value of one. */
function firstWord(args: readonly string[]): string {
  return (
    args.find((arg, at) => {
      const before = args[at - 1] ?? "";
      return (
        !arg.startsWith("-") &&
        !(before.startsWith("-") && !before.includes("=") && !regExpTest(FLAGS, before))
      );
    }) ?? ""
  );
}

/** Options without a value: the word behind one is no value of it. */
const FLAGS =
  /^(?:--(?:provenance|allow-dirty|no-verify|no-git-checks|force|workspaces|recursive|server-side|prune|json|all|now|yes|locked|quiet|silent|verbose|prod|prebuilt|install|atomic|wait)|-[yrq]|-ws)$/u;

/** One `--dry-run`, which nothing takes back, and which is no text in quotes and no value of another option. */
function isDryRun(args: readonly string[], line: string): boolean {
  if (regExpTest(/'[^']*dry-run[^']*'|"[^"]*dry-run[^"]*"|\\\s*--dry-run/u, line)) return false;
  const end = args.indexOf("--");
  const own = end < 0 ? args : args.slice(0, end);
  const all = own.filter((arg) => regExpTest(/^--(?:no-)?dry-run(?:=|$)/u, arg));
  if (all.length !== 1 || !regExpTest(/^--dry-run(?:=(?:true|client|server))?$/u, all[0]!))
    return false;
  const at = own.indexOf(all[0]!);
  const before = own[at - 1] ?? "";
  return (
    !regExpTest(/^(?:false|none|no|off|0)$/iu, own[at + 1] ?? "") &&
    (!before.startsWith("-") || before.includes("=") || regExpTest(FLAGS, before))
  );
}

const isOneOf = (names: string, word: string): boolean =>
  names === "*" ? word !== "" : names.split("|").includes(word);

/** `/usr/bin/npm`, `npm.cmd` and `vercel@latest` are the program `npm` and `vercel`. */
export const programOf = (word: string): string =>
  regExpReplace(
    regExpReplace(word.split(/[\\/]/u).at(-1) ?? word, /(?!^)@[\w.^~-]+$/u, ""),
    /\.(?:exe|cmd|bat|ps1)$/iu,
    "",
  ).toLowerCase();
