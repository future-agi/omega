import type { ChatPermissionMode } from "./operator-state.js"; // only the type: the first screen must not load the engine

/** The names of the permission level for a person, the same in the rows at the bottom, in `/mode`, in `/status` and on the pages. */
export const LEVEL_NAMES: Readonly<Record<ChatPermissionMode, string>> = {
  default: "asks first",
  "auto-edit": "edits without asking",
  plan: "only plans",
  "full-access": "rarely asks",
};

/**
 * What a level does, for the person who reads `/mode` or presses Shift+Tab. A script keeps `describePermissionMode`.
 * Each sentence claims only what the gate holds. The last one: `rm` asks only where commands are confined to the folder, so
 * it says that deleting needs no question.
 */
const MODE_WORDS: Readonly<Record<ChatPermissionMode, string>> = {
  default:
    "Asks before edits and most commands that change or send something. In a folder you trust, this project's tests, builds and scripts can run without a question.",
  "auto-edit":
    "Still asks before it deletes or moves a file, and before most commands that change or send something.",
  plan: "Reads and plans. Changes nothing and runs no commands.",
  "full-access":
    "Changes, runs and deletes without asking. It still asks before git throws work away, and before a command that is too long to check.",
};

/** `only plans · Reads and plans. Changes nothing and runs no commands.` */
export function modeForPerson(mode: ChatPermissionMode): string {
  return `${LEVEL_NAMES[mode]} · ${MODE_WORDS[mode]}`;
}

/** Said when the level was changed. The highest one names what goes without a question: a file can be gone by it. */
export const levelChanged = (mode: ChatPermissionMode): string =>
  `Omega now ${LEVEL_NAMES[mode]}${mode === "full-access" ? ": it changes files and runs nearly every command without a question. Files can be lost that way" : ""}.`;

/** All four, one a row, with a point at the one that holds: nothing is chosen here. */
export function levelsForPerson(now: ChatPermissionMode): readonly string[] {
  return (Object.keys(LEVEL_NAMES) as ChatPermissionMode[]).map(
    (mode) => `${mode === now ? "●" : " "} ${modeForPerson(mode)}`,
  );
}
