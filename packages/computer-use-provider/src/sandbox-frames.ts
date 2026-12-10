/** Pushed frames for a desktop in a caller-owned sandbox: one capture inside the sandbox, shared by every consumer. */
import { randomBytes } from "node:crypto";

import type { StreamingProcess } from "./command-runner.js";
import type { ComputerScreen } from "./actions.js";
import type { ComputerFrame, ComputerFramesOptions } from "./desktop.js";
import { emptyFrames, FRAME_CAPTURE_SCRIPT, FRAME_CLEANUP_SCRIPT } from "./docker-desktop.js";
import { DEFAULT_FRAME_BYTES, FrameHub, MAX_FRAME_BYTES } from "./frame-stream.js";
import { ownOption } from "./own-options.js";

/**
 * Starts one long-running command in the sandbox and gives its stdout as it arrives, with stdin open. The command is a program and an
 * argument vector, run without a shell; `env` is added to the command's environment. Killing the process ends the host's side only: a
 * command that was started inside the sandbox may keep running there, so the caller ends it by the id in its command line.
 */
export type SandboxStream = (command: string, args: readonly string[], options?: { readonly env?: Readonly<Record<string, string>> }) => StreamingProcess;

/** What a {@link SandboxFrameCapture} needs from the desktop it serves. */
export interface SandboxFrameCaptureOptions {
  readonly stream: SandboxStream;
  /** The X display the capture grabs. */
  readonly display: string;
  /** The screen every frame must match, read when a capture starts. */
  readonly screen: () => ComputerScreen;
  /** Runs one command in the sandbox to completion; it rejects when the command could not run or timed out, and resolves with the exit code otherwise. */
  readonly run: (command: string, args: readonly string[], timeoutMs: number) => Promise<{ readonly exitCode: number }>;
  /** Told when ending a capture inside the sandbox failed. Default: a console warning. */
  readonly onCleanupError?: (message: string) => void;
}

/** The shared capture behind {@link SandboxComputerDesktop.frames}: the same frames, limits and cleanup as a Docker desktop's. */
export class SandboxFrameCapture {
  private hub: FrameHub | undefined;
  /** Set while the desktop is stopping and cleared when it boots: a stopping desktop starts no capture. */
  private closed = false;
  /** Set while the hub ends because the desktop stops: that stop runs its own cleanup. */
  private stopping = false;
  /**
   * The captures this desktop started whose cleanup inside the sandbox no command has confirmed: the only ones a cleanup ends. The
   * sandbox is the caller's and may hold another desktop's captures, which a cleanup never names; the ids survive a stop and a restart,
   * so a capture left running by a failed cleanup is ended by a later one.
   */
  private readonly unconfirmed = new Set<string>();
  private readonly cleanups = new Set<Promise<void>>();

  /** Held as an own field, so a lookup never reaches `Object.prototype`. */
  private readonly onCleanupError: ((message: string) => void) | undefined;

  constructor(private readonly options: SandboxFrameCaptureOptions) {
    this.onCleanupError = ownOption(options, "onCleanupError");
  }

  /** The desktop booted: captures may start. */
  open(): void {
    this.closed = false;
  }

