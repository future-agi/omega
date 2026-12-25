import { execFileSync } from "node:child_process";
import { fstatSync, readFileSync, statSync } from "node:fs";
import type { ReadStream } from "node:tty";

/** The process group, the group in front of the controlling terminal, and that terminal's device number. */
interface TerminalJob {
  readonly group: number;
  readonly front: number;
  readonly device: number;
}

/** Linux: `pid (name) state ppid pgrp session tty_nr tpgid ...`. The name may hold spaces and brackets. */
function jobFromProc(): TerminalJob {
  const stat = readFileSync("/proc/self/stat", "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return { group: Number(fields[2]), device: Number(fields[4]), front: Number(fields[5]) };
}

function jobFromPs(): TerminalJob {
  const row = execFileSync("ps", ["-o", "pgid=,tpgid=,tty=", "-p", String(process.pid)], {
    encoding: "utf8",
    timeout: 2_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const [group, front, tty] = row.trim().split(/\s+/u);
  return { group: Number(group), front: Number(front), device: statSync(`/dev/${tty}`).rdev };
}

/** Whether standard input is the terminal of this session and this process group is the one in front of it. */
function inFrontOfStdin(): boolean {
  try {
    const { group, front, device } = process.platform === "linux" ? jobFromProc() : jobFromPs();
    const input = fstatSync(0).rdev;
    return (
      group > 0 && group === front && (input === device || input === statSync("/dev/tty").rdev)
    );
  } catch {
    return false; // no terminal, or the system does not say
  }
}

/**
 * Stops the program for a Ctrl-Z that arrived as a key. In line mode the terminal itself stops every process in front
 * of it; in raw mode nobody does. Under `npx` or a script that waits for Omega the shell comes back only when they stop
 * too. When this is not certainly the group in front of the terminal on standard input, only this process stops.
 */
export function stopForegroundJob(): void {
  process.kill(inFrontOfStdin() ? 0 : process.pid, "SIGTSTP");
}

/** What a prompt does around a stop. */
export interface StopHandlers {
  /** Ctrl-Z was pressed: take back what else was asked of the terminal. */
  readonly onStop?: () => void;
  /** The program runs again and the terminal sends single keys. `byKey`: Ctrl-Z at this prompt had stopped it. */
  readonly onContinue: (byKey: boolean) => void;
}

/**
 * Ctrl-Z at the readline prompt `rl`, which reads the terminal `input`, stops the whole job, and the prompt goes on
 * afterwards, also after a stop from outside. Readline's own Ctrl-Z stops this process alone, and stops reading.
 */
export function goOnAfterStop(
  rl: NodeJS.EventEmitter,
  input: Partial<Pick<ReadStream, "isRaw" | "setRawMode">>,
  handlers: StopHandlers,
): void {
  let stopping = false;
  let dropped: NodeJS.Immediate | undefined;
  /** The program runs again. The shell left the terminal in line mode, also after a stop that was not Ctrl-Z. */
  const continued = (): void => {
    clearImmediate(dropped);
    const byKey = stopping;
    stopping = false;
    if (!byKey && input.isRaw !== true) return; // the terminal is not this prompt's: an editor has it, or a reader feeds the prompt
    // Node skips a mode it believes is set already, so switch it off first.
    input.setRawMode?.(false);
    input.setRawMode?.(true);
    handlers.onContinue(byKey);
  };
  process.on("SIGCONT", continued);
  rl.on("SIGTSTP", () => {
    if (stopping) return;
    stopping = true;
    handlers.onStop?.();
    input.setRawMode?.(false);
    stopForegroundJob();
    // This runs once the program was stopped and goes on, or at once: without a shell that can bring it back, the system
    // drops the stop. In line mode the terminal would show what is typed and hand over the first line of a paste alone.
    input.setRawMode?.(true);
    // SIGCONT is reported in the next round of the event loop. Without one the stop was dropped.
    dropped = setImmediate(() => {
      dropped = setImmediate(continued);
    });
  });
  rl.once("close", () => {
    clearImmediate(dropped);
    process.removeListener("SIGCONT", continued);
  });
}
