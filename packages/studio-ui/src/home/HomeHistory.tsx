// Home reuses the existing per-agent conversation rail, including search and older conversations.
// ThreadsRail is loaded lazily so Home's initial bundle never carries the rail, filters, or thread rows; while it loads, and when it
// did not load, a line says so in the list's place.
import { useEffect, useRef, type ReactElement, type RefObject } from "react";
import { ChunkRetry, chunkLine } from "../app/chunk-frame.js";
import { importChunk, lazyChunk, type ChunkShellState } from "../app/lazy-chunk.js";
import type { Navigate } from "../router/useRoute.js";
import { requestRailOpen } from "../threads/rail-open.js";

interface ListProps {
  readonly entryId: string;
  readonly asked: number;
  readonly navigate: Navigate;
  readonly box: RefObject<HTMLDivElement>;
}

/**
 * Opens the list and brings it into view. It sits beside the rail inside the same chunk, after it, so its effect runs once the
 * rail's code has loaded and the rail listens: an ask sent while the code still loads reaches nobody, and the first click on
 * Show chats left the list closed.
 */
function OpenList({ asked, box }: Pick<ListProps, "asked" | "box">): null {
  // The list opens above the cards, so the page goes to it: a click lower down never seems to do nothing.
  useEffect(() => {
    requestRailOpen();
    box.current?.scrollIntoView?.({ block: "start" });
  }, [asked, box]);
  return null;
}

/** The list's place while its code loads, and when it did not load: above the cards as the list is, so the page goes to it as well. */
function ListShell({ asked, box, failed, retry }: ListProps & ChunkShellState): ReactElement {
  useEffect(() => { if (failed) box.current?.scrollIntoView?.({ block: "start" }); }, [failed, asked, box]);
  // Try again leaves the page as it is pressed, so the list's box keeps the focus.
  const again = retry && (() => { box.current?.focus(); retry(); });
  return <>
    <p className="muted" role="status">{chunkLine("The list of chats", "Loading chats…", failed, retry)}</p>
    <ChunkRetry retry={again} />
  </>;
}

const LazyThreadsRail = lazyChunk<ListProps>((retry) => importChunk(retry, "threadsrail", () => import("../threads/ThreadsRail.js"))
  .then(({ ThreadsRail }) => function HomeRail({ entryId, asked, navigate, box }) {
    return <>
      <ThreadsRail entryId={entryId} currentThreadId={undefined} currentRunId={undefined} refresh="home"
        stateless={false} navigate={navigate} onChange={() => undefined} />
      <OpenList asked={asked} box={box} />
    </>;
  }), { label: "Chats", whenShown: true, Shell: ListShell });

export function HomeHistory({ entryId, asked = 0, navigate }: {
  readonly entryId: string;
  /** Counts the clicks on a card's Show conversations: each one brings the list into view, even for the same agent. */
  readonly asked?: number;
  readonly navigate: Navigate;
}): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  return (
    <div className="home-history" ref={box} tabIndex={-1}>
      <LazyThreadsRail key={entryId} entryId={entryId} asked={asked} navigate={navigate} box={box} />
    </div>
  );
}
