// A review was saved: whoever shows a run's review summary reads it again. One concern, no state.
const EVENT = "omega-studio:review-saved";
export function announceReviewSaved(): void { if (typeof window !== "undefined") window.dispatchEvent(new Event(EVENT)); }
export function onReviewSaved(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const target = window;
  target.addEventListener(EVENT, listener);
  return () => target.removeEventListener(EVENT, listener);
}
