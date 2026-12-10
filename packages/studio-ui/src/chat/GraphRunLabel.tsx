// The Graph view's header names the run that is open ("Turn 1 of 2 (older)"), cut to the row's width with the full words in
// its title. One concern; nothing before a run is open.

import type { ReactElement } from "react";

export function GraphRunLabel({ where }: { readonly where: string | undefined }): ReactElement | null {
  if (where === undefined) return null;
  return <span className="graph-run-label" data-testid="graph-run-label" title={where}>{where}</span>;
}
