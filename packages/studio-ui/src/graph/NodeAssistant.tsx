// The assistant a graph's agent node runs with, inside its card: only the node that is the entry's single changeable agent
// carries it, and it follows the chosen assistant (the graph's own, or a saved one with its version). One quiet line names
// the assistant; under it, the instructions that agent runs with (the chosen assistant's, else the code's own, as an emptied
// box means): their first two lines at rest, each cut short, the whole of them one hover away, and Show all opens every
// line on the card (Show less closes it). Nothing is clipped at rest without Show all beside it.

import { createContext, useContext, useState, type MouseEvent, type ReactElement } from "react";
import type { StudioGraphNode } from "@omega/studio-protocol/client";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { ownLabel } from "../presets/assistant-words.js";
import { changeableAgentOf, hasOneAgent, settingsDraftOf } from "../presets/node-settings.js";
import { usePresets } from "../presets/usePresets.js";
import { knownAgentName } from "../story/agent-name.js";

/** At rest the row shows this many lines of the instructions, each cut to INSTRUCTION_CHARS characters (about one card line). */
const INSTRUCTION_LINES = 2;
const INSTRUCTION_CHARS = 48;

/**
 * Whose instructions are open on the map, held by the Canvas so the map lays the cards out again when one opens or
 * closes (slot-heights.ts), as it does for a failed step's error. Without it (a card drawn on its own) each row keeps its own.
 */
export interface InstructionsOpen {
  readonly open: ReadonlySet<string>;
  readonly toggle: (nodeId: string) => void;
}
export const InstructionsOpenContext = createContext<InstructionsOpen | undefined>(undefined);

/** Draws nothing where no connection is mounted (a card drawn on its own). */
export function NodeAssistant({ entryId, node }: { readonly entryId: string; readonly node: StudioGraphNode }): ReactElement | null {
  if (useOptionalConnection() === undefined || node.kind !== "agent" || node.depth > 0) return null;
  return <AssistantLine entryId={entryId} nodeId={node.id} />;
}

function AssistantLine({ entryId, nodeId }: { readonly entryId: string; readonly nodeId: string }): ReactElement | null {
  const { catalog, chosen, version } = usePresets(entryId);
  const agent = changeableAgentOf(catalog, nodeId);
  if (!hasOneAgent(catalog) || agent === undefined) return null;
  const words = `Agent: ${chosen === null ? ownLabel(entryId, knownAgentName(entryId)) : `${chosen.name} (v${version ?? chosen.activeVersion})`}`;
  const config = chosen?.versions.find((item) => item.version === (version ?? chosen.activeVersion))?.config ?? {};
  // An emptied instructions box is the code's own instructions (node-settings.ts settledDraft).
  const set = settingsDraftOf(config, nodeId, agent, true).instructions.trim();
  const instructions = set === "" ? agent.instructions.trim() : set;
  return (
    <>
      <span className="map-assistant" data-testid="node-assistant" title={words}>{words}</span>
      <InstructionsRow nodeId={nodeId} text={instructions} />
    </>
  );
}

/** The first lines of `text` as the row shows them at rest, or undefined when the whole text already fits. */
export function instructionsPreview(text: string): string | undefined {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
  const shown = lines.slice(0, INSTRUCTION_LINES).map((line) => line.length > INSTRUCTION_CHARS ? `${line.slice(0, INSTRUCTION_CHARS - 1).trimEnd()}…` : line);
  return lines.length > INSTRUCTION_LINES || shown.some((line, index) => line !== lines[index]) ? shown.join("\n") : undefined;
}

function InstructionsRow({ nodeId, text }: { readonly nodeId: string; readonly text: string }): ReactElement {
  const shared = useContext(InstructionsOpenContext);
  const [own, setOwn] = useState(false);
  const open = shared === undefined ? own : shared.open.has(nodeId);
  if (text === "") return <span className="map-instructions-block"><span className="map-instructions" data-testid="node-instructions">Instructions: none</span></span>;
  const preview = instructionsPreview(text);
  const toggle = (event: MouseEvent) => { event.stopPropagation(); if (shared === undefined) setOwn((was) => !was); else shared.toggle(nodeId); };
  return (
    <span className="map-instructions-block">
      <span className={open ? "map-instructions open" : "map-instructions"} data-testid="node-instructions" title={text}>
        <span className="map-instructions-label">Instructions: </span>{open || preview === undefined ? text : preview}
      </span>
      {preview !== undefined && (
        <button type="button" className="map-instructions-more nodrag" data-testid="node-instructions-more" aria-expanded={open} onClick={toggle}
          aria-label={open ? "Show less of the instructions" : "Show all of the instructions"}>
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </span>
  );
}
