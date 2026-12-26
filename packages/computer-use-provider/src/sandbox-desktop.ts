/** A desktop in a caller-owned sandbox, driven through an injected command executor. */
import { parseComputerAction, type ComputerAction, type ComputerPoint, type ComputerScreen, type ComputerZoomRegion } from "./actions.js";
import { ComputerDesktopError } from "./desktop-error.js";
import { checkDesktopPath, DEFAULT_COMPUTER_USE_APPS, isPng, type ComputerDesktop, type ComputerFrame, type ComputerFramesOptions, type ComputerPerformOptions, type ComputerViewerEndpoint } from "./desktop.js";
import { DEFAULT_COMPUTER_USE_SCREEN } from "./docker-desktop.js";
import { checkAppCommands, checkBrowserApp } from "./app-commands.js";
import { ownOption } from "./own-options.js";
import { providerErrorCode } from "./sandbox-provider-exec.js";
import { SandboxFrameCapture, type SandboxStream } from "./sandbox-frames.js";
import { waitForStillScreen, waitForWindowTitle, type WaitForStillOptions, type WaitForStillResult, type WaitForWindowOptions, type WaitForWindowResult } from "./desktop-wait.js";
import { ComputerFileTransferError, attachFaultStderr, checkFileRoot, checkWritten, faultStderr, checkTransferPath, checkDownloadIntegrity, checkUploadSize, COMPUTER_FILE_TRANSFER_SCRIPT, COMPUTER_WRITE_FILE_SCRIPT, failTransfer, failUnconfirmed, failUpload, failWrite, transferArguments, WRITE_FAILED, writeFileArguments } from "./file-transfer.js";
import { checkZoomPng, scrotRegion } from "./zoom-capture.js";
import { exitLeavesInputKnown, InputGate, oneInputCommand, parseCursorPosition, performXdotoolInput, rejectionLeavesInputKnown, typesInPieces, waitForInput, type InputReleases, type PersonControl } from "./xdotool-input.js";

/**
 * Runs one program and argument vector inside the sandbox, without a shell; stdin closes after these bytes.
 * Resolving means the command has terminated. A rejection leaves termination unconfirmed: unless it was a
 * pure pointer move or a key or button release, the desktop refuses further input, since the command
 * (a key, a click, a scroll, typed text, a press) may have pressed something no release is known to follow.
 * A nonzero exit of a key, a click, a scroll or typed text blocks input the same way: it may have pressed
 * something before failing, and no release follows it.
 */
export type SandboxExec = (
  command: string,
  args: readonly string[],
  options?: { stdin?: Uint8Array; timeoutMs?: number; env?: Record<string, string> }
) => Promise<{ exitCode: number; stdout: Uint8Array; stderr: string }>;

export type { SandboxStream } from "./sandbox-frames.js";

/** Options for {@link SandboxComputerDesktop}; the caller creates and owns the sandbox and its display. */
export interface SandboxComputerDesktopOptions {
  /**
   * Runs commands inside the existing sandbox; must honor timeoutMs, and return stdout byte for byte and stderr as the command wrote it
   * (`downloadFile` reads a tagged byte count and digest from stderr, so an exec that merges stderr into stdout fails every download with `failed`; `writeFile` and `uploadFile` read a tagged `#omega-written` line there, so such an exec reports a failure for every write and upload even though each one has already renamed its file over the target; read the file back instead of retrying blind).
   */
  readonly exec: SandboxExec;
  /** The X display supplied through the command environment. @default ":99" */
  readonly display?: string;
  /** Absolute screenshot file path inside the sandbox. @default "/tmp/omega-screen.png" */
  readonly screenshotPath?: string;
  /** Explicit deadline for every command, never increased for typing; an app start gets up to 3 s more, for the look for its window, so leave room for it when your executor refuses a longer limit. Default: 20000 ms, or typing duration plus 5000 ms. */
  readonly timeoutMs?: number;
  /**
   * The apps `open_app` can start, by id, each as a fixed program and argument vector (run without a shell).
   * Replaces the defaults. An id is a short lowercase name and a command a non-empty list of non-empty strings.
   *
   * @default DEFAULT_COMPUTER_USE_APPS (terminal, editor, calculator, clock)
   */
  readonly apps?: Readonly<Record<string, readonly string[]>>;
  /**
   * The id, among `apps`, of the browser app `open_url` starts with the URL as its last argument.
   *
   * @default "browser"
   */
  readonly browserApp?: string;
  /**
   * The folder `uploadFile` and `downloadFile` work in, absolute inside the sandbox; paths are relative to it. A folder that is a symbolic link,
   * or sits under one, is refused. Set it when you use `sandboxExecFromProvider`: the exec environment holds only `DISPLAY`, so the sandbox's
   * `HOME` is not seen.
   *
   * @default "$HOME/Downloads" in the sandbox
   */
  readonly fileRoot?: string;
  /**
   * Starts one long-running command in the same sandbox and gives its stdout as it arrives (see {@link SandboxStream}). Set it and the desktop
   * has `frames`, pushed from one capture inside the sandbox; leave it out and the desktop has no `frames`, since a request and response
   * executor cannot stream. The sandbox must hold `ffmpeg` and `perl`, as the desktop image does.
   */
  readonly stream?: SandboxStream;
  /**
   * Opens the take-over viewer: a loopback VNC endpoint onto the screen. With it the desktop has `openViewer`; leave it out and the desktop has none, since a
   * request and response executor cannot open a port. The desktop closes every endpoint it opened when it stops.
   */
  readonly viewer?: () => Promise<ComputerViewerEndpoint>;
  /** Told when ending a frame capture inside the sandbox failed; the capture may keep running until the next cleanup or the desktop's stop. @default a console warning */
  readonly onFrameCleanupError?: (message: string) => void;
}


