// Which screen an entry gets: one concern. An entry whose kind the registry gives a screen of its own (a task
// tree) gets that screen; every other entry gets EntryView, its graph. The entry is read first, so neither screen
// starts its reads for an entry it does not show. A standalone trace opens by run id, even without a registered entry.

import { lazy, Suspense, useEffect, type ReactElement } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";
import { useDevState } from "../drift/DevEvents.js";
import { keptEntryLabel } from "../story/agent-name.js";
import { EntryView, type EntryViewProps } from "./EntryView.js";
import { useLoad } from "./hooks.js";
import { loadRest } from "./lazy-chunk.js";
import { useBootShellRelease } from "./boot-shell.js";
import { STUDIO_ENTRY_SCREENS } from "./registry.js";

const RunTraceScreen = lazy<typeof import("../calls/RunTraceScreen.js").RunTraceScreen>(() => import("../calls/RunTraceScreen.js").then(({ RunTraceScreen }) => ({ default: RunTraceScreen }),
  () => ({ default: () => <main className="home"><h1>Run trace</h1><p role="alert">Couldn't open the run trace. Reload this page to try again.</p></main> })));

export function EntryScreen(props: EntryViewProps): ReactElement {
  const { generation } = useDevState();
  const { connection, epoch } = useConnection();
  const { entryId, onEntry, route: { runId, view, from } } = props;
  const trace = view === "trace" && runId !== undefined;
  const entry = useLoad(trace ? undefined : `entry:${entryId}:${generation}`, (api) => api.entry(entryId));
  // "Opening the agent…" or the agent itself is the first paint: the boot shell goes in the same frame.
  useBootShellRelease(true);
  // The header names the entry by its label on every screen, a chat or a task tree as well as the graph; while its file
  // does not load (omega dev then names it by its id), by the label it last had (story/agent-name.ts keptEntryLabel).
  const label = trace ? undefined : keptEntryLabel(connection, epoch, entryId, entry.state === "ready" ? entry.value : undefined);
  useEffect(() => { if (label !== undefined) onEntry?.(entryId, label); }, [entryId, label, onEntry]);
  // Once the agent's page stands and is quiet, the code of its sheets is asked for, so it is there when Omega is updated under this page.
  const stands = entry.state === "ready";
  useEffect(() => stands ? loadRest() : undefined, [stands]);
  if (trace) {
    return <Suspense fallback={<main className="home" aria-busy="true"><p role="status">Opening the run trace…</p></main>}>
      <RunTraceScreen key={runId} runId={runId} entryId={entryId} from={from} />
    </Suspense>;
  }
  if (entry.state === "loading") {
    return <main className="home" aria-busy="true"><h1 className="sr-only">Agent</h1><p className="muted">Opening the agent…</p></main>;
  }
  if (entry.state === "failed") {
    const notFound = entry.status === 404 || entry.code === "entry_not_found";
    return (
      <main className="home-page" data-testid="entry-error" data-status={notFound ? "not-found" : "failed"}>
        <div className="home-column">
          <h1 className="home-title">{notFound ? "Agent not found" : "Couldn't open this agent"}</h1>
          <p className="problem" role="alert" data-testid="entry-error-message">
            {notFound
              ? `No agent with id "${entryId}" exists in this project. It may have been removed or renamed.`
              : entry.message}
          </p>
          <p><a className="link-button" href="#/" data-testid="entry-error-home">Back to agents</a></p>
        </div>
      </main>
    );
  }
  const Screen = STUDIO_ENTRY_SCREENS.find((item) => item.kind === entry.value.kind)?.Screen;
  return Screen === undefined ? <EntryView {...props} /> : <Screen {...props} />;
}
