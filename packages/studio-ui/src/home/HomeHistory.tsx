// Home reuses the existing per-agent conversation rail, including search and older conversations.
// ThreadsRail is loaded lazily so Home's initial bundle never carries the rail, filters, or thread rows.
import { lazy, Suspense, useEffect, useRef, type ReactElement, type RefObject } from "react";
import type { Navigate } from "../router/useRoute.js";
import { requestRailOpen } from "../threads/rail-open.js";

const LazyThreadsRail = lazy(() => import("../threads/ThreadsRail.js").then((module) => ({ default: module.ThreadsRail })));

/**
 * Opens the list and brings it into view. It sits beside the rail inside the same Suspense, after it, so its effect runs once the
 * rail's code has loaded and the rail listens: an ask sent while the code still loads reaches nobody, and the first click on
 * Show chats left the list closed.
 */
function OpenList({ asked, box }: { readonly asked: number; readonly box: RefObject<HTMLDivElement> }): null {
  // The list opens above the cards, so the page goes to it: a click lower down never seems to do nothing.
  useEffect(() => {
    requestRailOpen();
    box.current?.scrollIntoView?.({ block: "start" });
  }, [asked, box]);
  return null;
}

export function HomeHistory({ entryId, asked = 0, navigate }: {
  readonly entryId: string;
  /** Counts the clicks on a card's Show conversations: each one brings the list into view, even for the same agent. */
  readonly asked?: number;
  readonly navigate: Navigate;
}): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  return (
    <div className="home-history" ref={box}>
      <Suspense fallback={<p className="muted" role="status">Loading chats…</p>}>
        <LazyThreadsRail key={entryId} entryId={entryId} currentThreadId={undefined} currentRunId={undefined} refresh="home"
          stateless={false} navigate={navigate} onChange={() => undefined} />
        <OpenList key={`open:${entryId}`} asked={asked} box={box} />
      </Suspense>
    </div>
  );
}
