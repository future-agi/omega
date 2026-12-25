/**
 * The finished calls of a turn with their results, shortened: what a message that has to be sent again starts from.
 *
 * It is brought up to date after every step. Reading the whole turn each time cost 0.8 s at 10,000 steps, so it goes on
 * where it stopped, and reads again only from the first message that is another one than before.
 */
import type { Message, ToolResult } from "@omega/core";

export interface CommittedToolTrace {
  readonly messages: readonly Message[];
  readonly update: (turn: readonly Message[], results: readonly ToolResult[]) => void;
  /** A new turn. */
  readonly clear: () => void;
}

export function createCommittedToolTrace(
  shorten: (message: Message) => Message,
): CommittedToolTrace {
  const kept: Message[] = [];
  /** The messages that were read, and how many entries were kept before each of them. */
  let read: Message[] = [];
  let keptBefore: number[] = [];
  let resultIds = new Set<string>();
  let resultsSeen = 0;
  /** Calls that were read before their result was there, and the message they stand in. */
  let open = new Map<string, number>();

  /** Forget what was read from this message on. */
  const backTo = (index: number): void => {
    if (index >= read.length) return;
    kept.length = keptBefore[index]!;
    read.length = keptBefore.length = index;
    for (const [id, at] of open) if (at >= index) open.delete(id);
  };
  const addResults = (results: readonly ToolResult[]): void => {
    if (results.length < resultsSeen) {
      backTo(0);
      resultIds = new Set();
      resultsSeen = 0;
    }
    for (; resultsSeen < results.length; resultsSeen += 1) {
      const id = results[resultsSeen]!.id;
      resultIds.add(id);
      const waiting = open.get(id);
      if (waiting !== undefined) backTo(waiting);
    }
  };
  const readOne = (message: Message): void => {
    const index = read.length;
    read.push(message);
    keptBefore.push(kept.length);
    if (message.role === "assistant" && message.toolCalls !== undefined) {
      const toolCalls = message.toolCalls.filter((call) => resultIds.has(call.id));
      for (const call of message.toolCalls)
        if (!resultIds.has(call.id) && !open.has(call.id)) open.set(call.id, index);
      if (toolCalls.length > 0) kept.push(shorten({ ...message, toolCalls }));
    } else if (message.role === "tool" && message.toolCallId !== undefined) {
      if (resultIds.has(message.toolCallId)) kept.push(shorten(message));
      else if (!open.has(message.toolCallId)) open.set(message.toolCallId, index);
    }
  };
  return {
    messages: kept,
    update: (turn, results) => {
      if (results.length === 0) return;
      addResults(results);
      let same = 0;
      while (same < read.length && turn[same] === read[same]) same += 1;
      backTo(same);
      for (let index = read.length; index < turn.length; index += 1) readOne(turn[index]!);
    },
    clear: () => {
      kept.length = 0;
      read = [];
      keptBefore = [];
      resultIds = new Set();
      resultsSeen = 0;
      open = new Map();
    },
  };
}
