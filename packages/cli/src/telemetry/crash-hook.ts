/**
 * @module telemetry/crash-hook
 *
 * The process-wide hook behind `cli_crash` events, for both ways a command starts: through cli-main, and through the
 * fast start of the full-screen chat, which never loads cli-main. This file imports the sender only as a type, so
 * installing the hook costs the first screen nothing.
 */
import { errorMonitor, type EventEmitter } from "node:events";
import { ownField } from "../own-fields.js";

/** How the command started: `fast` paints the chat before the rest of Omega loads, `standard` is every other start. */
export type CrashHookStart = "fast" | "standard";

type CrashSender = Pick<typeof import("./index.js"), "getTelemetryClient">;

export interface CrashHookOptions {
  readonly subcommand: string;
  readonly surface: "worker" | "agent-server" | "cli";
  readonly start: CrashHookStart;
  readonly version: string;
  /** The project the command works in, whose `"telemetry": false` is obeyed too. */
  readonly workspaceRoot?: string;
  /** Node ends the process right after the hook returns, so the sender must already be loaded; undefined until it is. */
  readonly sender: () => CrashSender | undefined;
}

interface CrashHookState {
  readonly start: CrashHookStart;
  readonly workspaceRoot: string | undefined;
  readonly ownStreamErrors: WeakSet<object>;
  rejectionSent: boolean;
  uncaughtSent: boolean;
}

// On the process, not in this module: a bundle may hold this file twice, and a second hook would count a crash twice.
const STATE = Symbol.for("omega.telemetry.crash-hook");

function hookState(): CrashHookState | undefined {
  return (process as { [STATE]?: CrashHookState })[STATE];
}

/**
 * True when `error` says that the terminal or the pipe Omega itself reads or writes is gone. Told by the stream that
 * reported it, so the same code from a child process or a socket is not taken for it.
 */
export function isOwnStreamGone(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = ownField(error, "code");
  if (code !== "EPIPE" && code !== "EIO") return false;
  if (hookState()?.ownStreamErrors.has(error) === true) return true;
  try {
    return process.stdin.errored === error;
  } catch {
    return false; // a stream that cannot be opened did not report this error
  }
}

/** Remember what stdout and stderr report: they forget an error at once. `errorMonitor` listens without handling. */
function watchOwnOutput(errors: WeakSet<object>): void {
  for (const name of ["stdout", "stderr"] as const) {
    try {
      const stream: EventEmitter = process[name];
      stream.on(errorMonitor, (error: Error) => errors.add(error));
    } catch {
      // No such stream in this process: nothing to remember.
    }
  }
}

/** Report an uncaught error as one `cli_crash`. Installs once per process and never changes how the process ends. */
export function installCrashHook(options: CrashHookOptions): void {
  if (hookState() !== undefined) return;
  const state: CrashHookState = {
    start: options.start,
    workspaceRoot: options.workspaceRoot,
    ownStreamErrors: new WeakSet(),
    rejectionSent: false,
    uncaughtSent: false,
  };
  Object.defineProperty(process, STATE, { value: state, configurable: true });
  watchOwnOutput(state.ownStreamErrors);
  // Node 22 fires uncaughtExceptionMonitor for both uncaught exceptions and unhandled rejections
  // (default --unhandled-rejections=throw) without altering Node's default non-zero crash exit.
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    try {
      if (state.uncaughtSent || isOwnStreamGone(error)) return;
      state.uncaughtSent = true; // a chat closes in its own time, and a timer can throw again until then
      const client = options.sender()?.getTelemetryClient({
        env: process.env,
        version: options.version,
      });
      if (client === undefined) return;
      client.captureCrash("cli_crash", error, {
        subcommand: options.subcommand,
        surface: options.surface,
        start: options.start,
        signal: origin === "unhandledRejection" ? "unhandledRejection" : "uncaughtException",
      });
      // The crash is already on disk (captureCrash persists synchronously). This queues the rest and starts the
      // flusher when the process lives long enough; otherwise the next command's exit sends it.
      void client.flushDetached();
    } catch {
      // Never interfere with Node crash reporting.
    }
  });
}

/** True for the first unhandled rejection of this process that is worth an event (unhandled-rejection.ts). */
export function claimRejectionReport(reason: unknown): boolean {
  const state = hookState();
  if (state === undefined || state.rejectionSent || isOwnStreamGone(reason)) return false;
  state.rejectionSent = true;
  return true;
}

/** How this process started and the project it works in, for events outside this file. */
export function crashHookContext(): {
  readonly start?: CrashHookStart;
  readonly workspaceRoot?: string;
} {
  const state = hookState();
  if (state === undefined) return {};
  return {
    start: state.start,
    ...(state.workspaceRoot !== undefined ? { workspaceRoot: state.workspaceRoot } : {}),
  };
}
