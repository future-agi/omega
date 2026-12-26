import { Text } from "ink";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { WithTheme } from "../types.js";

const SAID_MS = 4_000;

/** Why the message is still in the box: its Enter came right behind an answer, or it came in one piece with other lines. */
const NOT_SENT = {
  again: "your message was not sent yet: press Enter again",
  lines: "Not sent yet. Enter sends all of it.",
} as const;

export interface EnterAgain {
  readonly said: keyof typeof NOT_SENT | undefined;
  readonly say: () => void;
  /**
   * The same for lines that were typed or pasted while the chat could not read them. It stays until they are sent or deleted:
   * whoever types on without a pause would never see it otherwise.
   */
  readonly stay: () => void;
  readonly end: () => void;
}

/**
 * Says that an Enter did not send the message: for a moment, or as long as lines stand there. `linesKept`: the screen before
 * this one said it about lines, and they stand in this box now.
 */
export function useEnterAgain(linesKept = false): EnterAgain {
  const [said, setSaid] = useState<EnterAgain["said"]>(linesKept ? "lines" : undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const say = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaid(undefined), SAID_MS);
    setSaid("again");
  }, []);
  const stay = useCallback(() => {
    clearTimeout(timer.current);
    setSaid("lines");
  }, []);
  const end = useCallback(() => {
    clearTimeout(timer.current);
    setSaid(undefined);
  }, []);
  return { said, say, stay, end };
}

/** The line under the message box, as long as a message waits there. */
export function EnterAgainLine({
  theme,
  enterAgain,
  draftStore,
}: WithTheme & {
  readonly enterAgain: EnterAgain;
  readonly draftStore: {
    readonly subscribe: (listener: () => void) => () => void;
    readonly hasNonWhitespace: () => boolean;
  };
}) {
  const waits = useSyncExternalStore(draftStore.subscribe, draftStore.hasNonWhitespace);
  const { said, end } = enterAgain;
  useEffect(() => {
    if (!waits) end(); // sent, or deleted: the next message has not been tried yet
  }, [waits, end]);
  if (!waits || said === undefined) return null;
  return (
    <Text color={theme.warn} wrap="truncate-end">
      {NOT_SENT[said]}
    </Text>
  );
}
