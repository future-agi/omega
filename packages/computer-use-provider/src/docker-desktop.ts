/**
 * {@link DockerDesktop}: the shipped {@link ComputerDesktop}, a container of the `docker/computer-use`
 * image driven only through `docker exec`.
 *
 * The container starts with no network, no Linux capabilities, `no-new-privileges`, a read-only root
 * filesystem with small tmpfs mounts for `/tmp` and the home directory, a memory, CPU and process cap,
 * and the unprivileged uid 1000. No port is published and no host path is mounted: the agent's only
 * way in is the action set, and the only way out is a screenshot. `docker run --pull never` keeps an
 * unbuilt image from being fetched from a registry.
 */
import { randomBytes } from "node:crypto";

import { parseComputerAction, type ComputerAction, type ComputerPoint, type ComputerScreen, type ComputerZoomRegion } from "./actions.js";
import { spawnCommandRunner, spawnStreamRunner, type CommandResult, type CommandRunner, type StreamRunner } from "./command-runner.js";
import { ComputerDesktopError } from "./desktop-error.js";
import { checkDesktopPath, DEFAULT_COMPUTER_USE_APPS, isPng, type ComputerDesktop, type ComputerFrame, type ComputerFramesOptions, type ComputerPerformOptions, type ComputerViewerEndpoint } from "./desktop.js";
import { InputSession, InputSessionLostError, InputSessionReadyTimeoutError, InputSessionUsageError, INPUT_SESSION_READER, spawnInputSession, XDOTOOL_PATH, type InputSessionSpawner } from "./input-session.js";
import { DEFAULT_FRAME_BYTES, FrameHub, MAX_FRAME_BYTES } from "./frame-stream.js";
import type { ViewerControl } from "./viewer-bridge.js";
import { openVncViewer, type VncViewerHost } from "./vnc-tunnel.js";
import { exitLeavesInputKnown, InputGate, isInputRelease, parseCursorPosition, PersonControl, performXdotoolInput, rejectionLeavesInputKnown, waitForInput } from "./xdotool-input.js";

/** The image tag the provider runs by default, as `docker build -t omega-computer-use:local docker/computer-use` builds it. */
export const OMEGA_COMPUTER_USE_IMAGE = "omega-computer-use:local";
/** The screen size the provider starts the display with by default. */
export const DEFAULT_COMPUTER_USE_SCREEN: ComputerScreen = Object.freeze({ width: 1280, height: 800 });

/** Options for {@link DockerDesktop}. Every field is optional. */
export interface DockerDesktopOptions {
  /** The image to run. @default "omega-computer-use:local" */
  readonly image?: string;
  /** The container name. @default `omega-computer-use-<random>` */
  readonly name?: string;
  /** The display size, 320x240 to 3840x2160. @default 1280x800 */
  readonly screen?: ComputerScreen;
  /** The container network. Anything but `"none"` lets apps in the desktop reach a network. @default "none" */
  readonly network?: string;
  /** `docker run --memory`. @default "768m" */
  readonly memory?: string;
  /** `docker run --cpus`. @default 1 */
  readonly cpus?: number;
  /** `docker run --pids-limit`. @default 256 */
  readonly pidsLimit?: number;
  /** Apps `open_app` can start, by id, each as a fixed argument vector. @default terminal, editor, calculator, clock */
  readonly apps?: Readonly<Record<string, readonly string[]>>;
  /** The container CLI, by name or path, such as `podman`. @default "docker" */
  readonly dockerPath?: string;
  /** Runs each CLI command. Tests pass a fake. @default a `child_process.spawn` runner with no shell */
  readonly runner?: CommandRunner;
  /** Starts the one long-running capture `frames` reads. Tests pass a fake. @default a `child_process.spawn` runner with no shell */
  readonly streamRunner?: StreamRunner;
  /** Called when the cleanup that ends a capture inside the desktop fails (a rejected run, a timeout or a nonzero exit). @default `console.warn` */
  readonly onFrameCleanupError?: (message: string) => void;
  /** How long `start` waits for the display and window manager. @default 30000 */
  readonly startTimeoutMs?: number;
  /** Explicit action deadline, including typing; never increased, but for the look an app start takes for its window (up to 3 s). Default: 20000 ms, or typing duration plus 5000 ms when longer. */
  readonly commandTimeoutMs?: number;
  /** How often `start` checks whether the desktop is ready, in milliseconds. @default 200 */
  readonly readyPollMs?: number;
  /**
   * How the persistent input session starts its one long-lived `docker exec --interactive`, which runs every
   * xdotool input command instead of one `docker exec` per action. Tests pass a stand-in; `false` keeps one
   * `docker exec` per action. Default: a real session when no custom `runner` is set, otherwise per-action.
   */
  readonly inputSession?: InputSessionSpawner | false;
}

/** Whether input commands run through the persistent session, and why they stopped doing so. */
export interface DockerInputSessionStatus {
  /** `session`: the persistent session; `per-action`: one `docker exec` per command. */
  readonly mode: "session" | "per-action";
  /** Sessions started so far, including restarts. */
  readonly started: number;
  /** Why input fell back to one `docker exec` per action, when it did after repeated session failures. */
  readonly fallbackReason?: string;
}

/** The `docker run` arguments (after the CLI name) for a desktop container. Exported for tests and reviews. */
export function dockerRunArguments(options: {
  readonly name: string;
  readonly image: string;
  readonly screen: ComputerScreen;
  readonly network?: string;
  readonly memory?: string;
  readonly cpus?: number;
  readonly pidsLimit?: number;
}): string[] {
  options = ownOptions(options, DOCKER_RUN_ARGUMENT_FIELDS); checkScreen(options.screen);
  return [
    "run", "--detach", "--pull", "never",
    "--name", options.name,
    "--label", "omega.sandbox=1",
    "--label", "omega.computer-use=1",
    "--network", (Object.hasOwn(options, "network") ? options.network : undefined) ?? "none", // its own; inherited: none (PPOLL-GRANTS-c re-check HIGH-1)
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--read-only",
    "--tmpfs", "/tmp:rw,size=64m,mode=1777",
    "--tmpfs", "/home/omega:rw,size=128m,uid=1000,gid=1000,mode=0755",
    "--user", "1000:1000",
    "--memory", options.memory ?? "768m",
    "--cpus", String(options.cpus ?? 1),
    "--pids-limit", String(options.pidsLimit ?? 256),
    "--env", `SCREEN_GEOMETRY=${options.screen.width}x${options.screen.height}x24`,
    options.image
  ];
}

