// The society's event scrubber (UX spec §4.15): the step strip of a society. One position per society frame,
// "Event 12 of 90"; dragging back shows the society as it was after that frame, and the latest follows the run live.
// Replay plays the recorded frames back from the first (it reads the run's log; nothing runs again).

import type { ReactElement } from "react";
import type { StudioSocietyFold, StudioSocietyFrame } from "@omega/studio-protocol/client";
import { frameWords } from "./society-words.js";

export interface SocietyScrubberProps {
  readonly frames: readonly StudioSocietyFrame[];
  /** The society as of `position`, for the frame's words. */
  readonly fold: StudioSocietyFold;
  /** The position shown (1-based; `frames.length` is the latest). */
  readonly position: number;
  readonly live: boolean;
  readonly replaying: boolean;
  readonly onScrub: (position: number) => void;
  readonly onReplay: () => void;
  readonly onStopReplay: () => void;
}

export function SocietyScrubber({ frames, fold, position, live, replaying, onScrub, onReplay, onStopReplay }: SocietyScrubberProps): ReactElement {
  const count = frames.length;
  const at = frames[position - 1];
  const words = at === undefined ? "" : frameWords(fold, at);
  const meta = count === 0
    ? (live ? "Waiting for the first event…" : "No society events in this run")
    : `Event ${position} of ${count}${live && position === count ? " · live" : ""}`;
  return (
    <nav className="step-strip society-scrubber" aria-label="Events" data-testid="society-scrubber" data-position={position} data-count={count}>
      <span className="strip-label">Event</span>
      {count > 0 && (
        <input
          type="range" className="society-range" min={1} max={count} step={1} value={position} data-testid="society-range"
          aria-label="Event" aria-valuetext={`Event ${position} of ${count}: ${words}`} onChange={(event) => onScrub(Number(event.target.value))}
        />
      )}
      <span className="strip-meta" data-testid="society-meta">{meta}</span>
      {count > 0 && <span className="society-event-words" data-testid="society-words" title={words}>{words}</span>}
      {count > 1 && !live && (
        replaying
          ? <button type="button" className="button" data-variant="secondary" data-testid="society-replay" onClick={onStopReplay}>Stop</button>
          : <button type="button" className="button" data-variant="secondary" data-testid="society-replay" onClick={onReplay}>Replay</button>
      )}
    </nav>
  );
}
