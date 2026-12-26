import type { ChatOperatorState } from "../operator-state.js";
import type { TuiStatus } from "./types.js";

type LevelFacts = Pick<
  TuiStatus,
  "allowedInChat" | "editsAllowed" | "folderTrusted" | "checkMissing"
>;
type Answers = Pick<ChatOperatorState, "approvedToolCalls" | "approvedCommandPrefixes">;

/** Statuses come many times a second; whether a check is missing is read from the disk, so not oftener than this (ms). */
const LOOK_AGAIN_MS = 1_000;

/**
 * What stands beside the permission level at the bottom of the chat, only when it is not what was said last. `isCheckMissing`: whether a check of the
 * project that the person counts on does not run (`isGuardMissing`).
 */
export function createLevelFacts(
  isCheckMissing?: () => boolean,
): (answers: Answers | undefined, trusted: boolean | undefined) => LevelFacts {
  let said = "";
  let lookedAt = Number.NEGATIVE_INFINITY;
  let checkMissing = false;
  return (answers, trusted) => {
    const now = performance.now();
    if (isCheckMissing !== undefined && now - lookedAt >= LOOK_AGAIN_MS) {
      lookedAt = now;
      checkMissing = isCheckMissing();
    }
    const facts: LevelFacts = {
      allowedInChat:
        (answers?.approvedToolCalls.allowed.length ?? 0) +
        (answers?.approvedCommandPrefixes.length ?? 0),
      editsAllowed: (answers?.approvedToolCalls.editFolders.length ?? 0) > 0,
      ...(trusted === undefined ? {} : { folderTrusted: trusted }),
      ...(isCheckMissing === undefined ? {} : { checkMissing }),
    };
    const words = JSON.stringify(facts);
    if (words === said) return {};
    said = words;
    return facts;
  };
}
