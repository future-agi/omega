// Reading levels (STUDIO-10X §6.4): one concern. Answers (inputs, cards and answers; step groups folded), Steps (every
// group open, each tool call with its arguments and a short result) and Raw (each turn as its event stream, the only
// level that shows ids). `d` cycles them. The level is remembered per agent in this browser as a convenience only:
// storage may be missing or refuse (a private window), and the page reads and writes it inside try/catch.

import { useCallback, useState } from "react";

export type ReadingLevel = "answers" | "steps" | "raw";
export const READING_LEVELS: readonly ReadingLevel[] = ["answers", "steps", "raw"];
export const LEVEL_WORD: Readonly<Record<ReadingLevel, string>> = { answers: "Answers", steps: "Steps", raw: "Raw" };

const KEY = (entryId: string) => `omega-studio-reading-level:${entryId}`;

export function nextLevel(level: ReadingLevel): ReadingLevel {
  return READING_LEVELS[(READING_LEVELS.indexOf(level) + 1) % READING_LEVELS.length]!;
}

export function readLevel(entryId: string, storage: Pick<Storage, "getItem"> | undefined): ReadingLevel {
  try {
    const value = storage?.getItem(KEY(entryId));
    return (READING_LEVELS as readonly string[]).includes(value ?? "") ? value as ReadingLevel : "answers";
  } catch { return "answers"; }
}

export function writeLevel(entryId: string, level: ReadingLevel, storage: Pick<Storage, "setItem"> | undefined): void {
  try { storage?.setItem(KEY(entryId), level); } catch { /* a convenience only */ }
}

function browserStorage(): Storage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch { return undefined; }
}

/** The agent's reading level, remembered in this browser when it can be. */
export function useReadingLevel(entryId: string): readonly [ReadingLevel, (level: ReadingLevel) => void] {
  const [level, setLevelState] = useState<ReadingLevel>(() => readLevel(entryId, browserStorage()));
  const setLevel = useCallback((next: ReadingLevel) => { setLevelState(next); writeLevel(entryId, next, browserStorage()); }, [entryId]);
  return [level, setLevel] as const;
}
