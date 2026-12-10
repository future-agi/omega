// That this tab signed out (the caller popover's Sign out), kept across the reload that follows in this tab's sessionStorage, so the
// sign-in page can say what happened. Use a different key signs nothing out (it keeps this sign-in until the server accepts the new key),
// so Sign out is the only writer. It is read and removed as the page loads, whatever that page shows, so a later sign-in page in this
// tab never says it.

const KEY = "omega.studio.signedOut";
let taken: string | null | undefined;

/** Kept just before Sign out's reload. */
export function noteSignedOut(): void {
  try { sessionStorage.setItem(KEY, "out"); } catch { /* storage refused: the page says nothing about it */ }
}

/** Whether this tab signed out ("out"), read once per page (StrictMode's second read gets the same answer) and removed from storage. */
export function takeSignedOut(): string | null {
  if (taken === undefined) {
    try { taken = sessionStorage.getItem(KEY); sessionStorage.removeItem(KEY); } catch { taken = null; }
  }
  return taken;
}

takeSignedOut();
