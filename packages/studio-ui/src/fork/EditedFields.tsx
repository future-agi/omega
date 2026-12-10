// The fields a state edit changed, each with its value before and after the edit (the compare panel's field diff).
// Shown in the editor's result and on the fork's lineage note.

import type { ReactElement } from "react";
import { FieldDiff } from "../compare/FieldDiff.js";

export function EditedFields({ before, after, testId = "edited-fields" }: {
  readonly before: unknown; readonly after: unknown; readonly testId?: string;
}): ReactElement {
  return <section className="edited-fields" aria-label="Edited fields" data-testid={testId}>
    <p className="diff-value-label">Edited</p>
    <FieldDiff before={before} after={after} beforeLabel="Before the edit" afterLabel="After the edit" testPrefix={`${testId}-field`} />
  </section>;
}
