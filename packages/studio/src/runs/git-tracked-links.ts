// The links a git repository tracks, for the saved chats of a cloned project (chat-session-files.ts). Internal to Studio's server:
// it starts git, not JavaScript, with one fixed command, so it is no way for a caller to choose what runs.

import { execFile } from "node:child_process";
import path from "node:path";
import { refusePublicHelperInWorker } from "../boundary/private-runtime-bridge.js";

const GIT_LINKS_TIMEOUT_MS = 5_000;

/** All that git gets of this process's variables: where programs, the person's git settings and temporary files are. No key. */
const GIT_VARIABLES = new Set([
  ...["PATH", "HOME", "XDG_CONFIG_HOME", "TMPDIR", "LD_LIBRARY_PATH", "DEVELOPER_DIR"],
  ...["SYSTEMROOT", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "TEMP", "TMP"], // Windows
]);

/**
 * The symbolic links that git tracks in the repository at `top`, each by its path from there: `git ls-files -s`, the one git
 * command Studio runs. It tells which links came with a cloned project (runs/chat-session-files.ts), and nothing of that
 * project is run for it: git starts outside the project, since Windows looks for a program in the working directory first and
 * a clone can bring a git.exe; no GIT_ variable points it at another repository; no key of this process goes along; and it
 * uses no program and no transport that the repository's own settings name. Rejects when git cannot tell, and inside the
 * protected Studio worker.
 */
export async function gitTrackedLinks(top: string): Promise<readonly string[]> {
  refusePublicHelperInWorker("gitTrackedLinks");
  if (!path.isAbsolute(top) || top.includes("\0"))
    throw new Error("The links that git tracks need the absolute path of a repository.");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => GIT_VARIABLES.has(name.toUpperCase())),
  );
  const listed = await new Promise<string>((resolve, reject) => {
    execFile(
      "git",
      ["-C", top, "-c", "core.fsmonitor=false", "--no-optional-locks", "ls-files", "-s", "-z"],
      {
        cwd: process.platform === "win32" ? (process.env.SystemRoot ?? "C:\\Windows") : "/",
        env: { ...env, GIT_ALLOW_PROTOCOL: "none" },
        encoding: "utf8",
        timeout: GIT_LINKS_TIMEOUT_MS,
        maxBuffer: Number.POSITIVE_INFINITY, // every name in the repository
        windowsHide: true,
      },
      (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
    );
  });
  // `120000 <object> <stage>`, a tab and the name: 120000 is a symbolic link.
  return listed
    .split("\0")
    .filter((row) => row.startsWith("120000 "))
    .map((row) => row.slice(row.indexOf("\t") + 1));
}
