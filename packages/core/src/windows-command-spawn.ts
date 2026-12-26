/**
 * How the local sandbox starts a command on Windows. Omega's shell, grep and find tools run `bash`, which
 * Git for Windows installs but leaves off PATH, and `npm`, `npx` and `pnpm` are .cmd files that only
 * cmd.exe can run. A command Windows starts by itself is never changed.
 */
import { ON_WINDOWS, pathOutsideProject, programFile, spawn } from "./own-programs.js";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import {
  defaultMcpStdioSpawnHost,
  mcpStdioSpawnPlan,
  resolveWindowsCommand,
  type McpStdioSpawnHost,
  type McpStdioSpawnPlan,
} from "./mcp-stdio-spawn.js";
import { newSandboxCommandToken, SANDBOX_COMMAND_TOKEN_ENV } from "./sandbox-orphan-reap.js";

export interface WindowsSpawnHost extends McpStdioSpawnHost {
  /** Omega's own environment: it names the Windows folders, which a command's reduced environment leaves out. */
  readonly hostEnv: NodeJS.ProcessEnv; /** Where Omega's own programs are; without it, PATH is read. */ readonly helper?: (name: string) => string | undefined;
}

/** The host for one command in `cwd`: its own PATH, and this process's Windows folders. */
export function windowsSpawnHost(env: NodeJS.ProcessEnv, cwd?: string): WindowsSpawnHost {
  return { ...defaultMcpStdioSpawnHost(env), hostEnv: process.env, ...(ON_WINDOWS && { helper: (name: string) => programFile(name, env, cwd) }) };
}

/** The words of cmd that only show something. They are no programs, so nothing can start them by name. */
const CMD_WORDS: ReadonlySet<string> = new Set(["dir", "echo", "type"]);

/** A full path: a bare name would be looked up in the project folder first. */
function systemProgram(name: string, hostEnv: NodeJS.ProcessEnv): string {
  return path.win32.join(hostEnv.SystemRoot ?? "C:\\Windows", "System32", name);
}

function onPath(command: string, host: McpStdioSpawnHost, extensions: string): string | undefined {
  return resolveWindowsCommand(command, { ...host, env: { ...host.env, PATHEXT: extensions } });
}

/** The bash of Git for Windows: next to the `git` on PATH, else in the folders its installer uses. */
function gitForWindowsBash(host: WindowsSpawnHost): string | undefined {
  const git = host.helper === undefined ? onPath("git", host, ".EXE") : host.helper("git");
  const { ProgramFiles, LOCALAPPDATA } = host.hostEnv;
  return [
    ...(git !== undefined ? [path.win32.join(path.win32.dirname(git), "..")] : []),
    ...(ProgramFiles !== undefined ? [path.win32.join(ProgramFiles, "Git")] : []),
    ...(LOCALAPPDATA !== undefined ? [path.win32.join(LOCALAPPDATA, "Programs", "Git")] : []),
  ]
    .map((folder) => path.win32.join(folder, "bin", "bash.exe"))
    .find((candidate) => path.win32.isAbsolute(candidate) && host.isFile(candidate));
}

/**
 * The bash that runs Omega's command lines on Windows: the first one on PATH, WSL's too, else the one of Git for Windows,
 * which its installer leaves off PATH. `undefined`: this computer has none.
 */
export function windowsBash(host: WindowsSpawnHost): string | undefined {
  const bash = host.helper === undefined ? onPath("bash", host, ".COM;.EXE") : host.helper("bash");
  return bash !== undefined ? "bash" : gitForWindowsBash(host);
}

/** What to say on a Windows computer without bash. */
export const NO_WINDOWS_BASH =
  "Omega runs shell commands with bash, and this computer has none. Install Git for Windows (winget install --id Git.Git), then try again.";

/**
 * What to spawn for `command`. Only a bare name is looked up, so a command is always the one its
 * approval named: `npm` can become the npm.cmd on PATH, and a path or a name with an extension stays as it is.
 */
export function windowsCommandSpawn(
  command: string,
  args: readonly string[],
  host: WindowsSpawnHost,
): McpStdioSpawnPlan {
  if (command === "bash") return { command: windowsBash(host) ?? command, args };
  if (!/^[\w-]+$/.test(command) || onPath(command, host, ".COM;.EXE") !== undefined)
    return { command, args };
  const plan = mcpStdioSpawnPlan(command, args, {
    ...host,
    env: { ...host.env, PATHEXT: ".CMD;.BAT", COMSPEC: systemProgram("cmd.exe", host.hostEnv) },
  });
  return plan.windowsVerbatimArguments === true ? plan : { command, args };
}

