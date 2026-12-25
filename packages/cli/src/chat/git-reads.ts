/**
 * What Omega asks git itself to judge a line of the shell: reads that write nothing, fetch nothing and start no program of
 * the project. Who asks about files first checks the settings of the repository.
 */
import path from "node:path";
import { execFileSync } from "../own-programs.js";
import { NO_GIT_FETCH, NO_GIT_PROGRAMS } from "./git-programs.js";

/** What git answers in the folder `cwd`; undefined when it fails. */
export function readGit(cwd: string, args: readonly string[]): string | undefined {
  // GIT_DIR and its like would point git at another repository, and a PATH such as `./bin` at a program in it.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  if (env.PATH !== undefined)
    env.PATH = env.PATH.split(path.delimiter).filter(path.isAbsolute).join(path.delimiter);
  try {
    return execFileSync(
      "git",
      [...NO_GIT_PROGRAMS, "--no-optional-locks", "--literal-pathspecs", ...args],
      {
        cwd,
        env: { ...env, ...NO_GIT_FETCH },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
        maxBuffer: 16_000_000,
      },
    );
  } catch {
    return undefined;
  }
}

/** Whether `revision` is a commit, or a name of one, and not the content of a file. */
export const isCommit = (dir: string, revision: string): boolean =>
  readGit(dir, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]) !== undefined;
