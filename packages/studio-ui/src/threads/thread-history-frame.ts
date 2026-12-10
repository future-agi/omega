export const THREAD_HISTORY_FRAME = { title: "Thread state history", className: "thread-history-dock", closeTestId: "thread-history-close" } as const;

/**
 * The control Thread state history opened from ("More for this turn", the History choice), so Close and Esc give focus
 * back to it. Noted as the history's frame first renders (its held chunk's frame, then the history itself), while focus is
 * still on the opener; a frame that renders with focus already inside the history keeps the earlier note.
 */
export const historyOpener: { element: HTMLElement | null } = { element: null };

export function noteHistoryOpener(): HTMLElement | null {
  if (typeof document === "undefined" || typeof HTMLElement === "undefined") return historyOpener.element;
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body && active.closest(`.${THREAD_HISTORY_FRAME.className}`) === null) historyOpener.element = active;
  return historyOpener.element;
}
