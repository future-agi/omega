// The reasoning effort the next run or message uses, per entry: one concern. Chat's bar and Graph's Run settings share one
// choice, remembered per entry in this browser as the model beside it is (presets/useModelChoice.ts); a run on a model that
// takes no effort sends none.

import { useCallback, useSyncExternalStore } from "react";
import type { StudioReasoningEffort } from "@omega/studio-protocol/client";
import { REASONING_EFFORT_CHOICES } from "./run-options.js";

const KEY = (entryId: string) => `omega-studio-effort:${entryId}`;
/** The choice per entry for this page's life ("" for none), also when the browser keeps no storage. */
const choices = new Map<string, string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readEffort(entryId: string): StudioReasoningEffort | undefined {
  let kept = choices.get(entryId);
  if (kept === undefined)
    try {
      kept = window.localStorage.getItem(KEY(entryId)) ?? "";
    } catch {
      kept = "";
    }
  return REASONING_EFFORT_CHOICES.map(({ value }) => value).find(
    (value): value is StudioReasoningEffort => value !== "" && value === kept,
  );
}

export function useEffortChoice(
  entryId: string,
): readonly [
  StudioReasoningEffort | undefined,
  (effort: StudioReasoningEffort | undefined) => void,
] {
  const effort = useSyncExternalStore(
    subscribe,
    () => readEffort(entryId),
    () => undefined,
  );
  const choose = useCallback(
    (next: StudioReasoningEffort | undefined) => {
      choices.set(entryId, next ?? "");
      try {
        window.localStorage.setItem(KEY(entryId), next ?? "");
      } catch {
        /* a per-viewer convenience; fine without */
      }
      for (const listener of [...listeners]) listener();
    },
    [entryId],
  );
  return [effort, choose];
}
