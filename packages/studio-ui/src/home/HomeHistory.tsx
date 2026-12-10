// Home reuses the existing per-agent conversation rail, including search and older conversations.
// ThreadsRail is loaded lazily so Home's initial bundle never carries the rail, filters, or thread rows.
import { lazy, Suspense, useEffect, useRef, type ReactElement } from "react";
import type { Navigate } from "../router/useRoute.js";
import { requestRailOpen } from "../threads/rail-open.js";

const LazyThreadsRail = lazy(() => import("../threads/ThreadsRail.js").then((module) => ({ default: module.ThreadsRail })));

export function HomeHistory({ entryId, asked = 0, navigate }: {
  readonly entryId: string;
  /** Counts the clicks on a card's Show conversations: each one brings the list into view, even for the same agent. */
  readonly asked?: number;
  readonly navigate: Navigate;
}): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  // Runs after the rail mounts and subscribes, including when a different card's history is chosen. The list opens above
  // the cards, so the page goes to it: a click lower down never seems to do nothing.
  useEffect(() => {
    requestRailOpen();
    box.current?.scrollIntoView?.({ block: "start" });
  }, [entryId, asked]);
  return (
    <div className="home-history" ref={box}>
      <Suspense fallback={<p className="muted" role="status">Loading chats…</p>}>
        <LazyThreadsRail key={entryId} entryId={entryId} currentThreadId={undefined} currentRunId={undefined} refresh="home"
          stateless={false} navigate={navigate} onChange={() => undefined} />
      </Suspense>
    </div>
  );
}
