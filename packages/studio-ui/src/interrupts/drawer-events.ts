// Asking the run's ⋯ menu to open one of its drawers from anywhere on the page: one concern. A decided note
// links to its entry; the run menu listens and opens the run record on that entry, of the turn the decision was made in
// (an earlier turn's decision is not in the record of the turn the page shows). Home, the Runs page and a tracing project have
// no run menu: what is asked for there, and what has to stand over an open sheet, goes to the page's own place for it
// (app/PageDrawers.tsx), so that no such button does nothing.

const EVENT = "omega-studio:open-drawer";
const PAGE_EVENT = "omega-studio:open-page-drawer";

export interface DrawerRequest {
  readonly drawer: string;
  /** What the drawer should show first (a receipt id for the run record). */
  readonly focus: string | undefined;
  /** The turn (run) the drawer is about, when it is not necessarily the one the page shows (a decision's own run). */
  readonly runId?: string | undefined;
  /** That run's own thread (null: it has none), when the asker knows it; absent keeps the page's thread. */
  readonly threadId?: string | null;
}

export function openStudioDrawer(drawer: string, focus?: string, runId?: string, threadId?: string | null): void {
  const detail = { drawer, focus, runId, ...(threadId === undefined ? {} : { threadId }) };
  // Nobody took it: no page of a run is open.
  if (window.dispatchEvent(new CustomEvent<DrawerRequest>(EVENT, { detail, cancelable: true }))) askPage(detail);
}

/** Opens a run's record over what is open, a sheet too, and leaves that as it is: a reviewer reads it and goes on in the review. */
export function openRecordOver(runId: string, threadId: string | null): void {
  askPage({ drawer: "audit", focus: undefined, runId, threadId });
}

const askPage = (detail: DrawerRequest) => void window.dispatchEvent(new CustomEvent<DrawerRequest>(PAGE_EVENT, { detail }));

/** Calls `listener` for every drawer request; false from it leaves the request to another. Returns the unsubscribe. */
export function onDrawerRequest(listener: (request: DrawerRequest) => boolean | void): () => void {
  const handle = (event: Event) => { if (listener((event as CustomEvent<DrawerRequest>).detail) !== false) event.preventDefault(); };
  window.addEventListener(EVENT, handle);
  return () => window.removeEventListener(EVENT, handle);
}

/** Calls `listener` for what the page itself has to open. Returns the unsubscribe. */
export function onPageDrawer(listener: (request: DrawerRequest) => void): () => void {
  const handle = (event: Event) => listener((event as CustomEvent<DrawerRequest>).detail);
  const page = window;
  page.addEventListener(PAGE_EVENT, handle);
  return () => page.removeEventListener(PAGE_EVENT, handle);
}
