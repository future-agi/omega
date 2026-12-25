/**
 * The desktop contract the controller drives, the default app allow-list, and the PNG helpers the
 * record and the vendor adapters share. {@link DockerDesktop} is the implementation that ships; a
 * test or another sandbox backend implements {@link ComputerDesktop} directly.
 */
import type { ComputerAction, ComputerPoint, ComputerScreen, ComputerZoomRegion } from "./actions.js";
import type { ViewerControl } from "./viewer-bridge.js";
import type { WaitForStillOptions, WaitForStillResult, WaitForWindowOptions, WaitForWindowResult } from "./desktop-wait.js";

/** A loopback VNC endpoint a person connects to during a take-over. */
export interface ComputerViewerEndpoint {
  readonly protocol: "vnc";
  /** Always a loopback address. */
  readonly host: string;
  readonly port: number;
  /** The VNC password for this endpoint; a new one each time it opens. */
  readonly password: string;
  /** Closes the endpoint and stops the VNC server in the desktop. Idempotent. */
  close(): Promise<void>;
}

/** One pushed picture of the whole screen. */
export interface ComputerFrame {
  readonly format: "png" | "jpeg";
  /** The encoded image. */
  readonly bytes: Uint8Array;
  /** The pixel size, read from the image itself. */
  readonly width: number;
  readonly height: number;
  /** When the host finished receiving the frame, in milliseconds since the epoch. */
  readonly capturedAt: number;
}

/** Options for {@link ComputerDesktop.frames}. */
export interface ComputerFramesOptions {
  /** Ends the stream. */
  readonly signal: AbortSignal;
  /** The target frames per second, clamped to 1-30. @default 25 */
  readonly fps?: number;
  /** @default "jpeg" */
  readonly format?: "jpeg" | "png";
  /** Encoder quality, 1-100. @default 70 for jpeg; png uses the encoder default */
  readonly quality?: number;
  /**
   * The most bytes one frame may hold for this consumer, up to 8 MiB; a larger frame ends this consumer's stream with an
   * error. The first caller's value is the capture's cap: a later consumer can ask for a lower one, not a higher one.
   * @default 1048576
   */
  readonly maxBytes?: number;
}

/** A desktop the controller can drive. */
export interface ComputerDesktop {
  /** The screen size every coordinate is checked against. */
  readonly screen: ComputerScreen;
  /** Ids of the apps `open_app` can start. */
  readonly apps: readonly string[];
  /** Whether `perform` carries out `open_url`. Optional: the generic `computer_open_url` tool is offered only when this is `true`. */
  readonly supportsOpenUrl?: boolean;
  /** The id, among {@link apps}, of the app `open_url` starts. Optional. */
  readonly browserApp?: string;
  /** Starts the desktop. Calling it on a running desktop does nothing. */
  start(): Promise<void>;
  /** Whether {@link start} has completed and {@link stop} has not been called since. */
  isRunning(): boolean;
  /** A PNG of the whole screen, with the mouse pointer drawn on it, as {@link frames} shows it. */
  screenshot(): Promise<Uint8Array>;
  /**
   * A PNG of exactly one region of the screen, at full resolution: `x1 - x0` by `y1 - y0` pixels,
   * captured or cropped, never scaled. Optional: a desktop without it cannot zoom, and the controller
   * refuses a `zoom` there rather than return a full screenshot.
   */
  zoom?(region: ComputerZoomRegion): Promise<Uint8Array>;
  /** The current pointer position, as reported by the display. Optional. */
  cursorPosition?(): Promise<ComputerPoint>;
  /** Carries out one input action, `wait`, `open_app` or `open_url`. Releases scoped input before settling, even on abort. */
  perform(
    action: Exclude<ComputerAction, { readonly type: "screenshot" | "cursor_position" | "zoom" }>,
    options?: ComputerPerformOptions
  ): Promise<void>;
  /** The title of the window that has the keyboard focus, when there is one. */
  activeWindowTitle(): Promise<string | undefined>;
  /** The titles of the visible windows. */
  windowTitles(): Promise<string[]>;
  /**
   * Resolves when consecutive screenshots stop changing for `stableMs`, instead of a fixed wait after an action. Rejects with a
   * `ComputerDesktopError` whose reason is `wait_timeout` at `timeoutMs`. Optional.
   */
  waitForStill?(options?: WaitForStillOptions): Promise<WaitForStillResult>;
  /** Resolves with the first visible window title that holds `title`, or rejects with a `ComputerDesktopError` whose reason is `wait_timeout`. Optional. */
  waitForWindow?(title: string, options?: WaitForWindowOptions): Promise<WaitForWindowResult>;
  /** Reads a text file inside the desktop, by absolute path. For checks and tests; never a model tool. */
  readFile(path: string): Promise<string>;
  /**
   * Writes a text file inside the desktop, by absolute path. For setting up a task, not a model tool.
   *
   * Three outcomes. A failure before the script's rename leaves the file as it was. After the rename, the script's tag
   * (`#omega-written <bytes> <sha-256>`, the last line of stderr) proves the write when its count and digest equal those of
   * the bytes sent, and a later fault (a lost or cut result, a timeout, a wrong exit status) does not fail it. With no tag, or a
   * wrong or repeated one, the call throws `ComputerFileTransferError` with reason `failed` and the file may have been replaced.
   * A path ending in `/`, `/.`, `/..` or a newline, and an existing target that is not a regular file, are refused.
   */
  writeFile(path: string, content: string): Promise<void>;
  /**
   * Puts one binary file of up to 10 MiB inside the desktop's file root. `path` is relative to it. For host code, not a model tool. Optional.
   *
   * The outcomes are those of {@link ComputerDesktop.writeFile}: a failure before the rename leaves the file as it was, the script's
   * `#omega-written` tag proves a write whatever fault follows, and with no valid tag the call throws `failed` and the file may have been replaced.
   */
  uploadFile?(path: string, data: Uint8Array): Promise<{ readonly path: string; readonly size: number }>;
  /** Takes one regular file of up to 10 MiB out of the desktop's file root. `path` is relative to it. For host code, not a model tool. Optional. */
  downloadFile?(path: string): Promise<{ readonly path: string; readonly size: number; readonly data: Uint8Array }>;
  /**
   * Pushed frames of the whole screen, from one persistent capture inside the desktop instead of one
   * command per screenshot. The capture starts when this is called and a later caller shares it.
   * Shared by every consumer, set by the first caller: `fps`, `quality` and `format` (a later call with
   * another `format` is refused). Each consumer's own: `maxBytes`, which a later call may lower but not
   * raise above the capture's. A consumer gets the newest frame: one that reads slowly skips the frames
   * it missed, and nothing queues behind it. Each frame is one whole image of the screen's size. The
   * iteration ends when `signal` aborts or the desktop stops, and throws when the capture fails, a frame
   * is not a whole image of the asked-for format and the screen's size, or is over that consumer's byte
   * cap (which ends that consumer alone). Optional: a desktop whose commands are request and response
   * cannot stream, and leaves it out; callers fall back to `screenshot`.
   */
  frames?(options: ComputerFramesOptions): AsyncIterable<ComputerFrame>;
  /** Opens a loopback VNC endpoint onto the screen, for a take-over. Optional. */
  openViewer?(): Promise<ComputerViewerEndpoint>;
  /** Waits for confirmed Take over (`you`) or Hand back (`agent`), resolving immediately if already there.
   * Aborting rejects with the signal's reason; ending the desktop session rejects with AbortError. */
  waitForControl?(control: ViewerControl, options?: { readonly signal?: AbortSignal }): Promise<void>;
  /** Stops and removes the desktop. Idempotent. */
  stop(): Promise<void>;
  /** Whether `perform` carries out `hold_key`. Optional: the generic `computer_hold_key` tool is offered only when this is `true`. */
  readonly supportsHoldKey?: boolean;
}

