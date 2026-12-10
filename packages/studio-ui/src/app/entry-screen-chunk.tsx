// An agent's workspace (EntryScreen and everything it draws: the map, the conversation, the panels and their menus) is
// its own chunk, loaded the first time an agent is opened, so Home's first load does not carry it (build/budgets.mjs).
// While the chunk is in flight the page shows the line EntryScreen shows while it reads the agent, in the same place.

import type { ReactElement } from "react";
import type { EntryViewProps } from "./EntryView.js";
import { useBootShellRelease } from "./boot-shell.js";
import { lazyRouteChunk } from "./lazy-chunk.js";

function EntryScreenShell({ failed }: EntryViewProps & { readonly failed: boolean }): ReactElement {
  // Its line (or its alert) is the first view's content while the chunk loads, so the boot shell goes on its first paint.
  useBootShellRelease(true);
  if (failed) {
    return <main className="home"><h1 className="sr-only">Agent</h1>
      <p className="problem" role="alert">The agent's view did not load. Reload the page to open it again.</p></main>;
  }
  return <main className="home" aria-busy="true"><h1 className="sr-only">Agent</h1><p className="muted">Opening the agent…</p></main>;
}

export const EntryScreen = lazyRouteChunk<EntryViewProps>(() => import("./EntryScreen.js").then((module) => module.EntryScreen),
  { label: "Agent", Shell: EntryScreenShell });
