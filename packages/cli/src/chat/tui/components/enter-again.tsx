import { Text } from "ink";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { WithTheme } from "../types.js";

const SAID_MS = 4_000;

export interface EnterAgain {
  readonly said: boolean;
  readonly say: () => void;
  readonly end: () => void;
}

/** Says for a moment that an Enter did not send the message, because it came right behind the answer to a question. */
export function useEnterAgain(): EnterAgain {
  const [said, setSaid] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const say = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaid(false), SAID_MS);
    setSaid(true);
  }, []);
  const end = useCallback(() => {
    clearTimeout(timer.current);
    setSaid(false);
  }, []);
  return { said, say, end };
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
  if (!waits || !said) return null;
  return (
    <Text color={theme.warn} wrap="truncate-end">
      {"your message was not sent yet: press Enter again"}
    </Text>
  );
}
