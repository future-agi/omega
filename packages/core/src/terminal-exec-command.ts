/**
 * @module terminal-exec-command
 *
 * F7 — WHAT DOES A `terminal_exec` CALL ACTUALLY ASK TO RUN?
 *
 * `terminal_exec` is the structured command tool: a program plus an argv, spawned directly with no
 * shell in between. Models routinely ignore the split and put the whole line in `command` —
 * `{command: "npm test"}`, `{command: "npm test 2>&1 | tail -20"}` — with no `args`. Spawned
 * verbatim, that line is ONE argv entry, so the OS looks for a program literally named `npm test`.
 * Under macOS seatbelt confinement the failure reads
 * `sandbox-exec: execvp() of 'npm test' failed: No such file or directory` (measured on gpt-6-luna
 * in a real TUI session); without confinement it is `spawn npm test ENOENT`. Either way the agent
 * burns a round trip and usually concludes "npm is unavailable in the environment".
 *
 * This module decides, from the arguments alone, which of two things the call is:
 *
 * - `argv` — a plain word list (quotes and backslash escapes allowed, no shell syntax). It is split
 *   with POSIX shell rules on POSIX hosts and Windows command-line rules on Windows, then spawned
 *   directly: the same program with the same arguments, and still no shell.
 * - `shell` — the line uses syntax only a shell can give meaning to: pipes, `&&`, `;`, redirects,
 *   globs, `$VARS`, `$(…)`, backticks, `~`, a leading `VAR=value`, an unbalanced quote.
 *
 * A call that already supplies `args` is structured by construction and is never re-split, so a
 * program path containing spaces keeps working when its arguments are passed separately.
 *
 * The verdict is a pure function of the arguments on purpose: an approval gate and the executor
 * reach the SAME answer. A gate that grades a `shell` verdict as the shell line it is (no remembered
 * command prefixes, redirects count as writes, `$(…)` escalates) is grading exactly what will run.
 * What the tool does with a `shell` verdict is the caller's policy — see `terminalExecShellLines` in
 * `personal-tools.ts`.
 */

export type TerminalExecCommandPlan =
  | {
      readonly kind: "argv";
      /** Program first, then its arguments — ready for a direct spawn. */
      readonly argv: readonly string[];
      /** True when `command` was a word list that had to be split (or unquoted) to get `argv`. */
      readonly split: boolean;
    }
  | {
      readonly kind: "shell";
      /** The line exactly as the caller wrote it. */
      readonly line: string;
      /** Which shell construct forced this verdict — for receipts and refusal copy. */
      readonly construct: TerminalExecShellConstruct;
    };

export type TerminalExecShellConstruct =
  | "operator"
  | "expansion"
  | "glob"
  | "tilde"
  | "comment"
  | "assignment"
  | "newline"
  | "unbalanced-quote";

const OPERATOR_CHARS = new Set(["|", "&", ";", "<", ">", "(", ")"]);
const GLOB_CHARS = new Set(["*", "?", "[", "{"]);
/** Inside double quotes a backslash only escapes these; before anything else it is literal. */
const DOUBLE_QUOTE_ESCAPABLE = new Set(["$", "`", "\"", "\\", "\n"]);
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface ScannedWords {
  readonly words: readonly string[];
  readonly construct?: TerminalExecShellConstruct;
}

/**
 * Split `line` into words with POSIX quoting rules, stopping at the first construct only a shell can
 * evaluate. Quote removal and backslash escapes are applied; nothing is expanded.
 */
