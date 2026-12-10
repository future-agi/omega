// "↓ 3 new steps" (STUDIO-10X §6.4 "Running"): one concern. The story follows new rows while it is scrolled to its end;
// once the reader scrolls up, it stops following and this says how many steps arrived below since (it stays once the
// turn ends, its answer below too), in the story's flow just above the composer (never over the story or the composer).
// A click, or scrolling back to the end, follows again.

import type { ReactElement } from "react";

export interface NewStepsPillProps {
  /** Steps that arrived below while the reader was scrolled up. */
  readonly count: number;
  readonly onFollow: () => void;
}

export function NewStepsPill({ count, onFollow }: NewStepsPillProps): ReactElement | null {
  if (count <= 0) return null;
  return (
    <p className="new-steps">
      <button type="button" className="new-steps-pill" data-testid="new-steps" onClick={onFollow} aria-live="polite">
        <span aria-hidden="true">↓</span> {count} new step{count === 1 ? "" : "s"}
      </button>
    </p>
  );
}
