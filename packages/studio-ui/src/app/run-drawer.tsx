// The run's drawer, one open at a time: one concern. The ⋯ menu opens one (registry.ts lists them); anything else on
// the page can ask for one (interrupts/drawer-events.ts: a decision's "run record" link opens the run record on its
// entry, in the record of the turn the decision was made in, which may be an earlier turn than the one the page shows:
// the story is left as it is). Selecting another run closes it, except the chat's History: it is about the chat, not one run,
// so it stays open while the page moves between the chat's runs (a message that is sent starts the next one). In the agent workspace Timing is not a drawer: it takes
// the map's place (TimingView.tsx), and any other drawer asked for (as a decision's link does) replaces it.
// Closing a focused drawer gives focus back to its opener (a turn's subagent chip, a ⋯ trigger, a link) if the opener
// is still on the page and not covered by a modal. A drawer whose panel handles Esc itself (Subagents: an open row
// collapses first, then the panel closes) is left to it while focus is inside it (`drawerOwnsEscape`). A page with no
// Esc of its own (Chat) closes the open drawer on Esc from anywhere else, the message box too (`useRunDrawerEscape`);
// Esc from a text box closes it and leaves focus in that box.

import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { onDrawerRequest } from "../interrupts/drawer-events.js";
import { DrawerFollow } from "./drawer-follow.js";
import type { RunModel } from "../run/run-model.js";
import { ownsModalFocus } from "./modal-stack.js";
import { STUDIO_DRAWERS, type DrawerProps } from "./registry.js";

export interface OpenDrawer {
  readonly id: string;
  /** What it shows first (a receipt id), when it was asked for from elsewhere on the page. */
  readonly focus: string | undefined;
  /** The run it is about, when it was asked for with one (a decision's own turn); else the run the page shows. */
  readonly runId?: string | undefined;
  /** That run's own thread (null: none), when the asker named it; absent: the page's thread. */
  readonly threadId?: string | null;
  /** The run the page is moving to with this drawer kept open on its own run (Edit state's new fork). */
  readonly stays?: string;
}

/** The run an open drawer is about: the one it was asked for, else the one the page shows. */
export function drawerRunId(open: OpenDrawer, shownRunId: string | undefined): string | undefined {
  return open.runId ?? shownRunId;
}

export interface RunDrawerControl {
  readonly open: OpenDrawer | undefined;
  /** Opens a registered drawer: `focus` is what it shows first, `runId` the run it is about (else the page's). */
  openDrawer(id: string, focus?: string, runId?: string): void;
  /** Closes it; restores an uncovered opener if focus drops to the body, unless `keepFocus` is set. */
  close(keepFocus?: boolean): void;
  /**
   * Shows `open` in the open drawer's place (Chat's turn panel pointed at a newer turn's spawn: subagent-chip.tsx
   * ChatSubagents): what opened the drawer keeps its place.
   */
  readonly repoint?: (open: OpenDrawer) => void;
  /** Keeps the open drawer on `from` (its run) while the page moves to `to`. */
  follow?(from: string | undefined, to: string): void;
  /**
   * Gives focus back to what opened the drawer when that was inside a hidden pane as the drawer closed (below 1024 px
   * the drawer takes the story's place, so a turn's ⋯ is hidden): the page calls it once that pane shows again. True
   * when it moved focus; false when there was nothing to give back or it is still hidden.
   */
  readonly restoreFocus?: () => boolean;
}

/** Drawers about the whole chat: they stay, and are not opened afresh, while the page shows another run of it. */
const CHAT_DRAWERS: ReadonlySet<string> = new Set(["thread-history"]);

/** Drawers whose panel handles Esc itself (Subagents collapses an open row first, then closes). */
export const DRAWERS_OWNING_ESCAPE: ReadonlySet<string> = new Set(["subagents"]);

/** Whether Esc is the open drawer's own: a drawer that handles Esc, with focus inside a drawer. */
export function drawerOwnsEscape(drawerId: string, active: Element | null): boolean {
  return DRAWERS_OWNING_ESCAPE.has(drawerId) && active !== null && active.closest(".drawer, [role=\"dialog\"]") !== null;
}

/** What has focus at this moment, to give it back later; nothing for the page itself. */
function focusedNow(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const active = document.activeElement;
  return typeof HTMLElement !== "undefined" && active instanceof HTMLElement && active !== document.body ? active : null;
}