function scanShellWords(line: string): ScannedWords {
  const words: string[] = [];
  let word = "";
  let wordStarted = false;
  let quote: "'" | "\"" | undefined;
  const endWord = (): void => {
    if (wordStarted) words.push(word);
    word = "";
    wordStarted = false;
  };
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else word += char;
      continue;
    }
    if (quote === "\"") {
      if (char === "\"") {
        quote = undefined;
      } else if (char === "$" || char === "`") {
        return { words, construct: "expansion" };
      } else if (char === "\\" && DOUBLE_QUOTE_ESCAPABLE.has(line[index + 1] ?? "")) {
        word += line[index + 1]!;
        index += 1;
      } else {
        word += char;
      }
      continue;
    }
    if (char === " " || char === "\t") {
      endWord();
      continue;
    }
    if (char === "\n" || char === "\r") return { words, construct: "newline" };
    if (OPERATOR_CHARS.has(char)) return { words, construct: "operator" };
    if (char === "$" || char === "`") return { words, construct: "expansion" };
    if (GLOB_CHARS.has(char)) return { words, construct: "glob" };
    if (!wordStarted && char === "~") return { words, construct: "tilde" };
    if (!wordStarted && char === "#") return { words, construct: "comment" };
    if (!wordStarted && char === "!") return { words, construct: "operator" };
    if (char === "'" || char === "\"") {
      quote = char;
      wordStarted = true;
      continue;
    }
    if (char === "\\") {
      const next = line[index + 1];
      if (next === undefined) return { words, construct: "unbalanced-quote" };
      index += 1;
      if (next === "\n") continue; // line continuation
      word += next;
      wordStarted = true;
      continue;
    }
    word += char;
    wordStarted = true;
  }
  if (quote !== undefined) return { words, construct: "unbalanced-quote" };
  endWord();
  if (words.length > 0 && ASSIGNMENT_WORD.test(words[0]!)) {
    return { words, construct: "assignment" };
  }
  return { words };
}

/**
 * Split a Windows command line using native double-quote rules plus PowerShell's single-quote
 * delimiter. Backslashes are path characters unless they precede a double quote; in that case pairs
 * produce literal backslashes and an odd final backslash escapes the quote. This keeps paths such as
 * `"C:\\Program Files\\x\\y.exe"` intact while making `git status` two argv entries.
 */
export function splitWindowsCommandLine(line: string): readonly string[] {
  const words: string[] = [];
  let word = "";
  let wordStarted = false;
  let quote: '"' | "'" | undefined;
  const endWord = (): void => {
    if (wordStarted) words.push(word);
    word = "";
    wordStarted = false;
  };

  for (let index = 0; index < line.length;) {
    const char = line[index]!;
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else word += char;
      index += 1;
      continue;
    }
    if ((char === " " || char === "\t") && quote === undefined) {
      endWord();
      index += 1;
      continue;
    }
    if (char === "\\") {
      let slashCount = 0;
      while (line[index + slashCount] === "\\") slashCount += 1;
      if (line[index + slashCount] === '"') {
        word += "\\".repeat(Math.floor(slashCount / 2));
        if (slashCount % 2 === 0) {
          quote = quote === undefined ? '"' : undefined;
        } else {
          word += '"';
        }
        wordStarted = true;
        index += slashCount + 1;
        continue;
      }
      word += "\\".repeat(slashCount);
      wordStarted = true;
      index += slashCount;
      continue;
    }
    if (char === '"') {
      quote = quote === undefined ? '"' : undefined;
      wordStarted = true;
      index += 1;
      continue;
    }
    // An apostrophe inside a double-quoted word ("it's") is a literal character, not a quote.
    if (char === "'" && quote === undefined) {
      quote = "'";
      wordStarted = true;
      index += 1;
      continue;
    }
    word += char;
    wordStarted = true;
    index += 1;
  }
  endWord();
  return words;
}

/**
 * Decide what a `terminal_exec` call runs. `platform` is a test seam: Windows uses native command line
 * quoting (a backslash remains a path separator; {@link windowsShellConstruct}), POSIX the shell-word scanner.
 */
export function planTerminalExecCommand(
  command: string,
  args: readonly string[] = [],
  platform: NodeJS.Platform = process.platform
): TerminalExecCommandPlan {
  if (args.length > 0) {
    return { kind: "argv", argv: [command, ...args], split: false };
  }
  const scanned = platform === "win32" ? scanWindowsWords(command) : scanShellWords(command);
  const words = scanned.words;
  if (scanned.construct !== undefined) {
    return { kind: "shell", line: command, construct: scanned.construct };
  }
  if (words.length === 0) {
    return { kind: "argv", argv: [command], split: false };
  }
  return {
    kind: "argv",
    argv: words,
    split: words.length !== 1 || words[0] !== command
  };
}

