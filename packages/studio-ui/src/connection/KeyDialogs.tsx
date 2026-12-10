// The Another key dialog and its refusal alert (ReconnectView's KeyBanners), loaded with their first use. The dialog is a
// native modal alertdialog: Keep this tab's key takes focus, Escape keeps the key, Tab stays in it, and focus goes back on
// close. Keeping says so in a short polite status that floats below the header
// (at the foot of the page while a refusal shows, so it covers none of it). A refused key shows a focused alert in
// its own row between the header and the view. Focus can move on while the alert is open; Dismiss or Escape closes it.

import { useEffect, useRef, useState, type MouseEvent, type ReactElement, type RefObject } from "react";
import type { StudioConnection } from "./connection.js";

export const KEY_REFUSED = "The link's key was refused, so Studio kept this tab's key.";
export const KEY_REFUSED_NEXT = "It may be from an earlier start of omega dev or from another project. To switch, open the newest link omega dev printed.";
export const KEY_KEPT = "Still using this tab's key.";
/** How long the kept status shows, after a short wait: the region was inert behind the modal until it closed. */
const KEPT_MS = 8_000;
const KEPT_AFTER_MS = 100;

// These rules travel with this chunk (a constructed sheet), so the first page carries none of their bytes.
const STYLE = `.key-offer{width:calc(100% - 32px);max-width:560px;color:var(--text)}
.key-offer:not([open]){display:none}
.key-offer::backdrop{background:var(--scrim)}
:root[data-theme="dark"] .key-offer::backdrop{background:rgb(0 0 0/72%)}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .key-offer::backdrop{background:rgb(0 0 0/72%)}}
.key-offer-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.key-offer-actions .button,.key-refused .button{min-height:44px}
.studio>.key-refused{grid-row:2}
.key-refused{box-sizing:border-box;width:min(560px,calc(100% - 32px));margin:8px auto;display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;padding:12px 16px;background:var(--surface);border:1px solid var(--warning-line);border-left:4px solid var(--warning);border-radius:var(--radius-lg);box-shadow:var(--shadow-2)}
.key-refused p{flex:1 1 240px;margin:0;color:var(--text-2)}
.key-refused strong{display:block;color:var(--text);font-weight:600}
.key-kept{position:absolute;z-index:25;top:56px;left:50%;transform:translateX(-50%);width:min(560px,calc(100% - 32px));display:flex;justify-content:center;pointer-events:none}
.key-refused~.key-kept{top:auto;bottom:16px}
.key-kept span{padding:6px 14px;border:1px solid var(--border);border-radius:999px;background:var(--surface);box-shadow:var(--shadow);font-size:13px}`;
if (typeof document !== "undefined" && "adoptedStyleSheets" in document) {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLE);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}

/**
 * What the shell hands over. The page's own modules come in as props, so this chunk imports React alone and the first
 * page splits into no extra shared chunks.
 */
export interface KeyDialogsProps {
  readonly connection: StudioConnection;
  readonly offered: boolean;
  readonly refused: number | undefined;
  readonly text: string;
  readonly useModalFocus: (root: RefObject<HTMLElement>, onEscape: () => void) => void;
}

export default function KeyDialogs(props: KeyDialogsProps): ReactElement {
  const { offered, refused } = props;
  // How many times Keep was chosen since the last offer or refusal opened, and whether the status says so.
  const [keeps, setKeeps] = useState(0);
  const [kept, setKept] = useState(false);
  useEffect(() => { if (offered) setKeeps(0); }, [offered]);
  useEffect(() => { if (refused !== undefined) setKeeps(0); }, [refused]);
  // The words arrive in an update of their own, once the modal has closed, so the polite region reads them out.
  useEffect(() => {
    setKept(false);
    if (keeps === 0) return;
    const show = setTimeout(() => setKept(true), KEPT_AFTER_MS);
    const hide = setTimeout(() => setKept(false), KEPT_AFTER_MS + KEPT_MS);
    return () => { clearTimeout(show); clearTimeout(hide); };
  }, [keeps]);
  return <>
    {offered && <KeyOffer {...props} onKeep={() => setKeeps((count) => count + 1)} />}
    {refused !== undefined && <KeyOfferRefusal key={refused} {...props} />}
    <div className="key-kept" role="status" data-testid="key-offer-kept">{kept && <span>{KEY_KEPT}</span>}</div>
  </>;
}

function KeyOffer({ connection, text, useModalFocus, onKeep }: KeyDialogsProps & { readonly onKeep: () => void }): ReactElement {
  const root = useRef<HTMLDialogElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  // Whether a mouse click on one of its buttons (not a key) closed the dialog.
  const pointer = useRef(false);
  const clicked = (event: MouseEvent<HTMLButtonElement>) => { pointer.current = event.detail > 0; };
  const keep = () => { connection.declineOffer(); onKeep(); };
  useModalFocus(root, keep);
  useEffect(() => {
    const dialog = root.current!;
    const fallback = dialog.closest(".studio")?.querySelector<HTMLElement>('[data-testid="theme-toggle"]');
    // The native modal makes the background inert; the shared hook handles keyboard cycling and Escape.
    dialog.showModal();
    keepButton.current?.focus();
    return () => {
      dialog.close();
      if (document.activeElement === document.body) fallback?.focus();
      // After a click, the control that gets focus back shows no keyboard ring (Chromium draws one for a scripted focus).
      const active = document.activeElement;
      if (pointer.current && active instanceof HTMLElement && active !== document.body) {
        active.blur();
        active.focus({ focusVisible: false } as FocusOptions);
      }
    };
  }, []);
  return (
    <dialog ref={root} className="reconnect-card key-offer" role="alertdialog" aria-modal="true"
      aria-labelledby="key-offer-title" aria-describedby="key-offer-body" data-testid="key-offer" onKeyDown={(event) => event.stopPropagation()}>
      <h2 id="key-offer-title" className="reconnect-title">Another key</h2>
      <p id="key-offer-body">{text}</p>
      <div className="key-offer-actions">
        <button ref={keepButton} type="button" className="button" data-variant="primary" data-testid="key-offer-keep" onClick={(event) => { clicked(event); keep(); }}>Keep this tab's key</button>
        <button type="button" className="button" data-variant="secondary" data-testid="key-offer-use" onClick={(event) => { clicked(event); void connection.acceptOffer(); }}>Use the link's key</button>
      </div>
    </dialog>
  );
}

function KeyOfferRefusal({ connection }: KeyDialogsProps): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  const dismiss = () => connection.dismissOfferRefusal();
  useEffect(() => {
    const alert = root.current!;
    const previous = document.activeElement as HTMLElement | null;
    // Whether focus last went to a control outside the alert: then closing it leaves focus alone, even when that control
    // has gone from the page since.
    let left = false;
    const moved = (event: FocusEvent) => { left = !alert.contains(event.target as Node); };
    document.addEventListener("focusin", moved);
    alert.focus();
    // Focus goes back to where it was when the alert took it, unless the person has moved it since.
    return () => {
      document.removeEventListener("focusin", moved);
      if (alert.contains(document.activeElement) || (!left && document.activeElement === document.body)) previous?.focus();
    };
  }, []);
  return (
    <div ref={root} className="key-refused" role="alert" tabIndex={-1} data-testid="key-offer-refused"
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); dismiss(); } }}>
      <p><strong>{KEY_REFUSED}</strong> {KEY_REFUSED_NEXT}</p>
      <button type="button" className="button" data-variant="secondary" onClick={dismiss}>Dismiss</button>
    </div>
  );
}