/** A Linux desktop in a container, driven through `docker exec`. */
export class DockerDesktop implements ComputerDesktop {
  private readonly gate = new InputGate();
  /**
   * Who the viewer page says holds the desktop: while the person does, `perform` is refused, and Take over aborts the input in flight.
   * Take over is refused while input is blocked by an input command whose termination is unconfirmed: a key or button may be down.
   */
  private readonly personControl = new PersonControl({
    typeInPieces: () => this.viewerInstance !== undefined && this.viewerInstance === this.instance,
    releases: this.gate.releases,
    inputUnknown: () => this.unconfirmedInput
  });
  readonly screen: ComputerScreen;
  readonly apps: readonly string[];
  /** The container name. */
  readonly name: string;
  /** The image the container runs. */
  readonly image: string;
  private readonly docker: string;
  private readonly runner: CommandRunner;
  /** Absent when the caller set a custom `runner` and no `streamRunner`: frames() then has no process to start, and does not spawn a real docker. */
  private readonly streamRunner: StreamRunner | undefined;
  /** The one capture `frames` consumers share, while any consumer is reading. */
  private frameHub: FrameHub | undefined;
  /** Set while the desktop is going away: the capture's leftovers die with the container, so no cleanup exec is sent. */
  private frameCleanupSkipped = false;
  /** Whether this container ever ran a frame capture: a Stop retry sweeps for stray captures only then. */
  private framesUsed = false;
  /** Set when a stop begins and cleared when a boot completes: a stopping desktop starts no capture. */
  private framesClosed = false;
  /** Captures that ended on the host whose in-container cleanup no command has confirmed: the only ones a cleanup ends by id. */
  private readonly unconfirmedCaptures = new Set<string>();
  /** Running end-every-capture sweeps; a new capture is refused while one runs, since it would end that capture too. */
  private endAllSweeps = 0;
  private readonly appCommands: Readonly<Record<string, readonly string[]>>;
  private running = false;
  /** The apps whose program the desktop has, as far as it said; see {@link openableApps}. */
  private installedApps: readonly string[] | undefined;
  /** Each boot is a new container under the same name; input stays bound to the one that admitted it. */
  private instance = 0;
  /** The `instance` that holds the one open viewer (pending or live); a viewer of an earlier container does not count. */
  private viewerInstance: number | undefined;
  private starting: Promise<void> | undefined;
  /** A timeout quarantines the desktop until stop() acknowledges confirmed container removal. */
  private timeoutCleanup: Promise<void> | undefined;
  /**
   * A runner that rejected an input command (not a pure move or a release) leaves its termination
   * unconfirmed: input stays blocked until stop() confirms the container's removal.
   */
  private unconfirmedInput = false;
  /**
   * Bumped when a Stop stops waiting for a boot (the bound in stop()): that boot is abandoned. It never acts on
   * the shared name again, since a newer session's container may hold it, and removes only its own container, by id.
   */
  private bootGeneration = 0;
  /** A Stop could not confirm its removal by name: start() refuses until a Stop confirms it. */
  private removalUnconfirmed = false;
  /** Containers abandoned boots created and could not remove: each Stop retries them by id; start() refuses until then. */
  private readonly strandedContainers = new Set<string>();
  /** The id the running desktop's docker run returned: removal by name that finds nothing is confirmed by it. */
  private containerId: string | undefined;
  /** A docker run that ended without an answer (timed out, or the CLI failed) may have left a container under the name. */
  private lostRun = false;
  /**
   * The Stops in flight, as one queue that settles (never rejects) when the last one does. A Stop's removal is by the
   * shared name, so a second Stop runs only after the first and re-checks, and a start waits for the queue it finds.
   */
  private stopQueue: Promise<void> | undefined;
  private readonly fileRoot: string;
  private readonly sessionSpawner: InputSessionSpawner | undefined;
  private session: { readonly session: InputSession; readonly instance: number } | undefined;
  private sessionsStarted = 0;
  private sessionFailures = 0;
  /** False from the moment a Stop or a timeout ends the input session; a fresh container boots (or a failed Stop) reopens it. */
  private inputOpen = true;
  /** Bumped each time the input session is ended: a command admitted before it does not run after it. */
  private inputEpoch = 0;
  private sessionFallbackReason: string | undefined;
  /**
   * Where this container's pointer is, as far as the desktop knows: unknown at boot (a container may be attached with the pointer anywhere),
   * then the point it read or the last point of the last confirmed pointer command. Unknown again after a failed pointer command and at a
   * viewer's open and close, and read on every pointer action while a viewer is open, since the person may move it there.
   */
  private pointerAt: ComputerPoint | undefined;
  /** Bumped each time the point is forgotten (boot, a viewer's open and close): a command or read that began before it does not set the point. */
  private pointerEpoch = 0;
  /**
   * The focus guards app starts left after Take over. They run while a stop removes the container; the stop ends them once the removal is
   * confirmed, and waits for them, so none runs a command after it resolves. A stop that fails leaves them running.
   */
  private readonly focusGuards = new FocusGuards();
  private readonly options: DockerDesktopOptions; // a field defined before it is set: no accessor Object.prototype holds answers it
  constructor(options: DockerDesktopOptions = {}) {
    options = this.options = ownOptions(options, DOCKER_DESKTOP_OPTION_FIELDS); this.screen = options.screen ?? DEFAULT_COMPUTER_USE_SCREEN;
    checkScreen(this.screen);
    this.name = options.name ?? `omega-computer-use-${randomBytes(4).toString("hex")}`;
    this.image = options.image ?? OMEGA_COMPUTER_USE_IMAGE;
    this.docker = options.dockerPath ?? "docker";
    this.runner = options.runner ?? spawnCommandRunner;
    this.sessionSpawner = options.inputSession === false ? undefined
      : typeof options.inputSession === "function" ? options.inputSession
      : options.runner === undefined ? spawnInputSession : undefined;
    this.streamRunner = options.streamRunner ?? (options.runner === undefined ? spawnStreamRunner : undefined);
    this.appCommands = options.apps ?? DEFAULT_COMPUTER_USE_APPS;
    this.apps = Object.freeze(Object.keys(this.appCommands));
    this.fileRoot = checkFileRoot(options.fileRoot ?? DEFAULT_COMPUTER_FILE_ROOT);
    this.personControl.close(); // No control session until the first successful boot.
  }

  waitForControl(control: ViewerControl, options?: { readonly signal?: AbortSignal }): Promise<void> {
    return this.personControl.waitForControl(control, options);
  }

  /** The ids of the apps whose program the image has, looked up at each start; all of `apps` before it, or when the container gives no answer. */
  get openableApps(): readonly string[] {
    return this.installedApps ?? this.apps;
  }

  isRunning(): boolean {
    return this.running;
  }

  start(): Promise<void> {
    // A Stop in flight removes by name: a boot now could create the container its removal then hits.
    const stops = this.stopQueue;
    if (stops !== undefined) return stops.then(() => this.startNow());
    return this.startNow();
  }

  private startNow(): Promise<void> {
    if (this.timeoutCleanup !== undefined) return Promise.reject(new Error("the desktop is blocked after an action timed out; call stop() to confirm cleanup before starting a fresh desktop"));
    // Never reuse a container a Stop meant to remove: it belongs to an ended session.
    if (this.removalUnconfirmed) return Promise.reject(new Error("the desktop container's removal is unconfirmed; call stop() to retry cleanup before starting a fresh desktop"));
    if (this.running) return Promise.resolve();
    if (this.lostRun) return Promise.reject(new Error("a desktop start's docker run ended without an answer and may have left a container; call stop() to remove it before starting a fresh desktop"));
    if (this.strandedContainers.size > 0) return Promise.reject(new Error("a container an abandoned desktop start created could not be removed; call stop() to retry its removal before starting a fresh desktop"));
    if (this.starting === undefined) {
      // An abandoned boot settling late must not clear a newer boot's promise.
      const starting: Promise<void> = this.boot(this.bootGeneration).finally(() => {
        if (this.starting === starting) this.starting = undefined;
      });
      this.starting = starting;
    }
    return this.starting;
  }

  async screenshot(): Promise<Uint8Array> {
    const result = await this.exec(["scrot", "--overwrite", "--pointer", "-"]);
    if (!isPng(result.stdout)) throw new Error(`the screenshot was not a PNG: ${result.stderr.trim() || `${result.stdout.length} bytes`}`);
    return result.stdout;
  }

