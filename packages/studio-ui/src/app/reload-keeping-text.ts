// Reload, and what was typed and not sent stands in its box again: one concern. The words wait in this tab only, for the
// next load of the same address, and are taken out as it begins.

const KEY = "omega-studio-unsent";
/** The boxes a person writes to an agent in: Graph's message and JSON box, and Chat's. */
const BOXES = ["composer-message", "run-input", "chat-input"];
const WAIT_MS = 20_000;

const boxOf = (id: string): HTMLTextAreaElement | undefined => {
  const box = document.getElementById(id);
  return box instanceof HTMLTextAreaElement ? box : undefined;
};

export function reloadKeepingText(): void {
  const typed = BOXES.flatMap((id) => {
    const text = boxOf(id)?.value ?? "";
    return text.trim() === "" ? [] : [{ id, text }];
  })[0];
  try {
    if (typed !== undefined)
      sessionStorage.setItem(KEY, JSON.stringify({ at: location.hash, ...typed }));
  } catch {
    // A tab without storage loses them, as with the browser's own reload.
  }
  location.reload();
}

/** Called once as the page starts: puts the words back when their box is drawn, unless something stands in it. */
export function restoreText(): void {
  let kept: { readonly at?: unknown; readonly id?: unknown; readonly text?: unknown };
  try {
    const stored = sessionStorage.getItem(KEY);
    if (stored === null) return;
    sessionStorage.removeItem(KEY);
    kept = JSON.parse(stored) as typeof kept;
  } catch {
    return;
  }
  const { at, id, text } = kept;
  if (at !== location.hash || typeof id !== "string" || typeof text !== "string") return;
  const put = (): boolean => {
    const box = boxOf(id);
    if (box === undefined) return false;
    // The box's own setter, so that a box whose value React holds takes it as typed.
    if (box.value.trim() === "") {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return true;
  };
  const drawn = new MutationObserver(() => {
    if (put()) drawn.disconnect();
  });
  if (!put()) {
    drawn.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => drawn.disconnect(), WAIT_MS);
  }
}
