// "Ran on an older graph · N nodes changed" in the run bar (UX spec §4.6, copy deck): shown only for a run
// whose entry's code changed since it started. The words open the list of nodes that changed.

import { useState, type ReactElement } from "react";
import { useRunDrift } from "./useRunDrift.js";
import "./drift.css";

export function OlderGraphNote({ runId, status }: { readonly runId: string | undefined; readonly status: string | undefined }): ReactElement | null {
  const drift = useRunDrift(runId, status);
  const [open, setOpen] = useState(false);
  if (drift === undefined || drift.runId !== runId || drift.graph !== "older" || drift.label === null) return null;
  const groups = [["Changed", drift.changedNodes], ["Removed", drift.removedNodes], ["Added", drift.addedNodes]] as const;
  return (
    <span className="drift-note">
      <button type="button" className="link-button drift-note-button" data-testid="older-graph" aria-expanded={open}
        onClick={() => setOpen((value) => !value)}>
        {drift.label}
      </button>
      {open && (
        <span className="drift-list" data-testid="older-graph-nodes">
          {groups.filter(([, nodes]) => nodes.length > 0).map(([label, nodes]) => (
            <span key={label}>{label}: {nodes.map((node, index) => <span key={node}>{index > 0 && ", "}<code>{node}</code></span>)}</span>
          ))}
        </span>
      )}
    </span>
  );
}