/** What to say, in place of `spawn bash ENOENT`, when Windows has no program with the command's name. */
export function windowsMissingCommandMessage(
  command: string,
  args: readonly string[],
  error: Error,
  host: WindowsSpawnHost,
): string | undefined {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  if (command === "bash" && windowsBash(host) === undefined) return NO_WINDOWS_BASH;
  if (!CMD_WORDS.has(command.toLowerCase())) return undefined;
  return `${command} is a word of cmd, not a program. Run it as: cmd /c ${[command, ...args].join(" ")}`;
}

/** The command lines that a bash runs now, by the pid of that bash. */
const bashLines = new Map<number, { readonly bash: string; readonly mark: string }>();

/**
 * Bash turns into the script that a line starts last, and `npm` is a script. The process between the two is gone then, so
 * Windows no longer knows that npm, and the server it runs, belong to the line. A mark in their environment says it. Always a
 * new one: a line in an Omega that runs inside a line of another Omega can have the mark of that one in its environment.
 */
export function bashLine(
  command: string,
  env: NodeJS.ProcessEnv,
): { readonly env: NodeJS.ProcessEnv; readonly runsAs: (child: ChildProcess) => void } | undefined {
  if (!/(?:^|[\\/])bash(?:\.exe)?$/i.test(command)) return undefined;
  const token = newSandboxCommandToken();
  return {
    env: { ...env, [SANDBOX_COMMAND_TOKEN_ENV]: token },
    runsAs: (child) => {
      const { pid } = child;
      if (pid === undefined) return;
      bashLines.set(pid, { bash: command, mark: `${SANDBOX_COMMAND_TOKEN_ENV}=${token}` });
      child.once("exit", () => bashLines.delete(pid));
    },
  };
}

/**
 * Ends each process of Git's bash with the mark `$1`, and all below it. Only words of bash: PATH can be the project's. Each
 * environment is read in a shell of its own, because Git's bash can die of the one of a program that is not its own, such as
 * node. Such a program is found by its group, and the group counts only when its head has the mark: a terminal in which
 * somebody started Omega is another group.
 */
const END_MARKED = `ends=() groups=" "
for at in /proc/[0-9]*; do
  if (while IFS= read -r -d '' entry; do [ "$entry" != "$1" ] || exit 0; done < "$at/environ"; exit 1); then
    read -r group < "$at/pgid" && read -r pid < "$at/winpid" || continue
    if [ "$group" = "\${at#/proc/}" ]; then groups+="$group "; else ends+=(-pid "$pid"); fi
  fi
done 2>/dev/null
for at in /proc/[0-9]*; do
  read -r group < "$at/pgid" && [[ $groups = *" $group "* ]] && read -r pid < "$at/winpid" && ends+=(-pid "$pid")
done 2>/dev/null
[ "\${#ends[@]}" = 0 ] || "$2" "\${ends[@]}" -T -F`;

/** Both finish even when Omega itself ends right after this. */
const ALONE = { stdio: "ignore", windowsHide: true, detached: true } as const;

/** End a command and everything it started: ending only bash.exe or cmd.exe would leave its programs running. */
export function killWindowsProcessTree(pid: number): void {
  const program = systemProgram("taskkill.exe", process.env);
  const line = bashLines.get(pid);
  if (line !== undefined) {
    const args = ["-c", END_MARKED, "bash", line.mark, program.replaceAll("\\", "/")];
    const rest = spawn(line.bash, args, ALONE);
    rest.once("error", () => undefined); // what Windows knows of the line ends below
    rest.unref();
  }
  const taskkill = spawn(program, ["/pid", String(pid), "/T", "/F"], ALONE);
  taskkill.once("error", () => {
    try {
      process.kill(pid);
    } catch {
      // The process may already be gone.
    }
  });
  taskkill.unref();
}

/** What only the lines hold that Omega itself writes for the shell: its search (baseline-bash-tools.ts, protected-search.ts) and how it reads an address (fetch-url-tool.ts). */
const OWN_LINES = [
  "command -v rg >/dev/null 2>&1 || exit 127", "command -v grep >/dev/null 2>&1 || exit 127", 'cap="$1"; root="${@: -1}"; set -- "${@:2:$#-2}"; find "$root" ',
  'curl -q -fsS --noproxy "*" --proto "=http,https" --max-time "$2" ', 'curl -q -fsS --proto "=file" --max-time "$2" '
];

/** The environment of a command in the sandbox. A line of Omega's own gets the PATH of its helpers, so that its `rg` or `curl` is not one of the project. */
export function searchEnvironment(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  if (!args.some((arg) => OWN_LINES.some((own) => arg.includes(own)))) return env;
  const PATH = pathOutsideProject(env, cwd);
  if (PATH === undefined) return env;
  return { ...Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "PATH")), PATH };
}
