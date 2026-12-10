// The Evaluators sheet's frame (app/chunk-frame.tsx) and its loading lines, in the page's initial load: the chunk's
// loading shell (evaluators/evaluators-menu.ts) and the loaded sheet (EvaluatorsSheet.tsx) both render them, so the sheet
// opens in the frame its shell shows.

import type { ChunkShellState } from "../app/lazy-chunk.js";
import type { ReactElement, ReactNode, RefObject } from "react";
import { SheetFrame, chunkLine } from "../app/chunk-frame.js";

export const EVALUATORS_LOADING = "Loading evaluators…";

export function EvaluatorsFrame(props: {
  readonly close: () => void; readonly busy: boolean; readonly children?: ReactNode; readonly retry?: ChunkShellState["retry"];
  readonly rootRef?: RefObject<HTMLDivElement>; readonly headingRef?: RefObject<HTMLHeadingElement>;
}): ReactElement {
  return <SheetFrame title="Evaluators" titleId="evaluators-title" description="Named checks for your tests. Each saved version keeps its own spec."
    className="evaluators-sheet" contentClassName="evaluators-content" closeTestId="evaluators-close" {...props} />;
}

/** Reserve the action row even when the browse message wraps on narrow screens. */
export function EvaluatorsActions({ browseOnly = false, children }: { readonly browseOnly?: boolean; readonly children?: ReactNode }): ReactElement {
  return <div className="evaluators-action-row">
    <p className="muted" aria-hidden={browseOnly ? undefined : true}>Browse evaluators here. Creating versions needs a connected, wider page with a working agent.</p>
    {children}
  </div>;
}

/** The sheet's loading line, and the shell's (which says so instead when the chunk did not load). */
export const EvaluatorsLine = ({ text }: { readonly text: string }): ReactElement => <p className="muted" role="status">{text}</p>;

/** Placeholder rows while the list is read: each has a loaded row's lines (name, version, time), so its height, and the
 *  first real row takes the first placeholder's place. Hidden from assistive technology; the loading line speaks. */
export const evaluatorSkeletonRows = (): ReactElement[] => [0, 1, 2].map((index) =>
  <li key={index} className="evaluator-row evaluator-skeleton" aria-hidden="true"><div className="preset-row">
    <span className="preset-row-name"><span className="evaluator-skeleton-bar">{"\u00a0"}</span></span>
    <span className="quiet preset-row-detail"><span className="evaluator-skeleton-bar">{"\u00a0"}</span></span>
    <span className="quiet preset-row-detail"><span className="evaluator-skeleton-bar">{"\u00a0"}</span></span>
  </div></li>);

/** What the polite live region says once the list is read. */
export const evaluatorsLoaded = (count: number): string =>
  count === 0 ? "No evaluators" : `${count} ${count === 1 ? "evaluator" : "evaluators"} loaded`;

/** A polite live region, present and empty from the first frame, so the text set later is spoken. */
export const EvaluatorsAnnounce = ({ text }: { readonly text: string }): ReactElement =>
  <p className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="evaluators-announce">{text}</p>;

/** What the Evaluators sheet shows while its chunk is held: its first frame, before the list is read. */
export function EvaluatorsShell({ close, failed, retry }: { readonly close: () => void } & ChunkShellState): ReactElement {
  return <EvaluatorsFrame close={close} busy={!failed} retry={retry}>
    <EvaluatorsActions />
    <div className="preset-sheet-body"><ul className="preset-list" aria-label="Evaluators">{failed ? null : evaluatorSkeletonRows()}</ul>
      <div className="preset-main"><EvaluatorsLine text={chunkLine("Evaluators", EVALUATORS_LOADING, failed, retry)} /></div></div>
    <EvaluatorsAnnounce text="" />
  </EvaluatorsFrame>;
}
