import { existsSync, mkdtempSync, utimesSync } from "node:fs";
import { chmod, lstat, readdir, rm, writeFile as writeFileToDisk } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "../../own-programs.js";
import {
  type ClipboardDelivery,
  type ClipboardDeliveryDeps,
  clipboardDeliveryLanded,
  deliverClipboardText,
} from "../clipboard-delivery.js";
import { PICTURE_OF_114, PICTURES_OF_A_CHAT } from "../pasted-picture.js";

/**
 * I6 — Ctrl-V clipboard read for the TUI composer. Text inserts at the cursor; an IMAGE on the
 * clipboard is written to a temp file of this chat ({@link pictureOfThisChat}) and inserted as an
 * `@path` mention, which the submit path already attaches as a real file (I4's `resolveFileMentions`)
 * — so a screenshot genuinely reaches the model, not just a label.
 *
 * ASYNCHRONOUS, AND BOUNDED. This runs on the keypress path. It used `spawnSync`, so a pasteboard
 * owner that hung (a stuck app holding the clipboard) blocked the Node event loop outright: no
 * repaint, no input, no streaming, with no way out but killing the process. Every helper now runs
 * through `execFile` under {@link CLIPBOARD_READ_TIMEOUT_MS}; a slow clipboard costs one empty paste.
 *
 * Linux reads the clipboard through whichever of `wl-paste` (Wayland), `xclip` or `xsel` is installed,
 * in that order. Windows uses PowerShell's built-in `Get-Clipboard`, so the TUI also works in native
 * Windows consoles that do not emit bracketed paste sequences.
 */
import {
  clipboardEmptyMessage,
  type TuiClipboardContent,
  type TuiClipboardEmptyReason,
  type TuiClipboardReader,
} from "./clipboard-types.js";
export {
  clipboardEmptyMessage,
  type TuiClipboardContent,
  type TuiClipboardEmptyReason,
  type TuiClipboardReader,
};

/** How long one clipboard helper may run before the paste gives up (ms). */
export const CLIPBOARD_READ_TIMEOUT_MS = 1_500;

const WINDOWS_CLIPBOARD_COMMAND =
  "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string](Get-Clipboard -Raw))))";

/** The outcome of running one clipboard helper. Binary clipboard output is kept as a Buffer. */
export interface ClipboardCommandResult {
  readonly ok: boolean;
  readonly stdout: string | Buffer;
  readonly errorCode?: string | number;
}

/** Runs `command args` without a shell, bounded by `timeoutMs`; never rejects. */
export type ClipboardCommandRunner = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<ClipboardCommandResult>;

/** Injectable process/IO seams so tests never touch the real clipboard. */
export interface ReadSystemClipboardDeps {
  readonly run?: ClipboardCommandRunner;
  readonly imageTargetPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly writeFile?: (path: string, data: Uint8Array) => Promise<void>;
}

/** Key modifiers inspected by {@link isBaseLayoutCmdC} and {@link handleSelectionCopyKey}. */
export interface CmdCKeyModifiers {
  readonly meta?: boolean;
  readonly super?: boolean;
  readonly ctrl?: boolean;
  readonly shift?: boolean;
}

/** Options for {@link maybeCopyOnSelect}, preserving Omega's truthful clipboard delivery probe. */
export interface CopyOnSelectOptions extends ClipboardDeliveryDeps {
  /** When false, releasing a selection leaves it highlighted without touching the clipboard. Default true. */
  readonly copyOnSelect?: boolean;
}

/** Result of {@link maybeCopyOnSelect}. */
export interface CopyOnSelectResult {
  readonly attempted: boolean;
  readonly landed: boolean;
  readonly delivery: ClipboardDelivery;
}

/** Result of {@link handleSelectionCopyKey}. */
export interface SelectionCopyKeyResult {
  readonly handled: boolean;
  readonly landed: boolean;
  readonly delivery: ClipboardDelivery;
  readonly text?: string;
}

