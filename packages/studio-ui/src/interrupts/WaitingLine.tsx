// One line where several questions wait: how many wait, and which of them are answered but not sent, with a way to clear
// those drafts. Shown beside the send action (Approve all in the story, the answer form in the panel); with one question
// waiting its own card says it all, so there is no line.

import type { ReactElement } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { clearDrafts, useDrafted } from "./kept-drafts.js";

export function WaitingLine({ open, nameOf }: { readonly open: readonly StudioInterrupt[]; readonly nameOf: (item: StudioInterrupt) => string }): ReactElement | null {
  const drafted = useDrafted(open.map((item) => item.id));
  if (open.length < 2) return null;
  const names = open.filter((item) => drafted.includes(item.id)).map(nameOf);
  return (
    <p className="decisions-waiting" data-testid="decisions-waiting" role="status">
      <span>{open.length} waiting{names.length === 0 ? "" : ` · Draft, not sent: ${names.join(", ")}`}</span>
      {names.length > 0 && <button type="button" className="text-button" data-testid="decisions-clear-drafts" onClick={() => clearDrafts(drafted)}>Clear drafts</button>}
    </p>
  );
}