/** Runs the xdotool command in `$@`, then writes the screen to `$1` and prints it; the exit status says which half failed. */
const CAPTURE_FAILED_EXIT = 125;
export const INPUT_AND_CAPTURE = `p=$1; shift; xdotool "$@" >/dev/null || exit $?; scrot --overwrite --pointer "$p" || exit ${CAPTURE_FAILED_EXIT}; cat -- "$p" || exit ${CAPTURE_FAILED_EXIT}`;

function stderrNote(stderr: string): string {
  const text = stderr.trim().replace(/\s+/g, " ").slice(0, 240);
  return text.length > 0 ? `: ${text}` : "";
}

/** The releases `desktop`'s input gate holds, for the {@link PersonControl} that guards it (the machine desktop's); not one of the package's exports. */
export function inputReleasesOf(desktop: SandboxComputerDesktop): InputReleases {
  return desktop["gate"].releases;
}

/** Whether `desktop`'s input is blocked by an input command whose termination is unconfirmed, for the {@link PersonControl} that guards it; not one of the package's exports. */
export function inputUnknownOf(desktop: SandboxComputerDesktop): () => boolean {
  return () => desktop["unconfirmedInput"];
}

// Only the machine desktop's viewer reports transitions through PersonControl.
const machineControls = new WeakMap<SandboxComputerDesktop, PersonControl>();
export function attachPersonControl(desktop: SandboxComputerDesktop, control: PersonControl): void {
  machineControls.set(desktop, control);
  Object.defineProperty(desktop, "waitForControl", { value: control.waitForControl.bind(control) });
}

