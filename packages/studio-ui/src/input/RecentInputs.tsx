// "Recent inputs" under a JSON box (one concern): the inputs this graph was last run with, newest first, one click each to
// put one in the box. They come from this browser's recall list (recall.ts); a graph run only from the API has none.

import type { ReactElement } from "react";
import type { Json } from "../state/json-patch.js";
import { conversationName } from "./composer-shape.js";
import { recalledInputs, useRecallList } from "./recall.js";
import { isRecord } from "../util/shared-guards.js";

const SHOWN = 5;


/** One recent input as a short line: `topic refunds · depth 2` for an object, its JSON for anything else. */
export function recentLabel(value: Json): string {
  const text = isRecord(value)
    ? Object.entries(value).map(([key, item]) => `${key} ${typeof item === "string" ? item : JSON.stringify(item)}`).join(" · ")
    : JSON.stringify(value);
  return conversationName(text === "" ? "{}" : text, 48);
}

export function RecentInputs({ entryId, pick }: { readonly entryId: string; readonly pick: (value: Json) => void }): ReactElement | null {
  const inputs = recalledInputs(useRecallList(entryId)).slice(0, SHOWN);
  if (inputs.length === 0) return null;
  return (
    <div className="recent-inputs" role="group" aria-labelledby={`recent-inputs-${entryId}`}>
      <span id={`recent-inputs-${entryId}`} className="quiet recent-inputs-title" data-testid="recent-inputs-title">Recent inputs</span>
      {inputs.map((value, index) => (
        <button key={index} type="button" className="chip recent-input" data-testid="recent-input" title={JSON.stringify(value)} data-full={JSON.stringify(value, null, 2)} onClick={() => pick(value)}>
          {recentLabel(value)}
        </button>
      ))}
    </div>
  );
}
