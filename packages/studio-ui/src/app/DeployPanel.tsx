// The Deploy sheet the header's Deploy button opens (app/DeployAction.tsx, app/deploy-menu.tsx): Studio's Deploy dialog in
// DeployPanels.tsx, kept whole. Under omega serve for a project it shows the command that deploys the project and its local
// deployments, each linked to its own Studio's Runs page with its run count, and its own stop controls. Its code is a separate
// chunk (app/lazy-chunk.ts), outside the page's initial load size (build/budgets.mjs). The header's Stop control and the Stop
// sheet (app/StopAction.tsx, app/StopSheet.tsx, over app/StopControls.tsx) sit beside the dialog and change nothing in it.

import type { ReactElement } from "react";
import { DeployPanel as DeployDialog, type DeployPanelProps } from "./DeployPanels.js";

export type { DeployPanelProps };

export function DeployPanel(props: DeployPanelProps): ReactElement {
  return <DeployDialog {...props} />;
}