  /**
   * Pushed frames of the whole screen from one capture loop inside the sandbox (ffmpeg `x11grab` writing length-prefixed frames to the
   * stdout of a single streamed command). Consumers share it; the options and limits are those of {@link ComputerDesktop.frames}.
   */
  frames(given: ComputerFramesOptions): AsyncIterable<ComputerFrame> {
    // Each option is read as the caller set it, never from `Object.prototype`.
    const options: ComputerFramesOptions = {
      signal: given.signal,
      ...(ownOption(given, "fps") === undefined ? {} : { fps: ownOption(given, "fps") as number }),
      ...(ownOption(given, "format") === undefined ? {} : { format: ownOption(given, "format") as "jpeg" | "png" }),
      ...(ownOption(given, "quality") === undefined ? {} : { quality: ownOption(given, "quality") as number }),
      ...(ownOption(given, "maxBytes") === undefined ? {} : { maxBytes: ownOption(given, "maxBytes") as number })
    };
    if (this.closed) throw new Error("the desktop is stopping; it has no frames to push");
    const format = options.format ?? "jpeg";
    if (format !== "jpeg" && format !== "png") throw new Error(`frames format must be "jpeg" or "png"; got ${String(format)}`);
    const maxBytes = options.maxBytes ?? DEFAULT_FRAME_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_FRAME_BYTES) throw new Error(`frames maxBytes must be a whole number from 1 to ${MAX_FRAME_BYTES}; got ${String(maxBytes)}`);
    if (options.quality !== undefined && (!Number.isInteger(options.quality) || options.quality < 1 || options.quality > 100)) {
      throw new Error(`frames quality must be a whole number from 1 to 100; got ${String(options.quality)}`);
    }
    if (options.signal.aborted) return emptyFrames();
    let hub = this.hub;
    if (hub !== undefined) {
      if (hub.format !== format) throw new Error(`frames format "${format}" differs from the running capture's "${hub.format}"; every consumer of a capture shares its format`);
      if (maxBytes > hub.maxBytes) throw new Error(`frames maxBytes ${maxBytes} is above the running capture's ${hub.maxBytes}; a consumer can ask for a lower cap than the capture's, not a higher one`);
    } else {
      hub = this.startHub(options, format, maxBytes);
      // A capture that ended as it started (its process reported an exit at once) has no frames to give and no one to end.
      if (this.hub !== hub) throw new Error("the frame capture ended as it started: the capture process failed");
    }
    return hub.subscribe(options.signal, { maxBytes });
  }

  /** Frames consumers hold unread, at most one each: the check that a slow consumer does not queue. */
  pending(): number {
    return this.hub?.pending() ?? 0;
  }

  /** Ends the capture and every consumer, then ends this desktop's captures inside the sandbox and waits for that. Never rejects. */
  async close(): Promise<void> {
    this.closed = true;
    this.stopping = true;
    try {
      this.hub?.end();
    } catch {
      // The hub ends its consumers even when killing the capture throws; the cleanup below ends what is left in the sandbox.
    } finally {
      this.stopping = false;
    }
    if (this.unconfirmed.size > 0) this.cleanup([...this.unconfirmed]);
    await Promise.allSettled([...this.cleanups]);
  }

  private startHub(options: ComputerFramesOptions, format: "png" | "jpeg", maxBytes: number): FrameHub {
    const fps = Math.round(Math.min(30, Math.max(1, Number.isFinite(options.fps) ? (options.fps as number) : 25)));
    // ffmpeg's MJPEG scale runs 2 (best) to 31; quality 100 maps to 2 and quality 1 to 31. PNG has no quality setting.
    const quality = format === "jpeg" ? Math.round(31 - (((options.quality ?? 70) - 1) * 29) / 99) : undefined;
    const id = randomBytes(4).toString("hex");
    const hub: FrameHub = new FrameHub({
      format,
      maxBytes,
      screen: this.options.screen(),
      // The shell is tagged `omega-frames-<id>` as its own $0, so its command line, and its children's, carry the id.
      start: () => {
        try {
          return this.options.stream("sh", ["-c", FRAME_CAPTURE_SCRIPT, `omega-frames-${id}`, id, format === "jpeg" ? "jpg" : "png", quality === undefined ? "" : String(quality), String(fps)], { env: { DISPLAY: this.options.display } });
        } catch {
          // The stream may have spawned the capture before it threw: end it by id, and keep the id until that is confirmed.
          this.unconfirmed.add(id);
          this.cleanup([...this.unconfirmed]);
          // The adapter's own error can carry the sandbox's detail (remote output, a credential): none of it reaches the caller.
          throw new Error("the frame capture could not start: the sandbox stream failed");
        }
      },
      cleanup: () => {
        // Killing the host's side does not stop the capture inside the sandbox: end it by the id in its command line, with any earlier
        // capture whose cleanup is still unconfirmed. A stop does this once itself, after the hub has ended.
        this.unconfirmed.add(id);
        if (!this.stopping) this.cleanup([...this.unconfirmed]);
      },
      closed: () => {
        if (this.hub === hub) this.hub = undefined;
      },
      now: () => Date.now()
    });
    // Installed before it starts, so a capture that ends at once clears itself.
    this.hub = hub;
    hub.start();
    // Captures known to have ended without a confirmed cleanup are retried by id; the live one, and any a later consumer starts, are
    // not named, so this cannot end them.
    if (this.hub === hub && this.unconfirmed.size > 0) this.cleanup([...this.unconfirmed]);
    return hub;
  }

  /**
   * Ends the captures `end` lists, by id, inside the sandbox. A capture listed is dropped from the unconfirmed set once the command exits
   * 0; a failure is reported, not dropped.
   */
  private cleanup(end: readonly string[]): void {
    const report = (reason: string) => {
      const message = `ending a desktop frame capture failed (${reason}); a capture may keep running; the next cleanup or the desktop's stop ends it`;
      try {
        if (this.onCleanupError !== undefined) this.onCleanupError(message);
        else console.warn(message);
      } catch {
        // A reporter that throws must not turn a failed cleanup into an unhandled rejection.
      }
    };
    const done: Promise<void> = this.options.run("sh", ["-c", FRAME_CLEANUP_SCRIPT, "sh", end.join(" "), ""], 10_000).then(
      (result) => {
        if (result.exitCode !== 0) report(`exit ${String(result.exitCode)}`);
        else for (const id of end) this.unconfirmed.delete(id);
      },
      () => report("the command was rejected")
    ).finally(() => { this.cleanups.delete(done); });
    this.cleanups.add(done);
  }
}
