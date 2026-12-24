import type { MemoryStore, Message } from "@omega/core";
import { ownField } from "../own-fields.js";
import {
  isLearnedConvention,
  isUserFactRecord,
  listProjectMemoryRecords,
  type MemoryProjectScope,
} from "./memory-operator.js";
import { REVIEW_PROMPT_RULE } from "./prompt-workflow-surface.js";
import { CHAT_FAILED_TURN_METADATA_KEY } from "./session-controls.js";
import { contentToText } from "./utils.js";
import type { GettingStartedProgress } from "./getting-started-checklist.js";

/**
 * Reads the progress from what the chat already keeps: a finished lane or an answered `/delegate`, an answered
 * `/review`, a fact or convention in the project's memory. Nothing is stored for the checklist, and a turn that failed
 * or was cut off does not count.
 */
export async function readGettingStartedProgress(input: {
  readonly history: readonly Message[];
  readonly backgroundTasks: readonly { readonly status: string }[];
  readonly memory?: MemoryStore | undefined;
  readonly scope: MemoryProjectScope;
}): Promise<GettingStartedProgress> {
  // Memory that cannot be read leaves its row open; /memory reports the reason.
  const records =
    input.memory === undefined
      ? []
      : await listProjectMemoryRecords(input.memory, input.scope).catch(() => []);
  return {
    team:
      input.backgroundTasks.some((task) => task.status === "done") ||
      hasAnswered(input.history, (text) => text.startsWith("[delegated to ")),
    review: hasAnswered(input.history, (text) => text.includes(REVIEW_PROMPT_RULE)),
    lessons: records.some((record) => isUserFactRecord(record) || isLearnedConvention(record)),
  };
}

function hasAnswered(history: readonly Message[], asks: (text: string) => boolean): boolean {
  return history.some((row, index) => {
    if (row.role !== "user" || !asks(contentToText(row.content))) return false;
    const [reply, next] = history
      .slice(index + 1)
      .filter((later) => metadataOf(later, "omegaSyntheticTurn") === undefined);
    return (
      reply?.role === "assistant" &&
      metadataOf(reply, CHAT_FAILED_TURN_METADATA_KEY) === undefined &&
      !(
        next?.role === "system" &&
        contentToText(next.content).startsWith("[the assistant reply above was cut off")
      )
    );
  });
}

function metadataOf(message: Message, key: string): unknown {
  return message.metadata === undefined ? undefined : ownField(message.metadata, key);
}
