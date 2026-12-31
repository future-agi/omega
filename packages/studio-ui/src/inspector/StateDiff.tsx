import { useEffect, useRef, useState, type ReactElement } from "react";
import type { StudioCheckpoint } from "@omega/studio-protocol/client";
import { diffJson, readablePath, type Json, type StateChange } from "../state/json-patch.js";
import { firstLines } from "./step-words.js";

/** What each kind of change says, and the sides of it that hold a value. */
const WORDS: Readonly<Record<StateChange["op"], string>> = { add: "Added", remove: "Removed", replace: "Changed" };

/** What a step changed in the run's state: one row for each value that was added, removed or changed, however deep it lies. With changes it is shown only once opened (`shown`, from the step's ⋯ menu); without any it says so. */
export function StateDiff({ before, after, shown }: {
  readonly before: StudioCheckpoint["state"] | undefined;
  readonly after: StudioCheckpoint["state"];
  readonly shown: boolean;
}): ReactElement | null {
  // Opened from the menu at the top of the step, it stands under all the rest: the reader is taken to it.
  const title = useRef<HTMLHeadingElement>(null);
  const was = useRef(shown);
  useEffect(() => {
    if (shown && !was.current) {
      title.current?.focus({ preventScroll: true });
      title.current?.scrollIntoView({ block: "start" });
    }
    was.current = shown;
  }, [shown]);
  if (before === undefined) return <p className="quiet">No previous saved point to compare.</p>;
  const changes = diffJson(before as Json, after as Json);
  if (changes.length === 0) return <p className="quiet">No state change in this step.</p>;
  if (!shown) return null;
  return (
    <section className="step-view-part" data-testid="step-state-diff" aria-label="What changed">
      <h3 className="step-view-part-title" tabIndex={-1} ref={title} data-testid="state-diff-title">What changed in this step</h3>
      {changes.map((change) => {
        const name = readablePath(change.path);
        return (
          <div className="state-diff-row" data-testid="state-diff-row" data-op={change.op} key={change.path}>
            <p><code title={change.path}>{name}</code> · {WORDS[change.op]}</p>
            <div className="state-diff-values">
              {change.op !== "add" && <StateValue name={name} label="Before" value={change.before} />}
              {change.op !== "remove" && <StateValue name={name} label="After" value={change.after} />}
            </div>
          </div>
        );
      })}
    </section>
  );
}

function StateValue({ name, label, value }: {
  readonly name: string; readonly label: string; readonly value: Json;
}): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const text = JSON.stringify(value, null, 2);
  const { head, more } = firstLines(text, 10);
  return (
    <div className="step-view-said">
      <p className="step-view-label quiet">{label}</p>
      <pre className="value step-view-raw-record" data-testid="state-diff-value" aria-label={`${label} ${name}`}>{expanded ? text : head}</pre>
      {more && <button type="button" className="text-button" data-testid="state-diff-toggle" aria-expanded={expanded}
        aria-label={`${expanded ? "Show less" : "Show all"} ${label.toLowerCase()} ${name}`} onClick={() => setExpanded(!expanded)}>{expanded ? "Show less" : "Show all"}</button>}
    </div>
  );
}
