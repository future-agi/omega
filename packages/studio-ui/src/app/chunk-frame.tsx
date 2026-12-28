// The frame of a sheet or drawer whose code is its own chunk (app/lazy-chunk.ts): the backdrop, the card or panel, the
// title, the description and the Close. It is in the page's initial load, and the chunk's loading shell and the loaded
// sheet both render it, so the sheet opens in the box its shell shows: the same size, place and title.

import { useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode, type Ref, type RefObject } from "react";
import { Icon } from "../icons/icons.js";
import { ChunkNote, reloadPage, type ChunkShellState } from "./lazy-chunk.js";
import { ownsModalFocus } from "./modal-stack.js";
import { useInitialModalFocus } from "./modal-stack-focus.js";
import { tabStops, tabTarget, useModalFocus } from "./useModalFocus.js";

type RetryProps = Pick<ChunkShellState, "retry">;
const retryTarget = '[data-testid="chunk-retry"]';
const drawerClose = ".drawer-head button";

export interface SheetFrameProps extends RetryProps {
  readonly title: string;
  readonly titleId: string;
  readonly description: string;
  /** The sheet's own class beside `sheet preset-sheet` (its width). */
  readonly className: string;
  /** The class of the box under the header that holds the sheet's controls and body. */
  readonly contentClassName: string;
  readonly testId?: string;
  readonly closeTestId: string;
  readonly close: () => void;
  /** Whether the sheet is reading what it shows (its chunk or its first data). */
  readonly busy: boolean;
  readonly rootRef?: RefObject<HTMLDivElement>;
  readonly headingRef?: RefObject<HTMLHeadingElement>;
  readonly children?: ReactNode;
}

/** A modal sheet: Tab stays in it, Escape closes it, and its title takes focus when it opens. */
export function SheetFrame(props: SheetFrameProps): ReactElement {
  const ownRoot = useRef<HTMLDivElement>(null), ownHeading = useRef<HTMLHeadingElement>(null);
  const root = props.rootRef ?? ownRoot, heading = props.headingRef ?? ownHeading;
  const { close } = props;
  // The Tab loop and Escape, then the first focus: the title, or Try again when the chunk did not load.
  useModalFocus(root, close, true);
  useInitialModalFocus(root, props.retry ? retryTarget : "h2");
  return <div className="sheet-backdrop" onClick={close}>
    <div ref={root} className={`sheet preset-sheet ${props.className}`} role="dialog" aria-modal="true" aria-labelledby={props.titleId}
      aria-busy={props.busy} data-testid={props.testId} onClick={(event) => event.stopPropagation()}>
      <header className="preset-sheet-head"><div><h2 ref={heading} tabIndex={-1} id={props.titleId} className="sheet-title">{props.title}</h2>
        <p className="sheet-text">{props.description}</p></div>
        <SheetClose label="Close" testId={props.closeTestId} close={close} /></header>
      <div className={props.contentClassName}>{props.children}<ChunkRetry retry={props.retry} /></div>
    </div>
  </div>;
}

/** The close control of every sheet and drawer frame: the header's cross, named for what it closes. */
export function SheetClose({ label, testId, close, buttonRef }: {
  readonly label: string; readonly testId?: string | undefined; readonly close: () => void;
  /** For a sheet that moves focus to its close itself. */
  readonly buttonRef?: Ref<HTMLButtonElement>;
}): ReactElement {
  return <button ref={buttonRef} type="button" className="icon-button" aria-label={label} data-testid={testId} onClick={close}><Icon name="cross" /></button>;
}

export interface DrawerFrameProps extends RetryProps {
  readonly title: string;
  readonly closeLabel: string;
  readonly testId?: string;
  readonly className?: string;
  readonly takeFocus?: boolean | undefined;
  /** This shell's host owns opener restoration, not the outgoing frame. */
  readonly handoff?: boolean;
  readonly close: () => void;
  readonly busy: boolean;
  readonly children?: ReactNode;
}

// A passive frame hands focus to its replacement only if focus was inside it.
let handoff: string | undefined;

function useFocusHandoff(root: RefObject<HTMLElement>, title: string | undefined): void {
  useLayoutEffect(() => {
    if (title === undefined) return;
    const frame = root.current;
    if (handoff === title) { handoff = undefined; frame?.querySelector<HTMLElement>(drawerClose)?.focus(); }
    return () => {
      if (frame === null || !frame.contains(document.activeElement)) return;
      // Only for a frame mounted in the same commit; a drawer that closes hands nothing to a later one.
      handoff = title;
      queueMicrotask(() => { if (handoff === title) handoff = undefined; });
    };
  }, [root, title]);
}

// The shell and record have separate DOM nodes but share the host's close callback. Record custody
// before React removes the shell, and discard any unclaimed handoff before a later opening.
const recordHandoffs = new WeakMap<() => void, boolean>();

