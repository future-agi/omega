// The page a switched key reloads into says once, in the caller chip's polite live region, who it is signed in as (key-switched.ts).
// Its own chunk, loaded only on that page (CallerChip), so the first load carries none of it. The chip draws the region empty from the
// start and this fills it, so it is announced; the words clear after a while, and for good once the chip opens.

import { useEffect, useState } from "react";
import type { StudioCaller } from "@omega/studio-protocol/client";
import { signedInWords } from "./caller-words.js";
import { takeSwitched } from "./key-switched.js";

/** "Now signed in as Ada", "Now signed in with API key: CI". */
const switchedWords = (caller: StudioCaller): string => `Now s${signedInWords(caller).slice(1)}`;

export function KeySwitchedNote({ caller, open, say }: {
  readonly caller: StudioCaller | null; readonly open: boolean; readonly say: (words: string) => void;
}): null {
  const [said, setSaid] = useState(false);
  // The flag is taken once: a second run of this effect (StrictMode) finds it gone and leaves the words as they are.
  useEffect(() => { if (takeSwitched()) setSaid(true); }, []);
  useEffect(() => {
    if (!said) return;
    const timer = setTimeout(() => setSaid(false), 8000);
    return () => clearTimeout(timer);
  }, [said]);
  useEffect(() => { if (open) setSaid(false); }, [open]);
  const words = said && !open && caller !== null ? switchedWords(caller) : "";
  useEffect(() => { say(words); }, [say, words]);
  return null;
}
