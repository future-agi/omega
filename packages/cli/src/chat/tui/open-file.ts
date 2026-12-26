/** Opens a file of the chat with the program that this computer has for it, or shows it in its folder. No shell, no words of the model. */
import path from "node:path";
import { startForPerson, windowsFolder } from "../../open-browser.js";
import { type FileOfChat, fileNow } from "./answer-files.js";
import { copiedWords } from "./run-words.js";
import type { CopyDelivery } from "./transcript-source.js";

type Env = Readonly<Record<string, string | undefined>>;

/** A program that is opened here is seen by the person: a screen, and not one behind SSH or in a box inside Windows. */
export function hasScreen(env: Env, platform: NodeJS.Platform = process.platform): boolean {
  const has = (name: string): boolean => (env[name] ?? "") !== "";
  if (["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "WSL_DISTRO_NAME"].some(has)) return false;
  return platform === "darwin" || platform === "win32" || has("DISPLAY") || has("WAYLAND_DISPLAY");
}

/** What a person can do where Omega cannot open anything, and the path as it works there. */
export interface NoScreen {
  readonly why: string;
  readonly pathOf: (file: string) => string;
}

export function withoutScreen(
  env: Env,
  platform: NodeJS.Platform = process.platform,
): NoScreen | undefined {
  if (hasScreen(env, platform)) return undefined;
  const has = (name: string): boolean => (env[name] ?? "") !== "";
  if (["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"].some(has))
    return {
      why: "Omega runs on another computer, over SSH, so it cannot open it on yours. Copy the path, fetch the file and open it there.",
      pathOf: (file) => file,
    };
  if (has("WSL_DISTRO_NAME"))
    return {
      why: "Omega runs in Linux inside Windows, so it cannot open it there. Copy the path and put it into the address bar of the Explorer.",
      pathOf: (file) => pathInWindows(file, env["WSL_DISTRO_NAME"]!),
    };
  return {
    why: "This computer has no screen, so Omega cannot open it here. Copy the path and open the file on one that has.",
    pathOf: (file) => file,
  };
}

/** `C:\shop\a.html` for `/mnt/c/shop/a.html`, and the share that Windows has for all other folders of that Linux. */
function pathInWindows(file: string, distribution: string): string {
  const drive = /^\/mnt\/([a-z])(\/.*)$/u.exec(file);
  const way =
    drive === null ? `//wsl$/${distribution}${file}` : `${drive[1]!.toUpperCase()}:${drive[2]!}`;
  return way.replaceAll("/", "\\");
}

/** The program and its words for one file; the whole path is one of them. */
export function commandFor(
  file: string,
  how: "open" | "folder",
  env: Env,
  platform: NodeJS.Platform = process.platform,
): { readonly command: string; readonly args: readonly string[] } {
  if (platform === "darwin")
    return { command: "open", args: how === "open" ? [file] : ["-R", file] };
  const folder = (platform === "win32" ? path.win32 : path).dirname(file);
  if (platform !== "win32") return { command: "xdg-open", args: [how === "open" ? file : folder] };
  // Not the way for web addresses: that one finds no file with a letter that the code page of the computer does not have.
  // A folder goes to the Explorer: the other way starts `tool.cmd` when that lies beside the folder `tool`.
  return how === "open"
    ? {
        command: path.win32.join(windowsFolder(env), "System32", "rundll32.exe"),
        args: ["shell32.dll,ShellExec_RunDLL", file],
      }
    : { command: path.win32.join(windowsFolder(env), "explorer.exe"), args: [folder] };
}

export interface FileChoiceSeams {
  readonly env: Env;
  readonly platform?: NodeJS.Platform;
  readonly copy: (text: string) => CopyDelivery;
  readonly say: (text: string) => void;
  readonly start?: typeof startForPerson;
  readonly now?: typeof fileNow;
  /** Whether a browser shows a page as it lies there. */
  readonly opensAsItIs?: (file: FileOfChat) => boolean;
}

export interface FileChoice {
  readonly text: string;
  readonly run: () => void;
  /** It stands before the changed lines: this is what a person came for. */
  readonly isFirst?: true;
}

/** A program that finds nothing to open a file with says so within this time. One that goes on running has opened it. */
const FAILS_WITHIN_MS = 3_000;

/** What the list offers for a file. It is looked at once more before anything opens. */
export function fileChoices(file: FileOfChat, seams: FileChoiceSeams): readonly FileChoice[] {
  const { env, platform = process.platform, say, start = startForPerson, now = fileNow } = seams;
  const noScreen = withoutScreen(env, platform);
  const copy = {
    text: "Copy the path",
    run: () => say(copiedWords(seams.copy(noScreen?.pathOf(file.path) ?? file.path))),
  };
  if (noScreen !== undefined) return [file.isToLookAt === true ? { ...copy, isFirst: true } : copy];
  const show = (how: "open" | "folder") => (): void => {
    const current = now(file);
    if (current === undefined) return say(`${file.name} is not there any more.`);
    const isOther = file.isToLookAt === true && current.isToLookAt !== true;
    if (how === "open" && (isOther || !current.showsItself))
      return say(`${file.name} is another file now, so Omega did not open it.`);
    const { command, args } = commandFor(current.path, how, env, platform);
    // Windows opens it from another program, whose end says nothing.
    void start(command, args, platform === "win32" ? 0 : FAILS_WITHIN_MS).then(({ opened }) => {
      if (!opened) say(`Omega found no program that opens ${current.path}`);
      else if (how === "open") say(`Opened ${file.name}.`);
    });
  };
  const isFirst = file.isToLookAt === true && seams.opensAsItIs?.(file) !== false;
  return [
    ...(isFirst
      ? [{ text: "Open it", run: show("open"), isFirst } as const]
      : file.showsItself
        ? [{ text: "Open the file", run: show("open") }]
        : []),
    { text: "Show in folder", run: show("folder") },
    copy,
  ];
}
