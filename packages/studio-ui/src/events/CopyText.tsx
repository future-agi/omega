// A turn's ids on the Raw level, the only place ids are shown (calm rule 9): one concern. Each id is shown as text,
// and one "Copy ids" copies them all, one per line ("Run: …"), so the Raw level costs one control however many ids
// it shows (calm rule 14; verdict S1-r10: no slack). Says "Copied" only when the browser copied them.

import { useState, type ReactElement } from "react";

export interface ShownId {
  readonly label: string;
  readonly value: string;
}

/** What "Copy ids" puts on the clipboard: "Run: workflow_run_…", one id per line. */
export function idsText(ids: readonly ShownId[]): string {
  return ids.map((id) => `${id.label}: ${id.value}`).join("\n");
}

/** The one button that copies every id shown (it sits in the Raw level's head line). */
export function CopyIds({ ids }: { readonly ids: readonly ShownId[] }): ReactElement {
  const [said, setSaid] = useState<string | undefined>();
  const copy = async () => {
    try { await navigator.clipboard.writeText(idsText(ids)); setSaid("Copied"); } catch { setSaid("Not allowed here"); }
    setTimeout(() => setSaid(undefined), 1_500);
  };
  return (
    <button type="button" className="text-button raw-copy" onClick={() => void copy()} data-testid="raw-copy-ids"
      aria-label={`Copy the ${ids.map((id) => id.label.toLowerCase()).join(", ")} ${ids.length === 1 ? "id" : "ids"}`}>{said ?? "Copy ids"}</button>
  );
}

/** The ids, as text. */
export function IdList({ ids }: { readonly ids: readonly ShownId[] }): ReactElement {
  return (
    <dl className="raw-ids">
      {ids.map((id) => <div key={id.label} className="raw-id"><dt>{id.label}</dt><dd><code>{id.value}</code></dd></div>)}
    </dl>
  );
}
