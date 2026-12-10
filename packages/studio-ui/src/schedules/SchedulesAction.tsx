// The header's Schedules button. The panel it opens (SchedulesPanel.tsx) is its own chunk, loaded the first time it is
// pressed (app/lazy-chunk.ts lazyRouteChunk), so its code stays out of the page's first load. While that chunk loads, or
// when it does not load, the button opens the panel's frame (its title and the header's Close) with a line, as the other
// sheets' shells do; the frame and the loaded panel are one sheet in the open modal stack (app/modal-stack.ts).

import { useRef, useState, type ReactElement } from "react";
import { ChunkRetry, SheetClose, chunkLine } from "../app/chunk-frame.js";
import { lazyRouteChunk, type ChunkShellState } from "../app/lazy-chunk.js";
import { ModalSlot, newModalSlot } from "../app/modal-stack.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { useOpenedFromPopover } from "../app/header-actions.js";

interface SchedulesProps { readonly close: () => void }

/** The panel's frame while its chunk is held, or when it did not load: Close (or Try again) has focus. */
function SchedulesShell({ close, failed, retry }: SchedulesProps & ChunkShellState): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, retry ? '[data-testid="chunk-retry"]' : "button");
  return <div className="sheet-backdrop" onClick={close}>
    <div ref={root} className="sheet" role="dialog" aria-modal="true" aria-labelledby="schedules-title" aria-busy={!failed}
      onKeyDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
      <header className="sheet-head"><h2 id="schedules-title" className="panel-title">Schedules</h2>
        <SheetClose label="Close" close={close} /></header>
      <p className="muted" role="status">{chunkLine("Schedules", "Reading schedules…", failed, retry)}</p>
      <ChunkRetry retry={retry} />
    </div>
  </div>;
}

const SchedulesPanel = lazyRouteChunk<SchedulesProps>(async () => (await import("./SchedulesPanel.js")).SchedulesPanel,
  { label: "Schedules", Shell: SchedulesShell });

/** One opening of the panel: its frame and the loaded panel register under one slot, so the loaded panel keeps its place. */
function SchedulesSheet({ close }: SchedulesProps): ReactElement {
  const [slot] = useState(newModalSlot);
  return <ModalSlot.Provider value={slot}><SchedulesPanel close={close} /></ModalSlot.Provider>;
}

export function SchedulesAction(): ReactElement {
  const [open, setOpen] = useState(false);
  useOpenedFromPopover("schedules", () => setOpen(true));
  return <>
    <button type="button" className="header-nav header-schedules" data-variant="secondary" onClick={() => setOpen(true)}>Schedules</button>
    {open && <SchedulesSheet close={() => setOpen(false)} />}
  </>;
}