export function useRunDrawer(runId: string | undefined, threadId?: string): RunDrawerControl {
  const [open, setOpen] = useState<OpenDrawer | undefined>(undefined);
  const opener = useRef<HTMLElement | null>(null);
  // The opener that was in a hidden pane when the drawer closed: focus goes back to it once the page shows that pane.
  const hiddenOpener = useRef<HTMLElement | null>(null);
  const show = useCallback((next: OpenDrawer) => { opener.current = focusedNow(); hiddenOpener.current = null; setOpen(next); }, []);
  useEffect(() => onDrawerRequest((request) => {
    if (!STUDIO_DRAWERS.some((drawer) => drawer.id === request.drawer)) return false;
    show({ id: request.drawer, focus: request.focus, runId: request.runId,
      ...(Object.hasOwn(request, "threadId") ? { threadId: request.threadId } : {}) });
    return true;
  }), [show]);
  // Another run closes the drawer, unless it is the run the drawer let the page move to (follow).
  const chat = useRef({ before: threadId, now: threadId });
  chat.current.now = threadId;
  useEffect(() => {
    const sameChat = chat.current.now !== undefined && chat.current.before === chat.current.now;
    setOpen((current) => current !== undefined && (sameChat && CHAT_DRAWERS.has(current.id) || current.stays !== undefined && current.stays === runId) ? current : undefined);
  }, [runId]);
  useEffect(() => { chat.current.before = threadId; }, [threadId]);
  // Removing the focused drawer drops focus to the body; leave it alone if another surface has it. An opener in a hidden
  // pane gets focus back once the page shows that pane (restoreFocus).
  const wasOpen = useRef(false);
  useEffect(() => {
    const isOpen = open !== undefined;
    if (wasOpen.current && !isOpen) {
      const back = opener.current;
      opener.current = null;
      if (back?.isConnected && document.activeElement === document.body && ownsModalFocus(back)) {
        if (back.closest("[hidden]") === null) back.focus({ preventScroll: true });
        else hiddenOpener.current = back;
      }
    }
    wasOpen.current = isOpen;
  }, [open]);
  const restoreFocus = useCallback((): boolean => {
    const back = hiddenOpener.current;
    if (back === null) return false;
    if (!back.isConnected) { hiddenOpener.current = null; return false; }
    if (back.closest("[hidden]") !== null || !ownsModalFocus(back)) return false;
    hiddenOpener.current = null;
    back.focus({ preventScroll: true });
    return true;
  }, []);
  const openDrawer = useCallback((id: string, focus?: string, about?: string) => show(about === undefined ? { id, focus } : { id, focus, runId: about }), [show]);
  const close = useCallback((keepFocus?: boolean) => { if (keepFocus === true) opener.current = null; setOpen(undefined); }, []);
  const follow = useCallback((from: string | undefined, to: string) =>
    setOpen((current) => current === undefined || threadId !== undefined && CHAT_DRAWERS.has(current.id) ? current : { ...current, runId: current.runId ?? from, stays: to }), [threadId]);
  return { open, openDrawer, close, repoint: setOpen, follow, restoreFocus };
}

/**
 * Esc closes the open drawer from anywhere on the page, the message box included, unless something on the way handled
 * it (a menu, an edit box), focus is in a menu or popover, a modal sheet or another popover dialog is open (the Waiting list), the key ends a text composition (IME),
 * or the drawer handles it itself with focus inside it. Focus goes back to what opened it.
 */
export function useRunDrawerEscape(control: RunDrawerControl): void {
  const current = useRef(control);
  current.current = control;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { open, close } = current.current;
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || open === undefined) return;
      if (drawerOwnsEscape(open.id, document.activeElement)) return;
      // Esc in a menu, a popover or a modal sheet is theirs, even where they close without marking it handled.
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="menu"], [role="listbox"], [aria-modal="true"], [data-popover]') != null) return;
      if (typeof document !== "undefined" && document.querySelector('[aria-modal="true"], [role="dialog"]:not(.drawer)') !== null) return;
      event.preventDefault();
      close(target?.closest('textarea, input, [contenteditable="true"]') != null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

export interface RunDrawerHostProps {
  readonly control: RunDrawerControl;
  readonly entryId: string;
  readonly runId: string | undefined;
  readonly threadId: string | undefined;
  readonly run: RunModel | undefined;
  /** The entry's graph as the page read it: a drawer names steps by their declared labels. */
  readonly graph?: DrawerProps["graph"];
}

/**
 * The open drawer, given the run the page shows (it follows that run, or the run it was asked for: a decision's own turn);
 * nothing when none is open. The shown run's live model goes with it only when the drawer is about that run.
 */
export function RunDrawerHost({ control, entryId, runId, threadId, run, graph }: RunDrawerHostProps): ReactElement | null {
  const { open } = control;
  // The model of the run the drawer is about, kept while the page has moved on to the run it let the page follow.
  const held = useRef<RunModel | undefined>(undefined);
  const drawer = open === undefined ? undefined : STUDIO_DRAWERS.find((item) => item.id === open.id);
  if (drawer === undefined || open === undefined) { held.current = undefined; return null; }
  const about = drawerRunId(open, runId);
  if (about === runId) held.current = run;
  const thread = Object.hasOwn(open, "threadId") ? open.threadId ?? undefined : threadId;
  // A drawer about a whole chat stays the same one while the page goes from run to run of it.
  const of = CHAT_DRAWERS.has(drawer.id) && thread !== undefined ? `chat:${thread}` : about ?? "";
  const follow = control.follow === undefined ? undefined : (to: string) => control.follow!(about, to);
  return (
    <DrawerFollow.Provider value={follow}>
      <drawer.Drawer key={`${drawer.id}:${of}:${open.focus ?? ""}`} close={control.close} entryId={entryId} runId={about} threadId={thread}
        run={about === runId ? run : open.stays !== undefined && open.stays === runId ? held.current : undefined} focus={open.focus} graph={graph} />
    </DrawerFollow.Provider>
  );
}
