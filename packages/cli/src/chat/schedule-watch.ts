import { rename, stat, writeFile } from "node:fs/promises";
import {
  resolveScheduleSurfaceBeaconPath,
  SCHEDULE_SURFACE_BEACON_WRITE_INTERVAL_MS,
  type ScheduleSurfaceBeacon,
} from "../schedule-daemon.js";
import { directoryTrustKeyPath, directoryTrustStorePath } from "./directory-trust.js";
import { markOf, sameTexts } from "./file-marks.js";
import type { SchedulerService } from "./scheduler.js";
import { resolveScheduledTaskStorePath, workspaceOmegaStoresTrusted } from "./scheduler-store.js";

const TICK_MS = 2_000;
/** What no event tells is asked for this often: runs of a window that was killed, and another trust of the folder. */
const LOOK_MS = 30_000;

export interface ScheduleWatchHost {
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
  /** The scheduler as it is in memory, or undefined before `run` has read it. */
  readonly scheduler: () => SchedulerService | undefined;
  /** Reads the tasks and the trust of the folder anew, names the runs that were cut off and starts what is due. */
  readonly run: () => void;
}

/**
 * The clock of an open chat for its scheduled tasks. They wait in memory: a tick asks the disk only when a task is due or
 * a run has ended. All else is asked where no key waits for the answer. Returns how to stop it.
 */
export function watchSchedules(host: ScheduleWatchHost): () => void {
  const store = resolveScheduledTaskStorePath(host.workspaceRoot);
  const places = [store, directoryTrustStorePath(host.env), directoryTrustKeyPath(host.env)];
  let marks: readonly string[] | undefined;
  let lookedAt = Date.now();
  let saidAt = Number.NEGATIVE_INFINITY;
  let isLooking = false;
  let isSaying = false;
  let isRunWanted = true;
  let isStopped = false;

  const look = async (): Promise<void> => {
    const now = await Promise.all(places.map(markOf));
    if (marks === undefined || !sameTexts(marks, now) || host.scheduler()?.othersRun() === true)
      isRunWanted = true;
    marks = now;
  };
  /** Tells the schedule daemon that this window runs its tasks itself. */
  const sayAlive = async (at: number): Promise<void> => {
    await stat(store);
    const { workspaceRoot, env } = host;
    if (isStopped || !workspaceOmegaStoresTrusted({ workspaceRoot, env })) return;
    const beacon: ScheduleSurfaceBeacon = { pid: process.pid, at, surface: "tui" };
    const file = resolveScheduleSurfaceBeaconPath(workspaceRoot);
    const unfinished = `${file}.${process.pid}.tmp`;
    await writeFile(unfinished, `${JSON.stringify(beacon, null, 2)}\n`, { mode: 0o600 });
    await rename(unfinished, file);
  };

  const timer = setInterval(() => {
    const now = Date.now();
    const scheduler = host.scheduler();
    // A file that could not be read is tried again as soon as it is another one.
    if (!isLooking && (scheduler === undefined || Math.abs(now - lookedAt) >= LOOK_MS)) {
      lookedAt = now;
      isLooking = true;
      void look()
        .catch(() => undefined)
        .then(() => (isLooking = false));
    }
    const isSignDue = Math.abs(now - saidAt) >= SCHEDULE_SURFACE_BEACON_WRITE_INTERVAL_MS;
    if (!isSaying && isSignDue && scheduler?.hasTasks() === true) {
      saidAt = now;
      isSaying = true;
      void sayAlive(now)
        .catch(() => undefined) // only a sign of life: the next one follows
        .then(() => (isSaying = false));
    }
    if (isRunWanted || scheduler?.isIdle(now) === false) {
      isRunWanted = false;
      host.run();
    } else void scheduler?.tickMonitors().catch(() => undefined);
  }, TICK_MS);
  timer.unref();
  return () => {
    isStopped = true;
    clearInterval(timer);
  };
}