/**
 * Kitty / CSI u keyboard protocol pattern for base-layout `Cmd+C`:
 * - Standard `CSI 99 ; <mod> u` or `CSI 67 ; <mod> u` where `<mod>` includes Super (bit 8, so `(mod - 1) & 8 !== 0`)
 * - Extended base-layout `CSI <unicode> : <shifted>? : 99 ; <mod> u` (e.g. non-Latin/Dvorak layouts sending base key `c` = 99)
 * Also supports Ink-stripped ESC (`[99;9u`).
 */
const CSI_U_CMD_C_RE = /^(?:\u001B)?\[(\d+(?::\d*){0,2});(\d+)(?::\d+)?u$/u;

/**
 * Detect base-layout `Cmd+C` across Kitty / CSI u keyboard protocols (including non-Latin / Dvorak
 * keyboard layouts that report base-layout keycode `99` = `'c'` with the Super modifier bit) as well
 * as Ink's parsed `super` / macOS `meta` key flags.
 */
export function isBaseLayoutCmdC(
  input: string,
  key?: CmdCKeyModifiers,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const csiMatch = CSI_U_CMD_C_RE.exec(input);
  if (csiMatch !== null) {
    const keyParts = csiMatch[1]!.split(":");
    const primary = Number(keyParts[0]);
    const baseLayout = keyParts.length >= 3 && keyParts[2] !== "" ? Number(keyParts[2]) : undefined;
    const modParam = Number(csiMatch[2]);
    const modMask = Number.isFinite(modParam) && modParam > 0 ? modParam - 1 : 0;
    const hasSuper = (modMask & 8) !== 0;
    const hasCtrl = (modMask & 4) !== 0;
    const isC = primary === 99 || primary === 67 || baseLayout === 99 || baseLayout === 67;
    if (hasSuper && !hasCtrl && isC) return true;
  }

  if (key === undefined) return false;
  const lower = input.toLowerCase();
  if (lower !== "c") return false;
  if (key.ctrl === true) return false;
  if (key.super === true) return true;
  return platform === "darwin" && key.meta === true;
}

/**
 * Write text to the clipboard using Omega's unified truthful delivery probe (`clipboard | osc52 | none`).
 * Never fakes success when neither an OS clipboard bridge nor an OSC-52 terminal route landed.
 */
export function writeSystemClipboard(text: string, deps: ClipboardDeliveryDeps = {}): ClipboardDelivery {
  if (text.length === 0) return "none";
  return deliverClipboardText(text, deps);
}

/**
 * Copy selection text when `copyOnSelect` is enabled (default true), reporting the exact truthful
 * {@link ClipboardDelivery} route (`clipboard | osc52 | none`).
 */
export function maybeCopyOnSelect(text: string, options: CopyOnSelectOptions = {}): CopyOnSelectResult {
  if (options.copyOnSelect === false || text.length === 0) {
    return { attempted: false, landed: false, delivery: "none" };
  }
  const delivery = deliverClipboardText(text, options);
  return {
    attempted: true,
    landed: clipboardDeliveryLanded(delivery),
    delivery,
  };
}

/**
 * Handle base-layout `Cmd+C` for active transcript selection: when `Cmd+C` is pressed and a non-empty
 * selection exists, copies it through Omega's truthful {@link deliverClipboardText} pipeline and reports
 * `{ handled: true, landed, delivery, text }`. When nothing is selected or the key is not `Cmd+C`,
 * returns `{ handled: false, landed: false, delivery: "none" }`.
 */
export function handleSelectionCopyKey(
  input: string,
  key: CmdCKeyModifiers | undefined,
  getSelectedText: () => string | undefined,
  deps: ClipboardDeliveryDeps = {},
): SelectionCopyKeyResult {
  if (!isBaseLayoutCmdC(input, key, deps.platform ?? process.platform)) {
    return { handled: false, landed: false, delivery: "none" };
  }
  const selected = getSelectedText();
  if (selected === undefined || selected.length === 0) {
    return { handled: false, landed: false, delivery: "none" };
  }
  const delivery = deliverClipboardText(selected, deps);
  return {
    handled: true,
    landed: clipboardDeliveryLanded(delivery),
    delivery,
    text: selected,
  };
}

const runClipboardCommand: ClipboardCommandRunner = (command, args, timeoutMs) =>
  new Promise((resolve) => {
    try {
      execFile(
        command,
        [...args],
        { encoding: null, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
        (error, stdout) => {
          const code =
            error !== null && typeof error === "object" && "code" in error
              ? (error as { code?: unknown }).code
              : undefined;
          resolve({
            ok: error === null,
            stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""),
            ...(typeof code === "string" || typeof code === "number" ? { errorCode: code } : {}),
          });
        },
      );
    } catch {
      resolve({ ok: false, stdout: "" });
    }
  });

/** So long the pictures of a chat stay after it: what was not sent, what waits and what Up brings back still names them. */
const KEPT_AFTER_A_CHAT_MS = 24 * 60 * 60 * 1000;
let folderOfThisChat: string | undefined;
let picturesSoFar = 0;

/** The place of the next picture, in a folder that only its owner can open. A chat after this one removes the folder. */
function pictureOfThisChat(): string {
  if (folderOfThisChat === undefined || !existsSync(folderOfThisChat)) {
    const folder = mkdtempSync(join(tmpdir(), `omega-paste-${process.pid}-`));
    process.once("exit", () => {
      try {
        utimesSync(folder, new Date(), new Date()); // its day begins now
      } catch {
        // Then it is counted from the last picture on.
      }
    });
    folderOfThisChat = folder;
    void removeLeftBehind();
  }
  picturesSoFar += 1;
  return join(folderOfThisChat, `picture-${picturesSoFar}.png`);
}

/** Nothing was written there, so the next picture gets that number. */
function wasNoPicture(target: string): void {
  if (target.endsWith(`picture-${picturesSoFar}.png`) && !existsSync(target)) picturesSoFar -= 1;
}

/**
 * Removes the pictures of chats that ended more than a day ago, at the start of each chat. The files of version 1.14, which it
 * never removed, go in the same way, and until then only their owner may read them.
 */
export async function removeLeftBehind(folder = tmpdir(), now = Date.now()): Promise<void> {
  for (const name of await readdir(folder).catch(() => [])) {
    const isOf114 = PICTURE_OF_114.test(name);
    const pid = Number(PICTURES_OF_A_CHAT.exec(name)?.[1] ?? 0);
    if (!isOf114 && (pid === 0 || isRunning(pid))) continue;
    const place = join(folder, name);
    try {
      const its = await lstat(place);
      if (process.getuid !== undefined && process.getuid() !== its.uid) continue;
      if (isOf114 ? !its.isFile() : !its.isDirectory()) continue;
      if (now - its.mtimeMs > KEPT_AFTER_A_CHAT_MS) await rm(place, { recursive: true, force: true });
      else if (isOf114 && (its.mode & 0o077) !== 0) await chmod(place, 0o600);
    } catch {
      // Somebody else removed it, or it stays until the system empties the folder.
    }
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function outputText(result: ClipboardCommandResult): string {
  return typeof result.stdout === "string" ? result.stdout : result.stdout.toString("utf8");
}

function outputBytes(result: ClipboardCommandResult): Uint8Array {
  return typeof result.stdout === "string" ? Buffer.from(result.stdout, "binary") : result.stdout;
}

function isMissingCommand(result: ClipboardCommandResult): boolean {
  return result.errorCode === "ENOENT";
}

function includesPngMimeTypes(output: string): boolean {
  return output.split(/\r?\n/u).some((type) => type.trim().toLowerCase() === "image/png");
}

async function saveImage(
  place: () => string,
  result: ClipboardCommandResult,
  writeFile: (path: string, data: Uint8Array) => Promise<void>,
): Promise<TuiClipboardContent | undefined> {
  if (!result.ok || typeof result.stdout === "string") return undefined;
  const bytes = outputBytes(result);
  if (bytes.length === 0) return undefined;
  try {
    const path = place();
    await writeFile(path, bytes);
    return { kind: "image", path };
  } catch {
    return undefined;
  }
}

/** The text-clipboard helpers to try, in order, for this platform. */
export function clipboardTextCommands(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): readonly (readonly [string, readonly string[]])[] {
  if (platform === "darwin") {
    return [["pbpaste", []]];
  }
  if (platform === "win32") {
    return [["powershell", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_CLIPBOARD_COMMAND]]];
  }
  if (platform === "linux" || platform === "freebsd" || platform === "openbsd") {
    const wayland =
      typeof env.WAYLAND_DISPLAY === "string" && env.WAYLAND_DISPLAY.length > 0
        ? ([["wl-paste", ["--no-newline"]] as const])
        : [];
    return [...wayland, ["xclip", ["-selection", "clipboard", "-o"]], ["xsel", ["--clipboard", "--output"]]];
  }
  return [];
}

const macOsImageReader = (target: string): readonly [string, readonly string[]] => [
  "osascript",
  [
    "-l",
    "JavaScript",
    "-e",
    `ObjC.import("AppKit");\nObjC.import("Foundation");\nconst target = ${JSON.stringify(target)};\nconst pasteboard = $.NSPasteboard.generalPasteboard;\nlet data = null;\nfor (const type of ["public.png", "public.tiff"]) {\n  const candidate = pasteboard.dataForType(type);\n  if (candidate !== null && candidate !== undefined) { data = candidate; break; }\n}\nif (data === null) throw new Error("No image on clipboard");\nconst bitmap = $.NSBitmapImageRep.alloc.initWithData(data);\nconst png = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, null);\nif (png === null || !png.writeToFileAtomically(target, true)) throw new Error("Could not save clipboard image");`,
  ],
];

const windowsImageScript =
  "$ErrorActionPreference='Stop'; " +
  "$image=Get-Clipboard -Format Image; " +
  "if($null -eq $image){exit 2}; " +
  "$stream=New-Object System.IO.MemoryStream; " +
  "try{$image.Save($stream,[System.Drawing.Imaging.ImageFormat]::Png); " +
  "$bytes=$stream.ToArray(); [Console]::OpenStandardOutput().Write($bytes,0,[int]$bytes.Length)} " +
  "finally{$stream.Dispose();$image.Dispose()}";

const windowsImageReader = (command: string): readonly [string, readonly string[]] => [
  command,
  ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsImageScript],
];

function isWsl(env: NodeJS.ProcessEnv): boolean {
  return typeof env.WSL_INTEROP === "string" || typeof env.WSL_DISTRO_NAME === "string";
}

async function readLinuxImage(
  run: ClipboardCommandRunner,
  place: () => string,
  env: NodeJS.ProcessEnv,
  writeFile: (path: string, data: Uint8Array) => Promise<void>,
): Promise<TuiClipboardContent | undefined> {
  if (typeof env.WAYLAND_DISPLAY === "string" && env.WAYLAND_DISPLAY.length > 0) {
    const types = await run("wl-paste", ["--list-types"], CLIPBOARD_READ_TIMEOUT_MS);
    if (types.ok && includesPngMimeTypes(outputText(types))) {
      const image = await run("wl-paste", ["--no-newline", "--type", "image/png"], CLIPBOARD_READ_TIMEOUT_MS);
      const saved = await saveImage(place, image, writeFile);
      if (saved !== undefined) return saved;
    }
  }

  const xclipTypes = await run("xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"], CLIPBOARD_READ_TIMEOUT_MS);
  if (xclipTypes.ok && includesPngMimeTypes(outputText(xclipTypes))) {
    const image = await run("xclip", ["-selection", "clipboard", "-t", "image/png", "-o"], CLIPBOARD_READ_TIMEOUT_MS);
    return await saveImage(place, image, writeFile);
  }

  return undefined;
}

