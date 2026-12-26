// The workspace header's Stop, on a served deployment (omega serve) only: it opens the deployment's stop controls in a
// sheet (app/StopSheet.tsx), so a conversation reaches them without the Deploy panel (shown there only on hover or
// focus, and not at all on a phone). The sheet is a separate chunk (app/lazy-chunk.ts), outside the page's initial load
// size (build/budgets.mjs). It is asked for as soon as the button is there, so a press does not wait on the network; the shell
// gives an opened sheet a frame while the chunk loads or if it fails.

import { useEffect, useState, type ReactElement } from "react";
import { useCallerRefusal } from "../connection/caller-may.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { ModalPanelShell } from "./chunk-frame.js";
import { served, serveOwnStop } from "./header-actions.js";
import { lazyChunk } from "./lazy-chunk.js";
import type { StopSheetProps } from "./StopSheet.js";

const StopSheet = lazyChunk<StopSheetProps>(() => import("./StopSheet.js").then((module) => module.StopSheet),
  { label: "Stop", whenShown: true, Shell: ({ close, failed }) => <ModalPanelShell title="Stop" titleId="stop-title" close={close} failed={failed} /> });

export function StopAction(): ReactElement | null {
  const { connection } = useConnection();
  const [open, setOpen] = useState(false);
  // Only omega serve is a deployment (served() in app/StopControls.tsx, which is outside the initial load). A caller the
  // list refuses Deploy has DeployAction's own Stop or resume in the header: one Stop control, not two.
  const deployRefused = useCallerRefusal("deployment:deploy") !== null;
  const offered = served(connection.info) && !deployRefused;
  useEffect(() => { if (offered) void StopSheet.load(); }, [offered]);
  if (!offered) return null;
  return <>
    <button type="button" className="button header-stop" data-variant="secondary" aria-haspopup="dialog"
      title={serveOwnStop(connection.info) ? "Stop or resume this server" : "Stop or resume this deployment"} onClick={() => setOpen(true)}>Stop</button>
    {open && <StopSheet close={() => setOpen(false)} />}
  </>;
}
