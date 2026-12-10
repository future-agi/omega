// The tracing project the next chat messages go to, in the chat bar's Run settings beside the assistant and the model, labelled "Next runs go
// to" so it reads apart from the "Recorded in" line of the reply on screen (that run's own project): "No project" or one
// of the caller's projects by name. When the read finds no projects, it shows "No project" and a link to the Projects page, where one is
// made; while the list is being read, or when it could not be read, it offers only "No project" (and a name chosen earlier).

import type { ReactElement } from "react";
import "../presets/presets.css";
import { useCallerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { useProjectNames } from "./use-project-names.js";

export function ChatProject({ value, onChange }: { readonly value: string; readonly onChange: (name: string) => void }): ReactElement {
  // Undefined until a read under the current account succeeds: a list still being read, or one that failed, is not "no projects".
  const { names } = useProjectNames();
  // With no projects, a caller who may create one gets a link to the Projects page; one who may not is told why, never sent there to be refused.
  const createRefused = useCallerRefusal("projects:create");
  // A name chosen earlier that the list no longer shows stays choosable, so the bar says where the next message goes.
  const read = names ?? [];
  const shown = value !== "" && !read.includes(value) ? [value, ...read] : read;
  return (
    <div className="preset-picker chat-project" data-testid="chat-project-wrap">
      <label className="preset-label" htmlFor="chat-project">Next runs go to</label>
      <select id="chat-project" className="preset-select" data-testid="chat-project" value={value} onChange={(event) => onChange(event.target.value)}
        title="The next messages are recorded in this project. Each reply says where it was recorded.">
        <option value="">No project</option>
        {shown.map((name) => <option key={name} value={name}>{name}</option>)}
      </select>
      {names !== undefined && shown.length === 0 && (createRefused === null ? <a className="link-button" href="#/projects" data-testid="chat-project-create">No projects yet: create one</a>
        : <span className="quiet" data-testid="chat-project-create-refused">No projects yet<RefusedNote reason={createRefused} /></span>)}
    </div>
  );
}
