// The subagents shortcut, Alt+S: one concern, pure. The entry view (app/useEntryKeys.ts) and Chat (subagent-chip.tsx
// useSubagentsShortcut) open the shown turn's Subagents panel with it, and the ⋯ menus show it beside "Subagents".

/** The shortcut that opens the shown turn's subagents, from anywhere (the message box too). */
export const SUBAGENTS_SHORTCUT = "Alt+S";

/**
 * Whether a key press is Alt+S: by the key's place (`code`), since Option+S types "ß" on a Mac; not with Ctrl (AltGr on
 * Windows types letters), Meta or Shift.
 */
export function isSubagentsShortcut(event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "code">): boolean {
  return event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === "KeyS";
}
