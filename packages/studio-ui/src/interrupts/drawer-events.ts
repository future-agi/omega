// Asking the run's ⋯ menu to open one of its drawers from anywhere on the page: one concern. A decided note
// links to its entry; the run menu listens and opens the run record on that entry, of the turn the decision was made in
// (an earlier turn's decision is not in the record of the turn the page shows).

const EVENT = "omega-studio:open-drawer";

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
  window.dispatchEvent(new CustomEvent<DrawerRequest>(EVENT, { detail: { drawer, focus, runId, ...(threadId === undefined ? {} : { threadId }) } }));
}

/** Calls `listener` for every drawer request. Returns the unsubscribe. */
export function onDrawerRequest(listener: (request: DrawerRequest) => void): () => void {
  const handle = (event: Event) => listener((event as CustomEvent<DrawerRequest>).detail);
  window.addEventListener(EVENT, handle);
  return () => window.removeEventListener(EVENT, handle);
}