/** The apps the shipped image has, by id: a terminal, a text editor, a calculator and a clock. */
export const DEFAULT_COMPUTER_USE_APPS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  terminal: Object.freeze(["xterm", "-T", "Terminal", "-geometry", "100x30", "-xrm", "XTerm*allowTitleOps: false"]),
  editor: Object.freeze(["xedit"]),
  calculator: Object.freeze(["xcalc"]),
  clock: Object.freeze(["xclock"])
});

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Whether `bytes` starts with the PNG signature. */
export function isPng(bytes: Uint8Array): boolean {
  return bytes.length >= 24 && PNG_SIGNATURE.every((value, index) => bytes[index] === value);
}

/** The width and height in a PNG's header, or `undefined` when `bytes` is not a PNG. */
export function pngSize(bytes: Uint8Array): ComputerScreen | undefined {
  if (!isPng(bytes)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** An absolute path with no NUL byte and no `..` segment, or a thrown error naming the problem. */
export function checkDesktopPath(path: string): string {
  if (!path.startsWith("/") || path.includes("\0") || path.split("/").includes("..")) {
    throw new Error(`desktop paths must be absolute with no '..' segment; got ${JSON.stringify(path)}`);
  }
  return path;
}

/** Options for {@link ComputerDesktop.perform}. */
export interface ComputerPerformOptions {
  /** Cancels pending input or a key hold; what was pressed is released first. */
  readonly signal?: AbortSignal;
  /** Told, before the call resolves, what a person or a model should know about an action that worked: an app that started and has no window yet. */
  readonly onNote?: (note: string) => void;
}

/** What a desktop can open: added to {@link ComputerDesktop} here so the lines above stay as they are. */
export interface ComputerDesktop {
  /** The ids, among {@link ComputerDesktop.apps}, of the apps whose program the desktop has, looked up when it starts. Optional: without it every app counts. */
  readonly openableApps?: readonly string[];
}

/** The browser address of a viewer: added to {@link ComputerViewerEndpoint} here so the lines above stay as they are. */
export interface ComputerViewerEndpoint {
  /**
   * A one-line address that opens the desktop in a browser (noVNC) on this machine, with the take-over controls: `http://127.0.0.1:<port>/v/<token>`.
   * The token works once and for 5 minutes, and the VNC password is not in the address. Show it once, like the password. A viewer that cannot serve a page has none.
   */
  readonly url?: string;
}
