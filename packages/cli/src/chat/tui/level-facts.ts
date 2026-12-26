import type { ChatOperatorState } from "../operator-state.js";
import type { TuiStatus } from "./types.js";

type LevelFacts = Pick<TuiStatus, "allowedInChat" | "editsAllowed" | "folderTrusted">;
type Answers = Pick<ChatOperatorState, "approvedToolCalls" | "approvedCommandPrefixes">;

/** What stands beside the permission level at the bottom of the chat, only when it is not what was said last. */
export function createLevelFacts(): (
  answers: Answers | undefined,
  trusted: boolean | undefined,
) => LevelFacts {
  let said = "";
  return (answers, trusted) => {
    const facts: LevelFacts = {
      allowedInChat:
        (answers?.approvedToolCalls.allowed.length ?? 0) +
        (answers?.approvedCommandPrefixes.length ?? 0),
      editsAllowed: (answers?.approvedToolCalls.editFolders.length ?? 0) > 0,
      ...(trusted === undefined ? {} : { folderTrusted: trusted }),
    };
    const words = JSON.stringify(facts);
    if (words === said) return {};
    said = words;
    return facts;
  };
}
