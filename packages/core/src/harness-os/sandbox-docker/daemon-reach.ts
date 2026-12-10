/**
 * @module harness-os/sandbox-docker/daemon-reach
 *
 * Whether a runtime CLI call ever reached the container daemon. Both the runtime probe and the container helpers ask
 * this question, so it lives in a module that neither of them needs to load at run time.
 */
import type { RunContainerResult } from "./container-exec.js";

/**
 * Whether one runtime CLI call shows the connection to the daemon was NEVER made: the CLI could not spawn, or its
 * stderr says it could not connect ("cannot connect to the docker daemon", "failed to connect to the docker api", a
 * `dial unix` socket with no such file, or a refused connection). A timeout, a clean exit, an input/output error, a bare
 * "error during connect" and any "error response from daemon" (the daemon answered) are not.
 */
export function isDaemonNeverReached(
  result: Pick<RunContainerResult, "exitCode" | "stderr" | "timedOut" | "spawnFailed">
): boolean {
  if (result.spawnFailed) return true;
  if (result.timedOut || result.exitCode === 0) return false;
  const stderr = result.stderr.toLowerCase();
  if (stderr.includes("error response from daemon")) return false;
  return (
    stderr.includes("cannot connect to the docker daemon") ||
    stderr.includes("failed to connect to the docker api") ||
    (stderr.includes("dial unix") && stderr.includes("connect: no such file or directory")) ||
    stderr.includes("connect: connection refused")
  );
}