/**
 * What a plan spawns: a word list runs as its own argv (no shell); a shell line runs exactly the way
 * the `shell` tool runs it, `<shell> -lc <line>`. The one place that decides, shared by `terminal_exec`
 * and the operator's `!` quick shell (F32), so a line typed after `!` and the same line sent by the
 * model reach the sandbox as the same process. Callers resolve the shell once for their surface; the
 * default keeps this pure helper backwards-compatible for non-chat consumers.
 */
export function terminalExecSpawnArgv(plan: TerminalExecCommandPlan, shellExecutable = "bash"): readonly string[] {
  return plan.kind === "shell" ? [shellExecutable, ...shellLineArgs(shellExecutable, plan.line)] : plan.argv;
}

/**
 * True when a `terminal_exec` call's raw arguments carry a line only a shell can run. Approval gates
 * and write-target detection use this so a `terminal_exec` that will be shell-evaluated is graded as
 * the shell line it is, never as the structured argv call its tool name suggests.
 */
export function terminalExecArgumentsNeedShell(argumentsValue: Readonly<Record<string, unknown>>): boolean {
  const command = argumentsValue["command"];
  if (typeof command !== "string" || command.trim().length === 0) {
    return false;
  }
  const rawArgs = argumentsValue["args"];
  const args = Array.isArray(rawArgs) ? rawArgs.filter((arg): arg is string => typeof arg === "string") : [];
  return planTerminalExecCommand(command, args).kind === "shell";
}

/** The refusal a surface that does not evaluate shell lines returns, in words a model can act on. */
export function terminalExecShellLineRefusal(line: string, construct: TerminalExecShellConstruct): string {
  return (
    `terminal_exec runs one program with an argument list and does not evaluate shell syntax ` +
    `(this command uses a shell ${construct}): ${JSON.stringify(line)}. ` +
    "Put the program in `command` and each argument in `args`, or run the line with a shell tool."
  );
}

// Windows lines, and the words that hand a line to a shell. Declared last so the lines above keep their numbers.

/** Programs that read the rest of their command line in a language of their own: a sign in it is theirs, not the line's. */
const WINDOWS_SHELLS: ReadonlySet<string> = new Set(["cmd", "powershell", "pwsh"]);

/** The name of a program without its folder and `.exe`. */
const programName = (program: string): string =>
  (program.split(/[\\/]/u).at(-1) ?? "").toLowerCase().replace(/\.exe$/u, "");

function scanWindowsWords(line: string): ScannedWords {
  const words = splitWindowsCommandLine(line);
  const [first] = words;
  if (first === undefined || WINDOWS_SHELLS.has(programName(first))) return { words };
  const construct = windowsShellConstruct(line) ?? (ASSIGNMENT_WORD.test(first) ? "assignment" : undefined);
  return construct === undefined ? { words } : { words, construct };
}

/**
 * What in a Windows line only a shell can run. Before, `npm test && npm run lint` started npm with `&&` as an argument, and
 * `rm -r build && ls` removed `ls` as well. Such a line now runs in bash, as with the `shell` tool, and is graded so.
 *
 * Narrower than on POSIX, because there these signs are common inside a word and have always been plain text: a URL with
 * `&`, `/p:A=1;B=2`, `Fast|Slow`, `List<int>`, a `$`, a `~` or a `*`. So `|`, `&` and `;` count at the edge of a word, and
 * `<` and `>` at its start, behind a number at the most. In bash a backslash outside quotes is no path separator.
 */
function windowsShellConstruct(line: string): TerminalExecShellConstruct | undefined {
  let quote: '"' | "'" | undefined;
  let word = "";
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote === "'") {
      if (char === "'") quote = undefined;
    } else if (char === "\\") {
      let slashes = 1;
      while (line[index + slashes] === "\\") slashes += 1;
      // An odd number of them makes the quote behind them a letter, as in splitWindowsCommandLine.
      index += slashes - 1 + (line[index + slashes] === '"' && slashes % 2 === 1 ? 1 : 0);
    } else if (char === '"') {
      quote = quote === undefined ? '"' : undefined;
    } else if (quote === undefined) {
      if (char === "'") {
        quote = "'";
      } else if (char === "\n" || char === "\r") {
        return "newline";
      } else if (char === " " || char === "\t") {
        word = "";
        continue;
      } else if (char === "<" || char === ">") {
        if (/^\d*$/u.test(word)) return "operator";
      } else if (char === "|" || char === "&" || char === ";") {
        let end = index + 1;
        while (line[end] === "|" || line[end] === "&" || line[end] === ";") end += 1;
        if (word === "" || end === line.length || /\s/u.test(line[end]!)) return "operator";
        index = end - 1;
      }
    }
    word += char;
  }
  return undefined;
}

