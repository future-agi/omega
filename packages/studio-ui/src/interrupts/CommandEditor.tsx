// The LangGraph Command beside a resume answer (bridge entries only): one concern, controlled. Each goto entry is a
// node of the graph by name; update is an object (JSON). Where the entry advertises them (`sendPairs`), a goto entry
// may instead be "Send to a node with input" (the node and its input as JSON), and update may be key-value pairs, kept
// in order, where a key may repeat because LangGraph applies them in order. Nothing is offered that the server would
// refuse. What it builds is command-input.ts's; this only edits the draft.

import type { ReactElement } from "react";
import type { CommandDraft, GotoDraft, PairDraft } from "./command-input.js";

export interface CommandEditorProps {
  readonly id: string;
  /** The nodes goto can name; none offers no goto. */
  readonly nodes: readonly string[];
  /** The entry takes Send targets and update pairs (`commandInput: "send-pairs-v1"`, command-input.ts). */
  readonly sendPairs: boolean;
  readonly draft: CommandDraft;
  readonly onChange: (next: CommandDraft) => void;
}

const replaced = <T,>(list: readonly T[], index: number, next: T): T[] => list.map((item, at) => (at === index ? next : item));
const removed = <T,>(list: readonly T[], index: number): T[] => list.filter((_, at) => at !== index);

export function CommandEditor({ id, nodes, sendPairs, draft, onChange }: CommandEditorProps): ReactElement {
  const setGoto = (index: number, next: GotoDraft) => onChange({ ...draft, goto: replaced(draft.goto, index, next) });
  const setRow = (index: number, next: PairDraft) => onChange({ ...draft, rows: replaced(draft.rows, index, next) });
  return (
    <fieldset className="command-editor" data-testid="command-editor">
      <legend className="field-label">LangGraph Command <span className="field-optional">(optional)</span></legend>
      {nodes.length > 0 && (
        <div className="command-part">
          <p className="field-label">Go to</p>
          {draft.goto.map((entry, index) => (
            <div key={index} className="command-row">
              {sendPairs && <select className="select" aria-label={`Go to ${entry.node} by name or send it an input`} value={entry.send ? "send" : "node"} data-testid="command-goto-kind"
                onChange={(event) => setGoto(index, { ...entry, send: event.target.value === "send" })}>
                <option value="node">Node</option>
                <option value="send">Send to a node with input</option>
              </select>}
              <select className="select" aria-label={`Node to go to (entry ${index + 1})`} value={entry.node} data-testid="command-goto-node"
                onChange={(event) => setGoto(index, { ...entry, node: event.target.value })}>
                {nodes.map((node) => <option key={node} value={node}>{node}</option>)}
              </select>
              {sendPairs && entry.send && (
                <textarea id={`${id}-arg-${index}`} aria-label={`Input sent to ${entry.node} (JSON)`} className="decision-raw json-field" rows={2}
                  value={entry.arg} data-testid="command-goto-arg"
                  onChange={(event) => setGoto(index, { ...entry, arg: event.target.value })} />
              )}
              <button type="button" className="link-button" aria-label={`Remove go to ${entry.node} (entry ${index + 1})`} data-testid="command-goto-remove"
                onClick={() => onChange({ ...draft, goto: removed(draft.goto, index) })}>Remove</button>
            </div>
          ))}
          <button type="button" className="link-button" data-testid="command-goto-add"
            onClick={() => onChange({ ...draft, goto: [...draft.goto, { send: false, node: nodes[0]!, arg: "" }] })}>Add a node to go to</button>
          {draft.goto.length > 0 && <p className="muted" data-testid="command-goto-words">The graph's own next step runs too, beside the nodes you name.</p>}
        </div>
      )}
      <div className="command-part">
        <p className="field-label">Update</p>
        {sendPairs && (
          <button type="button" className="link-button" data-testid="command-update-mode"
            onClick={() => onChange({ ...draft, pairs: !draft.pairs })}>{draft.pairs ? "Object" : "Key-value pairs"}</button>
        )}
        {sendPairs && draft.pairs
          ? (
            <>
              {draft.rows.map((row, index) => (
                <div key={index} className="command-row">
                  <input type="text" className="text-field" aria-label={`Key (pair ${index + 1})`} value={row.key} data-testid="command-update-key"
                    onChange={(event) => setRow(index, { ...row, key: event.target.value })} />
                  <textarea aria-label={`Value for ${row.key === "" ? "this key" : row.key} (JSON)`} className="decision-raw json-field" rows={1}
                    value={row.value} data-testid="command-update-value" onChange={(event) => setRow(index, { ...row, value: event.target.value })} />
                  <button type="button" className="link-button" aria-label={`Remove pair ${index + 1}${row.key === "" ? "" : ` (${row.key})`}`} data-testid="command-update-remove"
                    onClick={() => onChange({ ...draft, rows: removed(draft.rows, index) })}>Remove</button>
                </div>
              ))}
              <button type="button" className="link-button" data-testid="command-update-add"
                onClick={() => onChange({ ...draft, rows: [...draft.rows, { key: "", value: "" }] })}>Add a pair</button>
            </>
          )
          : (
            <textarea id={`${id}-update`} aria-label="Update (JSON object)" className="decision-raw json-field" rows={3} value={draft.object}
              placeholder="{}" data-testid="command-update-object" onChange={(event) => onChange({ ...draft, object: event.target.value })} />
          )}
      </div>
    </fieldset>
  );
}
