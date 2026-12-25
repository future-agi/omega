/**
 * How the local sandbox starts a command on Windows. Omega's shell, grep and find tools run `bash`, which
 * Git for Windows installs but leaves off PATH, and `npm`, `npx` and `pnpm` are .cmd files that only
 * cmd.exe can run. A command Windows starts by itself is never changed.
 */
import { ON_WINDOWS, pathOutsideProject, programFile, spawn } from "./own-programs.js";
import path from "node:path";
import {
  defaultMcpStdioSpawnHost,
  mcpStdioSpawnPlan,
  resolveWindowsCommand,
  type McpStdioSpawnHost,
  type McpStdioSpawnPlan,
} from "./mcp-stdio-spawn.js";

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

/** End a command and everything it started: ending only bash.exe or cmd.exe would leave its programs running. */
export function killWindowsProcessTree(pid: number): void {
  const taskkill = spawn(
    systemProgram("taskkill.exe", process.env),
    ["/pid", String(pid), "/T", "/F"],
    {
      stdio: "ignore",
      windowsHide: true,
      // Finishes even when Omega itself ends right after this.
      detached: true,
    },
  );
  taskkill.once("error", () => {
    try {
      process.kill(pid);
    } catch {
      // The process may already be gone.
    }
  });
  taskkill.unref();
}

/** How Omega's own search asks for its program (baseline-bash-tools.ts, protected-search.ts). */
const OWN_SEARCH = ["command -v rg >/dev/null 2>&1 || exit 127", "command -v grep >/dev/null 2>&1 || exit 127"];

/** The environment of a command in the sandbox. Omega's own search gets a PATH without the project's folders, so that its `rg` is not one of the project. */
export function searchEnvironment(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  if (!ON_WINDOWS || !args.some((arg) => OWN_SEARCH.some((asked) => arg.includes(asked)))) return env;
  const PATH = pathOutsideProject(env, cwd);
  if (PATH === undefined) return env;
  return { ...Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "PATH")), PATH };
}