function placeOrNone(place: () => string): string | undefined {
  try {
    return place();
  } catch {
    return undefined;
  }
}


export async function readSystemClipboard(deps: ReadSystemClipboardDeps = {}): Promise<TuiClipboardContent> {
  const run = deps.run ?? runClipboardCommand;
  const writeFile =
    deps.writeFile ??
    (async (path, data) => {
      await writeFileToDisk(path, data, { mode: 0o600 });
    });
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  // SSH exposes the remote host's clipboard tools, not the person's local clipboard. Do not read it
  // silently: the terminal's own paste path remains the reliable way to paste from the local machine.
  if ((env.SSH_CONNECTION?.length ?? 0) > 0 || (env.SSH_TTY?.length ?? 0) > 0) {
    return { kind: "empty", reason: "ssh_remote_clipboard" };
  }
  const place = (): string => deps.imageTargetPath ?? pictureOfThisChat();
  let missingImageHelper = false;
  let textHelperAvailable = false;

  // Image first: a copied screenshot usually ALSO carries a text placeholder; the image is the intent.
  if (platform === "darwin") {
    // These two write the file themselves. Without a place for it a text can still be pasted.
    const target = placeOrNone(place);
    for (const helper of target === undefined ? [] : (["pngpaste", "osascript"] as const)) {
      const [command, args] = helper === "pngpaste" ? ([helper, [target!]] as const) : macOsImageReader(target!);
      const image = await run(command, args, CLIPBOARD_READ_TIMEOUT_MS);
      missingImageHelper ||= helper === "pngpaste" && isMissingCommand(image);
      if (!image.ok) continue;
      await chmod(target!, 0o600).catch(() => undefined);
      return { kind: "image", path: target! };
    }
    if (target !== undefined) wasNoPicture(target);
  } else if (platform === "win32" || (platform === "linux" && isWsl(env))) {
    for (const command of ["powershell.exe", "pwsh"] as const) {
      const image = await run(...windowsImageReader(command), CLIPBOARD_READ_TIMEOUT_MS);
      const saved = await saveImage(place, image, writeFile);
      if (saved !== undefined) return saved;
      if (!isMissingCommand(image)) break;
    }
  } else if (platform === "linux" || platform === "freebsd" || platform === "openbsd") {
    const linuxImage = await readLinuxImage(run, place, env, writeFile);
    if (linuxImage !== undefined) return linuxImage;
  }

  for (const [command, args] of clipboardTextCommands(platform, env)) {
    const text = await run(command, args, CLIPBOARD_READ_TIMEOUT_MS);
    textHelperAvailable ||= !isMissingCommand(text);
    if (text.ok) {
      const output = outputText(text);
      const clipboardText =
        platform === "win32" ? Buffer.from(output.trim(), "base64").toString("utf8") : output;
      return clipboardText.length > 0
        ? { kind: "text", text: clipboardText }
        : missingImageHelper
          ? { kind: "empty", reason: "missing-pngpaste" }
          : { kind: "empty" };
    }
  }

  if (missingImageHelper) return { kind: "empty", reason: "missing-pngpaste" };
  const hasUnixClipboardDisplay =
    (typeof env.WAYLAND_DISPLAY === "string" && env.WAYLAND_DISPLAY.length > 0) ||
    (typeof env.DISPLAY === "string" && env.DISPLAY.length > 0);
  return textHelperAvailable || platform === "darwin" || (platform === "linux" && hasUnixClipboardDisplay)
    ? { kind: "empty" }
    : { kind: "empty", reason: "unavailable" };
}
