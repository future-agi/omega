import type { ReactElement } from "react";

/** The map's visually hidden status words that say why pause points are off (the composer's line is the one visible line of that reason). */
export const BREAKPOINTS_REFUSED_ID = "breakpoints-refused";

export interface StepThroughActions {
  pauseAfterEveryStep(): void;
  clearAll(): void;
}

export function StepThrough({ pauseAfterEveryStep, clearAll, refused = null }: StepThroughActions & {
  /** Why this caller may not set pause points (their role may not run this agent): both actions are off, the reason their title and description (the map's hidden status words say it). */
  readonly refused?: string | null;
}): ReactElement {
  // One disclosure while closed: the two whole-workflow actions are rare, so they count as one control at rest.
  return <details data-testid="pause-points">
    <summary>Stop at a step</summary>
    <fieldset disabled={refused !== null} {...(refused === null ? {} : { "data-refused": "true", title: refused, "aria-describedby": BREAKPOINTS_REFUSED_ID })}>
      <legend>Stop at steps in the whole workflow</legend>
      <button type="button" className="button" data-variant="secondary" onClick={pauseAfterEveryStep}>Pause after every step</button>{" "}
      <button type="button" className="button" data-variant="secondary" onClick={clearAll}>Clear all pause points</button>
    </fieldset>
  </details>;
}