/** Whether a shell takes its line as PowerShell does, under either name and with any folder. */
const isPowerShellProgram = (shell: string): boolean => /^(?:powershell|pwsh)$/u.test(programName(shell));

/** PowerShell ends with 0 or 1 whatever a program in the line ended with. The empty line before it ends a comment or an open `\``. */
const POWERSHELL_EXIT_CODE = "\n\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }";

/**
 * The arguments that make `shell` run `line`. bash and zsh: `-lc LINE`, or `-c LINE` without a login shell. PowerShell has
 * no login shell and does not load a profile; its line is followed by one that hands on the exit code of what ran last. The
 * line stays readable in the arguments, never `-EncodedCommand`: the command checks and the approval read it there. Whoever
 * grades a line and whoever runs it both take the arguments from here.
 */
export function shellLineArgs(shell: string, line: string, loginShell = true): readonly string[] {
  return isPowerShellProgram(shell)
    ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `${line}${POWERSHELL_EXIT_CODE}`]
    : [loginShell ? "-lc" : "-c", line];
}

// A shell on another machine, over ssh. Declared last so the lines above keep their numbers.

/** The machine, and the folder on it, that a shell runs on: `ssh://[user@]host[:port][/folder]`. */
export interface SshShellTarget {
  /** A host name, an address, or a name from the person's ssh configuration. */
  readonly host: string;
  readonly user?: string;
  readonly port?: number;
  /** The folder that commands start in and paths belong to, in full. Without it the home folder of the account. */
  readonly root?: string;
}

