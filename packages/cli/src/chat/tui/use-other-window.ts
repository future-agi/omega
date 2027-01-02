/**
 * What another window does with the chat that is open here. While it works on a message this window starts none of that work: the row
 * above the box says for how long it is at it, and an Enter with nothing written looks on. When it has stopped, the same Enter brings
 * in what it wrote.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { chatAtWorkElsewhere, type WorkElsewhere } from "../live-sessions.js";

/** A look costs one small file for each open chat, and there is one only while the other window works. */
const LOOK_AGAIN_MS = 2_000;

export interface OtherWindow {
  readonly chat: string;
  /** Undefined when it works no more. */
  readonly work: WorkElsewhere | undefined;
  /** When the row changed: an Enter counts for what somebody could read. */
  readonly at: number;
}

export function otherWindowRow({ work }: Pick<OtherWindow, "work">): string {
  if (work === undefined) return "The other window has stopped · Enter brings in what it wrote";
  if (work.waits === true) return "Waiting for your answer in another window · Enter looks on";
  return `At work in another window${work.lasts === undefined ? "" : ` for ${work.lasts}`} · Enter looks on`;
}

/** `look` is for a chat that was just opened, or opened again. The row goes with the chat, or once its answer is here. */
export function useOtherWindow(env: NodeJS.ProcessEnv): {
  readonly other: OtherWindow | undefined;
  readonly look: (chat: string) => void;
} {
  const [other, setOther] = useState<OtherWindow | undefined>(undefined);
  const envRef = useRef(env);
  envRef.current = env;
  const later = useRef<NodeJS.Timeout | undefined>(undefined);
  const look = useCallback((chat: string): void => {
    const lookNow = (): boolean => {
      const work = chatAtWorkElsewhere(chat, envRef.current);
      setOther((now) => {
        if (work === undefined) return undefined;
        if (now?.chat === chat && now.work !== undefined) {
          return otherWindowRow(now) === otherWindowRow({ work }) ? now : { chat, work, at: now.at };
        }
        return { chat, work, at: performance.now() };
      });
      return work !== undefined;
    };
    clearTimeout(later.current);
    // It can begin in the same moment as this one, when both go on.
    if (!lookNow()) later.current = setTimeout(lookNow, LOOK_AGAIN_MS).unref();
  }, []);
  useEffect(() => () => clearTimeout(later.current), []);
  const chat = other?.work === undefined ? undefined : other.chat;
  useEffect(() => {
    if (chat === undefined) return undefined;
    const timer = setInterval(() => {
      const work = chatAtWorkElsewhere(chat, envRef.current);
      setOther((now) => {
        if (now?.chat !== chat || otherWindowRow(now) === otherWindowRow({ work })) return now;
        // Enter looks on as before while there is work, whatever the row says of it.
        return { chat, work, at: work === undefined ? performance.now() : now.at };
      });
    }, LOOK_AGAIN_MS);
    timer.unref();
    return () => clearInterval(timer);
  }, [chat]);
  return { other, look };
}
