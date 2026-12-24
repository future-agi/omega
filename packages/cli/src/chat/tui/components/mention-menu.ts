import type { SlashMenuAction, SlashMenuKey } from "./SlashMenu.js";

/**
 * Pure key dispatch for the open `@`-mention path dropdown (I4) — exported for deterministic tests. It is
 * deliberately `slashMenuAction` MINUS the `1`–`9` quick-pick: digits are ordinary path characters
 * (`@v2`, `@src/i18n`), so a number must fall through to text editing and keep building the path. `↑/↓`
 * move (clamped), `Tab`/`Enter` apply the highlighted row, `Esc` dismisses, everything else is `none` so
 * the composer keeps typing — which re-filters / re-fetches the dropdown. Reuses the `SlashMenuAction`
 * shape so the single `useInput` owner can branch on slash and mention menus identically.
 */
export function mentionMenuAction(ch: string, key: SlashMenuKey, sel: number, count: number): SlashMenuAction {
  if (count <= 0) {
    return { kind: "none" };
  }
  if (key.escape) {
    return { kind: "dismiss" };
  }
  if ((key.return && !key.shift && !key.meta) || (key.tab && !key.shift)) { // Shift/Alt+Enter inserts newline; Shift+Tab cycles permission mode (W)
    return { kind: "apply", index: Math.min(Math.max(sel, 0), count - 1) };
  }
  if (key.upArrow) {
    return { kind: "move", index: Math.max(0, sel - 1) };
  }
  if (key.downArrow) {
    return { kind: "move", index: Math.min(count - 1, sel + 1) };
  }
  return { kind: "none" };
}

/**
 * How long a folder may take to be read (ms) before the `@` list counts as empty. An Enter pressed before
 * that waits for the folder, so one that never answers must not hold the message for ever.
 */
export const MENTION_READ_LIMIT_MS = 1000;

/**
 * An Enter came before the folder of the typed `@token` was read, and now `matches` is what the folder has
 * for it. Does the message wait for the person (true), or does the Enter send it as typed (false)? It waits
 * only for the unfinished start of a name (`@src/ma`, or a bare `@`), and when an arrow walked the list
 * before the Enter. A whole name is sent, with or without the `/` of a folder, and so is a word that is no
 * file at all (`npm i @types/node`).
 */
export function mentionEnterWaits(token: string, matches: readonly string[], walked: boolean): boolean {
  if (matches.length === 0) return false;
  if (walked || token === "@") return true;
  const typed = token.toLowerCase(); // files match by case already, skill names do not
  return !token.endsWith("/") && !matches.some((match) => [typed, `${typed}/`].includes(match.toLowerCase()));
}

/**
 * What a key typed behind an Enter that still waits for the folder does with it. Esc, Ctrl-C, erasing and
 * moving the cursor take it back ("back"). Another Enter, or an arrow in the list, leaves it waiting
 * ("wait"). Any other key means the person has gone on, so the message goes out before that key does what
 * it does ("send"): text is the next message, and Ctrl-R must not find the old draft under its search.
 * `leavesInsert`: this Esc is the one that ends vim INSERT, which people press after every message.
 */
export function keyBehindEnter(input: string, key: SlashMenuKey & MovingKey, typed: boolean, leavesInsert = false): "back" | "wait" | "send" {
  if (key.escape && leavesInsert) return "send";
  if (key.escape || (key.ctrl && input === "c")) return "back";
  if (key.backspace || key.delete || key.leftArrow || key.rightArrow) return "back";
  if (key.ctrl && key.return && !key.shift) return "wait"; // Enter where Ctrl+Enter submits
  if (key.ctrl || key.meta || key.tab || (key.return && key.shift)) return "send";
  return typed ? "send" : "wait";
}
interface MovingKey {
  readonly ctrl?: boolean;
  readonly backspace?: boolean;
  readonly delete?: boolean;
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
}

/**
 * Should Enter SEND rather than apply the highlighted row? Yes when the typed `@token` already is that
 * file, character for character. The list is filled by an asynchronous directory read, so a user who
 * typed `@README.md` and pressed Enter as the list landed used to get `@README.md ` re-inserted and
 * no send. A directory (`@src/`) never qualifies: applying it drills in, which is the point.
 */
export function mentionEnterSends(token: string, picked: string): boolean {
  return !picked.endsWith("/") && token === picked;
}
