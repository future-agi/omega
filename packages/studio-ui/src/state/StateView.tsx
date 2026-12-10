// The State tab of a step (UX spec §4.8, LG-089, LG-090, LG-041): the whole state at that step (its input,
// each node's output, the step records) in Pretty or JSON, and a detail level: Full, or Lifecycle (which
// node ran, how it ended, attempts and time, with every value left out). Both switches change only what is
// shown; the state was read once with the run. A state whose values hold generative UI messages (a `ui` key) lists them
// first: which component, which chat message it attaches to, and its props.

import type { ReactElement } from "react";
import type { StudioCheckpoint } from "@omega/studio-protocol/client";
import { parseStudioUiItem, type StudioUiMessage } from "../gen-ui/protocol.js";
import { NODE_STATUS_LOOK } from "../run/status.js";
import { StatusMark } from "../run/StatusMark.js";
import { formatDuration, stepLifecycle } from "./lifecycle.js";
import { TwoWaySwitch, ValueView, VIEW_OPTIONS, type SwitchOption, type ValueMode } from "./ValueView.js";
import { isRecord } from "../util/shared-guards.js";

export type DetailLevel = "full" | "lifecycle";
const DETAIL_OPTIONS: readonly [SwitchOption<DetailLevel>, SwitchOption<DetailLevel>] = [
  { value: "full", label: "Full" }, { value: "lifecycle", label: "Lifecycle" }
];

export interface StateViewProps {
  readonly checkpoint: StudioCheckpoint;
  readonly mode: ValueMode;
  readonly setMode: (mode: ValueMode) => void;
  readonly detail: DetailLevel;
  readonly setDetail: (detail: DetailLevel) => void;
}

export function StateView({ checkpoint, mode, setMode, detail, setDetail }: StateViewProps): ReactElement {
  return (
    <div className="inspect" data-testid="state-view" data-detail={detail} data-mode={mode}>
      <div className="inspect-tools">
        <TwoWaySwitch label="Detail" options={DETAIL_OPTIONS} value={detail} onChange={setDetail} testId="state-detail" />
        {detail === "full" && <TwoWaySwitch label="View" options={VIEW_OPTIONS} value={mode} onChange={setMode} testId="state-mode" />}
      </div>
      {detail === "full" && <StateUiList state={checkpoint.state} />}
      {detail === "full"
        ? <ValueView value={checkpoint.state} mode={mode} testId="state-value" empty="This step's state is empty." />
        : <LifecycleList checkpoint={checkpoint} />}
    </div>
  );
}

function LifecycleList({ checkpoint }: { readonly checkpoint: StudioCheckpoint }): ReactElement {
  const lifecycle = stepLifecycle(checkpoint);
  return (
    <div className="lifecycle" data-testid="state-lifecycle">
      <ol className="lifecycle-list">
        {lifecycle.steps.map((row, index) => (
          <li key={`${row.nodeId}:${index}`} className="lifecycle-row" data-node={row.nodeId} data-status={row.status}>
            <span className="lifecycle-node">{row.nodeId}</span>
            <StatusMark look={NODE_STATUS_LOOK[row.status]} compact />
            <span className="lifecycle-meta">
              {[formatDuration(row.durationMs), row.attempts !== undefined && row.attempts > 1 ? `attempt ${row.attempts}` : ""]
                .filter((part) => part !== "").join(" · ")}
            </span>
          </li>
        ))}
      </ol>
      <p className="panel-foot">
        {lifecycle.next.length > 0 ? `Next: ${lifecycle.next.join(", ")}` : "Nothing runs after this step."}
      </p>
    </div>
  );
}

/** The UI messages of a state's `ui` key (its `values`', for a bridge thread's state), in order; anything else is skipped. */
export function stateUiMessages(state: unknown): readonly StudioUiMessage[] {
  const values = isRecord(state) && Object.hasOwn(state, "values") && isRecord(state.values) ? state.values : state;
  const ui = isRecord(values) && Object.hasOwn(values, "ui") ? values.ui : undefined;
  if (!Array.isArray(ui)) return [];
  return (ui as readonly unknown[]).flatMap((value) => {
    const item = parseStudioUiItem(value);
    return item?.type === "ui" ? [item] : [];
  });
}

function StateUiList({ state }: { readonly state: unknown }): ReactElement | null {
  const items = stateUiMessages(state);
  if (items.length === 0) return null;
  return (
    <section className="state-ui" data-testid="state-ui" aria-label="Generative UI">
      <h3 className="section-title">Generative UI</h3>
      <ul className="state-ui-list">
        {items.map((item) => {
          const messageId = item.metadata.message_id;
          return (
            <li key={item.id} className="state-ui-item" data-testid="state-ui-item" data-ui-id={item.id}>
              <span className="state-ui-name">{item.name}</span>
              <span className="quiet state-ui-meta">
                <code>{item.id}</code>
                {typeof messageId === "string" && messageId !== "" ? <> under message <code>{messageId}</code></> : " after the chat"}
              </span>
              <code className="state-ui-props">{JSON.stringify(item.props)}</code>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