/** A Linux desktop in an existing sandbox; stopping detaches without destroying it. It has a viewer only when the options hold a `viewer`. */
export class SandboxComputerDesktop implements ComputerDesktop {
  private readonly gate = new InputGate();
  /** An input command whose termination is unconfirmed blocks input for this instance's lifetime. */
  private unconfirmedInput = false;
  readonly apps!: readonly string[];
  /** Whether the apps hold the browser app, so `perform` can carry out `open_url` and the generic `computer_open_url` tool is offered. */
  readonly supportsOpenUrl!: boolean;
  /** The id of the app `open_url` starts. */
  readonly browserApp!: string;
  private readonly appCommands: ReadonlyMap<string, readonly string[]>;
  private currentScreen: ComputerScreen = DEFAULT_COMPUTER_USE_SCREEN;
  private readonly executor: SandboxExec;
  private readonly display: string;
  private readonly screenshotPath: string;
  private readonly timeoutMs: number | undefined;
  /** The file root, or empty for `$HOME/Downloads` resolved in the sandbox. */
  private readonly fileRoot: string;
  private running = false;
  /** The apps whose program the desktop has, as far as it said; see {@link openableApps}. */
  private installedApps: readonly string[] | undefined;
  private captures: Promise<void> = Promise.resolve();
  private starting: Promise<void> | undefined;
  /** The shared frame capture; absent when the sandbox cannot stream a command. */
  private readonly frameCapture: SandboxFrameCapture | undefined;
  /** Pushed frames of the whole screen from one capture inside the sandbox, as {@link ComputerDesktop.frames}. Present only when the options hold a `stream`. */
  declare readonly frames?: (options: ComputerFramesOptions) => AsyncIterable<ComputerFrame>;
  /** A loopback VNC endpoint onto the screen, as {@link ComputerDesktop.openViewer}. Present only when the options hold a `viewer`. */
  declare readonly openViewer?: () => Promise<ComputerViewerEndpoint>;
  /** Present when the desktop's viewer reports Take over and Hand back. */
  declare readonly waitForControl?: NonNullable<ComputerDesktop["waitForControl"]>;
  /** The endpoints this desktop opened and has not closed. */
  private readonly viewers = new Set<ComputerViewerEndpoint>();
  /** True from the moment an open begins until its endpoint closes or the open fails: one viewer at a time, since x11vnc listens on one fixed port. */
  private viewerSlotTaken = false;
  /** The opens that have not settled; stop() waits for them so an endpoint that arrives late is still closed. */
  private readonly pendingViewerOpens = new Set<Promise<unknown>>();
  /** False from the start of stop() until the desktop is started again: no viewer opens while the desktop is going away. */
  private viewerAdmission = true;
  /**
   * Where the pointer is, as far as the desktop knows: unknown at start (the display may hold it anywhere), then the point it read or the
   * last point of the last confirmed pointer command. Unknown again after a failed pointer command and at a viewer's open and close, and read
   * on every pointer action while a viewer is open, since the person may move it there.
   */
  private pointerAt: ComputerPoint | undefined;
  /** Bumped each time the point is forgotten (start, a viewer's open and close): a command or read that began before it does not set the point. */
  private pointerEpoch = 0;
  /** The focus guards app starts left after Take over; a stop ends them once it commits, and waits for them. A stop that fails leaves them running. */
  private readonly focusGuards = new FocusGuards();

  constructor(options: SandboxComputerDesktopOptions) {
    this.executor = options.exec;
    this.display = options.display ?? ":99";
    this.screenshotPath = checkDesktopPath(options.screenshotPath ?? "/tmp/omega-screen.png");
    this.timeoutMs = options.timeoutMs;
    const fileRoot = ownOption(options, "fileRoot");
    this.fileRoot = fileRoot === undefined ? "" : checkFileRoot(fileRoot);
    const apps = ownOption(options, "apps");
    this.appCommands = checkAppCommands(apps === undefined ? DEFAULT_COMPUTER_USE_APPS : apps);
    const browserOption = ownOption(options, "browserApp");
    const browserApp = checkBrowserApp(browserOption);
    // An explicit browser app must be one of the apps; the default id may be absent, which leaves `open_url` unoffered.
    if (browserOption !== undefined && !this.appCommands.has(browserApp)) throw new Error("browserApp must be one of the ids in apps");
    // Fixed after construction: host code cannot repoint `open_url` at another app.
    const fixed = (value: unknown) => ({ value, writable: false, enumerable: true, configurable: false });
    Object.defineProperties(this, {
      apps: fixed(Object.freeze([...this.appCommands.keys()])),
      browserApp: fixed(browserApp),
      supportsOpenUrl: fixed(this.appCommands.has(browserApp))
    });
    const viewer = ownOption(options, "viewer");
    if (viewer !== undefined) {
      if (typeof viewer !== "function") throw new Error("viewer must be a function");
      Object.defineProperty(this, "openViewer", fixed(async (): Promise<ComputerViewerEndpoint> => {
        this.requireRunning();
        if (!this.viewerAdmission) throw new Error("the desktop is stopping; open the viewer after start()");
        if (this.viewerSlotTaken) throw new ComputerDesktopError("viewer_already_open", "a viewer is already open on this desktop; close it before opening another");
        this.viewerSlotTaken = true;
        // The person may move the pointer in the viewer: from its open on, the pointer is read, not assumed.
        this.forgetPointer();
        const opening = (async (): Promise<ComputerViewerEndpoint> => {
          let endpoint: ComputerViewerEndpoint;
          try {
            endpoint = await viewer();
          } catch (error) {
            this.viewerSlotTaken = false;
            throw error;
          }
          const tracked: ComputerViewerEndpoint = {
            ...endpoint,
            close: async () => {
              try {
                await endpoint.close();
              } finally {
                this.viewers.delete(tracked);
                this.viewerSlotTaken = false;
                this.forgetPointer();
              }
            }
          };
          this.viewers.add(tracked);
          return tracked;
        })();
        const settled = opening.then(() => undefined, () => undefined);
        this.pendingViewerOpens.add(settled);
        void settled.then(() => this.pendingViewerOpens.delete(settled));
        return opening;
      }));
    }
    const stream = ownOption(options, "stream");
    if (stream !== undefined) {
      if (typeof stream !== "function") throw new Error("stream must be a function");
      const onCleanupError = ownOption(options, "onFrameCleanupError");
      this.frameCapture = new SandboxFrameCapture({
        stream,
        display: this.display,
        screen: () => this.currentScreen,
        run: (command, args, timeoutMs) => this.run(command, args, undefined, timeoutMs, { allowFailure: true }),
        ...(onCleanupError === undefined ? {} : { onCleanupError })
      });
      const capture = this.frameCapture;
      Object.defineProperty(this, "frames", fixed((frameOptions: ComputerFramesOptions) => {
        this.requireRunning();
        return capture.frames(frameOptions);
      }));
    }
  }

