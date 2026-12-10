import { useRef, useState, type ReactElement, type ReactNode } from "react";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { served, useOpenedFromPopover } from "./header-actions.js";
import { useCallerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { DeployShell, StopShell } from "./deploy-menu.js";
import { importChunk, lazyRouteChunk } from "./lazy-chunk.js";
import { ModalSlot, newModalSlot } from "./modal-stack.js";

// The Deploy sheet (DeployPanel.tsx, Studio's Deploy dialog in DeployPanels.tsx) and the Stop or resume sheet (StopSheet.tsx, over
// the stop controls in StopControls.tsx) are separate chunks, so the page's first load carries only the header's buttons, their refusals and the sheets' loading frames
// (deploy-menu.tsx). A sheet opened before its chunk is in shows that frame (its title, a line and the cross) until the sheet
// replaces it. A failed load is tried once more at once, past a cached failure (app/lazy-chunk.ts importChunk).
type DeployPanelProps = { readonly close: () => void; readonly writes: Set<object> };
const deployChunk = () => import("./DeployPanel.js");
const stopChunk = () => import("./StopSheet.js");
const DeployPanel = lazyRouteChunk<DeployPanelProps>(() => deployChunk().catch(() => importChunk(true, "deploypanel", deployChunk)).then((module) => module.DeployPanel), { label: "Deploy", Shell: DeployShell });
const StopPanel = lazyRouteChunk<{ readonly close: () => void }>(() => stopChunk().catch(() => importChunk(true, "stopsheet", stopChunk)).then((module) => module.StopSheet), { label: "Stop or resume", Shell: StopShell });

/** A sheet's loading frame and the sheet that replaces it are one sheet in the open modal stack (app/modal-stack.ts). */
function OneSheet({ children }: { readonly children: ReactNode }): ReactElement {
  const [slot] = useState(newModalSlot);
  return <ModalSlot.Provider value={slot}>{children}</ModalSlot.Provider>;
}

export function DeployAction(): ReactElement {
  const [open, setOpen] = useState(false);
  const writes = useRef(new Set<object>());
  // Each button takes focus as it opens its sheet, so the modal stack records it as the opener and closing the sheet gives focus back to it.
  const deployButton = useRef<HTMLButtonElement>(null), stopButton = useRef<HTMLButtonElement>(null);
  // A caller the server's own list refuses to deploy is not offered the button, however the sheet is asked for.
  const refused = useCallerRefusal("deployment:deploy");
  // Stop and Resume have their own gate (deployment:stop). With Deploy allowed they sit in its panel; with Deploy refused, behind omega
  // serve, the header offers them on their own button beside it (off, with the reason, when the list refuses them too).
  const refusedStop = useCallerRefusal("deployment:stop");
  const serving = served(useOptionalConnection()?.connection.info);
  const [stopping, setStopping] = useState(false);
  useOpenedFromPopover("deploy", () => { if (refused === null) setOpen(true); });
  // The phone's ☰ menu asks for Stop and Resume alone, whatever Deploy is.
  useOpenedFromPopover("stop", () => { if (refusedStop === null) setStopping(true); });
  const deploy = <button ref={deployButton} type="button" className="header-nav header-deploy" data-testid="header-deploy" data-variant="secondary" disabled={refused !== null} title={refused ?? undefined}
    aria-describedby={refused === null ? undefined : "deploy-refused"} onClick={() => { deployButton.current?.focus(); setOpen(true); }}>Deploy</button>;
  return <>
    {/* A refused control and its reason in words stack in one small column: the reason is the line under it, not only a title. */}
    {refused === null ? deploy : <span className="header-act">{deploy}<RefusedNote reason={refused} id="deploy-refused" className="header-deploy-why" /></span>}
    {serving && refused !== null && <span className="header-act">
      <button ref={stopButton} type="button" className="header-nav header-stop" data-testid="header-stop" data-variant="secondary" disabled={refusedStop !== null} title={refusedStop ?? undefined}
        aria-describedby={refusedStop === null ? undefined : "stop-refused"} onClick={() => { stopButton.current?.focus(); setStopping(true); }}>Stop or resume</button>
      <RefusedNote reason={refusedStop} id="stop-refused" className="header-deploy-why" />
    </span>}
    {open && refused === null && <OneSheet><DeployPanel close={() => setOpen(false)} writes={writes.current} /></OneSheet>}
    {stopping && refusedStop === null && <OneSheet><StopPanel close={() => setStopping(false)} /></OneSheet>}
  </>;
}
