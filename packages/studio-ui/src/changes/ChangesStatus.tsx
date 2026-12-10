// The change stream's state in the header's status position: one quiet "Reconnecting…" while the stream that keeps
// every status on the page current is down (the reader is reconnecting; its snapshot replaces what was held), and a
// problem line while it cannot be opened at all (views then show what they read, which may be older), so a status the
// page shows meanwhile is never taken as current. Nothing while it is connected. While the page waits at a gate over
// its view (omega dev not reachable, a key not accepted), no stream is open: the line says the page is not
// following changes, so what is still drawn behind the gate is not taken as current either. That line keeps the problem
// line's test id (it is the same "not following changes" state of the stream), but is quiet: the gate carries the alarm.

import type { ReactElement } from "react";
import { useProject } from "./ProjectProvider.js";

export function ChangesStatus({ held = false }: { readonly held?: boolean }): ReactElement | null {
  const { ready, live, failure } = useProject();
  if (held) {
    return (
      <span className="quiet dev-status" data-testid="changes-problem" data-held="true" role="status" title="What the page shows may be out of date">
        Not following changes
      </span>
    );
  }
  if (failure !== undefined) {
    return (
      <span className="problem dev-status" data-testid="changes-problem" role="status" title={failure}>
        Not following changes ({failure}); trying again…
      </span>
    );
  }
  if (!ready || live) return null;
  return <span className="quiet dev-status" data-testid="changes-reconnecting" role="status">Reconnecting…</span>;
}
