/**
 * Which process a mid-run save belongs to, written into the running token of a thread's record: `<id>@<pid>/<start>/<host>`.
 * A token names its process only where the operating system can later prove that this very process still runs: on Linux,
 * where /proc gives each process a start time that a reused pid, a restarted container or a rebooted machine does not
 * share. A worker thread writes no name: it can end in the middle of a run while its process, and so the name, lives on.
 * Everywhere else, and for a token written by an earlier version, there is no name either and nobody is kept waiting.
 */
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { isMainThread } from "node:worker_threads";
import { readProcessStart } from "./harness-os/runtime/process-owner.js";

const OWNER = /@(\d+)\/([^/@]+)\/([^/@]*)$/u;

/** `id` with this process's name, or `id` alone where the run could not be proven to go on. */
export function ownedRunningToken(id: string): string {
  const start = isMainThread ? readProcessStart(process.pid) : undefined;
  return start === undefined
    ? id
    : `${id}@${process.pid}/${start}/${encodeURIComponent(hostname())}`;
}

/** The token without the process name. */
export function releasedRunningToken(token: string): string {
  return token.replace(OWNER, "");
}

/** True only when the token names another process of this host that is certainly still running. */
export function runningInAnotherProcess(token: string | undefined): boolean {
  const owner = token === undefined ? null : OWNER.exec(token);
  if (owner === null) return false;
  const pid = Number(owner[1]);
  return (
    pid !== process.pid &&
    owner[3] === encodeURIComponent(hostname()) &&
    readProcessStart(pid) === owner[2] &&
    !isZombie(pid)
  );
}

/** A killed process whose parent has not collected it yet keeps its pid and start time, but runs nothing. */
function isZombie(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return /^[ZX]/u.test(stat.slice(stat.lastIndexOf(")") + 2));
  } catch {
    return true; // gone since the start time was read
  }
}