  /**
   * Pushed frames from ONE long-lived capture loop inside the container (ffmpeg `x11grab` at the
   * target rate, writing length-prefixed frames to the stdout of a single `docker exec`), not one
   * `docker exec` per frame. Consumers share the capture and each reads the newest frame; the capture
   * is killed, and its processes removed from the desktop, when the last one leaves.
   *
   * Shared by every consumer of a capture, set by the first caller: `fps`, `quality` and `format`. A later
   * call with another `format` is refused, and one with a different `fps` or `quality` gets the running
   * capture's. `maxBytes` is each consumer's own: a frame over it ends that consumer alone, and a later call
   * may ask for a lower cap than the capture's (the first caller's), not a higher one.
   *
   * Every frame must be one whole image of the desktop's size; a truncated, forged or mis-sized frame ends the
   * capture with an error. Unavailable (it throws) when a custom `runner` is set without a `streamRunner`.
   */
  frames(options: ComputerFramesOptions): AsyncIterable<ComputerFrame> {
    this.requireRunning();
    if (this.streamRunner === undefined) throw new Error("frames need a streamRunner when a custom runner is set: pass `streamRunner`, or leave both unset to use docker");
    if (this.framesClosed) throw new Error("the desktop is stopping; it has no frames to push");
    if (this.endAllSweeps > 0) throw new Error("the desktop is ending every frame capture; ask for frames again once that has finished");
    const format = options.format ?? "jpeg";
    if (format !== "jpeg" && format !== "png") throw new Error(`frames format must be "jpeg" or "png"; got ${String(format)}`);
    const maxBytes = options.maxBytes ?? DEFAULT_FRAME_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_FRAME_BYTES) throw new Error(`frames maxBytes must be a whole number from 1 to ${MAX_FRAME_BYTES}; got ${String(maxBytes)}`);
    if (options.quality !== undefined && (!Number.isInteger(options.quality) || options.quality < 1 || options.quality > 100)) {
      throw new Error(`frames quality must be a whole number from 1 to 100; got ${String(options.quality)}`);
    }
    if (options.signal.aborted) return emptyFrames();
    let hub = this.frameHub;
    if (hub !== undefined) {
      if (hub.format !== format) throw new Error(`frames format "${format}" differs from the running capture's "${hub.format}"; every consumer of a capture shares its format`);
      if (maxBytes > hub.maxBytes) throw new Error(`frames maxBytes ${maxBytes} is above the running capture's ${hub.maxBytes}; a consumer can ask for a lower cap than the capture's, not a higher one`);
    } else {
      hub = this.startFrameHub(this.streamRunner, options, format, maxBytes);
      this.frameHub = hub;
    }
    return hub.subscribe(options.signal, { maxBytes });
  }

  /** Frames consumers hold unread, at most one each: the check that a slow consumer does not queue. */
  pendingFrames(): number {
    return this.frameHub?.pending() ?? 0;
  }

  private startFrameHub(streamRunner: StreamRunner, options: ComputerFramesOptions, format: "png" | "jpeg", maxBytes: number): FrameHub {
    const fps = Math.round(Math.min(30, Math.max(1, Number.isFinite(options.fps) ? (options.fps as number) : 25)));
    // ffmpeg's MJPEG scale runs 2 (best) to 31; quality 100 maps to 2 and quality 1 to 31. PNG has no quality setting.
    const quality = format === "jpeg" ? Math.round(31 - (((options.quality ?? 70) - 1) * 29) / 99) : undefined;
    const id = randomBytes(4).toString("hex");
    this.framesUsed = true;
    const extension = format === "jpeg" ? "jpg" : "png";
    const instance = this.instance;
    const hub: FrameHub = new FrameHub({
      format,
      maxBytes,
      screen: this.screen,
      // The shell is tagged `omega-frames-<id>` as its own $0, so its command line, and its children's, carry the id.
      start: () => streamRunner([this.docker, "exec", "--interactive", this.name, "sh", "-c", FRAME_CAPTURE_SCRIPT, `omega-frames-${id}`, id, extension, quality === undefined ? "" : String(quality), String(fps)]),
      cleanup: () => {
        if (this.frameCleanupSkipped || instance !== this.instance || !this.running) return;
        // Killing the host's docker exec does not stop the capture inside the container: end it by the id in its command line,
        // together with any earlier capture whose cleanup is still unconfirmed.
        this.unconfirmedCaptures.add(id);
        this.runFrameCleanup([...this.unconfirmedCaptures], "");
      },
      closed: () => {
        if (this.frameHub === hub) this.frameHub = undefined;
      },
      now: () => Date.now()
    });
    hub.start();
    // Captures known to have ended without a confirmed cleanup are retried by id; the live one, and any a later
    // consumer starts, are not named, so this cannot end them.
    if (this.unconfirmedCaptures.size > 0) this.runFrameCleanup([...this.unconfirmedCaptures], "");
    return hub;
  }

  /**
   * Runs the in-container cleanup: `end` lists the captures to end by id; with none listed, every capture whose id is not
   * `keep` is ended (a `keep` of nothing ends them all, and no new capture starts while that runs). A capture listed is
   * dropped from the unconfirmed set once the command exits 0; a failure is reported through `onFrameCleanupError`, not dropped.
   */
  private runFrameCleanup(end: readonly string[], keep: string): void {
    const report = (reason: string) => {
      const message = `ending a desktop frame capture failed (${reason}); a capture may keep running; the next cleanup or the desktop's stop ends it`;
      if (this.options.onFrameCleanupError !== undefined) this.options.onFrameCleanupError(message);
      else console.warn(message);
    };
    const sweepsAll = end.length === 0;
    if (sweepsAll) this.endAllSweeps += 1;
    const instance = this.instance;
    void this.runner([this.docker, "exec", this.name, "sh", "-c", FRAME_CLEANUP_SCRIPT, "sh", end.join(" "), keep], { timeoutMs: 10_000 }).then(
      (result) => {
        if (result.timedOut) report("timed out");
        else if (result.code !== 0) report(`exit ${String(result.code)}`);
        else if (instance === this.instance) for (const id of end) this.unconfirmedCaptures.delete(id);
      },
      () => report("the command was rejected")
    ).finally(() => { if (sweepsAll) this.endAllSweeps -= 1; });
  }

  /** Ends the shared capture and every consumer: the desktop is stopping or stopped. */
  private endFrames(): void {
    const hub = this.frameHub;
    if (hub === undefined) return;
    this.frameCleanupSkipped = true;
    try {
      hub.end();
    } catch {
      // The hub ends its consumers even when killing the capture throws; a Stop must go on to remove the container.
    } finally {
      this.frameCleanupSkipped = false;
    }
  }

  /** Captures exactly `region` with `scrot --autoselect`, at full resolution. */
  async zoom(region: ComputerZoomRegion): Promise<Uint8Array> {
    const checked = scrotRegion(region, this.screen);
    const result = await this.exec(["scrot", "--overwrite", "--pointer", "--autoselect", checked.geometry, "-"]);
    return checkZoomPng(result.stdout, checked.region);
  }

  /** `perform` carries out `hold_key` with xdotool, so the generic `computer_hold_key` tool is offered. */
  readonly supportsHoldKey = true;

  async cursorPosition(): Promise<ComputerPoint> {
    const result = await this.exec([XDOTOOL_PATH, "getmouselocation", "--shell"]);
    return parseCursorPosition(result.stdout, this.screen);
  }

  async perform(
    action: Exclude<ComputerAction, { readonly type: "screenshot" | "cursor_position" | "zoom" }>,
    options?: ComputerPerformOptions
  ): Promise<void> {
    this.requireRunning();
    await this.personControl.run(options?.signal, (signal) => this.performNow(action, signal, options?.onNote));
  }

  private async performNow(action: Exclude<ComputerAction, { readonly type: "screenshot" | "cursor_position" | "zoom" }>, callerSignal: AbortSignal, onNote?: (note: string) => void): Promise<void> {
    const instance = this.instance;
    await this.gate.run(async signal => {
      if (this.unconfirmedInput) {
        throw new Error("a desktop input command failed or ended without confirmed termination; input stays blocked. Call stop() and start a fresh desktop");
      }
      if (action.type === "wait") {
        const wait = parseComputerAction(action, this.screen) as { readonly ms: number };
        await waitForInput(wait.ms, signal);
        return;
      }
      if (action.type === "open_app") {
        const command = Object.hasOwn(this.appCommands, action.app) ? this.appCommands[action.app] : undefined;
        if (command === undefined || command.length === 0) {
          throw new Error(`'${action.app}' is not an allowed app; allowed: ${this.apps.join(", ") || "none"}`);
        }
        await this.openApp(action.app, command, instance, signal, onNote);
        return;
      }
      await performXdotoolInput(action, this.screen, async (args, timeoutMs = 20_000) => {
        // Never send a (retried) release to a later container that reuses the name.
        if (instance !== this.instance) throw new Error("the desktop that accepted this input was removed");
        // A runner rejection leaves termination unconfirmed; any command but a pure move or a release may have pressed something.
        // A nonzero exit blocks too unless a tracked release follows the command (a keydown, a mousedown, a drag's guard).
        // A timed-out exec stops the desktop itself: nothing runs until stop() confirms the container's removal.
        const block = () => { this.unconfirmedInput = true; };
        const epoch = this.pointerEpoch;
        try {
          const result = await this.xdotool(args, {
            timeoutMs,
            ...(rejectionLeavesInputKnown(args) ? {} : { unconfirmed: block }),
            ...(exitLeavesInputKnown(args) ? {} : { exited: block })
          });
          if (instance === this.instance && epoch === this.pointerEpoch && this.viewerInstance !== instance) this.pointerAt = pointerAfter(args) ?? this.pointerAt;
          return result;
        } catch (error) {
          // A failed command that moves the pointer may have left it anywhere along its way; any other leaves it where it was.
          if (instance === this.instance && args.includes("mousemove")) this.pointerAt = undefined;
          throw error;
        }
      }, this.gate.releases, signal, () => this.locatePointer(instance));
    }, callerSignal);
  }

  /**
   * Opens the app `app` with `argv` ({@link openDesktopApp}). While a viewer is open the person can take over, and the window manager gives the app's
   * window the keyboard when it maps, which may be after Take over: the person would type into the agent's app. So the start reads the
   * active window first and starts nothing once Take over has come; after the start it stays in flight, up to 2 s
   * ({@link startKeepingFocus}), until another window is active (the app's window took the keyboard). A Take over in that time gives the keyboard back to the window
   * that was active (with none, to the screen, so keys go to the window under the pointer again) once the app's window has taken it, and
   * rejects with `person_in_control`; Take over resolves after that. Up to the person's first key or button press, Hand back, or desktop
   * stop, the guard also restores focus when a late app window takes it. A failed restore attempts to clear X input focus.
   */
  private async openApp(app: string, argv: readonly string[], instance: number, signal: AbortSignal, onNote?: (note: string) => void): Promise<void> {
    const guarded = this.viewerInstance === instance;
    const shell = async (args: readonly string[]) => (await this.exec(["sh", ...args], { extraMs: APP_START_EXTRA_MS })).stdout;
    const start = async (): Promise<void> => {
      const note = await openDesktopApp(app, argv, {
        shell,
        xdotool: XDOTOOL_PATH,
        waitMs: windowWaitMs(this.options.commandTimeoutMs, guarded),
        listed: this.openableApps.includes(app),
        ...(guarded ? {} : { signal }), // startKeepingFocus bounds a guarded start itself
        openable: async () => {
          this.installedApps = await openableApps(Object.entries(this.appCommands), shell);
          return this.openableApps;
        }
      });
      if (note !== undefined) onNote?.(note);
    };
    if (!guarded) return start();
    await startKeepingFocus({
      active: async () => {
        const result = await this.exec([XDOTOOL_PATH, "getactivewindow"], { allowFailure: true });
        return activeWindow(result.code, result.stdout);
      },
      start,
      restore: (window) => this.exec([XDOTOOL_PATH, ...focusArguments(window)], { allowFailure: true }),
      windows: async () => {
        const result = await this.exec([XDOTOOL_PATH, ...VISIBLE_WINDOWS_ARGUMENTS], { allowFailure: true });
        return visibleWindows(result.code, result.stdout);
      },
      pid: async (window) => {
        const result = await this.exec([XDOTOOL_PATH, "getwindowpid", window], { allowFailure: true });
        return windowPid(result.code, result.stdout);
      }
    }, signal, this.focusGuards.host());
  }

  /**
   * Where the pointer is, for a move to skip `--sync` when the pointer is already at its point: the known point while no viewer is open,
   * otherwise `getmouselocation` by `docker exec` (the input session answers no stdout). A read that fails keeps `--sync`; an exec that
   * times out is handled as any other `docker exec` of the desktop.
   */
  private async locatePointer(instance: number): Promise<ComputerPoint> {
    if (instance !== this.instance) throw new Error("the desktop that accepted this input was removed");
    const viewing = this.viewerInstance === instance;
    if (this.pointerAt !== undefined && !viewing) return this.pointerAt;
    const epoch = this.pointerEpoch;
    const result = await this.exec([XDOTOOL_PATH, "getmouselocation", "--shell"]);
    const at = parseCursorPosition(result.stdout, this.screen);
    if (instance === this.instance && epoch === this.pointerEpoch && this.viewerInstance !== instance) this.pointerAt = at;
    return at;
  }

  private forgetPointer(): void {
    this.pointerAt = undefined;
    this.pointerEpoch += 1;
  }

  /** How input commands run now: through the persistent session, or one `docker exec` each (with the reason when it fell back). */
  inputSessionStatus(): DockerInputSessionStatus {
    const mode = this.sessionSpawner !== undefined && this.sessionFallbackReason === undefined ? "session" : "per-action";
    return { mode, started: this.sessionsStarted, ...(this.sessionFallbackReason !== undefined ? { fallbackReason: this.sessionFallbackReason } : {}) };
  }

  /**
   * One xdotool input command. It goes through the persistent session; a session that cannot start or keeps
   * dying (two failures in a row, the second being the one restart) falls back to one `docker exec` per
   * command, with the reason recorded. The argument vector is the one the per-action path runs.
   *
   * The desktop is re-checked at every step that waits: a command only reaches the container that admitted it, while
   * input is open (a Stop closes it), and a close a Stop started is not a session failure.
   */
  private async xdotool(args: readonly string[], options: ExecOptions): Promise<CommandResult> {
    this.requireRunning();
    // Decided before any transport: a NUL argument is a caller error and touches no session.
    if (args.some((arg) => arg.includes("\0"))) throw new Error("an input argument holds a NUL byte");
    const instance = this.instance;
    const epoch = this.inputEpoch;
    const timeoutMs = this.options.commandTimeoutMs ?? options.timeoutMs ?? 20_000;
    const deadline = Date.now() + timeoutMs;
    // A release is cleanup the container's Stop still wants: it goes to the container that admitted it, by one exec, while input is closed.
    const release = isInputRelease(args);
    const admitted = (): boolean => this.running && instance === this.instance && (release || (this.inputOpen && epoch === this.inputEpoch));
    const requireAdmitted = () => { if (!admitted()) throw new Error("the desktop that accepted this input was removed"); };
    for (;;) {
      requireAdmitted();
      const session = this.sessionSpawner === undefined || this.sessionFallbackReason !== undefined || (release && !this.inputOpen) ? undefined : this.sessionFor(instance);
      if (session === undefined) return this.exec([XDOTOOL_PATH, ...args], options);
      try {
        await session.whenReady(Math.max(1, deadline - Date.now()));
      } catch (error) {
        if (error instanceof InputSessionReadyTimeoutError) {
          // A container that does not start its reader is as hung as one that does not finish an exec: the same timeout cleanup.
          requireAdmitted();
          return this.settle({ code: null, stdout: new Uint8Array(), stderr: "", timedOut: true }, [XDOTOOL_PATH, ...args], options, instance);
        }
        requireAdmitted(); // closed by a Stop or a timeout: not a session failure
        this.sessionFailed(session, error);
        continue;
      }
      requireAdmitted();
      let outcome;
      try {
        outcome = await session.run(args, Math.max(1, deadline - Date.now()));
      } catch (error) {
        if (error instanceof InputSessionUsageError) throw error; // refused before it was sent; the session is fine
        const stopped = !admitted();
        if (!stopped) this.sessionFailed(session, error);
        if (error instanceof InputSessionLostError) {
          // The command may have run: the same as a runner that rejected.
          options.unconfirmed?.();
          throw error;
        }
        requireAdmitted();
        continue; // nothing was sent: restart once, or fall back
      }
      this.sessionFailures = 0;
      return this.settle({ code: outcome.timedOut ? null : outcome.code, stdout: new Uint8Array(), stderr: outcome.stderr, timedOut: outcome.timedOut }, [XDOTOOL_PATH, ...args], options, instance);
    }
  }

  private sessionFor(instance: number): InputSession {
    if (this.session !== undefined && this.session.instance === instance && this.session.session.alive) return this.session.session;
    this.session?.session.close();
    const session = new InputSession(
      [this.docker, "exec", "--interactive", this.name, "perl", "-e", INPUT_SESSION_READER], this.sessionSpawner!
    );
    this.sessionsStarted += 1;
    this.session = { session, instance };
    return session;
  }

  private sessionFailed(session: InputSession, error: unknown): void {
    session.close();
    if (this.session?.session === session) this.session = undefined;
    this.sessionFailures += 1;
    if (this.sessionFailures >= 2) {
      this.sessionFallbackReason = `the input session failed twice in a row (${error instanceof Error ? error.message : String(error)}); input runs one docker exec per action`;
    }
  }

  /** Ends the input session so it can run nothing more; a command in flight is rejected as lost. */
  private closeInputSession(): void {
    const current = this.session;
    this.session = undefined;
    this.inputOpen = false;
    this.inputEpoch += 1;
    current?.session.close("the desktop input session was closed");
  }

  async activeWindowTitle(): Promise<string | undefined> {
    const result = await this.exec([XDOTOOL_PATH, "getactivewindow", "getwindowname"], { allowFailure: true });
    const title = new TextDecoder().decode(result.stdout).trim();
    return result.code === 0 && title.length > 0 ? title : undefined;
  }

  /** Waits for the screen to hold still; see {@link ComputerDesktop.waitForStill}. */
  async waitForStill(options?: WaitForStillOptions): Promise<WaitForStillResult> {
    return waitForStillScreen(() => this.screenshot(), options);
  }

  /** Waits for a visible window whose title holds `title`; see {@link ComputerDesktop.waitForWindow}. */
  async waitForWindow(title: string, options?: WaitForWindowOptions): Promise<WaitForWindowResult> {
    return waitForWindowTitle(() => this.windowTitles(), title, options);
  }

  async windowTitles(): Promise<string[]> {
    const script = 'for w in $("$1" search --onlyvisible --name . 2>/dev/null); do "$1" getwindowname "$w"; done';
    const result = await this.exec(["sh", "-c", script, "sh", XDOTOOL_PATH], { allowFailure: true });
    return new TextDecoder().decode(result.stdout).split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  }

  async readFile(path: string): Promise<string> {
    const result = await this.exec(["cat", "--", checkDesktopPath(path)]);
    return new TextDecoder().decode(result.stdout);
  }

  async writeFile(path: string, content: string): Promise<void> {
    this.requireRunning();
    const bytes = new TextEncoder().encode(content);
    // A temp file next to the target, checked for byte count and digest, then renamed over it: a failure before the rename leaves the target as it was.
    const result = await this.transfer(COMPUTER_WRITE_FILE_SCRIPT, writeFileArguments(checkDesktopPath(path), bytes), bytes, WRITE_FAILED);
    if (!checkWritten(result.stderr, bytes)) failWrite();
  }

  async uploadFile(path: string, data: Uint8Array): Promise<{ readonly path: string; readonly size: number }> {
    this.requireRunning();
    checkTransferPath(path); checkUploadSize(data);
    const result = await this.transfer(COMPUTER_FILE_TRANSFER_SCRIPT, transferArguments("up", this.fileRoot, path, data), data, undefined, "unconfirmed");
    if (!checkWritten(result.stderr, data)) failUpload(result.stderr, result.code);
    return { path, size: data.length };
  }

  async downloadFile(path: string): Promise<{ readonly path: string; readonly size: number; readonly data: Uint8Array }> {
    this.requireRunning();
    checkTransferPath(path);
    const result = await this.transfer(COMPUTER_FILE_TRANSFER_SCRIPT, transferArguments("down", this.fileRoot, path));
    if (result.code !== 0) failTransfer(result.code, path);
    checkUploadSize(result.stdout);
    checkDownloadIntegrity(result.stdout, result.stderr);
    return { path, size: result.stdout.length, data: result.stdout };
  }

  /** Runs a transfer or write script. A fault that carries the command's stderr returns it, so a write can check its tag; any other rejection becomes `failed`, with none of its text. */
  private async transfer(script: string, args: readonly string[], input?: Uint8Array, failure?: string, rejection?: "unconfirmed"): Promise<CommandResult> {
    try {
      return await this.exec(["sh", "-c", script, "sh", ...args], { ...(input === undefined ? {} : { input }), allowFailure: true });
    } catch (error) {
      const stderr = faultStderr(error);
      if (stderr !== undefined) return { code: null, stdout: new Uint8Array(), stderr, timedOut: true };
      // An upload's rename may have happened before the runner rejected, so it is `unconfirmed`; a download or a write is `failed`.
      if (rejection === "unconfirmed") failUnconfirmed();
      throw new ComputerFileTransferError("failed", failure);
    }
  }

  async openViewer(): Promise<ComputerViewerEndpoint> {
    this.requireRunning();
    const instance = this.instance;
    if (this.viewerInstance === instance) throw new ComputerDesktopError("viewer_already_open", "a viewer is already open on this desktop; close it before opening another");
    this.viewerInstance = instance;
    // The person may move the pointer in the viewer: from its open on, the pointer is read, not assumed.
    this.forgetPointer();
    const release = () => {
      if (this.viewerInstance !== instance) return;
      this.viewerInstance = undefined;
      if (instance === this.instance) this.forgetPointer();
    };
    let endpoint: ComputerViewerEndpoint;
    try {
      // The page's Take over and Hand back reach the agent's input: refused while the person is in control, and stopped and released when it was in flight.
      const onControl: NonNullable<VncViewerHost["onControl"]> = (who) => {
        if (this.instance !== instance) return who === "you" ? Promise.reject(AbortSignal.abort().reason) : undefined;
        return this.personControl.onControl(who);
      };
      const onPersonInput = () => (this.instance === instance ? this.personControl.onPersonInput() : undefined);
      endpoint = await this.gate.run(() => openVncViewer({ docker: this.docker, container: this.name, exec: (argv, options) => this.exec(argv, options), onControl, onPersonInput }));
    } catch (error) {
      release();
      throw error;
    }
    return { ...endpoint, close: async () => { try { await endpoint.close(); } finally { release(); } } };
  }

  stop(): Promise<void> {
    // One Stop at a time: each runs after the one before it settled, and re-checks what is left to remove.
    const previous = this.stopQueue;
    const stopping = previous === undefined ? this.stopNow() : previous.then(() => this.stopNow());
    const queue = stopping.then(() => undefined, () => undefined);
    this.stopQueue = queue;
    void queue.then(() => {
      if (this.stopQueue === queue) this.stopQueue = undefined;
    });
    return stopping;
  }

  private async stopNow(): Promise<void> {
    await this.stopContainer();
    // The stop is committed (the container is gone, or there was none): only then do the focus guards, the person's control and its waits
    // end. A stop that fails leaves the container running, and with it the viewer, who holds the desktop, and the focus guards. The guards
    // end before this resolves: a command one still runs is waited for (up to 1 s), and none starts after it.
    await this.focusGuards.end();
    this.personControl.close();
  }

  private async stopContainer(): Promise<void> {
    const starting = this.starting;
    if (starting !== undefined) {
      // Wait for a boot in flight only as long as a start waits for an overtaken one: a hung docker run must not
      // hang the Stop. A boot still in flight then is abandoned and its container is removed by name below; one
      // its run creates later is removed by that boot itself, by id.
      await waitAtMost(starting, OVERTAKEN_BOOT_WAIT_MS);
      if (this.starting === starting) {
        this.bootGeneration += 1;
        this.starting = undefined;
        this.removalUnconfirmed = true;
      }
    }
    // No boot is in flight, so a container a lost run left under the name is removed by name below, along with
    // the running desktop's, if any.
    const lostRun = this.lostRun && this.starting === undefined;
    if (lostRun) {
      this.lostRun = false;
      this.removalUnconfirmed = true;
    }
    // A name a Stop could not confirm (a lost run's, an abandoned boot's, or a failed earlier Stop's) is removed by name
    // below even when a timeout's removal ran first. Read after the flags above, and kept: lostRun is consumed here, so a
    // Stop that then throws must not make the next one skip the removal.
    const removeByName = this.removalUnconfirmed;
    this.framesClosed = true;
    this.endFrames();
    // A Stop that follows one that could not confirm removal finds the container alive: end any capture it still runs.
    if (removeByName && this.running && this.framesUsed) this.runFrameCleanup([], "");
    // The focus guards keep running while the container is removed (an app's window can take the keyboard meanwhile); they end once the
    // removal is confirmed, below, and a removal that fails leaves them running.
    // Close admission and let active input release in this container before removing it.
    const closing = this.gate.close();
    this.closeInputSession(); // a command in flight is rejected now, so Stop does not wait out its deadline
    await closing;
    try {
      await this.removeStrandedContainers();
      if (this.timeoutCleanup !== undefined) {
        // Retry only container cleanup, never the possibly partially applied action.
        await this.timeoutCleanup.catch(() => this.removeTimedOutContainer());
        this.gate.releases.removed();
        this.unconfirmedInput = false;
        this.timeoutCleanup = undefined;
        this.containerId = undefined;
        this.running = false;
        // The timeout's removal by name may predate a container a lost run left there: then remove by name again.
        if (!removeByName) return; // the same container, confirmed removed by name; removalUnconfirmed is already false here
      }
      if (!this.running && !this.removalUnconfirmed) return;
      // Unconfirmed until the daemon says otherwise, even if the CLI itself rejects.
      this.removalUnconfirmed = true;
      const result = await this.cli(["rm", "--force", this.name], 30_000);
      if (!(await this.namedRemovalConfirmed(result))) {
        throw new Error("could not confirm removal of the desktop container; call stop() again to retry cleanup");
      }
      this.removalUnconfirmed = false;
      this.containerId = undefined;
      this.gate.releases.removed();
      this.unconfirmedInput = false;
      this.running = false;
    } catch (error) {
      this.gate.open();
      this.inputOpen = true; // the container may still run: input is refused by the unconfirmed-removal rules, not by a closed session
      this.framesClosed = false; // frames reopen with input: both follow the container, which may still run
      throw error;
    }
  }

  private async boot(generation: number): Promise<void> {
    const abandoned = () => generation !== this.bootGeneration;
    let run: CommandResult;
    try {
      run = await this.cli(dockerRunArguments({
      name: this.name,
      image: this.image,
      screen: this.screen,
      ...(Object.hasOwn(this.options, "network") && this.options.network !== undefined ? { network: this.options.network } : {}), // its own, never Object.prototype's (PPOLL-GRANTS-c re-check HIGH-1)
      ...(this.options.memory !== undefined ? { memory: this.options.memory } : {}),
      ...(this.options.cpus !== undefined ? { cpus: this.options.cpus } : {}),
      ...(this.options.pidsLimit !== undefined ? { pidsLimit: this.options.pidsLimit } : {})
      }), 60_000);
    } catch (error) {
      this.lostRun = true;
      if (abandoned()) return this.abandon(undefined, error);
      throw error;
    }
    // A rejected run can name someone else's desktop. Only its full stdout ID proves ownership.
    const output = new TextDecoder().decode(run.stdout).trim();
    const containerId = /^[a-f0-9]{64}$/.test(output) ? output : undefined;
    // A run killed at its timeout gives no id, but the daemon may still have created the container.
    if (containerId === undefined && run.timedOut) this.lostRun = true;
    if (abandoned()) return this.abandon(containerId, run.code !== 0 ? new Error(`docker run failed: ${run.stderr.trim() || `exit ${String(run.code)}`}`) : undefined);
    if (run.code !== 0) {
      if (containerId !== undefined) await this.cli(["rm", "--force", containerId], 30_000);
      const hint = /unable to find image|no such image|not found/i.test(run.stderr)
        ? ` Build it first: sh docker/computer-use/build.sh ${this.image}`
        : "";
      throw new Error(`could not start the desktop container: ${run.stderr.trim() || `exit ${String(run.code)}`}.${hint}`);
    }
    const deadline = Date.now() + (this.options.startTimeoutMs ?? 30_000);
    const pollMs = this.options.readyPollMs ?? 200;
    for (;;) {
      if (abandoned()) return this.abandon(containerId);
      const probe = await this.cli(["exec", this.name, "test", "-f", "/tmp/omega-desktop-ready"], 10_000);
      if (abandoned()) return this.abandon(containerId);
      if (probe.code === 0) break;
      if (/is not running|no such container/i.test(probe.stderr) || Date.now() > deadline) {
        const logs = await this.cli(["logs", "--tail", "20", this.name], 10_000);
        if (abandoned()) return this.abandon(containerId);
        if (containerId !== undefined) await this.cli(["rm", "--force", containerId], 30_000);
        const log = `${new TextDecoder().decode(logs.stdout)}${logs.stderr}`.trim();
        throw new Error(`the desktop did not become ready${log.length > 0 ? `: ${log}` : ""}`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    const openable = await openableApps(Object.entries(this.appCommands), async (args) => (await this.cli(["exec", this.name, "sh", ...args], 10_000)).stdout);
    if (abandoned()) return this.abandon(containerId);
    this.installedApps = openable;
    this.instance += 1;
    // Unknown until read: the container may have been attached with the pointer anywhere, so the first pointer action reads it once.
    this.forgetPointer();
    this.containerId = containerId;
    this.lostRun = false; // this run took the name, so no container a lost run left holds it
    this.sessionFailures = 0; // a fresh container starts on the session again
    this.sessionFallbackReason = undefined;
    this.inputOpen = true;
    this.gate.open();
    // A stop queued behind this boot closes the control once it commits, so a stop that fails leaves this session live.
    this.personControl.open();
    this.focusGuards.open();
    this.framesClosed = false;
    this.framesUsed = false;
    this.unconfirmedCaptures.clear();
    this.running = true;
  }

  private async exec(argv: readonly string[], options: ExecOptions = {}): Promise<CommandResult> {
    this.requireRunning();
    const instance = this.instance;
    const flags = [...(options.detach === true ? ["--detach"] : []), ...(options.input !== undefined ? ["--interactive"] : [])];
    let result: CommandResult;
    try {
      result = await this.runner([this.docker, "exec", ...flags, this.name, ...argv], {
        timeoutMs: withExtraTime(this.options.commandTimeoutMs ?? (Object.hasOwn(options, "timeoutMs") ? options.timeoutMs : undefined) ?? 20_000, options.extraMs),
        ...(options.input !== undefined ? { input: options.input } : {})
      });
    } catch (error) {
      options.unconfirmed?.();
      throw error;
    }
    return this.settle(result, argv, options, instance);
  }

  /** Applies the timeout and exit-status rules to the result of a command run through `docker exec` or the input session. */
  private async settle(result: CommandResult, argv: readonly string[], options: ExecOptions, instance: number): Promise<CommandResult> {
    if (result.timedOut) {
      // A write that reached its rename printed its tag before the timeout; the error carries the stderr for that check, never in its message.
      const fault = (error: Error): Error => attachFaultStderr(error, result.stderr);
      // A session that ended while this exec was in flight had its container removed by a confirmed Stop. The name
      // may hold a newer session's container now (or soon): leave it, and that session's state, alone.
      if (instance !== this.instance || (!this.running && this.timeoutCleanup === undefined)) {
        throw fault(new Error(`'${argv[0] ?? ""}' in the desktop timed out after its session was stopped; the container is removed`));
      }
      // Killing docker exec's host process does not kill its in-container command. Stop the whole
      // disposable desktop and close admission before awaiting confirmation. Never replay the input.
      this.running = false;
      this.personControl.close();
      this.closeInputSession();
      this.framesClosed = true;
      this.endFrames();
      void this.focusGuards.end(); // they run commands in the container being removed
      this.timeoutCleanup ??= this.removeTimedOutContainer();
      try {
        await this.timeoutCleanup;
      } catch (cause) {
        throw fault(new Error(`'${argv[0] ?? ""}' in the desktop timed out; container termination is unconfirmed and the desktop remains blocked`, { cause }));
      }
      throw fault(new Error(`'${argv[0] ?? ""}' in the desktop timed out; the container is removed. The action may be partially applied; do not replay it automatically`));
    }
    if (result.code !== 0 && options.allowFailure !== true) {
      options.exited?.();
      throw new Error(`'${argv.slice(0, 2).join(" ")}' in the desktop failed (exit ${String(result.code)}): ${result.stderr.trim()}`);
    }
    return result;
  }

  /**
   * Ends a boot a Stop abandoned: removes the container its own run created, by id, never by the shared name.
   * One it cannot remove is kept for the next stop() to retry, and start() refuses until then.
   */
  private async abandon(containerId: string | undefined, failure?: unknown): Promise<never> {
    let cause = failure;
    if (containerId !== undefined && !(await this.removeById(containerId))) {
      this.strandedContainers.add(containerId);
      const error = new Error(`could not confirm removal of the abandoned desktop container ${containerId.slice(0, 12)}; stop() retries it`);
      cause = failure === undefined ? error : new AggregateError([failure, error], "the abandoned desktop start failed and its container was not removed");
    }
    throw new DesktopBootOvertakenError(cause !== undefined ? { cause } : undefined);
  }

  private async removeStrandedContainers(): Promise<void> {
    for (const id of [...this.strandedContainers]) {
      if (await this.removeById(id)) this.strandedContainers.delete(id);
    }
    if (this.strandedContainers.size > 0) {
      throw new Error("could not confirm removal of a container an abandoned desktop start created; call stop() again to retry cleanup");
    }
  }

  /** Whether `docker rm --force <id>` confirmed the container is gone (removed, or already absent). */
  private async removeById(containerId: string): Promise<boolean> {
    let result: CommandResult;
    try {
      result = await this.cli(["rm", "--force", containerId], 30_000);
    } catch {
      return false;
    }
    return !result.timedOut && (result.code === 0 || isNoSuchContainer(result));
  }

  /**
   * Whether a `docker rm --force <name>` result confirms this desktop's container is gone. When the name holds
   * nothing (an earlier removal that timed out may have worked), the container this desktop booted is confirmed
   * by its id; with none known, absence confirms it only while no desktop runs.
   */
  private async namedRemovalConfirmed(result: CommandResult): Promise<boolean> {
    if (result.timedOut) return false;
    if (result.code === 0) return true;
    if (!isNoSuchContainer(result)) return false;
    return this.containerId === undefined ? !this.running : this.removeById(this.containerId);
  }

  private async removeTimedOutContainer(): Promise<void> {
    const result = await this.cli(["rm", "--force", this.name], 30_000);
    if (!(await this.namedRemovalConfirmed(result))) {
      throw new Error("could not confirm removal of the timed-out desktop container; further actions remain blocked");
    }
  }

  private cli(args: readonly string[], timeoutMs: number): Promise<CommandResult> {
    return this.runner([this.docker, ...args], { timeoutMs });
  }

  private requireRunning(): void {
    if (!this.running) throw new Error("the desktop is not running; call start() first");
  }
}

interface ExecOptions {
  readonly input?: Uint8Array; readonly detach?: boolean; readonly allowFailure?: boolean; readonly timeoutMs?: number;
  /** Added to the deadline, also to the caller's own. */
  readonly extraMs?: number;
  /** Called when the runner rejects, so the command's termination is unconfirmed. */
  readonly unconfirmed?: () => void;
  /** Called when the command exits nonzero and the failure is not allowed. */
  readonly exited?: () => void;
}

/**
 * The capture `frames` runs inside the desktop, started once per capture as `sh -c <this> omega-frames-ID ID EXT QSCALE FPS`
 * (so the tag is the shell's own $0 and sits in its command line, as it does in ffmpeg's and the splitter's): ffmpeg grabs the X display at the target rate with the
 * pointer drawn, as a stream of JPEG or PNG images, and a small perl splitter writes `OMEGA-FRAME <bytes>` and each image.
 * A JPEG is cut at its end marker, which entropy data cannot hold. A PNG is cut by its chunk lengths (the signature, then
 * chunks up to IEND), not by searching for the IEND bytes, which a stored row can hold. Everything sits on one stdout,
 * so a closed pipe ends it; the id in each process's arguments lets the host end it when the pipe stays open.
 *
 * ffmpeg runs with `-threads 1`: a 1280x800 frame at 30 fps needs no frame threads, and each thread would count against
 * the container's process limit that input and apps share. Nothing is written to /tmp.
 */
export const FRAME_CAPTURE_SCRIPT = String.raw`id=$1; ext=$2; qv=$3; fps=$4
trap 'exit 0' TERM INT HUP
if [ "$ext" = png ]; then codec=png; else codec=mjpeg; fi
qa=; [ -n "$qv" ] && qa="-q:v $qv"
ffmpeg -nostdin -threads 1 -loglevel error -fflags nobuffer -flags low_delay -f x11grab -draw_mouse 1 -framerate "$fps" -i "§{DISPLAY:-:99}" -an -threads 1 $qa -metadata "comment=omega-frames-$id" -f image2pipe -c:v "$codec" - |
  perl -e '$|=1; binmode STDIN; binmode STDOUT; my $png = $ARGV[0] eq "png"; my $b = "";
while (sysread(STDIN, my $c, 65536)) {
  $b .= $c;
  for (;;) {
    my $n;
    if ($png) {
      last if length($b) < 8;
      die "the stream is not a PNG\n" unless substr($b, 0, 8) eq "\x89PNG\r\n\x1a\n";
      my ($p, $end) = (8, 0);
      while (length($b) >= $p + 12) {
        my $len = unpack("N", substr($b, $p + 0, 4));
        die "a PNG chunk is too long\n" if $len > 16777216;
        last if length($b) < $p + 12 + $len;
        my $type = substr($b, $p + 4, 4);
        $p += 12 + $len;
        if ($type eq "IEND") { $end = $p; last; }
      }
      last unless $end;
      $n = $end;
    } else {
      my $i = index($b, "\xff\xd9");
      last if $i < 0;
      $n = $i + 2;
    }
    my $f = substr($b, 0, $n, "");
    print "OMEGA-FRAME " . length($f) . "\n" . $f;
  }
}' "$ext" "omega-frames-$id"`.replaceAll("§{", "${"); // § stands for the $ of a shell parameter expansion, which a template literal would read as its own

/**
 * Ends captures inside the desktop, as `sh -c <this> sh END KEEP`. A capture's shell, ffmpeg and splitter each carry
 * `omega-frames-<8 hex digits>` in their command line. With END set (ids separated by spaces), only processes carrying
 * one of those ids are ended.
 * With END empty, every capture whose id is not KEEP is ended (a KEEP of nothing ends them all). Nothing is read from a
 * file: the only thing it trusts is a process's own command line. Three rounds, so a capture that starts late is caught.
 */
export const FRAME_CLEANUP_SCRIPT = String.raw`end=$1; keep=$2
pass() {
  for d in /proc/[0-9]*; do
    pid=§{d#/proc/}
    [ "$pid" = "$$" ] && continue
    cmd=$(tr "\0" " " < "$d/cmdline" 2>/dev/null) || continue
    tag=$(printf "%s" "$cmd" | grep -o "omega-frames-[0-9a-f]\{8\}" | head -n 1)
    [ -n "$tag" ] || continue
    id=§{tag#omega-frames-}
    if [ -n "$end" ]; then case " $end " in *" $id "*) ;; *) continue ;; esac; else [ "$id" = "$keep" ] && continue; fi
    kill "-$1" "$pid" 2>/dev/null
  done
}
pass TERM
sleep 0.3
pass TERM
sleep 0.3
pass KILL`.replaceAll("§{", "${");

/** An iteration that ends at once: the signal was aborted before the capture could start. */
export function emptyFrames(): AsyncIterable<ComputerFrame> {
  return { [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ value: undefined, done: true }) }) };
}

