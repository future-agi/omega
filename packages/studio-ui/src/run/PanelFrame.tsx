// The side panel stays docked on desktop and becomes a full-screen inspection dialog below 900px.

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { Icon } from "../icons/icons.js";

const OVERLAY_QUERY = "(max-width: 899px)";
const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";

export function PanelFrame({ title, close, testId, actions, children }: {
  readonly title: ReactNode;
  readonly close: () => void;
  readonly testId: string;
  /** Quiet controls beside the close button (the node panel's About). */
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}): ReactElement {
  const panel = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const titleId = useId();
  // The initial render also works in the server-rendered component tests (no window).
  const [overlay, setOverlay] = useState(false);
  useEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && !panel.current?.contains(active)) opener.current = active;
    const query = window.matchMedia(OVERLAY_QUERY);
    const follow = () => setOverlay(query.matches);
    follow();
    query.addEventListener("change", follow);
    return () => query.removeEventListener("change", follow);
  }, []);
  useEffect(() => {
    if (!overlay) return;
    const root = panel.current;
    const active = document.activeElement;
    if (active instanceof HTMLElement && !root?.contains(active)) opener.current = active;
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      // Do not steal focus from a different control the person just selected.
      if (opener.current?.isConnected && (root?.contains(document.activeElement) || document.activeElement === document.body)) {
        opener.current.focus({ preventScroll: true });
      }
    };
  }, [overlay]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!overlay || event.defaultPrevented) return;
    // A nested sheet (such as presets) owns its own Escape/focus behavior.
    if ((event.target as HTMLElement).closest('[role="dialog"]') !== panel.current) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key !== "Tab") return;
    const stops = [...panel.current!.querySelectorAll<HTMLElement>(FOCUSABLE)]
      .filter((element) => element.tabIndex >= 0 && !element.matches(":disabled") && element.getClientRects().length > 0);
    const first = stops[0];
    const last = stops.at(-1);
    if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus({ preventScroll: true });
    }
  };
  return (
    <aside ref={panel} className="panel" aria-label={overlay ? undefined : "Side panel"} data-panel="side" data-testid={testId}
      role={overlay ? "dialog" : undefined} aria-modal={overlay ? true : undefined} aria-labelledby={overlay ? titleId : undefined}
      onKeyDown={onKeyDown}>
      <header className="panel-head">
        <h2 id={titleId} className="panel-title">{title}</h2>
        {actions}
        <button ref={closeButton} type="button" className="icon-button" aria-label="Close panel" onClick={close} data-testid="panel-close">
          <Icon name="cross" />
        </button>
      </header>
      <div className="panel-body">{children}</div>
    </aside>
  );
}
