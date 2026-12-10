// The reason a control the caller's list refuses is off (caller-may.ts), as small muted words beside it. The control keeps its
// title too, but a title shows on no touch screen and to no one who does not hover: these words are what a person reads.

import type { ReactElement } from "react";

export function RefusedNote({ reason, id, className }: { readonly reason: string | null; readonly id?: string; readonly className?: string }): ReactElement | null {
  if (reason === null) return null;
  return <span id={id} className={className === undefined ? "quiet refused-note" : `quiet refused-note ${className}`} data-testid="refused-note">{reason}</span>;
}
