// When a test run started, as its rows, Compare with and its results say it: one concern, pure. Test runs of one set and setting
// have one name, so the time tells them apart; two of the same minute are told apart by their seconds.

import type { StudioExperimentSummary } from "@omega/studio-protocol/client";
import { whenWords } from "../app/when-words.js";
import { exactTime } from "../threads/history-words.js";

type Started = Pick<StudioExperimentSummary, "id" | "name" | "createdAt">;

/** "3:09 AM" today, "Dec 26, 3:09 AM" before; with the seconds when another of `all` has the same name and words. */
export function startedWords(
  run: Started,
  all: readonly Started[],
  now: number = Date.now(),
): string {
  const at = (iso: string) => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? whenWords(ms, now) : iso;
  };
  const words = at(run.createdAt);
  const twin = all.some(
    (other) => other.id !== run.id && other.name === run.name && at(other.createdAt) === words,
  );
  return twin && words !== run.createdAt ? exactTime(Date.parse(run.createdAt)) : words;
}