const SSH_TARGET = /^ssh:\/\/(?:([^@/?#]*)@)?(\[[^\]]*\]|[^:@/?#[\]]*)(?::([^/?#]*))?(\/[^?#]*)?$/u;
const SSH_HOST = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,252}$/u;
const SSH_ADDRESS = /^(?=[0-9A-Fa-f.]*:)[0-9A-Fa-f:.]+(?:%[A-Za-z0-9][A-Za-z0-9._-]*)?$/u;
const SSH_USER = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/u;

const wrongSshTarget = (why: string): Error =>
  new Error(`This ssh target cannot be used: ${why}. Write it as ssh://user@host:port/folder.`);

/** @internal The target's own parts. It refuses one that ssh, a shell or a `ProxyCommand` could read as anything but a name. */
export function checkedSshTarget(target: SshShellTarget): SshShellTarget {
  const host = ownField(target, "host") ?? "";
  const user = ownField(target, "user");
  const port = ownField(target, "port");
  const root = ownField(target, "root");
  if (!SSH_HOST.test(host) && !SSH_ADDRESS.test(host))
    throw wrongSshTarget("its host is no host name or address");
  if (user !== undefined && !SSH_USER.test(user)) throw wrongSshTarget("its user is no account name");
  if (port !== undefined && !(Number.isInteger(port) && port >= 1 && port <= 65_535))
    throw wrongSshTarget("its port is no number from 1 to 65535");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: those are what is refused
  if (root !== undefined && (!path.posix.isAbsolute(root) || /[\u0000-\u001f\u007f]/u.test(root) || root.split("/").includes("..")))
    throw wrongSshTarget("its folder is no full path without `..`");
  return {
    host,
    ...(user === undefined ? {} : { user }),
    ...(port === undefined ? {} : { port }),
    ...(root === undefined ? {} : { root }),
  };
}

/**
 * Read `ssh://[user@]host[:port][/folder]`. A password is refused: it would stand in settings and in the shell's history,
 * and ssh takes none from there. The message of a refusal does not repeat the target.
 */
export function parseSshShellTarget(target: string): SshShellTarget {
  const [, user, name, port, folder] = SSH_TARGET.exec(target) ?? [];
  if (name === undefined) throw wrongSshTarget("it is no address of that form");
  if (user?.includes(":") === true)
    throw wrongSshTarget("it holds a password. Sign in with a key and an ssh agent");
  let host: string;
  let root: string | undefined;
  try {
    const bracketed = name.startsWith("[");
    host = bracketed ? decodeURIComponent(name.slice(1, -1)) : name;
    if (bracketed && !SSH_ADDRESS.test(host)) host = "";
    root = folder === undefined ? undefined : decodeURIComponent(folder);
  } catch {
    throw wrongSshTarget("a `%` in it stands for no sign");
  }
  return checkedSshTarget({
    host,
    ...(user === undefined ? {} : { user }),
    ...(port === undefined ? {} : { port: /^\d{1,5}$/u.test(port) ? Number(port) : 0 }),
    ...(root === undefined ? {} : { root: root.length > 1 ? withoutTrailingSlashes(root) || "/" : root }),
  });
}

/** @internal How long ssh tries to reach the machine, in seconds. */
export const SSH_CONNECT_TIMEOUT_SECONDS = 10;

/**
 * @internal The arguments for `ssh`. It never asks (`BatchMode`), so a missing key ends the command, and it refuses a machine whose key
 * is not known yet. Nothing of this computer is handed on: no agent, no display, no forwarded port of the person's
 * configuration. `--` ends the options, so a host is never read as one.
 *
 * @param target - Where to; checked here as well.
 * @param remoteCommand - What the login shell there reads: one of Omega's fixed texts, never a command of the model.
 */
export function sshShellArgv(
  target: SshShellTarget,
  remoteCommand: string,
  connectTimeoutSeconds: number = SSH_CONNECT_TIMEOUT_SECONDS,
): string[] {
  const checked = checkedSshTarget(target);
  const user = ownField(checked, "user");
  const port = ownField(checked, "port");
  const options = [
    "BatchMode=yes",
    `ConnectTimeout=${Math.max(1, Math.ceil(connectTimeoutSeconds))}`,
    "ConnectionAttempts=1",
    "StrictHostKeyChecking=yes",
    "ForwardAgent=no",
    "GSSAPIDelegateCredentials=no",
    "ForwardX11=no",
    "ClearAllForwardings=yes",
    "PermitLocalCommand=no",
    // A connection that is open already may be used, but none is left open behind the command.
    "ControlMaster=no",
    "RequestTTY=no",
    "EscapeChar=none",
    // A machine that is gone ends the command after about 45 seconds instead of never.
    "ServerAliveInterval=15",
    "ServerAliveCountMax=3",
    "LogLevel=ERROR",
  ];
  return [
    ...options.flatMap((option) => ["-o", option]),
    ...(port === undefined ? [] : ["-p", String(port)]),
    ...(user === undefined ? [] : ["-l", user]),
    "--",
    checked.host,
    remoteCommand,
  ];
}

/** @internal What {@link SSH_RUN_COMMAND} starts. */
export interface SshCommand {
  /** The program and its arguments, each handed on as it is. */
  readonly argv: readonly string[];
  /** A full path, or one from the home folder that begins with `./`. */
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Letters and digits that nobody else has: the first line of error output is then {@link sshStartedLine} of them. */
  readonly token: string;
}

/** @internal What the other machine says when it starts the command: from here on it runs there, under this process number. */
export const sshStartedLine = (token: string): RegExp => new RegExp(`omega-ssh ${token} (\\d+)\\n`, "u");

/** Every byte that a shell or `read` could take for a sign of its own, as `\0ooo`, which `printf %b` turns back. */
function encodeForPrintf(value: string): string {
  if (value.includes("\0")) throw new Error("A command for another machine cannot hold a NUL byte.");
  let text = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const sign = String.fromCharCode(byte);
    text += /[A-Za-z0-9_./:@%+=,-]/u.test(sign) ? sign : `\\0${byte.toString(8).padStart(3, "0")}`;
  }
  return text;
}

/**
 * @internal The lines that tell {@link SSH_RUN_COMMAND} what to start: they go through ssh's standard input, in front of the
 * command's own. So neither the command nor a variable stands in the arguments of a process, here or there, where every
 * account of the computer could read it; and no shell reads them, whichever one the account has.
 */
export function sshCommandHeader({ argv, cwd, env = {}, token }: SshCommand): string {
  const [program] = argv;
  if (!/^[A-Za-z0-9]+$/u.test(token)) throw new Error("A command for another machine needs a token of letters and digits.");
  if (program === undefined || program === "" || program.startsWith("-"))
    throw new Error("A command for another machine needs the name of a program.");
  const names = Object.keys(env);
  if (!names.every((name) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)))
    throw new Error("A variable for another machine needs a name of letters, digits and `_`.");
  return [
    `t ${token}`,
    `c ${encodeForPrintf(cwd)}`,
    ...names.map((name) => `e ${name}=${encodeForPrintf(env[name]!)}`),
    ...argv.map((word) => `a ${encodeForPrintf(word)}`),
    "x\n",
  ].join("\n");
}

