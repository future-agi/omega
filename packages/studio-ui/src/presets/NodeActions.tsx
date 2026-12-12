// What a node's card on the map offers to change (STUDIO-10X §6.5, LangGraph Studio's node gear and beyond it): one
// concern. An agent's card carries a gear that opens Settings for that node; the selected card also carries Code,
// which opens the node's own code. Both sit under the card's bottom edge, clear of its border, and both are
// part of the card (graph nodes are content, calm rule 14). The page says through this scope which nodes have settings
// and whether this omega dev edits code; a missing capability leaves the control out (rule 5), never greyed.

import { createContext, useContext, type MouseEvent, type ReactElement } from "react";
import type { StudioGraphNode } from "@omega/studio-protocol/client";
import { nodeName } from "../graph/node-words.js";
import { GearMark } from "./NodeGear.js";
import { useCallerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import "./presets.css";

export interface NodeActionsValue {
  /** Opens Settings for an agent node; absent: no settings here (no presets capability). */
  readonly settings?: (nodeId: string) => void;
  /** Whether a node runs an agent a setting can change. */
  readonly hasSettings: (nodeId: string) => boolean;
  /** Opens a node's code; absent: this server does not edit code (no source-edit capability) or entry is bridged. */
  readonly code?: (nodeId: string) => void;
  /** Visible reason when code editing is not available in Studio for this entry (e.g. Python bridge source). */
  readonly codeReason?: string | undefined;
}

const NodeActionsContext = createContext<NodeActionsValue | undefined>(undefined);
export const NodeActionsScope = NodeActionsContext.Provider;

/** Kinds whose code is the project's own (a tool, an agent, a decision's conditions, a wait): not input or output. */
const CODED: ReadonlySet<string> = new Set(["agent", "tool", "decision", "wait", "approval", "workflow", "map"]);

const stop = (action: () => void) => (event: MouseEvent) => { event.stopPropagation(); action(); };

export function NodeCardActions({ node, selected }: { readonly node: StudioGraphNode; readonly selected: boolean }): ReactElement | null {
  const actions = useContext(NodeActionsContext);
  // Code is off, with the reason, for a caller the server's list refuses it (operator-only on omega serve): the one refused-control
  // look (presets.css), and the reason in words on its own line under the chip, never beside it running over the card's edge.
  const codeRefused = useCallerRefusal("source:read");
  if (actions === undefined || node.depth > 0) return null;
  const gear = actions.settings !== undefined && node.kind === "agent" && actions.hasSettings(node.id);
  const code = actions.code !== undefined && selected && CODED.has(node.kind);
  const bridgeCodeNote = !code && actions.codeReason !== undefined && selected && node.kind !== "input" && node.kind !== "output";
  if (!gear && !code && !bridgeCodeNote) return null;
  const name = nodeName(node);
  return (<>
    {(code || gear) && (
      <span className="node-actions nodrag nopan">
        {code && (
          <span className="refused-control">
            <button type="button" className="node-action" aria-label={`Edit the code of ${name}${codeRefused === null ? "" : `: ${codeRefused}`}`}
              title={codeRefused ?? `Edit the code of ${name}`} disabled={codeRefused !== null} data-refused={codeRefused === null ? undefined : true}
              onClick={stop(() => actions.code!(node.id))} data-testid="node-code">
              <CodeMark /> Code
            </button>
          </span>
        )}
        {gear && (
          <button type="button" className="node-action" aria-label={`Settings for ${name}`} title={`Settings for ${name}`}
            onClick={stop(() => actions.settings!(node.id))} data-testid="node-gear-open">
            <GearMark />
          </button>
        )}
      </span>
    )}
    {/* A refused Code's reason is the card's own last line, inside its border: under the card it would cross the edges leaving it. */}
    {code && <RefusedNote reason={codeRefused} className="refused-line node-code-refused" />}
    {bridgeCodeNote && <RefusedNote reason={actions.codeReason ?? null} className="refused-line node-code-refused" />}
  </>);
}

function CodeMark(): ReactElement {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
      <path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5" />
    </svg>
  );
}
