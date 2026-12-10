// The one message box Chat, Graph and the map share: the box, then one row with the view's own choices behind a single
// Options button (Graph: Advanced input, Project, Run several, Run settings) and Send or Stop at its end. The same frame
// and height in every view, so switching views moves nothing; the choices are there before and after a run.

import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from "react";

export interface ComposerBoxProps {
  /** The box itself (a message box, a form or the JSON box). */
  readonly field: ReactNode;
  /** Send or Stop (and what goes with them), at the row's end. */
  readonly actions: ReactNode;
  /** Quiet words at the row's start (the earlier-inputs hint). */
  readonly hint?: ReactNode;
  /** The line about sending (why Send is off, a problem, or wait for the answer), at the row's start beside Send, so it shows wherever Send does. */
  readonly note?: ReactNode;
  /** The view's own choices, behind one Options button; none: no button. */
  readonly options?: ReactNode;
}

let boxes = 0;

// The panel comes right after its button in the page's order, inside the row (CSS draws it on a line of its own above the
// row's buttons), and takes the focus when opened: Tab goes on through its choices to Send, Shift+Tab from the first goes
// back to Options, and Escape closes it, back to Options. With nothing in it there is no Options button.
export function ComposerBox({ field, actions, hint, note, options }: ComposerBoxProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [empty, setEmpty] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const opened = useRef(false);
  const [id] = useState(() => `composer-options-${String(boxes += 1)}`);
  useEffect(() => { setEmpty(panel.current !== null && panel.current.childElementCount === 0); });
  useEffect(() => {
    if (open && opened.current) panel.current?.querySelector<HTMLElement>("button, input, select, textarea, [href], [tabindex]:not([tabindex='-1'])")?.focus();
    opened.current = false;
  }, [open]);
  const offered = options !== undefined && !empty;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Only from the panel itself: a dialog one of its choices opens elsewhere on the page keeps its own Escape.
    if (event.key !== "Escape" || event.defaultPrevented || !(event.target instanceof Node) || panel.current?.contains(event.target) !== true) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    button.current?.focus();
  };
  return (
    <div className="composer-box" data-testid="composer-box">
      <div className="composer-box-field" data-part="field">{field}</div>
      <div className="composer-box-foot composer-foot" data-part="foot">
        {note !== undefined && <div className="composer-box-note">{note}</div>}
        {hint}
        {offered && (
          <button ref={button} type="button" className="text-button" aria-expanded={open} aria-controls={id} data-testid="composer-options"
            onClick={() => { opened.current = !open; setOpen((shown) => !shown); }}>Options</button>
        )}
        {options !== undefined && (
          <div className="composer-options-panel" id={id} ref={panel} data-testid="composer-options-panel" hidden={!open || empty} onKeyDown={onKeyDown}>{options}</div>
        )}
        {actions}
      </div>
    </div>
  );
}
