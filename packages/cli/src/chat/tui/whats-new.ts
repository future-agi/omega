import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isNewerRelease } from "../../cli-version.js";

/**
 * What a person notices in each version, in plain words, for the first start after an update. Whoever writes the page of a release
 * fills it in: at most three lines for a version, each at most 48 characters, so that they stand beside the star in a window of 80
 * columns. A release of repairs only has none. `scripts/version-policy/lib/whats-new.mjs` reads the list as JSON and asks for the
 * lines of the next release: no comments inside.
 */
export const WHATS_NEW: Readonly<Record<string, readonly string[]>> = {
  "1.18.0": [
    "Silky TUI input, scroll, copy & bounded RAM",
    "Live goal indicator, swarm tree & memory fixes",
    "ATIF v1.7 export & shared core policy subpaths",
  ],
  "1.17.6": [
    "Click the work above an answer to see steps",
    "Ask a side question with /btw",
    "Follow up to 20 agents on one board",
  ],
  "1.17.5": [
    "Run a sandbox on another machine over SSH",
    "Resume runs after outages with --retry-window",
    "Bring binary files back with /merge-task",
  ],
  "1.17.4": [
    "Faster launch under 50 ms across every theme",
    "Signed Ed25519 verification on omega update",
    "Auto-compact overflow retry & truthful plugins",
  ],
  "1.17.3": [
    "/forget and delete erase past turns and files",
    "/undo and /compact history stay with the chat",
    "Connector tools work again with clearer errors",
  ],
  "1.17.2": [
    "Commands say what ran and what changed",
    "Each workspace gets its own service network",
    "Secrets stay masked across chat and web logs",
  ],
  "1.17.1": [
    "Speak to a running swarm, or add agents to it",
    "Each writing agent has its own git worktree",
    "Say 100 agents: Omega cuts the work to match",
  ],
  "1.17.0": [
    "Pause, sort and filter agents on a team's page",
    "!vim and !git commit get the whole terminal",
    "Files it makes hold only the facts you gave",
  ],
  "1.16.0": [
    "Pick files to /undo with a live diff preview",
    "Terminal images render inline when supported",
    "Live team panel shows each helper and step",
  ],
  "1.15.4": [
    "End and Esc hold while a swipe runs on",
    "Omega asks before scripts named deploy",
    "/scroll-speed sets how far the chat scrolls",
  ],
  "1.15.3": ["Long thinking is shown as thinking", "Planning and other steps of Omega have a name"],
  "1.15.2": [
    "The chat keeps up in long use",
    "You can set how far the chat scrolls",
    "While you wait, Omega says what goes on",
  ],
  "1.15.1": ["Windows: a quicker first answer after a restart"],
  "1.15.0": [
    "A new look, with the same frame everywhere",
    "What an answer changed stands right below it",
    "Each helper of a team has a row of its own",
  ],
  "1.14.3": [
    "Omega keeps your rules for every chat",
    "Down shows files, the model and all steps",
    "What you paste arrives in one piece",
  ],
  "1.14.2": [
    "omega alone opens the chat",
    "Your words and Omega's answers have no boxes",
    "Up, Down, Enter and Esc answer every question",
  ],
  "1.14.1": [
    "You always see what runs and what Omega may do",
    "Down lists what runs, with a line to stop it",
    "In many terminals a named file is a link",
  ],
};

/** No more stand under `New`. */
const LINES_AT_MOST = 3;

/** Below the lines: where the whole list is. */
export const ALL_NEWS = "What's new is in the / menu";

/**
 * The lines for a person who starts `now` and last started `started`: those of every version in between, the newest first. A home that
 * has never kept its version was used with an older one.
 */
export function newLines(
  started: string | undefined,
  now: string,
  all: Readonly<Record<string, readonly string[]>> = WHATS_NEW,
): readonly string[] {
  return Object.keys(all)
    .filter(
      (version) =>
        !isNewerRelease(version, now) &&
        (started === undefined || isNewerRelease(version, started)),
    )
    .sort((a, b) => (isNewerRelease(a, b) ? -1 : 1))
    .flatMap((version) => all[version]!)
    .slice(0, LINES_AT_MOST);
}

/** Whether nobody has sent a message from this home yet: its history (`input-history-store.ts`) is missing, or holds only commands. */
export function noMessageSentYet(omegaDir: string): boolean {
  const file = path.join(omegaDir, "chat-input-history.jsonl");
  try {
    const { size } = statSync(file);
    if (size === 0 || size > 4_000) return size === 0;
    return readFileSync(file, "utf8")
      .split("\n")
      .every((line) => line.trim() === "" || /"text":"\//u.test(line));
  } catch {
    return true;
  }
}
