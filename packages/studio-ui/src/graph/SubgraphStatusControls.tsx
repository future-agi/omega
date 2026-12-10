import type { ReactElement } from "react";
import type { SubgraphStatus } from "./subgraph-status.js";

// A map's items read "Item 2 of 3"; a bridged subgraph's calls (more than one `name[k]` seen) read "Call 2 of 3".

export function SubgraphStatusControls({ state, onSelect }: {
  readonly state: SubgraphStatus; readonly onSelect: (item: number) => void;
}): ReactElement | null {
  if (state.count < 2 && state.note === undefined) return null;
  return (
    <div style={{ margin: "8px 16px" }}>
      {state.count > 1 && <select aria-label={state.calls === true ? "Subgraph call" : "Subgraph item"} value={state.item} onChange={(event) => onSelect(Number(event.currentTarget.value))}>
        {Array.from({ length: state.count }, (_, item) => <option key={item} value={item}>{`${state.calls === true ? "Call" : "Item"} ${item + 1} of ${state.count}`}</option>)}
      </select>}
      {state.note !== undefined && <p className="quiet" role="status">{state.note}</p>}
    </div>
  );
}