export function useRecordFocus(root: RefObject<HTMLElement>, close: () => void, phase?: "loading" | "retry" | "loaded"): void {
  const opener = useRef<Element | null>(null);
  const owner = useRef(close);
  owner.current = close;
  const enabled = phase !== undefined;
  const shell = enabled && phase !== "loaded";
  useLayoutEffect(() => {
    const frame = root.current;
    if (!enabled || frame === null) return;
    if (shell) {
      const openedFrom = opener.current = document.activeElement;
      return () => {
        const host = owner.current, inside = frame.contains(document.activeElement);
        recordHandoffs.set(host, inside);
        // Unclaimed by a loaded record: the shell closed, so focus that was in it goes back to the opener.
        queueMicrotask(() => {
          if (recordHandoffs.delete(host) && inside && openedFrom instanceof HTMLElement && openedFrom.isConnected && !frame.isConnected) openedFrom.focus();
        });
      };
    }
    const host = owner.current, shellOwnedFocus = recordHandoffs.get(host);
    recordHandoffs.delete(host);
    if ((shellOwnedFocus === undefined || (shellOwnedFocus && document.activeElement === document.body)) && ownsModalFocus(frame)) frame.querySelector<HTMLElement>(drawerClose)?.focus();
  }, [root, enabled, shell]);
  useEffect(() => {
    const frame = root.current;
    if (!shell || frame === null) return;
    const retry = phase === "retry";
    const target = frame.querySelector<HTMLElement>(retry ? retryTarget : drawerClose);
    const active = document.activeElement;
    if (ownsModalFocus(frame) && (active === opener.current || active === document.body || frame.contains(active))) {
      target?.focus();
    } else if (retry) {
      // Retry can take focus once the person comes back to the drawer, not while the covering modal is open.
      const resume = () => {
        if (!ownsModalFocus(frame)) return;
        frame.removeEventListener("focusin", resume);
        target?.focus();
      };
      frame.addEventListener("focusin", resume);
      return () => frame.removeEventListener("focusin", resume);
    }
  }, [root, phase, shell]);
}

/** A nonmodal drawer wraps Tab while focus is inside it, without restoring focus on a chunk swap. */
export function drawerTab(event: ReactKeyboardEvent<HTMLElement>): void {
  const frame = event.currentTarget;
  if (event.key !== "Tab" || event.defaultPrevented || event.nativeEvent.isComposing || !frame.contains(document.activeElement)) return;
  const target = tabTarget(tabStops(frame), document.activeElement as HTMLElement | null, event.shiftKey);
  if (target !== undefined) { event.preventDefault(); target.focus(); }
}

/** A drawer at the page's right edge (receipts.css): its title, a Close and its body. */
export function DrawerFrame(props: DrawerFrameProps): ReactElement {
  const root = useRef<HTMLElement>(null);
  const focus = props.takeFocus || props.retry !== undefined;
  useFocusHandoff(root, focus ? undefined : props.title);
  useModalFocus(root, undefined, props.retry ? retryTarget : drawerClose, focus && !props.handoff);
  useRecordFocus(root, props.close, props.handoff ? (props.retry ? "retry" : "loading") : undefined);
  return <aside ref={root} className={props.className ?? "drawer memory-drawer"} role="dialog" aria-label={props.title} aria-busy={props.busy} data-testid={props.testId}
    onKeyDown={props.handoff ? drawerTab : undefined}>
    <header className="drawer-head"><h2 className="panel-title">{props.title}</h2>
      <SheetClose label={props.closeLabel} close={props.close} /></header>
    <div className="drawer-body">{props.children}<ChunkRetry retry={props.retry} /></div>
  </aside>;
}

/** Escape closes a drawer while no modal is over it, as the Memory and Keyed store drawers do. */
export function useDrawerEscape(close: () => void): void {
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing && document.querySelector('[aria-modal="true"]') === null) { event.preventDefault(); close(); }
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [close]);
}

/**
 * The line a chunk's shell shows in the place of the sheet's own loading line: the same words, or that it did not load.
 * Without Try again the chunk is trying again by itself (its note says which attempt), so the line offers nothing, nor does
 * it where only a reload helps: the note says that.
 */
export const chunkLine = (label: string, loading: string, failed: boolean, retry?: ChunkShellState["retry"]): string =>
  failed ? `${label} did not load.${retry && retry !== reloadPage ? " Try again." : ""}` : loading;

interface ModalDrawerFrameProps extends RetryProps {
  readonly title: string;
  readonly close: () => void;
  readonly busy: boolean;
  /** The drawer's own class beside `drawer` (a class list that already starts with `drawer` is taken as it is). */
  readonly className?: string;
  readonly closeTestId?: string;
  /** A drawer a link opens (Compare) goes under a shown sheet. */
  readonly beneath?: boolean;
  readonly children?: ReactNode;
}