function isNoSuchContainer(result: CommandResult): boolean {
  return /no such container/i.test(result.stderr);
}

function checkScreen(screen: ComputerScreen): void {
  const ok = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;
  if (!ok(screen.width, 320, 3840)) throw new Error(`screen width must be from 320 to 3840 pixels; got ${screen.width}`);
  if (!ok(screen.height, 240, 2160)) throw new Error(`screen height must be from 240 to 2160 pixels; got ${screen.height}`);
}

// PPOLL-DOCKER-DEFAULTS (lead rulings 381 and 434): the desktop's options and the run arguments are read as the caller
// set them. `options.memory ?? "768m"` asks Object.prototype when the options hold no `memory`, so a prototype-pollution
// bug elsewhere in the process (a JSON merge that wrote `__proto__.memory`) would size every desktop container, and an
// inherited `image`, `dockerPath` or `runner` would choose what runs. Each field counts when the options hold it
// themselves, or through their own class or base object (`ownOptions`, own-options.ts: core's `ownField` rule,
// packages/core/src/own-fields.ts, P-POLL B2 H4); one only Object.prototype holds is absent, so its documented default
// applies (memory 768m, 1 CPU, 256 processes, the omega-computer-use:local image, docker). A Proxy is read through its
// property descriptors, so a field it answers only through its get trap is absent too.

