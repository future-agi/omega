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
  if (key.return || (key.tab && !key.shift)) { // Shift+Tab is reserved for the global permission-mode cycle (W)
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
 * Should Enter SEND rather than apply the highlighted row? Yes when the typed `@token` already is that
 * file, character for character. The list is filled by an asynchronous directory read, so a user who
 * typed `@README.md` and pressed Enter as the list landed used to get `@README.md ` re-inserted and
 * no send. A directory (`@src/`) never qualifies: applying it drills in, which is the point.
 */
export function mentionEnterSends(token: string, picked: string): boolean {
  return !picked.endsWith("/") && token === picked;
}
