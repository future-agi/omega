/** `/export` for a person: it writes the chat into a file and says which one. A script gets the text and the words that it always had. */
import { existsSync } from "node:fs";
import path from "node:path";
import { type Message, redactSecretsInText } from "@omega/core";
import { heldSecretValuesNow } from "../connect/known-secret-values.js";
import { nameOnScreen } from "./terminal-text-sanitizer.js";
import { withoutWorkList } from "./turn-work-done.js";

const two = (part: number): string => String(part).padStart(2, "0");

/** `chat-2026-12-26-1541.md` in the open folder, with a number behind it when that is taken. */
export function nameOfSavedChat(
  root: string,
  now = new Date(),
  isTaken: (file: string) => boolean = existsSync,
): string {
  const day = [now.getFullYear(), two(now.getMonth() + 1), two(now.getDate())].join("-");
  const name = `chat-${day}-${two(now.getHours())}${two(now.getMinutes())}`;
  for (let nth = 1; ; nth += 1) {
    const file = `${name}${nth === 1 ? "" : `-${nth}`}.md`;
    if (!isTaken(path.join(root, file))) return file;
  }
}

/** An answer that was stopped holds a list of the finished steps for the model. The person saw one line in its place. */
export const asThePersonSawIt = (history: readonly Message[]): Message[] =>
  history.map((message) =>
    message.role === "assistant" && typeof message.content === "string"
      ? { ...message, content: withoutWorkList(message.content, false) }
      : message,
  );

/** The file can go to other people, so a key is as hidden in it as on the screen: one with a known shape, and every key Omega holds. */
export const withoutKeys = (text: string): string =>
  redactSecretsInText(text, { values: heldSecretValuesNow() });

const WHY: Readonly<Record<string, string>> = {
  EISDIR: "a folder has that name.",
  EACCES: "you may not write there.",
  EPERM: "you may not write there.",
  EROFS: "nothing can be written there.",
  ENOENT: "there is no such folder.",
  ENOTDIR: "there is no such folder.",
  ENAMETOOLONG: "the name is too long.",
  ELOOP: "a link on the way leads in a circle.",
  ENOSPC: "the disk is full. A part of it can be there.",
  EDQUOT: "you have no room left on this disk. A part of it can be there.",
};

export interface SavedChat {
  readonly root: string;
  /** Below `root`. */
  readonly file: string;
  /** Why there is no file: `empty_transcript`, or what the disk said. */
  readonly reason?: string;
  readonly keysAreHidden?: boolean;
}

export function savedChatInWords({ root, file, reason, keysAreHidden }: SavedChat): string {
  const name = nameOnScreen(file);
  const words =
    reason === undefined
      ? `Saved this chat as ${name}, in ${nameOnScreen(path.basename(root)) || "this folder"}.${keysAreHidden === true ? " Keys in it are hidden." : ""}`
      : reason === "empty_transcript"
        ? "There is nothing to save yet: nobody has said anything in this chat."
        : reason === "EEXIST"
          ? `Not saved: ${name} is there already. Give another name, or write over it: /export ${name} --force`
          : `Not saved as ${name}: ${WHY[reason] ?? "it could not be written."}`;
  return `\n  ${words}\n`;
}