/** `script` for the login shell of any account: one line in single quotes, without a quote, a `!` or a line break in it. */
const forLoginShell = (script: string): string => `exec /bin/sh -c '${script}'`;

/**
 * @internal Reads the lines of {@link sshCommandHeader} and becomes the command, which gets the rest of the input. `read` of a shell
 * takes no byte too many. It ends with 126, and starts nothing, when the lines end too early or the folder is not there.
 */
export const SSH_RUN_COMMAND = forLoginShell(
  'unset CDPATH; d() { v=$(printf "%b." "$1"); v=${v%.}; }; set --; ' +
    "while IFS= read -r l; do case $l in " +
    '"t "*) t=${l#t };; ' +
    '"c "*) d "${l#c }"; cd "$v" || exit 126;; ' +
    '"e "*) l=${l#e }; d "${l#*=}"; export "${l%%=*}=$v" || exit 126;; ' +
    '"a "*) d "${l#a }"; set -- "$@" "$v";; ' +
    'x) echo "omega-ssh $t $$" >&2; exec "$@";; *) exit 126;; esac; done; exit 126',
);

/**
 * @internal Ends a command that {@link SSH_RUN_COMMAND} started: SIGTERM, then SIGKILL. It reads two lines, a variable of the
 * command's environment (`NAME=value`) and its process number, which may be empty. It ends with 0 when nothing is left.
 *
 * Linux shows each environment in /proc, so there the variable finds every process of the command, also one in a session of
 * its own, and never one that got the number of another. macOS hides the environment of its own programs, such as `sleep`:
 * there the group of the process and all below it are ended as well. What had left both before the stop is not found.
 */
export const SSH_END_COMMAND = forLoginShell(
  'IFS= read -r m && [ -n "$m" ] || exit 2; IFS= read -r q; k=" "; ' +
    "f() { if [ -r /proc/self/environ ]; then for p in /proc/[0-9]*; do " +
    '{ tr "\\000" "\\n" <"$p/environ" | grep -qxF "$m" && echo "${p#/proc/}"; } 2>/dev/null; done; ' +
    'else ps -axEww -o pid=,command= 2>/dev/null | while read -r p r; do case " $r " in *" $m "*) echo "$p";; esac; done; ' +
    // The table once, and again as long as it still shows a member of the group or a child that is not in the list yet.
    'a=$k; [ -n "$q" ] && a="$a$q "; l=$(ps -axo pid=,ppid=,pgid=,stat=); n=; while [ "$a" != "$n" ]; do n=$a; set -- $l; ' +
    'while [ $# -ge 4 ]; do case $a in *" $1 "*) ;; *" $2 "*|*" $3 "*) a="$a$1 ";; esac; shift 4; done; done; ' +
    'set -- $l; while [ $# -ge 4 ]; do case $4 in Z*) ;; *) case $a in *" $1 "*) echo "$1";; esac;; esac; shift 4; done; fi; }; ' +
    's=TERM; for i in 1 2 3 4; do p=$(f); [ -z "$p" ] && exit 0; k=" $(echo $p) "; kill -s $s $p 2>/dev/null; ' +
    '[ -z "$(f)" ] && exit 0; sleep 1; s=KILL; done; [ -z "$(f)" ]',
);
import path from "node:path";
import { ownField } from "./own-fields.js";
import { withoutTrailingSlashes } from "./path-segment.js";
