// The fork takeover for a LangGraph bridge entry that applies state edits natively (the entry view's capability flag):
// state edits only, one row per channel (its name, from the checkpoint's state keys, and a JSON update), the node the
// update is written as, an optional reason, and Fork. A bridge graph's nodes are its own code, so node edits are not
// offered, and the panel says so. A channel in two rows is refused before anything is sent. A refusal is the server's own
// words. The new run opens when the fork starts.

import { useState, type ReactElement } from "react";
import type { StudioCheckpoint, StudioGraphDocument } from "@omega/studio-protocol/client";
import type { PanelProps } from "../app/registry.js";
import { useOptionalBreakpoints } from "../breakpoints/breakpoints-context.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { PanelFrame } from "../run/PanelFrame.js";
import { stepNumber } from "../graph/map-moment.js";
import { stepCheckpoints } from "../run/run-model.js";
import { INPUT_NODE } from "../run/checkpoint-writer.js";
import { stepLabel } from "./step-label.js";
import { channelsOf, currentOf, defaultAsNode, firstRow, stateEditRefusal, stateEditRequest, stateUpdates, type StateRow } from "./state-edit-fork.js";
import { rememberStateEdit } from "./state-edit-record.js";
import "./fork.css";

export function ForkStateEdit({ graph, run, readOnly, close, openRun, index, nodeId }: PanelProps & {
  readonly index: number; readonly nodeId: string;
}): ReactElement {
  const { connection } = useConnection();
  const breakpoints = useOptionalBreakpoints();
  const steps = run === undefined ? [] : stepCheckpoints(run);
  const checkpoint = steps[index];
  const nodes = (graph as StudioGraphDocument | undefined)?.nodes ?? [];
  const nodeIds = nodes.map((node) => node.id);
  // A step by its declared label where the graph has one, else its id in words.
  const label = (id: string) => stepLabel(graph as StudioGraphDocument | undefined, id);
  const asNodes = nodeIds.includes(nodeId) || nodeIds.length === 0 ? [...new Set([...nodeIds, nodeId])] : nodeIds;
  const [rows, setRows] = useState<readonly StateRow[]>(() => [firstRow(checkpoint)]);
  const writer = defaultAsNode(run?.view, checkpoint, nodeId);
  const [asNode, setAsNode] = useState(writer);
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | undefined>();
  const [starting, setStarting] = useState(false);
  const title = <><span className="panel-kicker">Fork</span> Edit state at step {checkpoint === undefined ? index + 1 : stepNumber(steps, index).step}</>;
  if (readOnly) return <PanelFrame title={title} close={close} testId="fork-panel"><p className="muted">Widen the window to fork or replay.</p></PanelFrame>;
  if (run === undefined || checkpoint === undefined) {
    return <PanelFrame title={title} close={close} testId="fork-panel"><p className="muted">This run has no step {index + 1}.</p></PanelFrame>;
  }
  const channels = channelsOf(checkpoint);
  const change = (key: number, next: Partial<StateRow>) => { setRows(rows.map((row) => (row.key === key ? { ...row, ...next } : row))); setProblem(undefined); };
  const send = () => {
    if (starting) return;
    const updates = stateUpdates(rows);
    if (!updates.ok) { setProblem(updates.problem); return; }
    setStarting(true);
    setProblem(undefined);
    const savedBreakpoints = breakpoints?.sendable();
    connection.call((api) => api.fork(run.runId, { ...stateEditRequest(checkpoint.id, updates.state, asNode, reason), ...(savedBreakpoints === undefined ? {} : { breakpoints: savedBreakpoints }) }, { background: true })).then(
      (answer) => {
        // The edited channels before and after, for the fork's lineage note; kept only once the answer holds the edit.
        const pick = (at: StudioCheckpoint | undefined) => Object.fromEntries(updates.state.flatMap(({ channel }) =>
          currentOf(at, channel) === undefined ? [] : [[channel, currentOf(at, channel)]]));
        const before = pick(checkpoint), after = pick(answer.run.checkpoints?.at(-1) as unknown as StudioCheckpoint | undefined);
        if (JSON.stringify(before) !== JSON.stringify(after)) rememberStateEdit(answer.run.id, { before, after });
        openRun?.(answer.run.id, answer.run.threadId);
      },
      (error: unknown) => { setStarting(false); setProblem(stateEditRefusal(error, connection.info)); }
    );
  };
  return (
    <PanelFrame title={title} close={close} testId="fork-panel">
      <div className="fork-panel" data-mode="state-edit">
        <p className="muted" data-testid="fork-bridge-note">A bridge graph's nodes are its own code, so only its state can be edited here.</p>
        <p className="muted" data-testid="fork-state-reducer-note">Each update is the value the channel's reducer receives, not a replacement: it is applied by the app's reducer on save, and the result is on the new run. A channel with no reducer replaces its value.</p>
        <datalist id="fork-channels">{channels.map((name) => <option key={name} value={name} />)}</datalist>
        {rows.map((row, at) => (
          <section className="fork-stage" aria-label={`State update ${at + 1}`} key={row.key} data-testid="fork-state-row">
            <label className="fork-reason">
              <span>Channel</span>
              <input type="text" list="fork-channels" value={row.channel} onChange={(event) => change(row.key, { channel: event.target.value })} data-testid="fork-state-channel" />
            </label>
            {currentOf(checkpoint, row.channel) !== undefined && <p className="muted" data-testid="fork-state-current">Current value: <code>{JSON.stringify(currentOf(checkpoint, row.channel))}</code></p>}
            <label className="fork-reason">
              <span>Update (JSON)</span>
              <textarea className="json-field" rows={4} value={row.text} onChange={(event) => change(row.key, { text: event.target.value })} data-testid="fork-state-update" />
            </label>
            {rows.length > 1 && <button type="button" className="link-button" onClick={() => setRows(rows.filter((item) => item.key !== row.key))} data-testid="fork-state-remove">Remove</button>}
          </section>
        ))}
        <button type="button" className="link-button" data-testid="fork-state-add"
          onClick={() => setRows([...rows, { key: Math.max(...rows.map((row) => row.key)) + 1, channel: "", text: "null" }])}>Edit another channel</button>
        <label className="fork-reason">
          <span>Step to edit</span>
          <select value={asNode} onChange={(event) => setAsNode(event.target.value)} data-testid="fork-as-node">
            {[...new Set([asNode, ...(writer === INPUT_NODE ? [INPUT_NODE] : []), ...asNodes])].map((id) => <option key={id} value={id}>{id === INPUT_NODE ? "Input" : label(id)}</option>)}
          </select>
        </label>
        <label className="fork-reason">
          <span>Reason <span className="muted">(optional)</span></span>
          <input type="text" value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} data-testid="fork-reason" />
        </label>
        {problem !== undefined && <p className="form-problem" role="alert" data-testid="fork-state-problem">{problem}</p>}
        <div className="fork-actions">
          <button type="button" className="button" data-variant="primary" aria-busy={starting} onClick={send} data-testid="fork-confirm">{starting ? "Forking…" : "Fork"}</button>
          <button type="button" className="button" data-variant="secondary" onClick={close} data-testid="fork-cancel">Cancel</button>
        </div>
      </div>
    </PanelFrame>
  );
}
