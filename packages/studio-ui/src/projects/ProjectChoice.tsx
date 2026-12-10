// The project the next runs go to, chosen where a run is sent: No project, or one of the caller's projects by name. The choice is kept per
// entry in this browser (project-choice-store.ts). The workflow page shows it beside Run, and its Run settings then offer no Project choice
// (the Society and Tree pages keep theirs there, ProjectPicker.tsx). A name kept from earlier that the list does not show stays choosable,
// so the person sees what the next runs will use. With no projects, a link leads to the Projects page.

import type { ReactElement } from "react";
import { useCallerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { useProjectNames } from "./use-project-names.js";

export function ProjectChoice({ value, onChange }: { readonly value: string; readonly onChange: (name: string) => void }): ReactElement {
  const { names } = useProjectNames();
  // With no projects, a caller who may create one gets a link to the Projects page; one who may not is told why, never sent there to be refused.
  const createRefused = useCallerRefusal("projects:create");
  const shown = names ?? [];
  const kept = value !== "" && !shown.includes(value) ? [value] : [];
  return (
    <>
      <label className="preset-label" htmlFor="project-choice">Project</label>
      <select id="project-choice" className="preset-select" data-testid="project-choice" value={value} onChange={(event) => onChange(event.target.value)}
        title={value === "" ? "New runs are recorded in no project." : `New runs go to ${value}.`}>
        <option value="">No project</option>
        {[...kept, ...shown].map((name) => <option key={name} value={name}>{name}</option>)}
      </select>
      {names !== undefined && shown.length === 0 && kept.length === 0 && (createRefused === null ? <a className="link-button" href="#/projects" data-testid="project-choice-create">No projects yet: create one</a>
        : <span className="quiet" data-testid="project-choice-create-refused">No projects yet<RefusedNote reason={createRefused} /></span>)}
    </>
  );
}
