/**
 * What a person needs to know about a save that waited in vain for the dispatch lease of its store: which file it is, since when
 * it is held, by whom, and what is safe to do. The refusal carries it in its `details` (`heldLease`), never in its message: a
 * model, a remote caller or a crash report may read the message, and none of them is told a local path or to delete a file.
 * It only reads: whether a lease is taken over is decided elsewhere, and never by age.
 */
import { lstat, readFile } from "node:fs/promises";
import { ownCopy } from "./internal/own-fields.js";
import {
  isDeadMemoryDispatchOwner,
  lockDirectoryOwner,
  readMemoryDispatchOwner,
} from "./memory-dispatch-lock.js";

const OWNER = /^omega-memory-dispatch-v1-([a-f0-9]{16}|unknown)-(\d+)-[a-f0-9-]{36}$/;

/** The text that names the owner of the lease now, `""` when there is no lease or it names nobody. */
export async function dispatchLeaseOwner(lock: string): Promise<string> {
  return (
    (await readMemoryDispatchOwner(lock).catch(() => "")) ||
    (await lockDirectoryOwner(lock).catch(() => ""))
  );
}

/** When a living process of this computer began, in ms: on Linux to about a second, elsewhere only for this process. */
async function startOf(pid: number): Promise<number | undefined> {
  if (pid === process.pid) return performance.timeOrigin;
  try {
    const text = ownCopy({ encoding: "utf8" as const });
    const boot = /^btime (\d+)$/m.exec(await readFile("/proc/stat", text))?.[1];
    const stat = await readFile(`/proc/${pid}/stat`, text);
    // The name in brackets may hold anything; the 20th field after it is the start, in hundredths of a second after the boot.
    return Number(boot) * 1000 + Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) * 10;
  } catch {
    return undefined;
  }
}

/**
 * Whether the process that took the lease has ended: there is none with its number, or the one that has the number now began
 * later, as in a container that was started again. Only the words use it.
 */
async function hasEnded(
  owner: string,
  domain: string,
  pid: number,
  takenAt: number,
): Promise<boolean> {
  return isDeadMemoryDispatchOwner(owner, domain) || ((await startOf(pid)) ?? 0) > takenAt;
}

/**
 * The sentences about the lease that was waited for. `named` is the lease's
 * path as a person knows it, `first` the owner that the wait began with: another one now means that the lease goes from
 * hand to hand, and then nothing may be deleted. Never throws: the refusal itself must reach the caller.
 */
export async function heldDispatchLease(
  lock: string,
  named: string,
  domain: string | undefined,
  first: string | undefined,
): Promise<string> {
  try {
    const seen = await lstat(lock);
    const owner = await dispatchLeaseOwner(lock);
    if (owner !== first) return "Several programs save to this memory in turn: try again.";
    const thing = seen.isDirectory() ? "folder" : "file";
    const since = new Date(seen.mtimeMs).toISOString().replace(/\.\d+Z$/, "Z");
    const held = `The ${thing} '${named}' has been held since ${since} by`;
    const [, place, pid] = OWNER.exec(owner) ?? [];
    const here = place !== undefined && place === domain;
    const ended = here && (await hasEnded(owner, place, Number(pid), seen.mtimeMs));
    if (here && !ended)
      return `${held} process ${pid} on this computer, which still runs. Wait for it or end it; if it is not an Omega program, delete that ${thing}.`;
    const who =
      pid === undefined
        ? "a program that it does not name"
        : ended
          ? `process ${pid}, which has ended`
          : `process ${pid}, which cannot be seen from here (another container or computer, or before a restart)`;
    return `${held} ${who}. If a second try says the same and no Omega program uses this memory any more, here or elsewhere, delete that ${thing}.`;
  } catch {
    return "It is free again: try again."; // given back while this was read
  }
}