const drawerClass = (className: string | undefined): string =>
  className === undefined ? "drawer" : className.split(" ").includes("drawer") ? className : `drawer ${className}`;

/** A modal drawer's frame, with a focused Close (or Try again), a Tab loop and Escape. */
export function ModalDrawerFrame({ title, close, busy, className, closeTestId, beneath = false, retry, children }: ModalDrawerFrameProps): ReactElement {
  const root = useRef<HTMLElement>(null);
  useModalFocus(root, close, retry ? retryTarget : "button", true, beneath);
  return <aside className={drawerClass(className)} ref={root} role="dialog" aria-modal="true" aria-label={title} aria-busy={busy}>
    <header className="drawer-head"><h2 className="panel-title">{title}</h2>
      <SheetClose label="Close" testId={closeTestId} close={close} /></header>
    <div className="drawer-body">{children}<ChunkRetry retry={retry} /></div>
  </aside>;
}

/**
 * What a modal drawer whose code is its own chunk (Thread state history, Edit state) shows while the chunk is held, or
 * when it did not load: its frame and title, a line, and a Close that has focus. Tab stays in it and Escape closes it, as
 * in the drawer.
 */
export function ModalDrawerShell({ failed, retry, loading, takeFocus: _takeFocus, ...frame }: Omit<ModalDrawerFrameProps, "busy" | "children" | "retry"> & ChunkShellState & {
  /** The drawer's own loading line, in place of "Loading <title>…". */
  readonly loading?: string;
}): ReactElement {
  const { title } = frame;
  return <ModalDrawerFrame {...frame} busy={!failed} retry={retry}>
    <p className="muted" role="status">{chunkLine(title, loading ?? `Loading ${title.toLowerCase()}…`, failed, retry)}</p>
  </ModalDrawerFrame>;
}

/** A loading shell for a drawer beside the workspace. */
export function DrawerChunkShell({ title, close, failed, retry }: { readonly title: string; readonly close: () => void } & ChunkShellState): ReactElement {
  useDrawerEscape(close);
  return <DrawerFrame title={title} closeLabel={`Close ${title.toLowerCase()}`} className="drawer" close={close} busy={!failed} retry={retry} takeFocus handoff={title === "Run record"}>
    <p className="muted" role="status">{chunkLine(title, `Loading ${title.toLowerCase()}…`, failed, retry)}</p>
  </DrawerFrame>;
}

/**
 * A chunk's error, the same in every sheet: why the last attempt failed and which it was, and Try again once the
 * automatic attempts are over (during them the note says the chunk is trying again), or Reload the page when the server no
 * longer has the file.
 */
let notes = 0;
export function ChunkRetry({ retry }: RetryProps): ReactElement | null {
  const note = useContext(ChunkNote), [id] = useState(() => `chunk-note-${++notes}`);
  // Polite, so each attempt's note is heard while no Try again (and its description) has focus.
  return retry === undefined && !note ? null : <>{note && <p className="muted" id={id} aria-live="polite">{note}</p>}
    {retry && <button type="button" className="button" data-variant="primary" data-testid="chunk-retry" aria-describedby={note ? id : undefined} onClick={retry}>{retry === reloadPage ? "Reload the page" : "Try again"}</button>}</>;
}

/** The frame a small sheet (Deploy, Stop or resume, Help, Switch to a real model) shows while its chunk loads, or when it did not load: its title, a line and the cross. */
export function HeaderSheetShell({ close, failed, retry, titleId, title, label, loading }: { readonly close: () => void } & ChunkShellState & {
  readonly titleId: string; readonly title: string; readonly label: string; readonly loading: string;
}): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, retry ? '[data-testid="chunk-retry"]' : "header button");
  return <div className="sheet-backdrop" onClick={close}>
    <div ref={root} className="sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-busy={!failed}
      onClick={(event) => event.stopPropagation()}>
      <header className="sheet-head"><h2 id={titleId} className="panel-title">{title}</h2>
        <SheetClose label="Close" close={close} /></header>
      <p role="status">{chunkLine(label, loading, failed, retry)}</p>
      <ChunkRetry retry={retry} />
    </div>
  </div>;
}

/** What a page whose code is its own chunk (Runs, Projects) shows while the chunk is held, or when it did not load: the header stays, and the page says why and tries again. */
export function PageChunkShell({ label, failed, retry }: { readonly label: string } & ChunkShellState): ReactElement {
  return <main className="home-page" aria-busy={!failed}><div className="home-column">
    {failed && <h1 className="sr-only">{label}</h1>}
    <p className="muted" role="status">{chunkLine(label, "Loading…", failed, retry)}</p>
    <ChunkRetry retry={retry} />
  </div></main>;
}
