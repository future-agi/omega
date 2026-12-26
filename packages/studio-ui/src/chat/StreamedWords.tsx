// The words of a LangGraph answer while the model writes them: the run's `messages` stream (one frame for each piece, named by its
// model call), drawn under what was asked until the run's own messages are read. One concern. Pieces of an inner graph are not among
// them: whether they are part of the chat, only the finished state says.

import { useEffect, useState, type ReactElement } from "react";
import type { StudioModeFrame } from "@omega/studio-protocol/client";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { Markdown } from "../render/Markdown.js";
import { isRecord } from "../util/shared-guards.js";

/** The text so far, by model call, in the order the calls began. */
export type WordsByCall = ReadonlyMap<string, string>;

/** `words` with one more frame; a withdrawn draft goes. Any other frame changes nothing. */
export function withWords(words: WordsByCall, frame: StudioModeFrame): WordsByCall {
  const { data } = frame;
  if (frame.mode !== "messages" || !isRecord(data)) return words;
  const call = Object.hasOwn(data, "callId") && typeof data.callId === "string" ? data.callId : "";
  if (Object.hasOwn(data, "retracted") && data.retracted === true) {
    const left = new Map(words);
    return left.delete(call) ? left : words;
  }
  const text = Object.hasOwn(data, "text") && typeof data.text === "string" ? data.text : "";
  return text === "" ? words : new Map(words).set(call, (words.get(call) ?? "") + text);
}

/** Reads the stream from its start while mounted; `waiting` stands in its place until the first word is there. */
export function StreamedWords({
  runId,
  waiting,
}: {
  readonly runId: string;
  readonly waiting: ReactElement;
}): ReactElement {
  const read = useOptionalConnection();
  const [words, setWords] = useState<WordsByCall>(new Map());
  const connection = read?.connection,
    epoch = read?.epoch,
    ready = read?.gate.kind === "ready";
  useEffect(() => {
    if (!ready || connection === undefined) return;
    const controller = new AbortController();
    setWords(new Map());
    const stream = connection.api.streamRunModes(runId, ["messages"], {
      lastEventId: "0",
      signal: controller.signal,
      onFrame: (frame) => {
        if (frame.event !== "messages" || controller.signal.aborted) return;
        try {
          const parsed = JSON.parse(frame.data) as StudioModeFrame;
          setWords((was) => withWords(was, parsed));
        } catch {
          /* no frame of ours */
        }
      },
      onReconnect: (_attempt, error) => {
        if (error !== undefined) connection.report(error);
      },
    });
    stream.done.catch(() => undefined);
    return () => controller.abort();
  }, [connection, runId, epoch, ready]);
  if (words.size === 0) return waiting;
  return (
    <>
      {[...words].map(([call, text]) => (
        <div key={call} className="chat-bubble" data-testid="chat-streamed">
          <Markdown text={text} />
        </div>
      ))}
    </>
  );
}