  /** Frames consumers hold unread, at most one each: the check that a slow consumer does not queue. */
  pendingFrames(): number {
    return this.frameCapture?.pending() ?? 0;
  }

  /** Actual display geometry after start(); the provider default until the first successful probe. */
  get screen(): ComputerScreen {
    return this.currentScreen;
  }

  /** The ids of the apps whose program the sandbox has, looked up at each start; all of `apps` before it, or when the sandbox gives no answer. */
  get openableApps(): readonly string[] {
    return this.installedApps ?? this.apps;
  }

  isRunning(): boolean {
    return this.running;
  }

  start(): Promise<void> {
    if (this.running) return Promise.resolve();
    this.starting ??= this.boot().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  async screenshot(): Promise<Uint8Array> {
    this.requireRunning();
    return this.capture(async () => {
      await this.run("scrot", ["--overwrite", "--pointer", this.screenshotPath]);
      const result = await this.run("cat", ["--", this.screenshotPath]);
      if (!isPng(result.stdout)) throw new Error("the sandbox screenshot was not a PNG");
      return result.stdout;
    });
  }

  /** Captures exactly `region` with `scrot --autoselect` into the screenshot file, at full resolution. */
  async zoom(region: ComputerZoomRegion): Promise<Uint8Array> {
    this.requireRunning();
    const checked = scrotRegion(region, this.screen);
    return this.capture(async () => {
      await this.run("scrot", ["--overwrite", "--pointer", "--autoselect", checked.geometry, this.screenshotPath]);
      const result = await this.run("cat", ["--", this.screenshotPath]);
      return checkZoomPng(result.stdout, checked.region);
    });
  }

  /**
   * Runs one write-then-read of the screenshot file at a time: screenshots and zooms share the file,
   * so a concurrent zoom's crop is never read back as the whole screen, nor the screen as a zoom.
   */
  private capture<T>(step: () => Promise<T>): Promise<T> {
    const done = this.captures.then(step);
    this.captures = done.then(() => undefined, () => undefined);
    return done;
  }

  /** `perform` carries out `hold_key` with xdotool, so the generic `computer_hold_key` tool is offered. */
  readonly supportsHoldKey = true;

  async cursorPosition(): Promise<ComputerPoint> {
    this.requireRunning();
    const result = await this.run("xdotool", ["getmouselocation", "--shell"]);
    return parseCursorPosition(result.stdout, this.screen);
  }

  async perform(
    action: Exclude<ComputerAction, { readonly type: "screenshot" | "cursor_position" | "zoom" }>,
    options?: ComputerPerformOptions
  ): Promise<void> {
    await this.performInput(action, options?.signal, undefined, options?.onNote);
  }

  /**
   * Carries out `action` and returns the screen right after it, in one command inside the desktop: the input and the capture
   * share one round trip, where `perform` then `screenshot` take two. An action with no single input command (a modified click,
   * a held key, a wait, an app start, a text typed in more than one piece) runs as `perform` and then `screenshot`. The input keeps `perform`'s guarantees; a capture
   * that fails after the input has run throws without blocking further input.
   */
  async performAndCapture(
    action: Exclude<ComputerAction, { readonly type: "screenshot" | "cursor_position" | "zoom" }>,
    options?: ComputerPerformOptions
  ): Promise<Uint8Array> {
    this.requireRunning();
    const slot: { frame?: Uint8Array } = {};
    let combined = false;
    try { combined = oneInputCommand(parseComputerAction(action, this.screen), options?.signal); } catch { /* perform reports the invalid action */ }
    if (!combined) {
      await this.performInput(action, options?.signal, undefined, options?.onNote);
      return this.screenshot();
    }
    await this.capture(() => this.performInput(action, options?.signal, slot));
    if (slot.frame === undefined) throw new Error("the sandbox capture after the input returned no frame");
    return slot.frame;
  }

  private async performInput(
    action: Exclude<ComputerAction, { readonly type: "screenshot" | "cursor_position" | "zoom" }>,
    optionsSignal: AbortSignal | undefined,
    slot?: { frame?: Uint8Array },
    onNote?: (note: string) => void
  ): Promise<void> {
    this.requireRunning();
    await this.gate.run(async signal => {
      this.requireConfirmedInput();
      if (action.type === "wait") {
        const wait = parseComputerAction(action, this.screen) as { readonly ms: number };
        await waitForInput(wait.ms, signal);
        return;
      }
      if (action.type === "open_app") {
        const command = this.appCommands.get(action.app);
        if (command === undefined) throw new Error(`'${action.app}' is not an allowed app; allowed: ${this.apps.join(", ")}`);
        await this.openApp(action.app, command, signal, onNote);
        return;
      }
      if (action.type === "open_url") {
        const { url } = parseComputerAction(action, this.screen) as { readonly url: string };
        const command = this.appCommands.get(this.browserApp);
        if (command === undefined) throw new Error("open_url needs a browser app: set the 'browserApp' option to the id of an app in 'apps'");
        // The URL is one argument after the browser's own; it starts with http: or https:, so it cannot read as an option.
        await this.openApp(this.browserApp, [...command, url], signal, onNote);
        return;
      }
      let captureNext = slot !== undefined;
      const send = (args: readonly string[], timeoutMs: number | undefined): Promise<unknown> => {
        if (captureNext && slot !== undefined) {
          captureNext = false;
          return this.runAndCapture(args, timeoutMs, slot, () => { this.unconfirmedInput = true; }, exitLeavesInputKnown(args));
        }
        // Any input command may press something before a rejection, except a pure move and the releases,
        // whose failures InputReleases already holds against further input. A nonzero exit blocks too
        // unless a tracked release follows the command (a keydown, a mousedown, a drag's guard).
        const block = () => { this.unconfirmedInput = true; };
        return this.run("xdotool", args, undefined, timeoutMs, {
          ...(rejectionLeavesInputKnown(args) ? {} : { rejected: block }),
          ...(exitLeavesInputKnown(args) ? {} : { exited: block })
        });
      };
      await performXdotoolInput(action, this.screen, async (args, timeoutMs) => {
        const epoch = this.pointerEpoch;
        try {
          const result = await send(args, timeoutMs);
          if (epoch === this.pointerEpoch && !this.viewerSlotTaken) this.pointerAt = pointerAfter(args) ?? this.pointerAt;
          return result;
        } catch (error) {
          // A failed command that moves the pointer may have left it anywhere along its way; any other leaves it where it was.
          if (args.includes("mousemove")) this.pointerAt = undefined;
          throw error;
        }
      }, this.gate.releases, signal, () => this.locatePointer());
    }, optionsSignal);
  }

  /**
   * Opens the app `app` with `argv` ({@link openDesktopApp}). While a viewer is open and the input runs under a
   * {@link PersonControl} (the machine desktop's), the person can take over, and the app's window may map after Take over and take the
   * keyboard: {@link startKeepingFocus} starts nothing once Take over has come, and hands the keyboard back when the window maps after it.
   */
  private async openApp(app: string, argv: readonly string[], signal: AbortSignal, onNote?: (note: string) => void): Promise<void> {
    const guarded = this.viewerSlotTaken && typesInPieces(signal);
    const start = async (): Promise<void> => {
      const note = await openDesktopApp(app, argv, {
        shell: (args) => this.shell(args, APP_START_EXTRA_MS),
        xdotool: "xdotool",
        waitMs: windowWaitMs(this.timeoutMs, guarded),
        listed: this.openableApps.includes(app),
        ...(guarded ? {} : { signal }), // startKeepingFocus bounds a guarded start itself
        openable: async () => {
          await this.lookUpApps();
          return this.openableApps;
        }
      });
      if (note !== undefined) onNote?.(note);
    };
    if (!guarded) return start();
    await startKeepingFocus({
      active: async () => {
        const result = await this.run("xdotool", ["getactivewindow"], undefined, undefined, { allowFailure: true });
        return activeWindow(result.exitCode, result.stdout);
      },
      start,
      // Report the xdotool exit code so the guard can clear X input focus after a failed restore.
      restore: async (window) => ({ code: (await this.run("xdotool", focusArguments(window), undefined, undefined, { allowFailure: true })).exitCode }),
      windows: async () => {
        const result = await this.run("xdotool", VISIBLE_WINDOWS_ARGUMENTS, undefined, undefined, { allowFailure: true });
        return visibleWindows(result.exitCode, result.stdout);
      },
      pid: async (window) => {
        const result = await this.run("xdotool", ["getwindowpid", window], undefined, undefined, { allowFailure: true });
        return windowPid(result.exitCode, result.stdout);
      }
    }, signal, this.focusGuards.host());
  }

  private async shell(args: readonly string[], extraMs = 0): Promise<Uint8Array> {
    return (await this.run("sh", args, undefined, undefined, { extraMs })).stdout;
  }

  private async lookUpApps(): Promise<void> {
    this.installedApps = await openableApps(this.appCommands, (args) => this.shell(args));
  }

  /**
   * Where the pointer is, for a move to skip `--sync` when the pointer is already at its point: the known point while no viewer is open,
   * otherwise `getmouselocation`, which is not an input (it takes no capture and blocks nothing). A failed read rejects, which keeps `--sync`.
   */
  private async locatePointer(): Promise<ComputerPoint> {
    if (this.pointerAt !== undefined && !this.viewerSlotTaken) return this.pointerAt;
    const epoch = this.pointerEpoch;
    const result = await this.run("xdotool", ["getmouselocation", "--shell"]);
    const at = parseCursorPosition(result.stdout, this.screen);
    if (epoch === this.pointerEpoch && !this.viewerSlotTaken) this.pointerAt = at;
    return at;
  }

  private forgetPointer(): void {
    this.pointerAt = undefined;
    this.pointerEpoch += 1;
  }

  async activeWindowTitle(): Promise<string | undefined> {
    this.requireRunning();
    const result = await this.run("xdotool", ["getactivewindow", "getwindowname"]);
    const title = new TextDecoder().decode(result.stdout).trim();
    return title.length > 0 ? title : undefined;
  }

  /** Waits for the screen to hold still; see {@link ComputerDesktop.waitForStill}. */
  async waitForStill(options?: WaitForStillOptions): Promise<WaitForStillResult> {
    this.requireRunning();
    return waitForStillScreen(() => this.screenshot(), options);
  }

  /** Waits for a visible window whose title holds `title`; see {@link ComputerDesktop.waitForWindow}. */
  async waitForWindow(title: string, options?: WaitForWindowOptions): Promise<WaitForWindowResult> {
    this.requireRunning();
    return waitForWindowTitle(() => this.windowTitles(), title, options);
  }

  async windowTitles(): Promise<string[]> {
    this.requireRunning();
    // `xdotool search` exits 1 with nothing on stderr when no visible window matches: no window yet, not a failure.
    const result = await this.run("xdotool", ["search", "--onlyvisible", "--name", "."], undefined, undefined, { allowFailure: true });
    if (result.exitCode === 1 && result.stderr.trim() === "") return [];
    if (result.exitCode !== 0) {
      const stderr = result.stderr.trim().replace(/\s+/g, " ").slice(0, 240);
      throw new Error(`'xdotool' in the sandbox desktop failed (exit ${result.exitCode})${stderr.length > 0 ? `: ${stderr}` : ""}`);
    }
    const ids = new TextDecoder().decode(result.stdout).split(/\s+/).filter((id) => id.length > 0);
    const titles: string[] = [];
    for (const id of ids) {
      // A window can close between the search and reading its name: it is skipped.
      const window = await this.run("xdotool", ["getwindowname", id], undefined, undefined, { allowFailure: true });
      if (window.exitCode !== 0) continue;
      titles.push(...new TextDecoder().decode(window.stdout).split("\n").map((line) => line.trim()).filter((line) => line.length > 0));
    }
    return titles;
  }

  async readFile(path: string): Promise<string> {
    this.requireRunning();
    const result = await this.run("cat", ["--", checkDesktopPath(path)]);
    return new TextDecoder().decode(result.stdout);
  }

  async writeFile(path: string, content: string): Promise<void> {
    this.requireRunning();
    const bytes = new TextEncoder().encode(content);
    // The script writes a temp file next to the target and renames it over the target only when its byte count and digest match,
    // so a dropped, cut or altered stdin fails with the fixed error and leaves the target as it was; nothing is echoed back.
    const result = await this.transfer(COMPUTER_WRITE_FILE_SCRIPT, writeFileArguments(checkDesktopPath(path), bytes), bytes, { failure: WRITE_FAILED });
    if (!checkWritten(result.stderr, bytes)) failWrite();
  }

  async uploadFile(path: string, data: Uint8Array): Promise<{ readonly path: string; readonly size: number }> {
    this.requireRunning();
    checkTransferPath(path); checkUploadSize(data);
    const result = await this.transfer(COMPUTER_FILE_TRANSFER_SCRIPT, transferArguments("up", this.fileRoot, path, data), data, { rejection: "unconfirmed" });
    if (!checkWritten(result.stderr, data)) failUpload(result.stderr, result.exitCode);
    return { path, size: data.length };
  }

  async downloadFile(path: string): Promise<{ readonly path: string; readonly size: number; readonly data: Uint8Array }> {
    this.requireRunning();
    checkTransferPath(path);
    const result = await this.transfer(COMPUTER_FILE_TRANSFER_SCRIPT, transferArguments("down", this.fileRoot, path));
    if (result.exitCode !== 0) failTransfer(result.exitCode, path);
    checkUploadSize(result.stdout);
    checkDownloadIntegrity(result.stdout, result.stderr);
    return { path, size: result.stdout.length, data: result.stdout };
  }

  /** Runs a transfer or write script. A fault that carries the command's stderr returns it, so a write can check its tag; any other rejection becomes `failed` with none of its text, or `unconfirmed` for an upload, whose rename may have happened before the executor rejected. */
  private async transfer(script: string, args: readonly string[], stdin?: Uint8Array, outcome: { readonly failure?: string; readonly rejection?: "unconfirmed" } = {}): Promise<Awaited<ReturnType<SandboxExec>>> {
    try {
      return await this.run("sh", ["-c", script, "sh", ...args], stdin, undefined, { allowFailure: true });
    } catch (error) {
      // An executor fault after the command ran (a cut or timed-out result) still carries the command's stderr, which may hold the write's tag.
      const stderr = faultStderr(error);
      if (stderr !== undefined) return { exitCode: -1, stdout: new Uint8Array(), stderr };
      if (outcome.rejection === "unconfirmed") failUnconfirmed();
      throw new ComputerFileTransferError("failed", outcome.failure);
    }
  }

  /** Calls to stop() that share one stop: a second call waits for the first, and cannot end a desktop that started again after it. */
  private stopping: Promise<void> | undefined;

  stop(): Promise<void> {
    this.stopping ??= this.stopNow().finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  private async stopNow(): Promise<void> {
    this.viewerAdmission = false;
    // The focus guards keep running while the stop is attempted (an app's window can take the keyboard meanwhile); they end once it
    // commits, below, and a stop that fails leaves them running.
    if (this.starting !== undefined) await this.starting.catch(() => undefined);
    // An open that is still running delivers its endpoint before the viewers are listed, so nothing opens after the close below.
    await Promise.all([...this.pendingViewerOpens]);
    // Close admission and let active input release before detaching.
    await this.gate.close();
    try {
      await this.gate.releases.flush();
    } catch (error) {
      this.gate.open();
      this.viewerAdmission = true;
      throw error;
    }
    // Only here is stop committed: a failed release leaves the same viewer, its owner and the focus guards in place. A focus guard runs
    // xdotool in the sandbox, which stopping detaches from: the guards end before the detach, and a command one still runs is waited for.
    await this.focusGuards.end();
    machineControls.get(this)?.close();
    // The capture ends inside the sandbox too, since stopping detaches without destroying it.
    await this.frameCapture?.close();
    // A viewer stays open past the desktop only if its close fails; the failure reaches the caller of stop().
    const open = [...this.viewers];
    this.viewers.clear();
    const failures: unknown[] = [];
    for (const endpoint of open) await endpoint.close().catch((error: unknown) => { failures.push(error); });
    this.running = false;
    if (failures.length > 0) throw new Error("a viewer of the desktop could not be closed");
  }

  private async boot(): Promise<void> {
    const result = await this.run("xdotool", ["getdisplaygeometry"]);
    const geometry = new TextDecoder().decode(result.stdout).trim().match(/^(\d+)\s+(\d+)$/);
    const width = Number(geometry?.[1]);
    const height = Number(geometry?.[2]);
    if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
      throw new Error("xdotool returned invalid display geometry for the sandbox desktop");
    }
    this.currentScreen = Object.freeze({ width, height });
    await this.lookUpApps();
    // The desktop attaches to a display it did not start, and stopping detaches: the pointer may be anywhere (another program, an earlier
    // run, a person moved it). Assumed at the centre, a click where it is would keep `--sync` and wait out xdotool's sync timeout (about
    // 15 s), so it is unknown at each start and the first pointer action reads it once.
    this.forgetPointer();
    this.frameCapture?.open();
    this.gate.open();
    this.focusGuards.open();
    // A stop that overlaps this start closes the control once it commits, so a stop that fails leaves this session live.
    machineControls.get(this)?.open();
    this.viewerAdmission = true;
    this.running = true;
  }

  /** One exec that runs the xdotool command `args` and then captures the screen: exit 1 is the input failing, 125 the capture failing. */
  private async runAndCapture(args: readonly string[], timeoutMs: number | undefined, slot: { frame?: Uint8Array }, block: () => void, exitKnown: boolean): Promise<unknown> {
    let result: Awaited<ReturnType<SandboxExec>>;
    try {
      result = await this.executor("sh", ["-c", INPUT_AND_CAPTURE, "omega-desktop-input", this.screenshotPath, ...args], {
        env: { DISPLAY: this.display },
        timeoutMs: this.timeoutMs ?? timeoutMs ?? 20_000
      });
    } catch (error) {
      if (!rejectionLeavesInputKnown(args)) block();
      const code = providerErrorCode(error);
      throw code === undefined ? new Error("'xdotool' in the sandbox desktop exec failed") : Object.assign(new Error(`'xdotool' in the sandbox desktop exec failed (${code})`), { code });
    }
    if (result.exitCode === CAPTURE_FAILED_EXIT) throw new Error(`the sandbox capture after the input failed${stderrNote(result.stderr)}`);
    if (result.exitCode !== 0) {
      if (!exitKnown) block();
      throw new Error(`'xdotool' in the sandbox desktop failed (exit ${result.exitCode})${stderrNote(result.stderr)}`);
    }
    if (!isPng(result.stdout)) throw new Error("the sandbox screenshot was not a PNG");
    slot.frame = result.stdout;
    return result;
  }

  private async run(
    command: string, args: readonly string[], stdin?: Uint8Array, timeoutMs = 20_000,
    /** Called when the executor rejects (termination unconfirmed), or when the command exits nonzero. */
    blocks: { readonly rejected?: () => void; readonly exited?: () => void; readonly allowFailure?: boolean; /** Added to the deadline, also to the caller's own. */ readonly extraMs?: number } = {}
  ): Promise<Awaited<ReturnType<SandboxExec>>> {
    let result: Awaited<ReturnType<SandboxExec>>;
    try {
      result = await this.executor(command, args, {
        env: { DISPLAY: this.display },
        timeoutMs: withExtraTime(this.timeoutMs ?? timeoutMs, blocks.extraMs),
        ...(stdin !== undefined ? { stdin } : {})
      });
    } catch (error) {
      blocks.rejected?.();
      // Executor errors may expose arguments or file bytes; discard their details and cause. Only the command's stderr, which a write checks for its tag, travels on.
      // The executor's own `code`, when it is a short identifier, is the one thing carried over; it tells a missing image from a broken daemon.
      const code = providerErrorCode(error);
      const fault = code === undefined ? new Error(`'${command}' in the sandbox desktop exec failed`) : Object.assign(new Error(`'${command}' in the sandbox desktop exec failed (${code})`), { code });
      const stderr = faultStderr(error);
      throw stderr === undefined ? fault : attachFaultStderr(fault, stderr);
    }
    if (result.exitCode !== 0 && blocks.allowFailure !== true) {
      blocks.exited?.();
      // stdout may contain file bytes (cat/tee); never include it, stdin or the argument vector.
      const stderr = result.stderr.trim().replace(/\s+/g, " ").slice(0, 240);
      throw new Error(`'${command}' in the sandbox desktop failed (exit ${result.exitCode})${stderr.length > 0 ? `: ${stderr}` : ""}`);
    }
    return result;
  }

  private requireConfirmedInput(): void {
    if (this.unconfirmedInput) {
      throw new Error("a sandbox input command failed or ended without confirmed termination; input stays blocked. Confirm the sandbox's input state and attach a new SandboxComputerDesktop");
    }
  }

  private requireRunning(): void {
    if (!this.running) throw new Error("the desktop is not running; call start() first");
  }
}

// Imports are hoisted; this one sits here so the change leaves every cited line above where it was.
import { activeWindow, focusArguments, FocusGuards, pointerAfter, startKeepingFocus, VISIBLE_WINDOWS_ARGUMENTS, visibleWindows, windowPid } from "./desktop-state.js";
import { APP_START_EXTRA_MS, openableApps, openDesktopApp, windowWaitMs, withExtraTime } from "./app-start.js";