// Declared here, merged into the interface above, so the cited lines of that interface stay where they are.
export interface DockerDesktopOptions {
  /** The folder `uploadFile` and `downloadFile` work in, paths are relative to it; only /home/omega and /tmp are writable in the container. A folder that is a symbolic link, or sits under one, is refused. @default "/home/omega/Downloads" */
  readonly fileRoot?: string;
}

/** Every field of {@link DockerDesktopOptions}. */
const DOCKER_DESKTOP_OPTION_FIELDS = [
  "image", "name", "screen", "network", "memory", "cpus", "pidsLimit", "apps", "dockerPath", "runner", "startTimeoutMs",
  "commandTimeoutMs", "readyPollMs", "fileRoot", "inputSession", "streamRunner", "onFrameCleanupError"
] as const satisfies readonly (keyof DockerDesktopOptions)[];
const dockerDesktopOptionFieldsComplete: [Exclude<keyof DockerDesktopOptions, (typeof DOCKER_DESKTOP_OPTION_FIELDS)[number]>] extends [never] ? true : never = true;
void dockerDesktopOptionFieldsComplete;

/** Every field {@link dockerRunArguments} takes. */
const DOCKER_RUN_ARGUMENT_FIELDS = ["name", "image", "screen", "network", "memory", "cpus", "pidsLimit"] as const satisfies readonly (keyof DockerRunArgumentOptions)[];
type DockerRunArgumentOptions = Parameters<typeof dockerRunArguments>[0];
const dockerRunArgumentFieldsComplete: [Exclude<keyof DockerRunArgumentOptions, (typeof DOCKER_RUN_ARGUMENT_FIELDS)[number]>] extends [never] ? true : never = true;
void dockerRunArgumentFieldsComplete;

