// The Run settings' Project choice: no project, or one of the caller's tracing projects by name. The run request names it by name.
// A name kept from earlier that the list no longer shows stays choosable, so the person sees what the next runs will use.

import type { ReactElement } from "react";
import { useProjectNames } from "./use-project-names.js";

export function ProjectPicker({ value, onChange }: { readonly value: string; readonly onChange: (name: string) => void }): ReactElement {
  // Beside a page that has no connection (a sheet shown on its own) there is nothing to list: only "No project".
  const { names, problem } = useProjectNames();
  const shown = names ?? [];
  const kept = value !== "" && !shown.includes(value) ? [value] : [];
  return (
    <>
      <label className="run-option">
        <span>Project</span>
        <select data-testid="option-project" value={value} onChange={(event) => onChange(event.target.value)}>
          <option value="">No project</option>
          {[...kept, ...shown].map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
      </label>
      {problem !== undefined && <p className="form-problem" role="alert" data-testid="option-project-problem">{problem}</p>}
    </>
  );
}
