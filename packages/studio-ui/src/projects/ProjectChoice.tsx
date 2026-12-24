// The project the next runs go to, chosen where a run is sent: No project, or one of the caller's projects by name. The choice is kept per
// entry in this browser (project-choice-store.ts). The workflow page shows it beside Run, and its Run settings then offer no Project choice
// (the Society and Tree pages keep theirs there, ProjectPicker.tsx). A name kept from earlier that the list does not show stays choosable,
// so the person sees what the next runs will use. With no projects it offers only No project; the empty Projects page says how to make one.

import type { ReactElement } from "react";
import { useProjectNames } from "./use-project-names.js";

export function ProjectChoice({ value, onChange }: { readonly value: string; readonly onChange: (name: string) => void }): ReactElement {
  const { names } = useProjectNames();
  const shown = names ?? [];
  const kept = value !== "" && !shown.includes(value) ? [value] : [];
  return (
    <>
      <label className="preset-label" htmlFor="project-choice">Tracing project</label>
      <select id="project-choice" className="preset-select" data-testid="project-choice" value={value} onChange={(event) => onChange(event.target.value)}
        title={value === "" ? (names?.length === 0 ? "No tracing projects yet. The Projects page makes one." : "New runs are recorded in no project.") : `New runs go to ${value}.`}>
        <option value="">No project</option>
        {[...kept, ...shown].map((name) => <option key={name} value={name}>{name}</option>)}
      </select>
    </>
  );
}
