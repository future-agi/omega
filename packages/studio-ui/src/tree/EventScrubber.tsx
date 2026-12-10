// The event scrubber (UX spec §4.15): a task tree's step strip. One position per tree event, "Event 12 of 40";
// dragging back shows the tree as it was after that event, and the latest follows the run live. Replay plays the
// recorded events back from the first (it reads the run's log; nothing runs again). [ ] Home End move it too.

import type { ReactElement } from "react";
import type { StudioTreeEvent } from "@omega/studio-protocol/client";
import { eventWords } from "./tree-words.js";

export interface EventScrubberProps {
  readonly events: readonly StudioTreeEvent[];
  /** The position shown (1-based; `events.length` is the latest). */
  readonly position: number;
  /** Whether new events may still arrive. */
  readonly live: boolean;
  readonly replaying: boolean;
  readonly onScrub: (position: number) => void;
  readonly onReplay: () => void;
  readonly onStopReplay: () => void;
}

export function EventScrubber({ events, position, live, replaying, onScrub, onReplay, onStopReplay }: EventScrubberProps): ReactElement {
  const count = events.length;
  const at = events[position - 1];
  const words = at === undefined ? "" : eventWords(at.kind, at.node?.goal);
  const meta = count === 0
    ? (live ? "Waiting for the first event…" : "No tree events in this run")
    : `Event ${position} of ${count}${live && position === count ? " · live" : ""}`;
  return (
    <nav className="step-strip tree-scrubber" aria-label="Events" data-testid="event-scrubber" data-position={position} data-count={count}>
      <span className="strip-label">Event</span>
      {count > 0 && (
        <input
          type="range" className="tree-range" min={1} max={count} step={1} value={position} data-testid="event-range"
          aria-label="Event" aria-valuetext={`Event ${position} of ${count}: ${words}`} onChange={(event) => onScrub(Number(event.target.value))}
        />
      )}
      <span className="strip-meta" data-testid="event-meta">{meta}</span>
      {count > 0 && <span className="tree-event-words" data-testid="event-words" title={words}>{words}</span>}
      {count > 1 && !live && (
        replaying
          ? <button type="button" className="button" data-variant="secondary" data-testid="tree-replay" onClick={onStopReplay}>Stop</button>
          : <button type="button" className="button" data-variant="secondary" data-testid="tree-replay" onClick={onReplay}>Replay</button>
      )}
    </nav>
  );
}
