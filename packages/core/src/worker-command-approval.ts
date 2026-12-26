import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import type { JsonObject, JsonValue } from "./types.js";
import { commandsForPowerShell, formatOmegaShellArgv, omegaShellCommandWordDetails, readShellSegments, type OmegaShellCommandWordDetails } from "./worker-command-segments.js";

export { formatOmegaShellArgv, omegaShellCommandSegments, splitOmegaShellCommandSegments } from "./worker-command-segments.js";
export type { OmegaShellCommandSegments } from "./worker-command-segments.js";

/**
 * `omega-worker-command-approval/v0` is the product-neutral decision a long-lived
 * terminal/code worker's PROPOSED shell command passes through before it is executed.
 *
 * The sandbox already enforces an allow/deny + anti-leak boundary at execution time
 * (it throws when a forbidden command runs). Command approval is the layer above that:
 * a worker proposes a command, it is classified for risk and graded against an approval
 * policy into an auditable allow / deny / requires-approval decision BEFORE execution,
 * so a supervisor (or an automated policy) can gate dangerous commands, keep a record of
 * why each command was permitted, and route risky ones to a human. It mirrors the runtime's
 * tool-approval pattern, but for terminal-worker commands, with a typed durable receipt.
 *
 * Pure + deterministic: no process is spawned here. The decision is a function of the
 * command text + policy, so it is fully unit-testable and identical across worker engines.
 */
export const OMEGA_WORKER_COMMAND_APPROVAL_PROTOCOL = "omega-worker-command-approval/v0" as const;

/** Max stored command text (bytes); longer commands are truncated in the record. */
export const OMEGA_WORKER_COMMAND_APPROVAL_DEFAULT_MAX_COMMAND_BYTES = 4_000;

export type OmegaCommandRiskLevel = "low" | "moderate" | "high" | "critical";

export type OmegaWorkerCommandDecision = "allowed" | "denied" | "requires_approval";

const RISK_ORDER: Record<OmegaCommandRiskLevel, number> = { low: 0, moderate: 1, high: 2, critical: 3 };

interface RiskRule {
  readonly pattern: RegExp;
  readonly level: OmegaCommandRiskLevel;
  readonly factor: string;
}

/**
 * Built-in heuristic risk patterns, most severe first. Deterministic and conservative: it flags well-known destructive /
 * remote-exec / privilege / system-mutating shapes. A command's risk is the max severity matched; all factors are reported.
 * Each runs in linear time: a gap or option run stops where its own start recurs, and an option splits only at its first r/f.
 */
const BUILTIN_RISK_RULES: readonly RiskRule[] = [
  { pattern: /\brm\s+((?!-rm\s)-[a-z]*\s+)*-[a-qs-z]*r[a-eg-z]*f[a-z]*\s+\/(?:\s|$|\*)/i, level: "critical", factor: "recursive_force_remove_root" },
  { pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, level: "critical", factor: "fork_bomb" },
  { pattern: /\bmkfs(\.\w+)?\b/i, level: "critical", factor: "format_filesystem" },
  { pattern: /\bdd\b(?:(?!\bdd\b)[^\n])*\bof=\/dev\//i, level: "critical", factor: "raw_disk_write" },
  { pattern: />\s*\/dev\/(sd|nvme|hd|disk)/i, level: "critical", factor: "write_to_block_device" },
  { pattern: /\b(shutdown|reboot|halt|poweroff)\b/i, level: "critical", factor: "host_power_control" },
  { pattern: /\b(curl|wget)\b(?:(?!\b(?:curl|wget)\b)[^\n|])*\|\s*(sudo\s+)?(ba)?sh\b/i, level: "critical", factor: "remote_pipe_to_shell" },
  { pattern: /\brm\s+((?!-rm\s)-[a-z]*\s+)*-[a-qs-z]*r[a-eg-z]*f/i, level: "high", factor: "recursive_force_remove" },
  { pattern: /(?<!git\s)\brm\s+(?:(?!-rm\s)-[a-z]+\s+)*-[a-qs-z]*r[a-z]*\b/i, level: "high", factor: "recursive_remove" },
  { pattern: /\bfind\b(?:(?!\bfind\b)[^\n|;&])*(?:-delete\b|-exec(?:dir)?\s+(?:\S*\/)?rm\b)/i, level: "high", factor: "find_delete" },
  { pattern: /\bsudo\b/i, level: "high", factor: "privilege_escalation" },
  { pattern: /\bchmod\s+(-R\s+)?[0-7]*7{3}\b/i, level: "high", factor: "world_writable_chmod" },
  { pattern: /\bgit\s+push\b(?:(?!\bgit\s+push\b)[^\n])*(--force\b|--force-with-lease\b|\+)/i, level: "high", factor: "git_force_push" },
  { pattern: /\bgit\b(?:(?!\bgit\b)[^\n])*(?:-c\s+(?:diff\.external|core\.pager|pager\.|core\.sshCommand|core\.fsmonitor|credential\.helper|alias\.)|--open-files-in-pager\b)/i, level: "high", factor: "git_command_hook" },
  { pattern: /\bgit\s+(?:-[cC]\s+(?!\S*\bgit\s)\S+\s+)*push\b/i, level: "moderate", factor: "git_push" },
  { pattern: /\bgit\s+(?:-[cC]\s+(?!\S*\bgit\s)\S+\s+)*(?:ls-remote|clone|fetch)\b/i, level: "moderate", factor: "git_network" },
  { pattern: /\b(curl|wget)\b/i, level: "moderate", factor: "network_fetch" },
  { pattern: /\b(apt-get|apt|yum|apk|pip3?|npm|pnpm|yarn|brew)\s+(install|add|i)\b/i, level: "moderate", factor: "package_install" },
  { pattern: /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f)/i, level: "moderate", factor: "git_destructive_local" }
];

// `--yes` is a CLI convenience, not operator consent when an agent proposes the command. Read-only
// deploy subcommands stay low-risk; every form that can create or change a deployment must reach chat's
// approval gate before the CLI can consume its confirmation flag. The launcher is `omega`, its `omega.mjs`
// bin, a package spec such as `@future-agi/omega@latest`, or the workspace build's `cli/dist/index.js` (any
// `index.js`, and under `node`, `tsx` or `bun` also `dist/index`, `dist` or `src`), and it strips leading `--env-file`
// flags before it reads the subcommand (bin/env-file.mjs). A runner hands on the words after its `--`:
// `npm run omega --silent -- deploy`.
// `spellsDeploymentChange` (`shell-pattern-readers.ts`) reads that text: a launcher, then flags, then `deploy` with none of these after it.
const READ_ONLY_DEPLOY_SUBCOMMANDS = new Set([
  "status", "list", "logs", "revisions", "metrics", "events", "run-history", "sbom", "vulnerabilities", "open", "build",
  "bundle", "dockerfile", "frameworks"
]);
const READ_ONLY_DEPLOY_PAIRS: Readonly<Record<string, readonly string[]>> = {
  env: ["list"],
  target: ["list", "show", "current"],
  alerts: ["list", "targets"]
};

function readOnlyDeploy(rest: readonly (string | undefined)[]): boolean {
  const sub = rest[0];
  if (sub === undefined) return false;
  if (READ_ONLY_DEPLOY_SUBCOMMANDS.has(sub)) return true;
  const second = rest[1];
  return Object.hasOwn(READ_ONLY_DEPLOY_PAIRS, sub) && second !== undefined && READ_ONLY_DEPLOY_PAIRS[sub]!.includes(second);
}

/** A word's last path part, lowercase: `packages/cli/dist/` is `dist`. */
function baseName(word: string): string {
  const lower = withoutTrailing(word.toLowerCase(), "/");
  return lower.slice(lower.lastIndexOf("/") + 1);
}

/** Script runners whose script may be the CLI's own entry, named as the runtime resolves it. */
const RUNTIMES = new Set(["node", "nodejs", "bun", "deno", "tsx", "ts-node"]);
const RUNTIME_ENTRIES = ["index", "dist", "src"];

/** `runtime`: the word follows a runtime (`node dist deploy`). */
function isOmegaLauncher(word: string | undefined, runtime: boolean): boolean {
  if (word === undefined) return false;
  const base = baseName(word);
  return /^omega(?:@.*)?(?:\.[cm]?js)?$/.test(base) || /^index\.[cm]?[jt]s$/.test(base) || (runtime && RUNTIME_ENTRIES.includes(base));
}

/**
 * Programs that only read their words, so an `omega` among them is text: `grep -rn omega $DIR`,
 * `echo $X deploy`, `cp dist/* deploy`, `export PATH=$PATH:bin`. Any other program may run a later word (`pnpm -s omega`,
 * `direnv exec . omega`, `node --no-warnings omega.mjs`), whatever stands between them.
 */
const TEXT_PROGRAMS = new Set(["echo", "printf", "grep", "egrep", "fgrep", "ls", "cat", "head", "tail", "wc", "cp", "mv", "rm", "mkdir", "touch", "cd", "export", "readonly", "declare", "typeset", "local"]);

/** Programs that add words read from their input to the command they run: `echo deploy | xargs omega`. */
const INPUT_RUNNERS = new Set(["xargs", "parallel"]);

/** What the shell puts another text for: an expansion, or braces with words or a sequence (`{a..z}`); any other `{` is text. */
const EXPANSION = /[$`]|<\(|\{[^{},]*,[^{}]*\}|\{[^{}.,]*\.\.[^{}]*\}/;

/**
 * A glob with every bracket expression as `*`. A bracket may hold `]` itself (`[[:alpha:]]`, `[[=e=]]`, `[[.e.]]`,
 * `[e\]]`), so the span from the word's first `[` to its last `]` (or to its end) becomes `*`: it matches at least what
 * bash matches, never less.
 */
function withoutBrackets(text: string): string {
  const open = text.indexOf("[");
  if (open < 0) return text;
  const close = text.lastIndexOf("]");
  return `${text.slice(0, open)}*${close > open ? text.slice(close + 1) : ""}`;
}

/** Whether a word the shell decides may become one of `words`: an expansion may be anything, a glob what it matches. */
function mayBecome(text: string, words: readonly string[]): boolean {
  if (EXPANSION.test(text)) return true;
  // A run of `*` matches what one does, and as one `.*` it cannot backtrack against itself.
  const source = withoutBrackets(text).replace(/[\\^$.|+()[\]{}]/g, "\\$&").replace(/\*+/g, ".*").replace(/\?/g, ".");
  const glob = globLongerThanAll(text, words) ? undefined : new RegExp(`^${source}$`, "is");
  return words.some((word) => glob?.test(word) === true);
}

/** An unknown word that may name the launcher: its last path part, before a version (`om?ga@latest`). */
function mayBeLauncher(text: string, runtime: boolean): boolean {
  const glob = withoutBrackets(text);
  const base = glob.slice(glob.lastIndexOf("/") + 1);
  const at = base.indexOf("@", 1);
  const names = ["omega", "omega.js", "omega.mjs", "omega.cjs", "index.js", "index.mjs", "index.cjs", "index.ts", ...(runtime ? RUNTIME_ENTRIES : [])];
  return EXPANSION.test(text) || mayBecome(at > 0 ? base.slice(0, at) : base, names);
}

/**
 * An unknown word in the subcommand's place: `deploy`, or a flag (an env file) that moves the subcommand on to a later
 * word that may be `deploy`. `"$EDITOR" *.md` and `rg omega *.md` have no such later word.
 */
function mayBeSubcommand(words: OmegaShellCommandWordDetails, sub: number): boolean {
  const deploy = (index: number): boolean => words.literals[index] === undefined
    ? mayBecome(words.texts[index]!, ["deploy"])
    : words.literals[index]!.toLowerCase() === "deploy";
  return deploy(sub) || (/^[-*?[]/.test(words.texts[sub]!) && words.texts.some((_, index) => index > sub && deploy(index)));
}

/**
 * The indexes of the words the launcher may read as its subcommand: past its leading env-file flags, and past the first
 * `--` after it, where a runner hands on the words after its own options (`npm run omega --silent -- deploy`).
 */
function subcommandIndexes(literals: readonly (string | undefined)[], launcher: number): number[] {
  const past = (start: number): number => {
    let index = start;
    for (;;) {
      const word = literals[index];
      if (word === "--env-file" || word === "--env-file-if-exists") index += 2;
      else if (word?.startsWith("--env-file=") === true || word?.startsWith("--env-file-if-exists=") === true) index += 1;
      else return index;
    }
  };
  const separator = literals.indexOf("--", launcher + 1);
  return separator < 0 ? [past(launcher + 1)] : [past(launcher + 1), past(separator + 1)];
}

/** `NAME=value`, `NAME+=value`, `NAME[i]=value`: an assignment word, or a declaration's operand (`export c=…`). */
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+?)=/;

/** Ways a line may set a variable without showing its value: a declaration (`declare -n r=c`, not `local b=$1`) or `${x:=…}`. */
const HIDDEN_SETTERS = new Set(["declare", "typeset", "local"]);
const PLAIN_DECLARATION_FLAGS = /^-[aAfFgiprtx]+$/;
const HIDDEN_ASSIGNMENT = /\$\{(?:[\s|](?:(?!\$\{)[^}=])*|!?\w+(?:\[(?:(?!\$\{)[^}=])*\])?:?)=(?![=>])/;
const PLAIN_DEFAULT = /\$\{((?!PATH\b)[A-Za-z_][A-Za-z0-9_]*):?=([\w./:@%+,-]*)\}/g; // `${x:=text}` shows it; PATH decides what starts

/** Builtins that set the variables they name from their input (`read -r p < f`): the environment's text, not the line's. */
const INPUT_SETTERS = new Set(["read", "mapfile", "readarray", "getopts"]);

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `PATH=$PATH:<plain text>`, as a word's text shows it. Only directories added at the end: they do not change which program
 * a known name runs, as a directory in front does.
 */
const APPENDS_TO_PATH = /^PATH=\$\{PATH\}(?::[^$`*?[{:]+)+$/;

