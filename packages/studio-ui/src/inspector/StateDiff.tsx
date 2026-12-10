import { useState, type ReactElement } from "react";
import type { StudioCheckpoint } from "@omega/studio-protocol/client";
import { diffState, type StateChange } from "./state-diff.js";
import { firstLines } from "./step-words.js";

export function StateDiff({ before, after }: {
  readonly before: StudioCheckpoint["state"] | undefined;
  readonly after: StudioCheckpoint["state"];
}): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const changes = diffState(before, after);
  if (changes === undefined) return <p className="quiet">No previous saved point to compare.</p>;
  if (changes.length === 0) return <p className="quiet">No state change in this step.</p>;
  return (
    <section className="step-view-part" data-testid="step-state-diff" aria-label="What changed">
      <h3 className="step-view-part-title"><button type="button" className="text-button" data-testid="state-diff-disclosure"
        aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>What changed in this step</button></h3>
      {expanded && changes.map((change) => (
        <div className="state-diff-row" data-testid="state-diff-row" key={change.key}>
          <p><code>{change.key}</code> · {change.kind}</p>
          <div className="state-diff-values">
            <StateValue name={change.key} label="Before" value={change.before} />
            <StateValue name={change.key} label="After" value={change.after} />
          </div>
        </div>
      ))}
    </section>
  );
}

function StateValue({ name, label, value }: {
  readonly name: string; readonly label: string; readonly value: StateChange["before"];
}): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const text = value === undefined ? "Not present" : JSON.stringify(value, null, 2);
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
