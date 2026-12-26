/** Opens a file of the chat with the program that this computer has for it, or shows it in its folder. No shell, no words of the model. */
import path from "node:path";
import { startForPerson, windowsBrowserOpenCommand, windowsFolder } from "../../open-browser.js";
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
  // A folder goes to the Explorer: the other way starts `tool.cmd` when that lies beside the folder `tool`.
  return how === "open"
    ? windowsBrowserOpenCommand(file, env)
    : { command: path.win32.join(windowsFolder(env), "explorer.exe"), args: [folder] };
}

export interface FileChoiceSeams {
  readonly env: Env;
  readonly platform?: NodeJS.Platform;
  readonly copy: (text: string) => CopyDelivery;
  readonly say: (text: string) => void;
  readonly start?: typeof startForPerson;
  readonly now?: typeof fileNow;
}

/** What the list offers for a file. It is looked at once more before anything opens. */
export function fileChoices(
  file: FileOfChat,
  seams: FileChoiceSeams,
): readonly { readonly text: string; readonly run: () => void }[] {
  const { env, platform = process.platform, say, start = startForPerson, now = fileNow } = seams;
  const copy = {
    text: "Copy the path",
    run: () => say(copiedWords(seams.copy(file.path))),
  };
  if (!hasScreen(env, platform)) return [copy];
  const show = (how: "open" | "folder") => (): void => {
    const current = now(file);
    if (current === undefined) return say(`${file.name} is not there any more.`);
    if (how === "open" && !current.showsItself)
      return say(`${file.name} is another file now, so Omega did not open it.`);
    const { command, args } = commandFor(current.path, how, env, platform);
    void start(command, args).then(({ opened }) => {
      if (!opened) say(`Omega found no program that opens ${current.path}`);
    });
  };
  return [
    ...(file.showsItself ? [{ text: "Open the file", run: show("open") }] : []),
    { text: "Show in folder", run: show("folder") },
    copy,
  ];
}
