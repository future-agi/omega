import { useRef } from "react";
import { markOf, sameTexts } from "../file-marks.js";
import { onOwnSlashCommandsSet } from "./slash-newer-commands.js";

/** Between two looks that a key starts. */
const PAUSE_MS = 2_000;
/** Reading can lead to further places. After this many times in a row the next look goes on. */
const MOST_READS = 3;

/**
 * Reads something from the disk again when a person does something and one of its files has changed. The question is put
 * where nothing waits for the answer, so a slow drive holds no key, and one that does not answer leaves things as they
 * are. Nothing is asked while nobody does anything.
 */
export interface PlacesLook {
  /** Soon after another look this does nothing, unless it is for something that is `shown` now. */
  look(shown?: boolean): void;
  /** Reads again also without a change of a file. */
  renew(): void;
  stop(): void;
}

/** `read` reads at once and returns every file and folder that its result came from, also those that are missing. */
export function createPlacesLook(read: () => readonly string[]): PlacesLook {
  let places = read();
  let marks: readonly string[] | undefined;
  let askedAt = Number.NEGATIVE_INFINITY;
  let isAsking = false;
  let isWanted = false;
  let isStopped = false;

  const ask = async (): Promise<void> => {
    for (let reads = 0; reads < MOST_READS; reads += 1) {
      const now = await Promise.all(places.map(markOf)); // before the reading: what changes after it has another mark
      if (isStopped) return;
      if (marks !== undefined && sameTexts(marks, now)) return;
      const before = places;
      places = read();
      marks = sameTexts(before, places) ? now : undefined;
      if (marks !== undefined) return;
    }
  };
  const look = (shown = false): void => {
    if (isStopped) return;
    if (isAsking) {
      isWanted ||= shown; // what is under way may have read before that
      return;
    }
    const at = performance.now();
    if (!shown && at - askedAt < PAUSE_MS) return;
    askedAt = at;
    isAsking = true;
    void ask()
      .catch(() => undefined)
      .then(() => {
        isAsking = false;
        const isAgain = isWanted;
        isWanted = false;
        if (isAgain) look(true);
      });
  };
  look();
  return {
    look,
    renew: () => {
      marks = undefined;
      look(true);
    },
    stop: () => {
      isStopped = true;
    },
  };
}

/**
 * The look at the files that the list of `/` commands comes from: when somebody types, and at once when the list is about
 * to be shown.
 */
export function useCommandsLook(): {
  readonly start: (read: () => readonly string[]) => void;
  readonly stop: () => void;
  readonly look: (shown: boolean) => void;
  readonly typed: (text: string) => void;
} {
  const kept = useRef<ReturnType<typeof useCommandsLook>>(undefined);
  if (kept.current === undefined) {
    let places: PlacesLook | undefined;
    let endTelling: (() => void) | undefined;
    let isCommand = false;
    kept.current = {
      start: (read) => {
        kept.current?.stop();
        places = createPlacesLook(read);
        endTelling = onOwnSlashCommandsSet(() => places?.renew());
      },
      stop: () => {
        endTelling?.();
        places?.stop();
        places = undefined;
      },
      look: (shown) => places?.look(shown),
      typed: (text) => {
        const was = isCommand;
        isCommand = text.startsWith("/");
        places?.look(isCommand && !was);
      },
    };
  }
  return kept.current;
}
