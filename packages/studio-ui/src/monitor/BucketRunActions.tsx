import { Fragment, type ReactElement } from "react";
import { groupStroke } from "./LineChart.js";
import type { MonitorBy, MonitorSplitGroup } from "./monitor-model.js";
import { RUN_LIST_LOADING_REASON, runListDescription } from "./RunListNote.js";

/** Separate controls: a tooltip describes the point but does not contain interactive elements. */
export function BucketRunActions({ narrow, showErrors, by, only, groups, loading, open }: {
  readonly narrow: boolean; readonly showErrors: boolean; readonly by: MonitorBy; readonly only: string | null;
  readonly groups: readonly MonitorSplitGroup[]; readonly loading: boolean;
  readonly open: (key: string | null, errorsOnly: boolean, opener: HTMLButtonElement) => void;
}): ReactElement {
  const row = { display: "flex", flexWrap: "wrap", gap: 6, minWidth: 0 } as const;
  const style = { minHeight: narrow ? 44 : 32, height: "auto", whiteSpace: "normal", maxWidth: "100%", overflowWrap: "anywhere" } as const;
  const action = (errorsOnly: boolean, group?: MonitorSplitGroup) => {
    const key = group?.key ?? only;
    const kind = errorsOnly ? "errors" : "runs";
    const blocked = errorsOnly && by === "status" && key !== null && key !== "failed" && key !== "interrupted";
    const words = group !== undefined ? `View ${kind} for ${group.label}` : `View${key === null ? " all" : ""} ${kind} in this bucket`;
    return <button type="button" className="button" data-variant="secondary" data-testid={`monitor-bucket-${group === undefined ? "" : "group-"}${kind}`}
      style={loading || !blocked ? style : { ...style, cursor: "not-allowed" }} disabled={loading || blocked} aria-describedby={runListDescription(loading)}
      title={loading ? RUN_LIST_LOADING_REASON : blocked ? "Only failed and interrupted runs count as errors." : undefined}
      onClick={(event) => open(key, errorsOnly, event.currentTarget)}>
      {group !== undefined && <svg width="18" height="8" viewBox="0 0 18 8" aria-hidden="true" focusable="false" style={{ flex: "none" }}>
        <line x1="1" x2="17" y1="4" y2="4" style={{ ...groupStroke(group.colour), strokeWidth: 2, strokeLinecap: "round" }} />
      </svg>}
      <span style={{ minWidth: 0 }}>{words}</span>
    </button>;
  };
  return <div role="group" aria-label="Run lists for the selected bucket" style={{ display: "grid", gap: 6, minWidth: 0 }}>
    <div style={row}>{action(false)}{showErrors && action(true)}</div>
    {groups.length > 0 && <div style={row}>{groups.map((group) => <Fragment key={group.key}>
      {action(false, group)}{showErrors && action(true, group)}
    </Fragment>)}</div>}
  </div>;
}
