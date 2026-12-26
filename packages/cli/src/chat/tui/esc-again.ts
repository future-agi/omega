import { useCallback, useEffect, useRef, useState } from "react";

/** What the first Esc in a message box with text says; the second one does it. */
export const ESC_AGAIN = "Esc again clears it";
/** How long the sentence stands, and with it what it promises. */
export const ESC_AGAIN_MS = 4_000;

export interface EscAgain {
  /** The sentence, while the next Esc clears the box. */
  readonly said: string | undefined;
  /** An Esc has come: whether it clears the box. The first one only says what the next one does. */
  readonly clears: () => boolean;
}

/**
 * One Esc must not take away what somebody has just written. The first one leaves the text alone, the second one clears it, while the
 * sentence stands and the text is the same: any other change of the text ends it.
 */
export function useEscAgain(draft: {
  readonly read: () => string;
  readonly subscribe: (listener: () => void) => () => void;
}): EscAgain {
  const about = useRef<string | undefined>(undefined);
  const [isSaid, setIsSaid] = useState(false);
  const rest = useCallback((): void => {
    about.current = undefined;
    setIsSaid(false);
  }, []);
  useEffect(() => {
    if (!isSaid) return undefined;
    const look = (): void => {
      if (draft.read() !== about.current) rest();
    };
    look(); // a letter can have come before the sentence was drawn
    const stop = draft.subscribe(look);
    const timer = setTimeout(rest, ESC_AGAIN_MS);
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [isSaid, draft, rest]);
  const clears = useCallback((): boolean => {
    const text = draft.read();
    if (about.current === text) {
      rest();
      return true;
    }
    about.current = text;
    setIsSaid(true);
    return false;
  }, [draft, rest]);
  return { said: isSaid ? ESC_AGAIN : undefined, clears };
}
