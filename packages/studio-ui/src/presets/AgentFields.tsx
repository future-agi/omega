// One agent's settings in the settings editor (STUDIO-10X §6.11 "Settings for a node"): its model, instructions and
// tools, each box empty for "as written" with what the source gives it beside the label. An agent with several agents
// shows one of these per agent, named as the map names its step ("Draft reply"), so each is set where it is listed.

import type { ReactElement } from "react";
import type { StudioPresetAgentOption } from "@omega/studio-protocol/client";
import type { AgentDraft } from "./preset-form.js";

export interface AgentFieldsProps {
  readonly agent: StudioPresetAgentOption;
  /** The step's name on the map ("Draft reply"); absent for an agent with one agent (the sheet's own title says it). */
  readonly name?: string;
  readonly draft: AgentDraft;
  /** The tools a setting may give it (its own). */
  readonly allowed: readonly string[];
  readonly set: (patch: Partial<AgentDraft>) => void;
}

export function AgentFields({ agent, name, draft, allowed, set }: AgentFieldsProps): ReactElement {
  const fields = (
    <>
      <label className="preset-field"><span>Model <span className="quiet">· as written: {agent.model}</span></span>
        <input className="filter" value={draft.model} placeholder={agent.model} onChange={(event) => set({ model: event.target.value })}
          data-testid="preset-model" data-node-id={agent.nodeId} />
      </label>
      <label className="preset-field"><span>Instructions <span className="quiet">· empty keeps the agent's own</span></span>
        <textarea className="chat-field" rows={4} value={draft.instructions} placeholder={agent.instructions}
          onChange={(event) => set({ instructions: event.target.value })} data-testid="preset-instructions" data-node-id={agent.nodeId} />
      </label>
      {allowed.length > 0 && (
        <fieldset className="preset-tools" data-testid="preset-tools" data-node-id={agent.nodeId}>
          <legend>Tools</legend>
          <label><input type="checkbox" checked={draft.tools === null} onChange={(event) => set({ tools: event.target.checked ? null : [...allowed] })}
            data-testid="preset-tools-all" /> All the agent's tools</label>
          {draft.tools !== null && allowed.map((tool) => (
            <label key={tool}><input type="checkbox" checked={draft.tools!.includes(tool)} data-testid="preset-tool" data-tool={tool}
              onChange={(event) => set({ tools: toggled(draft.tools!, tool, event.target.checked) })} /> {tool}</label>
          ))}
        </fieldset>
      )}
    </>
  );
  if (name === undefined) return fields;
  return (
    <fieldset className="preset-agent" data-testid="preset-agent" data-node-id={agent.nodeId}>
      <legend className="preset-agent-name">{name}</legend>
      {fields}
    </fieldset>
  );
}

function toggled(tools: readonly string[], tool: string, on: boolean): string[] {
  return on ? [...tools, tool] : tools.filter((item) => item !== tool);
}
