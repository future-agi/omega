/**
 * @module sandbox-search-process
 *
 * How `grep` and `find_files` run on a Linux host that cannot hold the sandbox's network setting. Every other command is refused
 * there. A search needs no network, so it runs; but nothing keeps the network from it, so it starts only the system's own
 * programs: from the system folders, never from the host's PATH, which can name a folder of the user's project (`npx` and package
 * scripts put `node_modules/.bin` there) that this sandbox does not know, as in a git worktree or a copy of the workspace. No shell
 * startup file is read, and no variable that loads code or settings stays.
 */
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { DEFAULT_PINNED_PATH, insideDirectory } from "./sandbox-allowlist-guard.js";

const SEARCH_PROGRAMS = ["bash", "rg", "grep", "find", "xargs", "head"];
const SEARCH_VARIABLES = new Set(["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot", "WINDIR"]);

function realPath(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

/**
 * Leaves in `env` only what a search needs. Its PATH is the system folders by their real paths, without one that is in a
 * `writable` folder or holds a link into one. False when no `bash` is left: the search must then be refused like any other command.
 */
export function restrictSearchEnvironment(
  env: NodeJS.ProcessEnv,
  writable: readonly string[],
): boolean {
  const folders = writable.map((folder) => realPath(folder) ?? path.resolve(folder));
  const outside = (real: string): boolean =>
    !folders.some((folder) => insideDirectory(folder, real));
  const system = new Set(DEFAULT_PINNED_PATH.flatMap((directory) => realPath(directory) ?? []));
  const directories = [...system].filter(
    (directory) =>
      outside(directory) &&
      SEARCH_PROGRAMS.every((name) => outside(realPath(path.join(directory, name)) ?? directory)),
  );
  for (const name of Object.keys(env)) if (!SEARCH_VARIABLES.has(name)) delete env[name];
  env["PATH"] = directories.join(path.delimiter);
  env["LANG"] = "C.UTF-8"; // what a login shell's startup files usually set
  return directories.some((directory) => existsSync(path.join(directory, "bash")));
}

/** A search's `bash` arguments (`-lc` or `-c`, the script, then its values) without any startup file. */
export function withoutStartupFiles(args: readonly string[]): readonly string[] {
  return ["--noprofile", "--norc", "-c", ...args.slice(1)];
}