/** `PATH` named anywhere else than in a read or in an addition at the end: the line may have put a directory in front. */
const SETS_PATH_OTHERWISE = /(?<![\w$]|\$\{)PATH(?!\w|=["']?\$(?:PATH|\{PATH\}):)/;

/** A line that may define a function or an alias, so that a builtin's name can run something else. */
const REDEFINES = /\(\s*\)|\b(?:function|alias|enable)\b/;

/** A plain read of a variable, as a word's text shows it: `$a'b'` is `${a}b`. */
const PLAIN_READ = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** In a variable's value: text the line adds to or holds elsewhere (`c+=x`, `c[1]=x`), and text it makes (`printf -v c …`). */
const ADDED_TO = "$+";
const MADE = "$%";

/** One expansion as a word's text shows it (`$a'b'` is `${a}b`), or a mark for text of the line that is not followed. */
const SHOWN_EXPANSION = /\$\{(?:[^{}]|\{[^{}]*\})*\}|\$\(\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)\)|[$<]\(…\)|\$[+%]/g;

/** Stands for text the environment decides when a command is spelled out. */
const FROM_ENVIRONMENT = "${_}";

/** A substitution whose output the line spells (`$(printf 'omega d%s' eploy)`), a list it spells, and the input it gives. */
const SPELLED_OUTPUT = /(?:\$\(|`)\s*(?:echo|printf)\s[^()`]*(?:omega|deploy)(?![\w-]{0,40}\/[\w.*$])/i;
const SPELLED_LIST = /\w\+?=\([^()]*(?:omega|deploy)(?![\w-]{0,40}\/[\w.*$])/i;
const INPUT_TEXT = /(?:<<|\b(?:echo|printf)\s)[^]*/;

/** Text that may be cut down to a launcher or its subcommand (`${c#x}` of `xomega`), unless it only names a folder on the way. */
const SPELLS_A_PART = /(?:omeg|mega|depl|eplo|ploy)(?![\w-]{0,40}\/[\w.*$])/i;

/** `decide`, asked at most once. */
function once(decide: () => boolean): () => boolean {
  let answer: boolean | undefined;
  return () => answer ??= decide();
}

/** A spelled-out word as a shell reads it: its text quoted, its file patterns and braces as they are. */
function spelledWord(text: string): string {
  const pieces = text.split(/(\$\{_\}|[*?[\]{},])/).map((piece, index) => {
    if (index % 2 === 0) return piece === "" ? "" : formatOmegaShellArgv([piece]);
    return piece === FROM_ENVIRONMENT ? `"${piece}"` : piece;
  });
  return `''${pieces.join("")}`;
}

/** bash with `extglob` on reads `d@(e|x)ploy` as one glob word, where the lexer sees a subshell. */
const EXTGLOB_OPENER = /[?*+@!]\(/;

/** An extglob group that spells the subcommand itself (`@(deploy|x)`). */
const DEPLOY_GROUP = /[?*+@!]\([^()]*deploy/i;

/** The line with each extglob group as `*`, innermost first, or the line itself when it has none. */
function withoutExtglobs(command: string): string {
  if (!EXTGLOB_OPENER.test(command)) return command;
  let line = command;
  for (let previous = ""; previous !== line;) {
    spendShellReading(line.length); // one pass per nesting level
    [previous, line] = [line, replaceInnermostExtglobs(line)];
  }
  return line;
}

/**
 * Decided from the words each command receives, never from raw text. `omega deploy` asking for help
 * (the exact word `--help` or `-h`, as the CLI checks, and not `deploy import`) changes nothing, but
 * that exemption holds only for a plain line: no expansion (`$`), process substitution, backtick or
 * here-document, nothing the lexer could not read, and no quoted word that itself spells a deploy.
 * A line with an extglob group is read twice: as the lexer sees it, and with each group as `*`. On Windows a line is
 * also read with its programs and folders named plainly ({@link withPlainPrograms}).
 */
function isDeploymentChange(command: string, depth = 0, found?: LineFindings): boolean {
  const globbed = withoutExtglobs(command);
  const plain = readsAsWindows() ? withPlainPrograms(globbed) : globbed;
  const group = globbed !== command && DEPLOY_GROUP.test(command);
  return readsAsDeployment(command, depth, found) || (globbed !== command && readsAsDeployment(globbed, depth, found, group))
    || (plain !== globbed && readsAsDeployment(plain, depth, found, group));
}

function readsAsDeployment(command: string, depth: number, found?: LineFindings, deployGroup = false): boolean {
  const { commands, inputs, anomalies } = omegaShellCommandWordDetails(command);
  // `eval` reads its words again as a new line: `eval omega '{deploy,}' --yes`. A word may be a script another program
  // runs (`ssh host '…'`, `bash -c '…'`), and the shell that runs it removes its quotes and expands its braces, globs and
  // variables: `ssh host 'omega dep""loy --yes'`, `ssh host '{omega,deploy}'`, `ssh host 'omega${IFS}deploy'`. Such a
  // script may start after a `=` or a `!` (`npm pkg set scripts.x='…'`, tar's `--checkpoint-action=exec='…'`, vim's
  // `-c '!…'`), so it is read again with each as the end of a command: what stands before it (`$a = @(1,2)` in a
  // PowerShell script) names no program of that script. So is a value the line assigns (`c='omega d?ploy'; $c`).
  const script = (text: string): boolean => {
    if (depth >= 3 || text === command || !/[\s{$'"\\]/.test(text)) return false;
    const parted = text.replace(/(\s--?[\w-]+)=|[=!]/g, (_, option?: string) => option === undefined ? ";" : `${option} `); // `--env-file=.env` belongs to its program
    const own = text.replace(/^(?:[^\s=!]*[=!])+(?=[A-Za-z_]\w*=)/, ""); // the script alone, when it sets variables: `scripts.x='o=omega; $o …'`
    return [...new Set([text, parted, own])].some((read) => isDeploymentChange(read, depth + 1, found));
  };
  const assigned = new Map<string, string[]>();
  // What each variable holds as the line goes, read from left to right, and every such text put together from others (`x="$n $d"; x+=y`).
  const latest = new Map<string, string | undefined>(), made = new Map<string, string[]>();
  const assign = (name: string, value: string, appended?: string): void => {
    const values = assigned.get(name);
    if (values === undefined) assigned.set(name, [value]);
    else values.push(value);
    const before = appended === undefined ? "" : latest.has(name) ? latest.get(name) : "", added = appended ?? value;
    const text = /[$`]/.test(added) ? filledIn(added, (other) => [latest.get(other) ?? []].flat())[0] : added;
    if (before !== undefined && text !== undefined) spendShellReading(before.length + text.length);
    const whole = before === undefined || text === undefined || /[$`]/.test(text) ? undefined : before + text;
    latest.set(name, whole);
    if (whole !== undefined && whole !== value) made.set(name, [...(made.get(name) ?? []), whole]);
  };
  const fed = new Set<string>();
  for (const [, name, value] of command.matchAll(PLAIN_DEFAULT)) assign(name!, value!);
  for (const [at, { texts, literals, assignments }] of commands.entries()) {
    // `command export a=b` is read with its wrapper and without: one setting.
    const before = literals[0] !== undefined && SHELL_DECLARATIONS.has(literals[0]) ? commands[at - 1]?.texts ?? [] : [];
    if (before.length > texts.length && texts.every((text, index) => text === before[before.length - texts.length + index])) continue;
    for (const [index, text] of (literals[0] === "eval" ? assignments : [...assignments, ...texts]).entries()) {
      const match = ASSIGNMENT.exec(text);
      if (match === null) continue;
      const value = text.slice(match[0].length);
      if (script(value)) return true;
      // `IFS=, read a b` splits that input only, and `bash -c 'IFS=…'` sets nothing in this shell.
      const program = literals[0] ?? "";
      if (match[1] === "IFS" && (index < assignments.length ? INPUT_SETTERS.has(program) : !DECLARATIONS.has(program) && program !== "eval")) continue;
      const before = assigned.get(match[1]!) ?? [];
      if (match[3] === "+" && before.length <= 64) before.push(...before.map((old) => old + value));
      if (match[2] !== undefined) assign(match[1]!, value);
      if (match[2] === undefined && match[3] === "+") assign(match[1]!, ADDED_TO + value, value);
      else assign(match[1]!, match[2] !== undefined ? ADDED_TO + value : value); // an element or an added value is not the whole value
    }
    // `printf -v c FORMAT …` (or `-vc`) sets c to text the line spells, through the format's escapes and its arguments.
    const option = literals[0] === "printf" ? /^-v(.*)$/s.exec(literals[1] ?? "") : null;
    if (option !== null) {
      const target = option[1] || (texts[2] ?? "");
      const rest = texts.slice(option[1] === "" ? 3 : 2);
      const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(target)?.[0];
      if (name !== undefined) assign(name, name === target && rest.length === 1 && !/[%\\]/.test(rest[0]!) ? rest[0]! : MADE);
    }
    // `eval 'c=omega'` sets c in this shell.
    if (literals[0] === "eval") for (const inner of omegaShellCommandWordDetails(texts.slice(1).join(" ")).commands) {
      for (const text of [...inner.assignments, ...inner.texts]) {
        const set = ASSIGNMENT.exec(text);
        if (set !== null) assign(set[1]!, set[2] !== undefined || set[3] === "+" ? ADDED_TO + text.slice(set[0].length) : text.slice(set[0].length));
      }
    }
    if (INPUT_SETTERS.has(literals[0] ?? "")) for (const word of literals.slice(1)) if (word !== undefined && NAME.test(word)) fed.add(word);
  }
  // A new IFS splits every unquoted expansion where the line says (`IFS=:; c=omega:deploy; $c`), unless it is empty or
  // whitespace. In a line that spells no part of a deployment (`IFS=,; for x in $LIST; do $T $x; done`) nothing is hidden,
  // but a default for PATH decides what starts.
  const spellsAny = once(() => SPELLS_A_PART.test(command));
  const hidden = regExpTest(/\$\{PATH:?=/, command) || spellsAny() && (HIDDEN_ASSIGNMENT.test(command.replace(PLAIN_DEFAULT, "")) || fed.has("IFS")
    || (assigned.get("IFS") ?? []).some((value) => /\S/.test(value))
    || commands.some(({ texts, literals }) => HIDDEN_SETTERS.has(literals[0] ?? "")
      && texts.some((text, index) => index > 0 && !NAME.test(text) && !ASSIGNMENT.test(text) && !PLAIN_DECLARATION_FLAGS.test(text))));
  // A whole word `$NAME` (or `"$NAME"`) of a variable the line sets once, to plain text, reads as that text, unless
  // unquoted text that splits or vanishes: `E=vi; F=a.md; $E $F` is `vi a.md`. A loop's variable has a value per word.
  const resolve = (text: string, splits: boolean, isHidden = hidden): string | undefined => {
    const name = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(text)?.[1];
    const values = name === undefined || isHidden || fed.has(name) ? undefined : assigned.get(name);
    const value = values?.length === 1 ? values[0]! : "$";
    return /[$`*?[{]/.test(value) || (splits && !/^\S+$/.test(value)) ? undefined : value;
  };
  const reads = (text: string): string[] => [...text.matchAll(/\$\{?[#!]?([A-Za-z_][A-Za-z0-9_]*)/g)].map((read) => read[1]!); const keepsOldValue = (name: string, text: string): boolean => !fed.has(name) && assigned.get(name)?.length === 1 && text === `${name}=${assigned.get(name)![0]!}`;
  // Whether a word reads a variable the line sets: what it holds is the line's to spell. `PATH=$PATH:bin` reads the old value.
  const fromLine = (text: string | undefined): boolean =>
    text !== undefined && text.includes("$") && (hidden || reads(text).some((name) => assigned.has(name) && !keepsOldValue(name, text)));
  // Whether an unquoted word may split into several words the line spells: a value with a space (`a='omega d'; $a$b`),
  // one the line computes (`c=$(printf …)`), or IFS. Plain words (`for t in unit e2e; do pytest tests/$t; done`) stay one, as does the old value where a word first sets it (`PATH=$PATH:bin`).
  const splitsLine = (text: string): boolean => hidden ? text.includes("$") : reads(text).some((name) => {
    const values = assigned.get(name) ?? [];
    spendShellReading(values.length);
    return name === "IFS" || values.some((value) => /[\s$`]/.test(value) && !(value === values[0] && !fed.has(name) && text === `${name}=${value}`));
  });
  // A variable's values as plain text, through a value that is another whole variable, whole or as a loop's list splits
  // it (`for p in $PKGS`), or undefined when one is computed, read from input, a glob or IFS, or the line does not set it.
  const plainValues = (name: string, seen = 0): string[] | undefined => {
    const values = assigned.get(name);
    if (values === undefined || name === "IFS" || fed.has(name) || seen > 3) return undefined;
    spendShellReading(values.length); // a value that names another variable reads that one's values too
    const plain: string[] = [];
    for (const value of values) {
      const whole = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value)?.[1];
      const more = whole !== undefined
        ? plainValues(whole, seen + 1)?.flatMap((text) => [text, ...text.split(/\s+/).filter((word) => word !== "")])
        : /[$`*?[]/.test(value) ? undefined : [value];
      if (more === undefined) return undefined;
      spendShellReading(more.length);
      for (const text of more) plain.push(text);
    }
    return plain;
  };
  /** Each plain value the line shows for a variable, whatever else may set it. */
  const plainlyShown = (name: string): string[] => (assigned.get(name) ?? []).flatMap((value) => {
    const whole = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value)?.[1];
    return whole !== undefined ? plainValues(whole) ?? [] : /[$`]/.test(value) ? [] : [value];
  });
  /** The same with the texts put together from other variables, in the line's order and, four deep, in any (a function, a loop). */
  const shown = new Map<string, string[]>();
  const shownValues = (name: string, seen = 0): string[] => {
    const key = `${seen} ${name}`;
    let values = shown.get(key);
    if (values === undefined) {
      const composed = seen > 3 ? [] : (assigned.get(name) ?? []).flatMap((value) => /[$`]/.test(value) ? filledIn(value, (other) => shownValues(other, seen + 1)) : []);
      values = [...new Set([...plainlyShown(name), ...(made.get(name) ?? []), ...composed.filter((text) => !/[$`]/.test(text))])];
      shown.set(key, values);
    }
    return values;
  };
  /** A text as each script it may be; past the limit of {@link filledIn}, by the plain values and by the last ones. */
  const scriptsOf = (text: string): string[] => {
    const all = filledIn(text, shownValues);
    return all.length > 0 ? all : [...filledIn(text, plainlyShown), ...filledIn(text, (name) => [latest.get(name) ?? []].flat())];
  };
  // What an expansion may hold, to spell a command out. Only a value the line itself spells can make it a deployment: its
  // text, whole and as a loop's list splits it (`for p in $PKGS`). What the environment decides (`$(…)`, `$1`, a sum, input,
  // a variable the line does not set) stays unknown and asks nothing by itself, as `${EDITOR}` does. A value that adds to
  // itself has `*` for the rest. Undefined when the line decides it in a way not followed: `printf -v`, IFS, `${x#y}` of such a text.
  const held = new Map<string, readonly string[] | undefined>();
  const spellsInput = once(() => SPELLS_A_PART.test(INPUT_TEXT.exec(command)?.[0] ?? "")); // what the line gives `read`: `read x <<< 'omega d'`
  const spellsList = once(() => SPELLED_LIST.test(command));
  const looksUp = once(() => commands.some(looksUpOwnProgram)); // whether a substitution may print where the launcher is: `$(command -v omega)`
  const spellsPart = new Map<string, () => boolean>(); // by name: whether a value of the variable may be cut to a part of a deployment
  let nested = 0;
  const valuesOf = (expansion: string): readonly string[] | undefined => {
    if (held.has(expansion)) return held.get(expansion);
    if (nested > 8) return undefined;
    held.set(expansion, ["*"]);
    nested += 1;
    const values = readValues(expansion);
    nested -= 1;
    held.set(expansion, values);
    return values;
  };
  const readValues = (expansion: string): readonly string[] | undefined => {
    if (expansion === ADDED_TO) return ["*"];
    if ((expansion === MADE && spellsAny()) || (expansion === "$(…)" && SPELLED_OUTPUT.test(command))) return undefined;
    if (expansion === "$(…)" && looksUp()) return [`${FROM_ENVIRONMENT}/omega`];
    if (!expansion.startsWith("${")) return [FROM_ENVIRONMENT];
    const name = expansion.slice(2, -1);
    if (!NAME.test(name)) {
      const other = /^(\w+):?[-=+]([^$`{}]*)$/.exec(name); // `${x:-text}`
      if (other !== null) {
        const values = valuesOf(`\${${other[1]!}}`);
        return values === undefined ? undefined : [...values, other[2]!.replace(/["'\\]/g, "")];
      }
      const set = reads(expansion).filter((read) => assigned.has(read));
      if (set.length === 0) return [FROM_ENVIRONMENT];
      for (const read of set) if (!spellsPart.has(read)) spellsPart.set(read, once(() => valuesOf(`\${${read}}`)?.some((value) => SPELLS_A_PART.test(value)) !== false));
      return SPELLS_A_PART.test(name) || (name.includes("[") && spellsList()) || set.some((read) => spellsPart.get(read)!()) ? undefined : ["*"];
    }
    if ((name === "IFS" && spellsAny()) || (fed.has(name) && spellsInput())) return undefined;
    const values = new Set(fed.has(name) || !assigned.has(name) ? [FROM_ENVIRONMENT] : []);
    for (const value of assigned.get(name) ?? []) {
      held.set(expansion, values.size < 8 ? [...values, "*"] : ["*"]); // `a="$a deploy"` goes on from what `a` held
      const texts = filled([value]);
      if (texts === undefined) return undefined;
      for (const [text] of texts) for (const word of value.includes("$") ? [text!, ...wordsOf(text!)] : [text!]) values.add(word);
    }
    few.delete(expansion); // it was made from a part of them
    return [...values];
  };
  const wordsOf = (text: string): string[] => text.split(/\s+/).filter((word) => word !== "");
  // Of a long list only the words that spell a part of a deployment are tried; the rest asks nothing by itself.
  const few = new Map<string, readonly string[]>();
  const fewOf = (expansion: string, values: readonly string[]): readonly string[] => {
    const short = few.get(expansion) ?? [...values.filter((value) => SPELLS_A_PART.test(value)), FROM_ENVIRONMENT];
    few.set(expansion, short);
    return short;
  };
  // The texts with their expansions filled in, once for each way to choose the values.
  const filled = (texts: readonly string[]): string[][] | undefined => {
    const single = new Map<string, string>(); // an expansion with one value leaves no choice
    let choices: ReadonlyMap<string, string>[] = [new Map()];
    for (const expansion of new Set(texts.flatMap((text) => text.match(SHOWN_EXPANSION) ?? []))) {
      let values = valuesOf(expansion);
      if (values === undefined) return undefined;
      if (values.length > 1 && values.length * choices.length > 8) values = fewOf(expansion, values);
      if (values.length * choices.length > 64) return undefined;
      if (values.length === 1) single.set(expansion, values[0]!);
      else choices = choices.flatMap((choice) => values.map((value) => new Map([...choice, [expansion, value]])));
    }
    return choices.map((choice) => texts.map((text) => {
      const full = text.replace(SHOWN_EXPANSION, (expansion) => choice.get(expansion) ?? single.get(expansion)!);
      spendShellReading(full.length);
      return full;
    }));
  };
  // The command for each value its variables may hold; an unquoted read splits on whitespace (`FLAGS='-v -x'; pytest $FLAGS`).
  // Undefined when nothing is left to fill in, so what the words show decides: `om?ga d?ploy`.
  const spelled = ({ texts, literals, splits }: OmegaShellCommandWordDetails): string[] | undefined => hidden || deployGroup
    || !texts.some((text, index) => literals[index] === undefined && text.replaceAll(FROM_ENVIRONMENT, "").search(SHOWN_EXPANSION) >= 0) ? undefined
    : filled(texts.map((text, index) => literals[index] === undefined ? text : ""))?.map((values) => values.flatMap((value, index) => {
      if (literals[index] !== undefined) return [formatOmegaShellArgv([texts[index]!])];
      return (splits[index] === true ? wordsOf(value) : [value]).map(spelledWord);
    }).join(" "));
  const readsLine = (text: string): boolean => reads(text).some((name) => assigned.has(name));
  if (spellsAny() && setsNamesItUses(command, commands, readsLine, (name) => assigned.get(name)?.some((value) => /[=`]|\$\(/.test(value)) === true, resolve)) return true;
  const renames = found?.renames;
  const launches = (word: string | undefined, runtime: boolean): boolean => isOmegaLauncher(word, runtime) || (word !== undefined && renames !== undefined && (renames.launchers.has(word) || (renames.copies.size > 0 && renames.copies.has(baseName(word)))));
  // A path as the line shows it. Only its end tells whose it is, so a value counts with what it leaves open (`o=$PWD/bin/omega; cp $o x`).
  const pathsOf = (text: string): string[] => {
    const paths = new Set([text]);
    for (let round = 0, before = 0; round < 3 && paths.size > before && paths.size <= 64; round++) {
      before = paths.size;
      for (const path of [...paths]) for (const filled of filledIn(path, (name) => assigned.get(name) ?? [])) paths.add(filled);
    }
    return [...paths];
  };
  // The launcher's own file as a copy names it: by its path, by a variable's, or as what a lookup prints.
  const isOwnFile = (text: string): boolean => {
    const paths = pathsOf(text);
    return paths.some((path) => isOwnProgram(path) || renames?.copies.has(baseName(path)) === true)
      || ([...paths, ...reads(text).flatMap((name) => assigned.get(name) ?? [])].some((value) => /\$\(…\)|`/.test(value)) && looksUp());
  };
  const deploys = (word: string | undefined): boolean => word?.toLowerCase() === "deploy" || (word !== undefined && renames?.words.has(word) === true);
  const read = new Map<string, boolean>(); // a command that a line repeats is written out and read once
  const mayDeploy = (line: string): boolean => {
    const answer = read.get(line) ?? isDeploymentChange(line, depth + 1, found);
    read.set(line, answer);
    return answer;
  };
  let exemptSeen = false;
  for (const lexed of commands) {
    // What a text program prints can become a command too, so its words read as the values the line shows, declared or not.
    const prints = hidden && TEXT_PROGRAMS.has(lexed.literals[0] ?? "");
    const literals = lexed.literals.map((literal, index) => literal ?? resolve(lexed.texts[index]!, lexed.splits[index] === true, prints ? false : hidden));
    const words = { ...lexed, literals };
    if (found !== undefined && noteRenames(words, found.renames, renameReader(readsLine))) found.programSearch = true;
    if (found !== undefined) noteCopies(words, found.renames.copies, isOwnFile, pathsOf);
    const { texts, splits } = words;
    let spells: boolean | undefined; // a guess about unknown words holds unless the command's words, spelled out, show no deploy
    const spellsDeploy = (): boolean => spells ??= spelled(lexed)?.some(mayDeploy) !== false;
    const program = literals[0] === undefined ? "" : baseName(literals[0]);
    const runs = !TEXT_PROGRAMS.has(program) || givesNewMeaning(program, command) || launches(literals[0], false) || renames?.any === true; if (found !== undefined && movesProgramSearch(words, command, assigned)) found.programSearch = true;
    const firstRuntime = literals.findIndex((word) => word !== undefined && RUNTIMES.has(baseName(word)));
    // The launcher by a path whose folder the environment decides, spelled out where a program or its script stands
    // (as a program of its own, behind a launcher or as the script of a runtime). As any other word it is a folder's name: `make -C $HOME/omega $T`.
    const startsByPath = (index: number): boolean => texts[index]!.includes(FROM_ENVIRONMENT) && isOwnProgram(texts[index]!)
      && texts.slice(INPUT_RUNNERS.has(program) || RUNTIMES.has(program) ? 1 : 0, index).every((text) => text.startsWith("-"));
    // `export PATH=$PATH:./bin` runs none of its words, unless the line gives `export` another meaning or sets PATH in another place too.
    const exported = (index: number): boolean => literals[0] === "export" && index > 0 && regExpTest(APPENDS_TO_PATH, texts[index]!) && !REDEFINES.test(command) && !regExpTest(SETS_PATH_OTHERWISE, command);
    for (let i = 0; i < literals.length; i += 1) {
      const runtime = firstRuntime >= 0 && firstRuntime < i;
      // Only a word that may name the launcher has a subcommand.
      if (literals[i] === undefined ? !runs || exported(i) || !mayBeLauncher(texts[i]!, runtime) : !launches(literals[i], runtime) && !(i === 0 && renames?.any === true) && renames?.unknown.has(literals[i]!) !== true) continue;
      spendShellReading(literals.length - i); // each launcher word reads the rest of its command
      for (const sub of subcommandIndexes(literals, i)) {
        const unknownSub = runs && sub < literals.length && literals[sub] === undefined && mayBeSubcommand(words, sub);
        // A word the shell decides (an expansion or a glob) is unknown until it runs: `$o deploy`, `omega $sub`,
        // `omega dep?oy`, `pnpm om{e,}ga deploy`. An unknown launcher before `deploy` is a deploy, and so is one before
        // an unknown subcommand when either is a glob (`om?ga d?ploy`, `$o d?ploy`) or reads a variable the line sets
        // (`o=omega; s=$o; "$s" "$x"`), where an unquoted one may split into both (`a='omega d'; b=eploy; $a$b`).
        // The environment's own values alone stay text: `${EDITOR:-vi} "$f"`. So does a glob that spells nothing: `$dir *`,
        // and PowerShell's `$w * $h`, `[int] $n` and `& $exe @("a")`.
        if (literals[i] === undefined) {
          const glob = (index: number): boolean => literals[index] === undefined && !/[$`]|<\(/.test(texts[index] ?? "$")
            && (deployGroup || /[a-z\d]/i.test(withoutBrackets(texts[index]!)));
          if (deploys(literals[sub])) return true;
          if (INPUT_RUNNERS.has(program) && (startsByPath(i) || scriptsOf(texts[i]!).some((filled) => isOmegaLauncher(filled, runtime)))) return true;
          if (((splits[i] === true && splitsLine(texts[i]!))
            || (unknownSub && (glob(i) || glob(sub) || fromLine(texts[i]) || fromLine(texts[sub]) || startsByPath(i)))) && spellsDeploy()) return true;
          continue;
        }
        if ((unknownSub || INPUT_RUNNERS.has(program)) && (launches(literals[i], runtime) || renames?.any === true)) return true;
        if (!deploys(literals[sub])) continue;
        const rest = literals.slice(sub + 1);
        // Help is read from known words only: an unknown one may be `import` (`i{m..m}port`, `imp?rt`).
        const help = rest.every((word) => word !== undefined) && rest[0] !== "import" && rest.some((word) => word === "--help" || word === "-h");
        if (readOnlyDeploy(rest) || help) {
          exemptSeen = true;
          continue;
        }
        return true;
      }
    }
    if (literals[0] === "eval" && script(texts.slice(1).join(" "))) return true;
    if (texts.some((text) => spellsDeploymentChange(text) || script(text))) return true;
    // A script put together from values the line shows: `n=omega; d=deploy; sh -c "$n $d"`.
    const scripts = TEXT_PROGRAMS.has(program) && texts.length > 2 ? [...texts, texts.slice(1).join(" ")] : texts; // what it prints is one text
    if (assigned.size > 0 && scripts.some((text, index) => lexed.literals[index] === undefined && scriptsOf(text).some((filled) => script(filled)))) return true;
  }
  if (assigned.size > 0 && inputs.some((text) => scriptsOf(text).some((filled) => script(filled)))) return true;
  if (!spellsDeploymentChange(command)) return false;
  // On a plain line every `omega deploy` in the text is one of the commands read above.
  return !(exemptSeen && !anomalies && !/[`$]|[<>]\(|<</.test(command));
}

export interface OmegaCommandRiskAssessment {
  readonly level: OmegaCommandRiskLevel;
  readonly factors: readonly string[];
}

/**
 * Strip literal quoted heredoc bodies fed strictly into plain file writers (`cat` / `tee` without
 * piping into a shell or interpreter) so static code/string literals inside a file being written
 * (e.g. `cat > gen_log.py <<'EOF'` containing `"curl/8.4.0"` or `"/api/v1/checkout"`) are not
 * misclassified as live shell network commands or host filesystem targets (M10K-007).
 *
 * Security invariants (fail-closed):
 * - Only strips when every heredoc delimiter on the header line is quoted (`'EOF'`, `"EOF"`, `\EOF`),
 *   which prevents bash parameter expansion and command substitution inside the body.
 * - Only strips when the simple command receiving the heredoc is `cat` or `tee` (optionally `/bin/` or
 *   `/usr/bin/` qualified) and does NOT pipe (`|`) or run command substitution (`$(`, backticks).
 * - Preserves the header line itself (so `cat > /etc/passwd <<'EOF'` still flags `/etc/passwd`) and
 *   every line after the closing delimiter (so chained commands after `EOF` are still scanned).
 * - If any heredoc lacks a matching closing delimiter line, returns the original command untouched.
 */
const QUOTED_HEREDOC_TOKEN_RE = /<<(-?)\s*(?:'([A-Za-z0-9_.-]+)'|"([A-Za-z0-9_.-]+)"|\\([A-Za-z0-9_.-]+))/g;
const ANY_HEREDOC_TOKEN_RE = /<<-?(?!<)/g;
const DATA_HEREDOC_WRITER_RE = /^(?:\/(?:usr\/)?bin\/)?(?:cat|tee)$/i;

function firstCommandWordForHeredocSegment(segment: string): string | undefined {
  const tokens = segment.trim().split(/\s+/).filter((t) => t.length > 0);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue; // env assignment
    if (/^(?:\d*>+>|>>|>|<\d*|<<-?)/.test(tok)) {
      // Skip redirection operator and its separate target token if any
      if (/^(?:\d*>+|>>|>|<|<<-?)$/.test(tok)) i += 1;
      continue;
    }
    return tok;
  }
  return undefined;
}

/** Strip literal quoted heredoc data bodies before shell-command risk classification. */
export function stripQuotedDataHeredocBodies(command: string): string {
  if (!command.includes("<<") || !command.includes("\n")) {
    return command;
  }
  const lines = command.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    out.push(line);
    const totalHeredocs = line.match(ANY_HEREDOC_TOKEN_RE)?.length ?? 0;
    if (totalHeredocs === 0) continue;

    // Inspect every quoted heredoc descriptor on this line; fail closed if any heredoc is unquoted.
    const descriptors: Array<{ readonly stripTabs: boolean; readonly delim: string }> = [];
    QUOTED_HEREDOC_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = QUOTED_HEREDOC_TOKEN_RE.exec(line)) !== null) {
      const delim = match[2] ?? match[3] ?? match[4];
      if (delim !== undefined) {
        descriptors.push({ stripTabs: match[1] === "-", delim });
      }
    }
    if (descriptors.length !== totalHeredocs) {
      return command;
    }

    // Verify every segment containing `<<` is a plain `cat`/`tee` without pipe or command substitution.
    const segments = line.split(/&&|\|\||;/);
    const heredocSegments = segments.filter((seg) => seg.includes("<<"));
    const safeDataOnly = heredocSegments.length > 0 && heredocSegments.every((seg) => {
      if (seg.includes("|") || seg.includes("$(") || seg.includes("`")) return false;
      const verb = firstCommandWordForHeredocSegment(seg);
      return verb !== undefined && DATA_HEREDOC_WRITER_RE.test(verb);
    });
    if (!safeDataOnly) {
      continue;
    }

    // Advance past each heredoc's body lines up through its closing delimiter line.
    let cursor = i + 1;
    let allClosed = true;
    for (const desc of descriptors) {
      let found = false;
      while (cursor < lines.length) {
        const raw = lines[cursor]!.replace(/\r$/, "");
        const candidate = desc.stripTabs ? raw.replace(/^\t+/, "") : raw;
        cursor += 1;
        if (candidate === desc.delim) {
          out.push(lines[cursor - 1]!);
          found = true;
          break;
        }
      }
      if (!found) {
        allClosed = false;
        break;
      }
    }
    if (!allClosed) {
      return command;
    }
    i = cursor - 1;
  }
  return out.join("\n");
}

/**
 * Classify a command's risk using the built-in heuristic rules. Pure + deterministic. The rules read
 * the line as written (with quoted data-only heredoc bodies stripped so file contents don't masquerade
 * as shell commands); `createOmegaWorkerCommandApproval` also classifies each simple command of it.
 */
export function classifyOmegaCommandRisk(rawCommand: string): OmegaCommandRiskAssessment { return withOneSearch(() => classifyInBothSpellings(rawCommand), (risk) => higherRisk(risk, { level: "high", factors: [TOO_LARGE_TO_GRADE] }, RISK_ORDER)); }
function classifyInBothSpellings(rawCommand: string): OmegaCommandRiskAssessment { const plain = withPlainProgramNames(rawCommand); return plain === rawCommand ? classifyAsWritten(rawCommand) : higherRisk(classifyAsWritten(rawCommand), classifyAsWritten(plain), RISK_ORDER); } function classifyAsWritten(rawCommand: string): OmegaCommandRiskAssessment {
  const command = stripQuotedDataHeredocBodies(rawCommand);
  const factors: string[] = [];
  let level: OmegaCommandRiskLevel = "low";
  const found: LineFindings = { programSearch: false, renames: { launchers: new Set(), unknown: new Set(), copies: new Set(), words: new Set(), any: false } }, deployment = withinOwnShellReadBudget(new ShellReadBudget(command.length),
    () => isDeploymentWithRenames(command, found) ? "deployment_change" : undefined, () => TOO_LARGE_TO_GRADE);
  const movesSearch = found.programSearch && ratesPathSettings(() => writesOutItsPrograms(command)); if (deployment !== undefined || movesSearch) {
    factors.push(...(deployment !== undefined ? [deployment] : []), ...(movesSearch ? ["env_command_injection"] : []));
    level = "high"; // a line not read to its end, or one that decides where programs are found, is asked about, never rated low
  }
  const windows = readsAsWindows();
  const plain = windows ? withoutProgramEndings(command) : command;
  for (const rule of BUILTIN_RISK_RULES) {
    if (regExpTest(rule.pattern, command) || (plain !== command && regExpTest(rule.pattern, plain)) || removeShapeMatches(rule.factor, command)) {
      factors.push(rule.factor);
      if (RISK_ORDER[rule.level] > RISK_ORDER[level]) level = rule.level;
    }
  }
  // A chain of wrappers (`env env … true`) hands this reading a command per wrapper, each nearly the whole line. Past its
  // room the line is rated as one that `cmd` and PowerShell are given whole, so a command written out in it still counts.
  const windowsRisks = !windows ? [] : withinOwnShellReadBudget(new ShellReadBudget(command.length), () => windowsCommandRisks(command),
    () => [...windowsCommandRisks(command, (line) => ["cmd", "powershell"].map((shell) => ({ words: [shell, "-c", line], exact: [] }))),
      { level: "high" as const, factor: TOO_LARGE_TO_GRADE }]);
  for (const hit of windowsRisks) {
    if (!factors.includes(hit.factor)) factors.push(hit.factor);
    if (RISK_ORDER[hit.level] > RISK_ORDER[level]) level = hit.level;
  }
  return { level, factors };
}

/** A line that sets a variable: `d=x`, `declare d=x`, `${d:=x}`. */
const SETS_VARIABLE = /(?:^|[\s;&|({'"]|\$\{)([A-Za-z_]\w*):?=/g;

/**
 * How to write a line so that it runs where nobody can be asked, for one rated `deployment_change` that sets a variable and
 * uses it. Undefined for a line without one (`CI=1 omega $X`), and for one that names a deployment itself.
 */
export function writtenOutAdvice(line: string): string | undefined {
  if (/deploy/i.test(line)) return undefined;
  const used = new Set([...line.matchAll(/\$\{?([A-Za-z_]\w*)/g)].map(([, name]) => name));
  if (![...line.matchAll(SETS_VARIABLE)].some(([, name]) => used.has(name))) return undefined;
  return "This line sets a variable, and what it then runs cannot be told from its text; write the value out where it is used, for example `make -C $PWD/build` instead of `DIR=$PWD/build; make -C $DIR`.";
}

/**
 * Rules are exact text, a leading-text prefix (`git push` matches `git push origin main`), a `*` glob
 * over the whole command, or `re:<regex>`. A shell line is graded per simple command: the commands
 * after `&&` `||` `;` `|` and newlines, inside `$( )`, inside `bash -c '…'`, and the command a wrapper
 * such as `sudo`, `env` or `timeout` starts.
 */
export interface OmegaWorkerCommandApprovalPolicy {
  /**
   * If set, a line auto-allows only when EVERY simple command in it matches one of these (or the
   * whole line equals one exactly); otherwise it falls to defaultDecision.
   */
  readonly allow?: readonly string[];
  /** A line is denied outright when the whole line or ANY simple command in it matches (highest precedence). */
  readonly deny?: readonly string[];
  /**
   * A line always requires approval when the whole line or ANY simple command in it matches (after
   * deny, before the risk gate).
   */
  readonly requireApprovalFor?: readonly string[];
  /** Risk strictly above this routes to requires_approval. Default "moderate". */
  readonly autoApproveMaxRisk?: OmegaCommandRiskLevel;
  /** Decision for unmatched commands when an allow list or this default is set. Default "denied" with an allow list. @default "denied" */
  readonly defaultDecision?: Exclude<OmegaWorkerCommandDecision, never>;
  /**
   * A call of a tool the forge of `omega code-worker --forge-governed` attaches, or of its forge_tool (the forge offers no improve_tool):
   * `"ask"` (also when unset) asks the person at the terminal, and with no terminal refuses it; `"deny"` refuses every
   * such call, at a terminal too. Nothing here approves a call, and shell commands do not read it.
   */
  readonly forgedToolCalls?: "ask" | "deny";
  /**
   * Who decides a sandbox command this policy grades `requires_approval` when the sandbox has no `commandApprover`.
   * Unset (the default): nobody, and the command is refused. `"approveTool"`: the run's `approveTool` handler, asked about
   * that one command as its own request (tool `omega_sandbox_command`) while a tool call of a run that has one runs it;
   * only a plain yes runs it. Opting in hands those commands to whatever `approveTool` answers, so a handler that
   * approves every call approves them too. A `commandApprover` still wins, and `denied` is never asked.
   */
  readonly ask?: "approveTool";
}

export interface OmegaWorkerCommandApproval {
  readonly protocol: typeof OMEGA_WORKER_COMMAND_APPROVAL_PROTOCOL;
  readonly approvalId: string;
  readonly fingerprint: string;
  readonly at: string;
  readonly command: string;
  readonly commandTruncated?: boolean;
  /**
   * Present only with `commandTruncated`: the whole command's length in UTF-8 bytes, so a surface can say how much of it
   * `command` leaves out (lead ruling 226; {@link omegaWorkerCommandApprovalTruncation}).
   */
  readonly commandBytes?: number;
  /**
   * Present only with `commandTruncated`: the SHA-256 (lowercase hex) of the whole text this approval graded: a sandbox's
   * `context.command` (the whole line), or `context.program` when the approval grades one program of the line.
   */
  readonly commandSha256?: string;
  readonly workerId?: string;
  readonly deliveryId?: string;
  readonly decision: OmegaWorkerCommandDecision;
  readonly riskLevel: OmegaCommandRiskLevel;
  readonly riskFactors: readonly string[];
  readonly reasons: readonly string[];
  readonly matchedRule?: { readonly kind: "deny" | "allow" | "require_approval"; readonly rule: string };
  readonly metadata?: JsonObject;
}

/** Input of `createOmegaWorkerCommandApproval`: the command to grade and the policy to grade it by. */
export interface CreateOmegaWorkerCommandApprovalInput {
  /** The shell command to grade. */
  readonly command: string;
  /**
   * The deny, require-approval and allow rules and the risk limit. When absent, a command is allowed
   * unless its risk is above `"moderate"`.
   */
  readonly policy?: OmegaWorkerCommandApprovalPolicy;
  /** The worker that proposed the command, recorded on the approval. */
  readonly workerId?: string;
  /** The delivery the command belongs to, recorded on the approval. */
  readonly deliveryId?: string;
  /** The decision time, as an ISO 8601 timestamp. When absent, the current time. */
  readonly at?: string;
  /** The approval's id. When absent, one derived from the approval's content. */
  readonly approvalId?: string;
  /**
   * The most bytes of the command kept on the approval; a longer command is cut and marked
   * `commandTruncated`.
   *
   * @default 4000
   */
  readonly maxCommandBytes?: number;
  /** Free-form JSON recorded on the approval. */
  readonly metadata?: JsonObject;
}

/**
 * Grade a proposed worker command into an auditable approval decision. Precedence:
 * 1) deny rule -> denied; 2) requireApprovalFor rule -> requires_approval;
 * 3) risk above autoApproveMaxRisk -> requires_approval; denied when 4) denies it and no risk rule above that is spelled in the line; what 4) denies as written stays denied when 2) or 3) hold only for the plain names;
 * 4) allow list or explicit default set -> allowed if matched else defaultDecision; 5) otherwise allowed.
 */
export function createOmegaWorkerCommandApproval(
  input: CreateOmegaWorkerCommandApprovalInput
): OmegaWorkerCommandApproval {
  const policy = ownField(input, "policy") ?? {};
  const command = input.command;
  const graded = gradeLineRules(command, policy); // every reading of the line spends from one budget; past it, it asks
  const risk = graded.risk;
  const tooLarge = graded.tooLarge;
  const reasons: string[] = [];
  let decision: OmegaWorkerCommandDecision;
  let matchedRule: OmegaWorkerCommandApproval["matchedRule"];

  const denyRule = graded.denyRule;
  const approvalRule = graded.approvalRule;
  const allowRule = graded.allowRule;
  const maxRisk = ownField(policy, "autoApproveMaxRisk") ?? "moderate"; const unlisted = allowRule === undefined && ownDefaultDecisionDenies(policy);
  const configuredDefaultDecision = ownDefaultDecision(policy);
  const defaultDecision = configuredDefaultDecision ?? "denied"; // the policy's own; inherited, none or only a Proxy's get trap's: denied, never approved

  if (denyRule !== undefined) {
    decision = "denied";
    matchedRule = { kind: "deny", rule: denyRule };
    reasons.push(`matched deny rule "${denyRule}"`, ...(graded.onlyInPowerShell ? [IN_POWERSHELL_REASON] : []));
  } else if (approvalRule !== undefined && (!unlisted || asksAsWritten(command, policy, maxRisk))) {
    decision = "requires_approval";
    matchedRule = { kind: "require_approval", rule: approvalRule };
    reasons.push(`matched require-approval rule "${approvalRule}"`, ...(graded.onlyInPowerShell ? [IN_POWERSHELL_REASON] : []));
  } else if ((tooLarge || graded.asks || RISK_ORDER[risk.level] > RISK_ORDER[maxRisk]) && (!unlisted || asksAsWritten(command, policy, maxRisk))) {
    const unread = staysDenied(command, policy, graded, maxRisk); decision = unread || (tooLarge && graded.denies) ? "denied" : "requires_approval"; // a deny rule may match a command never read
    reasons.push(tooLarge ? TOO_LARGE_TO_GRADE_REASON : graded.asks ? NOT_READ_REASON : `risk ${risk.level} exceeds auto-approve max ${maxRisk}`, ...(unread ? [noAllowRuleReason(policy, "denied", command, graded.notCovered)] : []));
    const advice = !tooLarge && !unread && risk.factors.includes("deployment_change") ? writtenOutAdvice(command) : undefined;
    if (advice !== undefined) reasons.push(advice);
  } else if (ownField(policy, "allow") !== undefined || configuredDefaultDecision !== undefined) {
    if (allowRule !== undefined) {
      decision = "allowed";
      matchedRule = { kind: "allow", rule: allowRule };
      reasons.push(`matched allow rule "${allowRule}"`);
    } else {
      decision = defaultDecision; if (graded.notRead) reasons.push(NOT_READ_REASON);
      const asks = tooLarge || graded.asks || approvalRule !== undefined || RISK_ORDER[risk.level] > RISK_ORDER[maxRisk]; // the rules would let it be asked about, not run
      reasons.push(noAllowRuleReason(policy, defaultDecision, command, graded.notCovered) + rulesToAddReason(defaultDecision, asks ? [] : graded.rulesToAdd)); // says so when the default is not the policy's own (lead ruling 411 A2)
    }
  } else {
    decision = "allowed";
    reasons.push("no deny/approval/allow constraint; risk within limit");
  }
  if (risk.factors.length > 0) {
    reasons.push(`risk factors: ${risk.factors.join(", ")}`);
  }

  const maxBytes = ownField(input, "maxCommandBytes") ?? OMEGA_WORKER_COMMAND_APPROVAL_DEFAULT_MAX_COMMAND_BYTES;
  const { text: storedCommand, truncated } = truncateToBytes(command, maxBytes);

  const shape = cleanObject({
    protocol: OMEGA_WORKER_COMMAND_APPROVAL_PROTOCOL,
    command: storedCommand,
    ...(truncated ? { commandTruncated: true, commandBytes: Buffer.byteLength(command, "utf8"), commandSha256: createHash("sha256").update(command, "utf8").digest("hex") } : {}),
    ...(ownField(input, "workerId") !== undefined ? { workerId: ownField(input, "workerId")! } : {}),
    ...(ownField(input, "deliveryId") !== undefined ? { deliveryId: ownField(input, "deliveryId")! } : {}),
    decision,
    riskLevel: risk.level,
    riskFactors: risk.factors,
    reasons,
    ...(matchedRule !== undefined ? { matchedRule } : {}),
    ...(ownField(input, "metadata") !== undefined ? { metadata: ownField(input, "metadata")! } : {})
  });
  const fingerprint = stableFingerprint(shape as JsonValue);

  return cleanObject<OmegaWorkerCommandApproval>({
    ...(shape as JsonObject),
    approvalId: ownField(input, "approvalId") ?? `worker-command-approval-${fingerprint.slice(0, 16)}`,
    fingerprint,
    at: ownField(input, "at") ?? nowIso()
  });
}

/** Returns the approval as a JSON object, with undefined fields removed. */
export function omegaWorkerCommandApprovalToJson(approval: OmegaWorkerCommandApproval): JsonObject {
  return cleanObject(approval);
}

/**
 * What a sandbox hands its `commandApprover` beside the approval. `command` is always the whole line that runs when the
 * approver says yes. The approval grades either that whole line, or (when a rule meets one program the line starts, such
 * as the `git push` inside `sh -c '...; git push'`) only that program, named in `program`. The approval's `command` and
 * `commandSha256` describe the text it graded, so an approver that shows a person `approval.command` for a program-level
 * approval shows only the program: show `command` with it. The context has no prototype, so a field it does not hold
 * reads `undefined` even when `Object.prototype` carries one.
 */
export interface OmegaWorkerCommandApproverContext {
  /** The whole command line, every byte of what runs when the approver says yes. */
  readonly command: string;
  /**
   * Present only when the approval grades one program of the line rather than the whole line: that program's words, as
   * the approval graded them (a word built at run time reads `<unknown>`). The approval's `command` is this text, cut at
   * 4,000 bytes with `commandTruncated` when it is longer, and then its `commandSha256` is this text's SHA-256.
   */
  readonly program?: string;
}

/**
 * What an approval surface says about a command it shows only part of: every surface that shows a
 * truncated approval, or cuts a long command itself, says how many bytes it does not show and how long the command is,
 * offers the whole command, and names on its approve action that the whole command runs.
 */
export interface OmegaCommandTruncation {
  /** The UTF-8 bytes of the command the surface shows. */
  readonly shownBytes: number;
  /** The command's whole length in UTF-8 bytes: what runs. */
  readonly totalBytes: number;
  /** `totalBytes - shownBytes`, always above zero. */
  readonly hiddenBytes: number;
  /** `"<hidden> more bytes not shown (the command is <total> bytes)"`, with thousands separators. */
  readonly notice: string;
  /** The approve action's label: `"approve (runs the full <total>-byte command)"`. */
  readonly approveLabel: string;
}

/**
 * The truncation notice for a command a surface shows `shownBytes` of, out of `totalBytes`; `undefined` when nothing is
 * hidden (a short command shows no notice).
 */
export function omegaCommandTruncation(shownBytes: number, totalBytes: number): OmegaCommandTruncation | undefined {
  const shown = Math.max(0, Math.floor(shownBytes)), total = Math.max(0, Math.floor(totalBytes));
  if (total <= shown) return undefined;
  const count = (value: number): string => value.toLocaleString("en-US");
  return {
    shownBytes: shown,
    totalBytes: total,
    hiddenBytes: total - shown,
    notice: `${count(total - shown)} more bytes not shown (the command is ${count(total)} bytes)`,
    approveLabel: `approve (runs the full ${count(total)}-byte command)`
  };
}

/**
 * The truncation notice for an approval that holds only the start of its command (`commandTruncated`, with
 * `commandBytes`); `undefined` for an approval that holds the whole command.
 */
export function omegaWorkerCommandApprovalTruncation(approval: OmegaWorkerCommandApproval): OmegaCommandTruncation | undefined {
  const total = ownField(approval, "commandBytes");
  if (ownField(approval, "commandTruncated") !== true || typeof total !== "number") return undefined;
  return omegaCommandTruncation(Buffer.byteLength(approval.command, "utf8"), total);
}

/**
 * A short JSON summary of an approval for traces: protocol, id, decision, risk level, risk factors and
 * the matched rule.
 */
export function summarizeOmegaWorkerCommandApproval(approval: OmegaWorkerCommandApproval): JsonObject {
  return cleanObject({
    protocol: approval.protocol,
    approvalId: approval.approvalId,
    decision: approval.decision,
    riskLevel: approval.riskLevel,
    riskFactors: approval.riskFactors,
    ...(approval.matchedRule !== undefined ? { matchedRule: approval.matchedRule } : {})
  });
}

/** True when the value is a worker command approval record (`omega-worker-command-approval/v0`). */
export function isOmegaWorkerCommandApproval(value: unknown): value is OmegaWorkerCommandApproval {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_WORKER_COMMAND_APPROVAL_PROTOCOL &&
    typeof value.fingerprint === "string" &&
    typeof value.decision === "string"
  );
}

/** Returns the value as a worker command approval, or throws when it is not one. */
export function parseOmegaWorkerCommandApproval(value: unknown): OmegaWorkerCommandApproval {
  if (!isOmegaWorkerCommandApproval(value)) {
    throw new Error("Value is not a valid omega-worker-command-approval/v0 artifact.");
  }
  return value;
}

/** Match a command against a rule list. Supports exact, `*` glob, and `re:<regex>` rules. */
function firstMatchingRule(rules: readonly string[] | undefined, command: string, wholeProgram = false): string | undefined {
  if (!rules) return undefined;
  for (const rule of rules) {
    if (matchesCommandRule(rule, command, wholeProgram && !/\s/u.test(rule.trim())) || (readsAsWindows() && matchesPlainRule(rule, command))) return rule;
  }
  return undefined;
}

/** The first rule matching the whole line or any of its simple commands. */
function firstRuleMatchingAny(rules: readonly string[] | undefined, candidates: readonly string[], wholeProgram = false): string | undefined {
  if (!rules) return undefined;
  for (const candidate of candidates) {
    const rule = firstMatchingRule(rules, candidate, wholeProgram);
    if (rule !== undefined) return rule;
  }
  return undefined;
}

/**
 * The allow rule that covers the line: one equal to the whole line, else the first command's rule
 * when EVERY simple command matches some rule. A prefix or glob over the whole line is not enough,
 * because `git status; rm -rf x` starts with `git status`. `opens`: what a redirect in the line opens.
 */
function allowRuleCoveringLine(rules: readonly string[] | undefined, command: string, leaves: readonly string[], opens: RedirectTarget): string | undefined {
  if (!rules) return undefined;
  const exact = rules.find((rule) => rule.trim() !== "" && rule.trim() === command.trim());
  if (exact !== undefined) return exact;
  const covered = opens === "socket" ? [] : leaves.length > 0 ? leaves : [command]; // a redirect is not a reviewed word: only a rule for every line covers a file it writes
  const matched = covered.length === 0 ? [undefined] : covered.map((leaf) => rules.find((rule) => (opens !== "file" || EVERY_LINE_RULE.test(rule.trim())) && matchesCommandRule(rule, leaf, true)));
  return matched.every((rule) => rule !== undefined) ? matched[0] : undefined;
}

/** The highest risk over the line and its simple commands, with every factor found. */
function classifyCandidates(candidates: readonly string[], classify = classifyOmegaCommandRisk): OmegaCommandRiskAssessment {
  const factors: string[] = [];
  let level: OmegaCommandRiskLevel = "low";
  for (const candidate of candidates) {
    const assessed = classify(candidate);
    for (const factor of assessed.factors) if (!factors.includes(factor)) factors.push(factor);
    if (RISK_ORDER[assessed.level] > RISK_ORDER[level]) level = assessed.level;
  }
  return withNestingTooDeep(candidates, { level, factors });
}

function matchesCommandRule(rule: string, command: string, wholeWords = false): boolean {
  const trimmed = rule.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("re:")) {
    try {
      return new RegExp(trimmed.slice(3)).test(command);
    } catch {
      return false;
    }
  }
  if (trimmed === command) return true;
  if (!trimmed.includes("*")) {
    // the leading words (e.g. "git push" matches "git push origin main"); an allow rule ends at a word ("git" is not "gitx")
    return command.trim().startsWith(trimmed) && (!wholeWords || /^(?:\s|$)/u.test(command.trim().slice(trimmed.length)));
  }
  // `*` is any run of characters, line breaks included, read in one pass (a `.*` regex retries from every split)
  return globMatches(trimmed, command.trim());
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateToBytes(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: value.length > 0 };
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return { text: value, truncated: false };
  let end = Math.min(value.length, maxBytes);
  while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) end -= 1;
  return { text: textStart(value, end), truncated: true };
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// PPOLL-SANDBOX: the grading reads the policy's fields and the input's optional fields as the caller set them, never one
// only Object.prototype holds (an inherited deny, allow or requireApprovalFor would otherwise decide a sandbox's command
// approval, an inherited maxCommandBytes would cut the command the approver is shown, and an inherited approvalId, at,
// workerId, deliveryId or metadata would be recorded on the approval). Imports are hoisted; this one sits here so the
// change leaves every earlier line where it was.
import { ownField, regExpExec, regExpTest } from "./own-fields.js";
// PPOLL-AUTHZ-DEFAULT fold: the policy's defaultDecision is read as the policy holds it, never from
// Object.prototype, and one only a Proxy's get trap answers is undetermined, so an unmatched line is denied. Kept at the
// end of the file so the lines above, which the docs cite, do not move.
// Lead ruling 411 A2: such a policy's line is still "denied", and its reason says the default was not the policy's own.
import { TRAP_ONLY, answeredOnlyFromOutside, ownOrTrapOnly } from "./access-policy-reads.js";

/**
 * The policy's own `defaultDecision` (own-fields.ts' ownField rule: the policy's own, or its class's or base object's,
 * never an `Object.prototype`'s), or `undefined` when it holds none of its own or only a Proxy's `get` trap answers it, so
 * the caller's `"denied"` applies.
 */
function ownDefaultDecision(policy: OmegaWorkerCommandApprovalPolicy): OmegaWorkerCommandDecision | undefined {
  const read = ownOrTrapOnly(policy, "defaultDecision");
  return read === TRAP_ONLY ? undefined : (read as OmegaWorkerCommandDecision | undefined);
}

/** The reason for a line no allow rule covers, when the default was not the policy's own (lead ruling 411 A2). Internal. */
const DEFAULT_NOT_OWN_REASON =
  "no allow rule matched; default denied (the policy's defaultDecision is not its own: only Object.prototype or a Proxy's get trap answers it)";

/**
 * The reason a line no allow rule covers is given `decision` with: the usual `no allow rule matched; default <decision>`,
 * or {@link DEFAULT_NOT_OWN_REASON} when the policy holds no `defaultDecision` of its own while `Object.prototype`, or
 * only a Proxy's `get` trap, answers one. The decision is then `"denied"` (line 178); this only names why.
 */
function noAllowRuleReason(policy: OmegaWorkerCommandApprovalPolicy, decision: OmegaWorkerCommandDecision, command: string, notCovered: LineRules["notCovered"]): string {
  return (answeredOnlyFromOutside(policy, "defaultDecision") ? DEFAULT_NOT_OWN_REASON : `no allow rule matched; default ${decision}`) + redirectNotCoveredReason(decision, command, notCovered);
}

// Command-approval hardening, kept at the end of the file so the lines above, which the docs cite, do not move.
import { higherRisk } from "./higher-risk.js";
import { withPlainProgramNames } from "./program-names.js";
import { ShellReadBudget, ShellReadingTooLarge, TOO_LARGE_TO_GRADE, omegaShellCommandWords, readShellLineAtAnyDepth, readsAsWindows, spendShellReading, withNamesAsWritten, withOneSearch, withinOwnShellReadBudget, withinShellReadBudget } from "./worker-command-segments.js"; import { ratesProgramOfLine } from "./confined-line.js";

/** What one judgement read of a line: every part of it was read within one {@link ShellReadBudget}. */
interface LineRules {
  /** The line and each simple command read in it. */
  readonly candidates: readonly string[];
  readonly risk: OmegaCommandRiskAssessment;
  readonly denyRule: string | undefined;
  readonly approvalRule: string | undefined;
  /** The deny rule, or without one the require-approval rule, names a command that only PowerShell runs of the line ({@link commandsForPowerShell}). */
  readonly onlyInPowerShell: boolean;
  readonly allowRule: string | undefined;
  /** An allow rule that covers the commands of the line but not what a redirect in it opens. */
  readonly notCovered: { readonly rule: string; readonly opens: RedirectTarget } | undefined;
  /** The rules that would cover the line, where only the ending of a program's name (`npm.cmd`) keeps the allow rules from it. */
  readonly rulesToAdd: readonly string[];
  /** The line asked for more reading than its budget: it was not graded, and it is asked about. */
  readonly tooLarge: boolean;
  /** The line may hold more than was read of it. */
  readonly notRead: boolean;
  /** So it is asked about: the policy has a deny or require-approval rule that may name what was not read. */
  readonly asks: boolean;
  /** The policy holds a deny rule: a line too large to grade is refused rather than asked about. */
  readonly denies: boolean;
}

/** The reason given for a line too large, or too deeply chained, to grade within its budget. */
const TOO_LARGE_TO_GRADE_REASON = "the command is too large or too deeply chained to grade against the rules";

/** The reason added where only PowerShell runs what a rule names ({@link LineRules.onlyInPowerShell}). */
const IN_POWERSHELL_REASON = "the command does not say which shell gets it, and PowerShell takes a backtick for its escape sign and would run that part: "
  + "for Git Bash, write $(...) instead of the backticks";

/** The reason given for a line that may hold more than was read of it ({@link LineRules.notRead}). */
const NOT_READ_REASON = "the command is nested too deeply, or has a part whose end is not certain, so it was not checked against the rules to its end: "
  + "split it into shorter commands, or save it as a script file and run that file";

/**
 * Grade the line's rules and risk, spending every reading from ONE budget ({@link ShellReadBudget}): the line's simple
 * commands, each one's risk, and each rule matched against them. A judgement made inside another one (a sandbox grading
 * each program of a line) spends from the outer budget. Past the budget nothing more is read and the line fails closed:
 * a deny rule over the whole line still names itself, a policy with any deny rule refuses the line (a command nobody
 * read may match one), and any other policy asks about it.
 */
function gradeLineRules(command: string, policy: OmegaWorkerCommandApprovalPolicy): LineRules {
  const written = gradeAsWritten(command, policy);
  const plain = withPlainProgramNames(command);
  if (plain === command) return written;
  // Its allow rule never counts: only the line as written can be allowed. Nor does an end that is not certain in it: a small
  // `eof` does not end the here-document of `<<EOF`.
  const named = gradeAsWritten(plain, policy, true, false);
  return {
    ...written,
    risk: higherRisk(written.risk, named.risk, RISK_ORDER),
    denyRule: written.denyRule ?? named.denyRule,
    approvalRule: written.approvalRule ?? named.approvalRule,
    onlyInPowerShell: (written.denyRule === undefined && (named.denyRule !== undefined || written.approvalRule === undefined) ? named : written).onlyInPowerShell,
    tooLarge: written.tooLarge || named.tooLarge
  };
}

/** {@link gradeLineRules} for one spelling of the line. With `names` false its programs count only under the names they are written with, and with `ends` false an end that is not certain is no reason to ask. */
function gradeAsWritten(command: string, policy: OmegaWorkerCommandApprovalPolicy, names = true, ends = true): LineRules {
  const deny = ownField(policy, "deny");
  const denies = deny?.some((rule) => rule.trim() !== "") === true;
  try {
    return withinShellReadBudget(new ShellReadBudget(command.length), () => {
      const segments = readShellSegments(command);
      const candidates = [...new Set([command, ...segments.all])];
      // Each pass below is linear in the text it reads; the candidates can hold far more text than the line.
      const { tooDeep, notCertain } = readShellLineAtAnyDepth(command);
      const notRead = tooDeep || notCertain === true;
      const shown = [...candidates, ...segments.ruled, ...(notRead ? startsOfCommands(command) : [])]; // what the deny and ask rules see
      const firstRuleOver = (texts: readonly string[]): ((rules: readonly string[] | undefined) => string | undefined) => {
        spendShellReading(texts.reduce((sum, text) => sum + text.length, 0));
        // A rule for `git push` also names `git.exe push` on Windows. Allow rules below read the line only as written.
        const { named, moved } = readsAsWindows() ? withPlainNames(command, texts) : { named: texts, moved: [] };
        return (rules) => firstRuleMatchingAny(rules, named) ?? firstRuleMatchingAny(rules, moved, true);
      };
      const firstRule = firstRuleOver(shown), known = new Set(shown);
      const more = commandsForPowerShell(command).filter((text) => !known.has(text));
      const inPowerShell = more.length === 0 ? () => undefined : firstRuleOver(more);
      const denyRule = firstRule(deny), approvalRule = firstRule(ownField(policy, "requireApprovalFor"));
      const denyThere = denyRule === undefined ? inPowerShell(deny) : undefined;
      const askThere = approvalRule === undefined ? inPowerShell(ownField(policy, "requireApprovalFor")) : undefined;
      const asks = ends && notRead && (denies || ownField(policy, "requireApprovalFor")?.some((rule) => rule.trim() !== "") === true);
      const risk = classifyCandidates(candidates, names ? classifyOmegaCommandRisk : classifyAsWritten);
      const allow = ownField(policy, "allow"), opens = allow === undefined || ratesProgramOfLine() ? "none" : redirectTarget(command);
      const allowRule = allowRuleCoveringLine(allow, command, segments.leaves, opens);
      const rule = allowRule === undefined && opens !== "none" ? allowRuleCoveringLine(allow, command, segments.leaves, "none") : undefined;
      return {
        candidates,
        risk: asks && !risk.factors.includes("nested_too_deep") ? ratedNotRead(risk) : risk,
        notRead,
        asks,
        denyRule: denyRule ?? denyThere,
        approvalRule: approvalRule ?? askThere,
        onlyInPowerShell: denyThere !== undefined || (denyRule === undefined && askThere !== undefined),
        allowRule,
        notCovered: rule === undefined ? undefined : { rule, opens },
        rulesToAdd: allow === undefined || allowRule !== undefined || opens !== "none" ? [] : rulesForNamesWithEnding(allow, command, segments.leaves),
        tooLarge: false,
        denies
      };
    });
  } catch (error) {
    if (!(error instanceof ShellReadingTooLarge || error instanceof RangeError)) throw error; // RangeError: nested too deep
    return { candidates: [command], risk: { level: "high", factors: [TOO_LARGE_TO_GRADE] }, denyRule: firstMatchingRule(deny, command), approvalRule: undefined, onlyInPowerShell: false, allowRule: undefined, notRead: false, asks: false, notCovered: undefined, rulesToAdd: [], tooLarge: true, denies };
  }
}

/** The allow rules that name every line, so a write to a file is no surprise: only stars (`*`, `**`), `re:.*` and `re:^.*$`. */
const EVERY_LINE_RULE = /^(?:\*+|re:(?:\.\*|\^\.\*\$))$/u;

/** The longest rule a refusal writes out: past it, the refusal names the whole line instead of a text nobody can paste. */
const SHOWN_RULE_MAX_CHARS = 2_000;

/** What the redirects of a line open that no word of it shows: a socket (also beside a file), a file it writes, or neither. */
type RedirectTarget = "none" | "file" | "socket";

/**
 * What a line opens through a redirect an allow rule never saw: an allow rule names words (`cat`), and `cat a > ~/.bashrc`
 * or `cat < /dev/tcp/host/port` adds a write or a socket no word shows, at any depth the rules are matched at
 * (`bash -lc 'cat a > out.txt'`, the spelling a sandbox grades, included). Only a standard sink (`2>/dev/null`) and
 * descriptor copies (`2>&1`) stay covered; the whole line written as an exact rule still is, and a rule that names every
 * line ({@link EVERY_LINE_RULE}) covers a write to a file.
 */
function redirectTarget(command: string): RedirectTarget {
  const opened = readShellLineAtAnyDepth(command).redirects.map(({ op, target }): RedirectTarget => {
    if (op === "<<<" || ((op === ">&" || op === "<&") && /^(?:\d+-?|-)$/u.test(target))) return "none";
    if (/^\/dev\/(?:tcp|udp)\//u.test(target)) return "socket";
    return op.includes(">") && !["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/fd/1", "/dev/fd/2"].includes(target) ? "file" : "none";
  });
  return opened.includes("socket") ? "socket" : opened.includes("file") ? "file" : "none";
}

/**
 * Why a line whose commands the allow rules cover is not covered: what its redirect opens, and what does cover the line.
 * `command` is the text that was graded (`bash -c 'ls > log.txt'` in a sandbox, not the script alone), so the rule written
 * out here, as a JSON string, is the one that allows this call.
 */
function redirectNotCoveredReason(decision: OmegaWorkerCommandDecision, command: string, notCovered: LineRules["notCovered"]): string {
  if (notCovered === undefined || decision === "allowed") return "";
  const opened = notCovered.opens === "file" ? "writes to a file" : "opens a network connection with a redirect";
  const rule = JSON.stringify(command.trim());
  const add = rule.length <= SHOWN_RULE_MAX_CHARS ? `add the rule ${rule} to \`allow\`` : "add the whole line, exactly as it was judged, to `allow` as one rule";
  return `; the line ${opened}, which an allow rule such as "${notCovered.rule}" does not cover: ${add}, or set \`defaultDecision: "allowed"\``;
}

/** The name of a command's program, and the ending that Windows also starts it under (`npm.cmd test`). */
const NAME_WITH_ENDING = /^([^\s"'\\/*]+)(\.(?:cmd|exe|bat))(?=\s|$)/iu;

/**
 * The rules to add for a line whose programs the allow rules cover under their names without `.cmd`, `.exe` or `.bat`: each
 * such rule for the name as it is written (`npm test` gives `npm.cmd test`), or the command itself where the rule does not
 * begin with the name. Empty where these rules would not cover the whole line.
 */
function rulesForNamesWithEnding(rules: readonly string[], command: string, leaves: readonly string[]): readonly string[] {
  const added = new Set<string>();
  for (const leaf of leaves.length > 0 ? leaves : [command]) {
    if (rules.some((rule) => matchesCommandRule(rule, leaf, true))) continue;
    const text = leaf.trim();
    const [written = "", name = ""] = regExpExec(NAME_WITH_ENDING, text) ?? [];
    if (name === "") return [];
    const rule = rules.find((candidate) => matchesCommandRule(candidate, name + text.slice(written.length), true))?.trim();
    if (rule === undefined) return [];
    const toAdd = rule.startsWith(name) && /^(?:\s|$)/u.test(rule.slice(name.length)) ? written + rule.slice(name.length) : text;
    if (toAdd.length > SHOWN_RULE_MAX_CHARS || !matchesCommandRule(toAdd, leaf, true)) return [];
    added.add(toAdd);
  }
  return added.size <= 5 ? [...added] : [];
}

/** The sentence of a refusal that names the rules to add, each as a JSON string; empty where there is none. */
function rulesToAddReason(decision: OmegaWorkerCommandDecision, rules: readonly string[]): string {
  if (decision !== "denied" || rules.length === 0) return "";
  const shown = rules.map((rule) => JSON.stringify(rule)).join(" and ");
  return `; an allow rule covers a program only under the name it is written with: add the rule${rules.length > 1 ? "s" : ""} ${shown} to \`allow\``;
}

/** Long `rm` options by name; GNU rm also takes any unique abbreviation (`--rec`, `--fo`). */
const RM_LONG_OPTIONS = ["force", "interactive", "one-file-system", "no-preserve-root", "preserve-root", "recursive", "dir", "verbose", "help", "version"];

/**
 * The removal factors of the risk table read from `rm`'s own grammar rather than its spelling: `-r -f`, `-fR`,
 * `--recursive --force`, `--rec --fo` and `-rf -- /` are the same command, and options after an operand count
 * (`rm $(echo victim) -rf`). Each `rm` (or `/bin/rm`) word is read up to the end of its simple command, in the words the
 * shell-line lexer reads at every depth (`$(rm`, `` `rm ``, `(rm`, `bash -c 'rm`), so a substitution's `)` or a quoted
 * `;` inside an operand never ends it. The line's whitespace-split words are read too, for text the lexer does not read
 * as commands (`eval 'rm -r -f x'`). The approval also grades each simple command of the line on its own
 * (`worker-command-segments.ts`).
 */
function removeShapeMatches(factor: string, command: string): boolean {
  if (factor !== "recursive_remove" && factor !== "recursive_force_remove" && factor !== "recursive_force_remove_root") return false;
  if (lastRemoval?.command !== command) lastRemoval = { command, factors: removalFactors(command) };
  return lastRemoval.factors.has(factor);
}

/** The last line {@link removeShapeMatches} read: the risk table asks about it once per removal factor. */
let lastRemoval: { command: string; factors: ReadonlySet<string> } | undefined;

/**
 * Each command's words are read once, from the end: what the words after a position tell an `rm` there (its options up
 * to the first `--`, and a `/` operand anywhere) is carried back to the position before, so a line of many `rm` words
 * is read in one pass rather than once per `rm`.
 */
function removalFactors(command: string): ReadonlySet<string> {
  const factors = new Set<string>();
  const program = (word = ""): string => readsAsWindows() ? shellProgramName(word) : word.slice(word.lastIndexOf("/") + 1);
  for (const words of [...readShellLineAtAnyDepth(command).commands, ...whitespaceCommands(command)]) {
    let recursive = false, force = false, root = false;
    for (let at = words.length - 1; at >= 0; at -= 1) {
      const word = words[at]!;
      if (program(word) === "rm" && program(words[at - 1]) !== "git") { // `git rm -r` only unstages
        if (recursive) factors.add("recursive_remove");
        if (recursive && force) factors.add("recursive_force_remove");
        if (recursive && force && root) factors.add("recursive_force_remove_root");
      }
      if (word === "--") {
        recursive = false; // everything after the first `--` is an operand
        force = false;
      } else if (word.startsWith("--")) {
        const name = word.slice(2).split("=")[0]!;
        const matches = RM_LONG_OPTIONS.filter((option) => option.startsWith(name));
        const option = RM_LONG_OPTIONS.includes(name) ? name : matches.length === 1 ? matches[0] : undefined;
        recursive ||= option === "recursive";
        force ||= option === "force";
      } else if (/^-[A-Za-z]+$/u.test(word)) {
        recursive ||= /[rR]/u.test(word);
        force ||= word.includes("f");
      } else root ||= /^\/\*?$/u.test(word);
    }
  }
  return factors;
}

/**
 * The line's whitespace-split words, cut into commands only where a word ends in `;`, `&` or `|`: a trailing `)` or
 * backquote may close a substitution inside an operand, so it never ends a command here, it is only dropped to read
 * the option it follows (`$(rm --force)`). Openers and quotes are dropped from the front of a word (`$(rm`, `'rm`).
 */
function whitespaceCommands(command: string): string[][] {
  const commands: string[][] = [[]];
  for (const written of command.split(/\s+/u)) {
    const word = withoutTrailing(written.replace(/^(?:\$\(|[<>]\(|[`({'"\\])+/u, ""), ";&|)`'\"");
    if (word !== "") commands.at(-1)!.push(word);
    if (";&|".includes(written.at(-1) ?? "\n")) commands.push([]);
  }
  return commands;
}

/** `text` without the run of `characters` it ends with, read back from its end once. */
function withoutTrailing(text: string, characters: string): string {
  let end = text.length;
  while (end > 0 && characters.includes(text[end - 1]!)) end -= 1;
  return text.slice(0, end);
}

/**
 * A line part of which nests deeper than its commands are read (`worker-command-segments.ts`) is rated high
 * (`nested_too_deep`): the deny and require-approval rules never saw the commands in that part.
 */
function withNestingTooDeep(candidates: readonly string[], risk: OmegaCommandRiskAssessment): OmegaCommandRiskAssessment {
  if (!candidates.some((candidate) => readShellLineAtAnyDepth(candidate).tooDeep)) return risk;
  return ratedNotRead(risk);
}

/** What stands at each place of a line where a shell may start a command: a rule may name one there that the reading did not find. */
function startsOfCommands(line: string): readonly string[] {
  spendShellReading(line.length);
  const pieces = line.split(/[\n;&|(){}`"']/).map((piece) => piece.trim().replace(/^(?:(?:!|do|then|else|elif|if|while|until|time)\s+)+/, ""));
  return [...new Set(pieces)].filter((piece) => piece !== "");
}

function ratedNotRead(risk: OmegaCommandRiskAssessment): OmegaCommandRiskAssessment {
  return { level: RISK_ORDER[risk.level] > RISK_ORDER.high ? risk.level : "high", factors: [...risk.factors, "nested_too_deep"] };
}

/**
 * Whether a rule with `*` matches the whole text, `*` standing for any run of characters, line breaks included. The
 * fixed pieces are found left to right, each at its first place after the one before: an earlier place never loses a
 * match a later one would make. Linear in the text, where a regex of several `.*` retries every split of it.
 */
function globMatches(glob: string, text: string): boolean {
  const pieces = glob.split("*");
  const first = pieces[0]!, last = pieces.at(-1)!;
  if (text.length < first.length + last.length || !text.startsWith(first) || !text.endsWith(last)) return false;
  const end = text.length - last.length;
  let at = first.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = text.indexOf(piece, at);
    if (found < 0 || found + piece.length > end) return false;
    at = found + piece.length;
  }
  return true;
}
// The readers of a line's raw text; at the end so that no line above moves (the docs cite this file by line number).
import { ratesPathSettings } from "./confined-line.js";
import { SHELL_DECLARATIONS, declarationWord, evalSets, noteCopies, noteRenames, setsUnseenNames, substitutesOnlyFiles, type ShellRenameReader, type ShellRenames } from "./shell-line-meanings.js";
import { writesOutItsPrograms } from "./shell-line-written-out.js";
import { replaceInnermostExtglobs, spellsDeploymentChange } from "./shell-pattern-readers.js";

/** Every character of a glob but `*` stands for one of the word's, so a glob with more of them than each word has matches none. */
function globLongerThanAll(text: string, words: readonly string[]): boolean {
  const least = withoutBrackets(text).replaceAll("*", "").length;
  return words.every((word) => word.length < least);
}

/** What the reading of a line finds beside a deployment. */
interface LineFindings {
  /** The line may put a folder in front of the ones programs are looked up in, so a known name may run another program. */
  programSearch: boolean;
  /** The names the line gives to other programs: a line that has some is read again with them. */
  readonly renames: ShellRenames;
}

/** A name for a value only the environment holds stays that value: `alias t="$TOOL"; t run` is `$TOOL run`. */
function renameReader(readsLine: (text: string) => boolean): ShellRenameReader {
  return {
    mayLaunch: (text, literal) => literal === undefined ? mayBeLauncher(text, false) && readsLine(text) : isOmegaLauncher(literal, false),
    isUnknown: (text, literal) => literal === undefined && mayBeLauncher(text, false),
    mayBeWord: (text, literal) => literal === undefined ? mayBecome(text, ["deploy"]) && readsLine(text) : literal.toLowerCase() === "deploy"
  };
}

/** Whether a path is the launcher's own program: `omega`, or a package's entry in a folder of that name. */
function isOwnProgram(path: string): boolean {
  return isOmegaLauncher(path, false) && (/^omega/.test(baseName(path)) || /(?:^|\/)@?omega\//i.test(path));
}

/** Whether a command prints where the launcher is: `command -v omega`, `which omega`, `realpath ./bin/omega`. */
function looksUpOwnProgram({ literals }: OmegaShellCommandWordDetails): boolean {
  return /^(?:command|which|type|whereis|realpath|readlink|hash)$/.test(literals[0] ?? "") && literals.some((word, index) => index > 0 && word !== undefined && isOwnProgram(word));
}

/** {@link isDeploymentChange}, read again while the line gives further names to other programs: a use may come first (a loop). */
function isDeploymentWithRenames(command: string, found: LineFindings): boolean {
  const { renames } = found;
  const known = (): number => renames.launchers.size + renames.unknown.size + renames.copies.size + renames.words.size + (renames.any ? 1 : 0);
  for (let before = -1; before !== known();) {
    before = known();
    if (isDeploymentChange(command, 0, found)) return true;
    if (before === 0 && known() === 0) return false;
  }
  return false;
}

/** A word's text with each variable of the line as each plain value the line shows for it, or none when one has none. */
function filledIn(text: string, shownValues: (name: string) => string[]): string[] {
  const names = new Set([...text.matchAll(PLAIN_READ)].map((read) => read[1]!));
  if (names.size === 0) return [];
  let filled = [text];
  for (const name of names) {
    const values = [...new Set(shownValues(name))];
    if (values.length === 0 || filled.length * values.length > 64) return [];
    const read = `\${${name}}`;
    filled = filled.flatMap((one) => {
      const parts = one.split(read);
      return values.map((value) => {
        spendShellReading(one.length + (parts.length - 1) * value.length); // before the text is made: values of values grow fast
        return parts.join(value);
      });
    });
  }
  return filled;
}

/** More programs that run none of their words, beside {@link TEXT_PROGRAMS}. */
const RUNS_NO_WORDS = new Set(["test", "[", "[[", "true", "false", "pwd", "date", "whoami", "hostname", "basename", "dirname", "realpath", "tr", "cut", "sort", "uniq"]);

/**
 * Whether the line sets variables under names it holds but does not show (`KV='a=x b=y'; export $KV`), and a variable is
 * read where a program may run it. A name that only a file holds is the environment's (`export $(cat .env)`).
 */
function setsNamesItUses(
  command: string, commands: readonly OmegaShellCommandWordDetails[], readsLine: (text: string) => boolean, setsMore: (name: string) => boolean,
  resolve: (text: string, splits: boolean) => string | undefined
): boolean {
  // The program may be a variable's value (`e=export; $e a=$b`, `command $e a=$b`): the first word still written as an expansion.
  const read = commands.map((words) => {
    const at = words.literals[0] === undefined ? 0 : /^(?:command|builtin)$/.test(words.literals[0]) && words.literals[1] === undefined ? 1 : -1;
    const program = at < 0 || at >= words.texts.length ? undefined : resolve(words.texts[at]!, words.splits[at] === true);
    return { ...words, written: words.literals, literals: program === undefined ? words.literals : [...words.literals.slice(0, at), program, ...words.literals.slice(at + 1)] };
  });
  let onlyFiles: boolean | undefined;
  const spelled = (text: string): boolean => readsLine(text) || /\$\{[!#]?\w+[^\w}]/.test(text)
    || (/\$\{[0-9@*]/.test(text) && /\(\s*\)|\b(?:function|set)\b/.test(command))
    || (/\$\(…\)|`/.test(text) && !(onlyFiles ??= substitutesOnlyFiles(command)));
  if (!read.some((words) => setsUnseenNames(words, spelled) || evalSets(words, readsLine, setsMore))) return false;
  const others = read.filter((words) => { const { texts, literals } = words; return texts.length > 0 && declarationWord(literals) < 0 && !evalSets(words, readsLine, setsMore); });
  return others.some(({ literals }) => literals[0] === undefined || !(TEXT_PROGRAMS.has(baseName(literals[0])) || RUNS_NO_WORDS.has(literals[0])))
    && (command.includes("<<") || others.some(({ texts, written }) => texts.some((text, index) => written[index] === undefined && text.includes("$"))));
}

/** The builtins that set the variables they name. They run none of their words unless the line gives the name a new meaning. */
const DECLARATIONS = new Set(["export", "readonly", "declare", "typeset", "local"]);

/** Whether the line may define a function or an alias named like the builtin `program`, so that its words may run. */
function givesNewMeaning(program: string, command: string): boolean {
  return DECLARATIONS.has(program) && (/\b(?:alias|enable|eval)\b/.test(command)
    || new RegExp(`(?<![\\w-])${program}\\s*\\(\\s*\\)|\\bfunction\\s+${program}(?![\\w-])`).test(command));
}

/** A word that sets `PATH`: `PATH=…`, `PATH+=…` or its first element, `PATH[0]=…`. */
const SETS_PATH = /^PATH(?:\[[^\]]*\])?\+?=/;

/**
 * Whether a command sets `PATH` from a word with an expansion (`export PATH=bin:$PATH`, `env PATH=bin:$PATH git status`) in
 * any way but adding plain folders at its end. The whole setting may also come from a variable the line sets (`export $KV`).
 */
function movesProgramSearch({ texts, literals }: OmegaShellCommandWordDetails, command: string, assigned: ReadonlyMap<string, readonly string[]>): boolean {
  const program = literals[0] === undefined ? "" : baseName(literals[0]);
  if (TEXT_PROGRAMS.has(program) && !DECLARATIONS.has(program)) return false;
  const inFront = (text: string): boolean => text.includes("$") && regExpTest(SETS_PATH, text)
    && (!regExpTest(APPENDS_TO_PATH, text) || regExpTest(SETS_PATH_OTHERWISE, command));
  const known = new Set(texts.filter((_, index) => literals[index] === undefined));
  for (const text of known) { // a Set also visits what is added while it is walked: each text once
    if (inFront(text)) return true;
    const name = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(text)?.[1];
    const values = name === undefined ? undefined : assigned.get(name);
    spendShellReading(values?.length ?? 0);
    for (const value of values ?? []) known.add(value);
  }
  return false;
}

// The commands Windows has under names of its own, read only on Windows: other systems have no such programs, and grade
// every line as before.
import { givesNoInput, isPowerShell, scanShellInvocation, shellProgramName } from "./shell-line-wrappers.js";

/** Windows runs `git.exe` for `git`. The line with those endings dropped, so the rules above read both spellings alike. */
function withoutProgramEndings(command: string): string {
  return command.replace(/\.(?:exe|cmd|bat|com)\.*["']?(?=\s|$)/gi, "");
}

/** What `cmd` and PowerShell are given is a line of their own, like `sh -c`. */
const WINDOWS_SHELLS: ReadonlySet<string> = new Set(["cmd", "powershell", "pwsh"]);
const CMD_DELETE = /(?<![\w-])(?:del|erase|remove-item)(?![\w-])/i;
const POWERSHELL_DELETE = /(?<![\w-])(?:remove-item|ri|rm|rd|rmdir|del|erase)(?![\w-])/i;
const REMOVE_FOLDER = /(?<![\w-])(?:rd|rmdir)(?![\w-])/i;
/** `rd` removes only an empty folder without its `/s`. */
const WHOLE_TREE = /(?:\s|rd|rmdir)["']?(?:\/q)*\/{1,2}s(?![\w.-])/i;
const FORMAT_DISK = /(?<![\w-])(?:format["']?\s+(?:\/\S+\s+)*["']?[a-z]:|(?:format-volume|clear-disk)(?![\w-]))/i;

/** PowerShell's `-EncodedCommand`, or any start of that name, after `-`, `/` or a longer dash. */
function isEncodedCommandFlag(word: string): boolean {
  const name = /^[-/\u2013-\u2015]([a-z]+)(?::|$)/iu.exec(word)?.[1]?.toLowerCase();
  return name !== undefined && (name === "ec" || "encodedcommand".startsWith(name));
}

/**
 * Whether PowerShell gets no line of its own from these words: they name a script file, ask for its version or help, or start
 * it bare in a line that hands it no input. It then runs as any program does: words after a script file are its arguments.
 */
function runsNoPowerShellLine(words: readonly string[], noInput: boolean): boolean {
  if (!isPowerShell(shellProgramName(words[0] ?? ""))) return false;
  const scan = scanShellInvocation(words, 1);
  return scan.command === undefined && !scan.uncertain && (!scan.stdin || (scan.idle === true && noInput));
}

/** Words split at spaces, without `> file`, `>file` and `2>&1`: the shell keeps those for itself. */
function withoutRedirections(words: readonly string[]): string[] {
  return words.filter((word, index) => !/^\d?(?:<|>>?(?:&\d|[^&]*))$/u.test(word) && !/^\d?(?:<|>>?)$/u.test(words[index - 1] ?? ""));
}

/**
 * The risks of a line that runs a Windows command: a delete, a disk format, or a line given to `cmd` or PowerShell.
 * `read` gives the commands of the line as the shell splits it; those between its spaces and separators count as well.
 */
function windowsCommandRisks(command: string, read = omegaShellCommandWords): Omit<RiskRule, "pattern">[] {
  const risks: Omit<RiskRule, "pattern">[] = [];
  const lines = [...new Set([command, withPlainPrograms(command, /\.(?:exe|cmd|bat|com)\.*(?=["'\s]|$)/gi)])]; // `.ps1` stays: it says that a word is a script
  const spaced = new Set<readonly string[]>(whitespaceCommands(command));
  const noInput = givesNoInput(command);
  for (const words of [...lines.flatMap((line) => read(line).map(({ words }) => words)), ...spaced]) {
    if (runsNoPowerShellLine(spaced.has(words) ? withoutRedirections(words) : words, noInput)) continue;
    const name = shellProgramName(words[0] ?? "");
    const shell = WINDOWS_SHELLS.has(name);
    const written = withoutProgramEndings([name, ...words.slice(1)].join(" "));
    const line = name === "cmd" ? written.replace(/(\s\/{1,2}(?:[^\s/]+\/)*[ckr])(?=\S)/iu, "$1 ") : written; // `cmd /cdel` runs `del`
    const text = shell ? line : name; // an argument of `rd` or `format` is a folder or a disk, not a command
    if ((shell || name === "format") && FORMAT_DISK.test(line)) risks.push({ level: "critical", factor: "format_filesystem" });
    if ((name === "powershell" || name === "pwsh" ? POWERSHELL_DELETE : CMD_DELETE).test(text) || (REMOVE_FOLDER.test(text) && WHOLE_TREE.test(line))) {
      risks.push({ level: "high", factor: "file_delete" });
    }
    if (!shell) continue;
    // `^`, `%NAME%` and `!NAME!` hide words from a reader of a `cmd` line; an encoded line shows none at all.
    const parts = line.split(/[\s"'&|]+/u);
    const hidden = /^cmd [^]*[\^%!]/u.test(line)
      || (parts.some((part) => /^(?:powershell|pwsh)$/u.test(shellProgramName(part))) && parts.some(isEncodedCommandFlag));
    risks.push({ level: hidden ? "high" : "moderate", factor: "opaque_or_egress_shape" });
  }
  return risks;
}

/** `C:\npm\omega.cmd` as `C:/npm/omega`: npm starts `omega` on Windows through `omega.cmd` or `omega.ps1`. */
function withPlainPrograms(command: string, endings = /\.(?:exe|cmd|bat|com|ps1)\.*(?=["'\s]|$)/gi): string {
  return command.replace(/(?<=[\w.:~%-])\\+(?=[\w.@-])/g, "/").replace(endings, "");
}

/**
 * The texts a deny or ask rule is matched against on Windows: the line's commands as written, and each with its program
 * named plainly, so `GIT.EXE push` and `"C:\Program Files\Git\bin\git.exe" push` read as `git push`. In `moved` the
 * program lost its folder, and a rule has to name all of it: `docker` is not `./docker-build.sh`.
 */
function withPlainNames(command: string, candidates: readonly string[]): { named: string[]; moved: string[] } {
  const named = new Set([...candidates, ...candidates.map(withoutProgramEndings)]);
  const moved = new Set<string>();
  for (const line of new Set([command, withPlainPrograms(command)])) {
    spendShellReading(line.length);
    for (const { words } of omegaShellCommandWords(line)) {
      if (words[0] === undefined) continue;
      (/[\\/]/u.test(words[0]) ? moved : named).add([shellProgramName(words[0]), ...words.slice(1)].join(" "));
    }
  }
  spendShellReading([...named, ...moved].reduce((sum, text) => sum + text.length, 0));
  return { named: [...named], moved: [...moved] };
}

/**
 * Whether a deny or ask rule matches on Windows when its own program is named plainly too: `rm.exe` and `RM` name `rm`,
 * and not `rmdir`. A `re:` rule, and a program named with a `*` or a folder, are read only as written.
 */
function matchesPlainRule(rule: string, command: string): boolean {
  const trimmed = rule.trim();
  const program = /^[^\s*"'\\/]+(?=\s|$)/u.exec(trimmed)?.[0];
  if (program === undefined || trimmed.startsWith("re:")) return false;
  const name = shellProgramName(program);
  return name !== program && matchesCommandRule(name + trimmed.slice(program.length), command, trimmed === program);
}
import { textStart } from "./society-text-cut.js";

/** Whether the policy denies a line that no allow rule covers. */
function ownDefaultDecisionDenies(policy: OmegaWorkerCommandApprovalPolicy): boolean {
  const own = ownDefaultDecision(policy);
  return (own ?? "denied") === "denied" && (own !== undefined || ownField(policy, "allow") !== undefined);
}

/**
 * Whether a line the policy denies by default stays denied: no allow rule covers it, and no command read in it spells
 * out a risk rule above the limit. A part that was not read, or a risk only the reading finds, is no reason to ask instead.
 */
function staysDenied(command: string, policy: OmegaWorkerCommandApprovalPolicy, graded: LineRules, maxRisk: OmegaCommandRiskLevel): boolean {
  if (graded.allowRule !== undefined || !ownDefaultDecisionDenies(policy)) return false;
  if (graded.tooLarge) return !mayBeAllowed(ownField(policy, "allow"), command.trim());
  return !spellsRiskAbove(graded.candidates, maxRisk);
}

/**
 * Whether one of these commands spells out a risk rule above the limit. What only the reading of a command rates is left
 * aside: a part not read, a change of a deployment, the options of an `rm` in any order or in full (`rm --recursive`).
 */
function spellsRiskAbove(commands: readonly string[], maxRisk: OmegaCommandRiskLevel): boolean {
  const rules = BUILTIN_RISK_RULES.filter((rule) => RISK_ORDER[rule.level] > RISK_ORDER[maxRisk]);
  return commands.map(stripQuotedDataHeredocBodies).some((command) => rules.some((rule) => regExpTest(rule.pattern, command)));
}

/** Whether an allow rule may cover a line too large to read: it is the line, it names the line's only command, or it names every line. */
function mayBeAllowed(rules: readonly string[] | undefined, line: string): boolean {
  const oneCommand = !/[;&|<>()`$\n]/.test(line);
  return rules?.some((rule) => rule.trim() !== "" && (rule.trim() === line
    || (oneCommand ? matchesCommandRule(rule, line, true) : EVERY_LINE_RULE.test(rule.trim()) && !/\/dev\/(?:tcp|udp)\//.test(line)))) === true;
}

/** Whether the policy asks about the line as it is written. Where it denies that line, an ask that only the plain names bring would be softer, so it stays denied. */
function asksAsWritten(command: string, policy: OmegaWorkerCommandApprovalPolicy, maxRisk: OmegaCommandRiskLevel): boolean {
  if (process.platform !== "win32" && process.platform !== "darwin") return true; // a program has one name there
  lastRemoval = undefined; // it was read under the plain names
  try {
    return withNamesAsWritten(() => {
      const { tooLarge, approvalRule, candidates } = gradeAsWritten(command, policy, false);
      return tooLarge || approvalRule !== undefined || spellsRiskAbove(candidates, maxRisk); // not read to its end: such a policy denies that as written
    });
  } finally {
    lastRemoval = undefined;
  }
}
