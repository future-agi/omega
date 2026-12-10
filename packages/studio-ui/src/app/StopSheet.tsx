import type { ReactElement } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";
import { stopTitle } from "../deployment/stop-words.js";
import { serveOwnStop } from "./header-actions.js";
import { ControlsSheet, stopLead, StopControls } from "./StopControls.js";

export interface StopSheetProps { readonly close: () => void }

export function StopSheet({ close }: StopSheetProps): ReactElement {
  const { connection } = useConnection();
  const project = connection.info?.project.name ?? null;
  // Under omega serve for a project, Stop and Resume act on this server (app/header-actions.ts serveOwnStop).
  const serveOwn = serveOwnStop(connection.info);
  return <ControlsSheet close={close} id="stop-title" title={serveOwn ? "Stop or resume this server" : stopTitle(project)}>
    <p className="muted">{stopLead(serveOwn)}</p>
    <StopControls project={project} standalone />
  </ControlsSheet>;
}