// Imports are hoisted; this one sits here so the change leaves every cited line above where it was.
import { waitForStillScreen, waitForWindowTitle, type WaitForStillOptions, type WaitForStillResult, type WaitForWindowOptions, type WaitForWindowResult } from "./desktop-wait.js";
import { ComputerFileTransferError, attachFaultStderr, faultStderr, checkFileRoot, checkTransferPath, checkDownloadIntegrity, checkUploadSize, checkWritten, COMPUTER_FILE_TRANSFER_SCRIPT, COMPUTER_WRITE_FILE_SCRIPT, DEFAULT_COMPUTER_FILE_ROOT, failTransfer, failUnconfirmed, failUpload, failWrite, transferArguments, WRITE_FAILED, writeFileArguments } from "./file-transfer.js";
import { ownOptions } from "./own-options.js";
import { checkZoomPng, scrotRegion } from "./zoom-capture.js";
import { activeWindow, focusArguments, FocusGuards, pointerAfter, startKeepingFocus, VISIBLE_WINDOWS_ARGUMENTS, visibleWindows, windowPid } from "./desktop-state.js";
import { DesktopBootOvertakenError, OVERTAKEN_BOOT_WAIT_MS, waitAtMost } from "./boot-overtaken.js";
import { APP_START_EXTRA_MS, openableApps, openDesktopApp, windowWaitMs, withExtraTime } from "./app-start.js";
