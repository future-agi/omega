// That this tab took a key the server accepted (the caller popover's Use a different key), kept across the reload that follows in this
// tab's sessionStorage, so the reloaded page says once who it is signed in as (CallerChip's live region). Read and removed when the chip
// first shows for a ready server, so a later page in this tab never says it.

const KEY = "omega.studio.keySwitched";

/** Kept just before an accepted key's reload. */
export function noteSwitched(): void {
  try { sessionStorage.setItem(KEY, "1"); } catch { /* storage refused: the reloaded page says nothing about it */ }
}

/** Whether this page loaded after a key switch; removed from storage as it is read. */
export function takeSwitched(): boolean {
  try { const was = sessionStorage.getItem(KEY) !== null; sessionStorage.removeItem(KEY); return was; } catch { return false; }
}
