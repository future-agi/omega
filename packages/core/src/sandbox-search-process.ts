/**
 * @module sandbox-search-process
 *
 * How `grep` and `find_files` run on a host that cannot hold the sandbox's network setting: Linux without namespaces, and
 * Windows. Every other command is refused there. A search needs no network, so it runs; but nothing keeps the network from it, so
 * it starts only the system's own programs: from the system folders, on Windows from the folders of the Git for Windows
 * installer, never from the host's PATH, which can name a folder of the user's project (`npx` and package scripts put
 * `node_modules/.bin` there) that this sandbox does not know, as in a git worktree or a copy of the workspace. No shell startup
 * file is read, and no variable that loads code or settings stays.
 */
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { DEFAULT_PINNED_PATH } from "./sandbox-allowlist-guard.js";

const SEARCH_PROGRAMS = ["bash", "rg", "grep", "find", "xargs", "head"];
const SEARCH_VARIABLES = new Set(["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SYSTEMROOT", "WINDIR"]);

/** What the search for the programs asks of the computer, for tests on any system. */
export interface SearchHost {
  readonly platform: NodeJS.Platform;
  /** Omega's own environment: on Windows it names the folders programs are installed in. */
  readonly env: NodeJS.ProcessEnv;
  readonly exists: (file: string) => boolean;
  /** The path without links; throws when there is nothing. */
  readonly real: (file: string) => string;
}

const thisHost = (): SearchHost => ({
  platform: process.platform,
  env: process.env,
  exists: existsSync,
  real: (file) => realpathSync(file),
});

const pathsOf = (host: SearchHost): typeof path.posix =>
  host.platform === "win32" ? path.win32 : path.posix;
const programFile = (host: SearchHost, name: string): string =>
  host.platform === "win32" ? `${name}.exe` : name;

function realPath(host: SearchHost, target: string): string | undefined {
  try {
    return host.real(target);
  } catch {
    return undefined;
  }
}

/**
 * Where the system keeps the programs. On Windows that is `usr\bin` of Git for Windows, where its installer puts it, and not
 * its `bin`: the `bash.exe` there adds the `bin` of the person's home to PATH, which can be in the project.
 */
function systemFolders(host: SearchHost): readonly string[] {
  if (host.platform !== "win32") return DEFAULT_PINNED_PATH;
  const { ProgramFiles, ProgramW6432, LOCALAPPDATA } = host.env;
  const installed = [
    ProgramFiles,
    ProgramW6432,
    LOCALAPPDATA && path.win32.join(LOCALAPPDATA, "Programs"),
  ];
  return installed
    .filter((folder) => folder !== undefined && /^[A-Za-z]:[\\/]/u.test(folder))
    .map((folder) => path.win32.join(folder!, "Git", "usr", "bin"));
}

/**
 * Leaves in `env` only what a search needs. Its PATH is the system folders by their real paths, without one that is in a
 * `writable` folder or holds a link into one. False when no `bash` is left: the search must then be refused like any other command.
 */
export function restrictSearchEnvironment(
  env: NodeJS.ProcessEnv,
  writable: readonly string[],
  host: SearchHost = thisHost(),
): boolean {
  const paths = pathsOf(host);
  const folders = writable.map((folder) => realPath(host, folder) ?? paths.resolve(folder));
  const outside = (real: string): boolean =>
    !folders.some((folder) => {
      const relative = paths.relative(folder, real);
      return relative === "" || (!relative.startsWith("..") && !paths.isAbsolute(relative));
    });
  const system = new Set(systemFolders(host).flatMap((folder) => realPath(host, folder) ?? []));
  const directories = [...system].filter(
    (directory) =>
      outside(directory) &&
      SEARCH_PROGRAMS.every((name) =>
        outside(realPath(host, paths.join(directory, programFile(host, name))) ?? directory),
      ),
  );
  // Windows reads `Path` and `PATH` as one name, and a program gets only the first of two.
  const plain = (name: string): string => (host.platform === "win32" ? name.toUpperCase() : name);
  for (const name of Object.keys(env))
    if (plain(name) === "PATH" || !isSearchVariable(plain(name))) delete env[name];
  env["PATH"] = directories.join(paths.delimiter);
  env["LANG"] = "C.UTF-8"; // what a login shell's startup files usually set
  return searchShell(env, host) !== undefined;
}

const isSearchVariable = (name: string): boolean =>
  SEARCH_VARIABLES.has(name) || name === "SystemRoot";

/** The `bash` of a search by its full path, from the PATH that `restrictSearchEnvironment` left: a bare name is looked up in other places too on Windows. */
export function searchShell(
  env: NodeJS.ProcessEnv,
  host: SearchHost = thisHost(),
): string | undefined {
  const paths = pathsOf(host);
  return (env["PATH"] ?? "")
    .split(paths.delimiter)
    .filter((folder) => folder !== "")
    .map((folder) => paths.join(folder, programFile(host, "bash")))
    .find((file) => host.exists(file));
}

/** A search's `bash` arguments (`-lc` or `-c`, the script, then its values) without any startup file. */
export function withoutStartupFiles(args: readonly string[]): readonly string[] {
  return ["--noprofile", "--norc", "-c", ...args.slice(1)];
}
