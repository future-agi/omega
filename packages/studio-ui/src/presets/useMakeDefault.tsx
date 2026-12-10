// Make default for the assistant choice, shared by the chat bar's picker and the composer's select: the button (drawn disabled, with its
// reason, on the assistant that is already the default) and the words about what it did or why it could not.

import { useState, type ReactElement } from "react";
import { ALREADY_DEFAULT_WORDS, defaultDone, defaultProblem } from "./assistant-words.js";
import type { usePresets } from "./usePresets.js";

export interface MakeDefault {
  /** The button. */
  readonly button: ReactElement;
  /** The problem, when Make default was refused. */
  readonly problem: ReactElement | null;
  /** What Make default just did, in words (undefined until it has). */
  readonly done: string | undefined;
  /** Forget what it just did (the choice changed). */
  readonly clear: () => void;
}

export function useMakeDefault(entryId: string, entryName: string | undefined, presets: ReturnType<typeof usePresets>): MakeDefault {
  const [problem, setProblem] = useState<string | undefined>();
  const [done, setDone] = useState<string | undefined>();
  const catalog = presets.catalog;
  const defaultId = catalog !== undefined && catalog.presets.some((preset) => preset.id === catalog.defaultPresetId) ? catalog.defaultPresetId : null;
  const chosenId = presets.chosen?.id ?? null;
  const already = chosenId === defaultId;
  const refused = presets.refused?.["default"];
  const make = () => {
    setProblem(undefined);
    setDone(undefined);
    const name = presets.chosen?.name ?? null;
    presets.write((api) => api.setDefaultPreset(entryId, chosenId)).then(
      () => setDone(defaultDone(entryId, name, entryName)),
      (error: unknown) => setProblem(defaultProblem(error))
    );
  };
  return {
    button: (
      // Refused by the caller's role: the one refusal style (theme/studio.css), the reason in words under the label, since a title
      // shows on no phone.
      <button type="button" className={refused === undefined ? "link-button" : "link-button menu-refused"} data-testid="preset-make-default" onClick={make}
        disabled={already || refused !== undefined} aria-disabled={refused === undefined ? undefined : true} title={already ? ALREADY_DEFAULT_WORDS : refused}>
        Make default{refused !== undefined && <span className="quiet refused-note">{refused}</span>}</button>
    ),
    problem: problem === undefined ? null : <span className="problem" role="alert" data-testid="preset-default-problem">{problem}</span>,
    done,
    clear: () => setDone(undefined)
  };
}
