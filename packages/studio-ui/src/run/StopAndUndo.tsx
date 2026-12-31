// Stop and undo, in two steps (as the evaluator delete and the thread prune confirm): the button asks "Undo this turn?",
// and only Undo turn acts. Keep it goes back. Shown only where the turn can be undone (run/stop-undo.ts).
import { useState, type ReactElement } from "react";

/** The row gets shorter when the undo begins, so the second press of a double click lands on what slid under it: a link. It does nothing. */
function takeSecondPress(): void {
  const take = (event: MouseEvent) => { if (event.detail > 1) { event.preventDefault(); event.stopPropagation(); } };
  window.addEventListener("click", take, true);
  setTimeout(() => window.removeEventListener("click", take, true), 1_000);
}

export function StopAndUndo({ testId, onUndo }: { readonly testId: string; readonly onUndo: () => void | Promise<void> }): ReactElement {
  const [asking, setAsking] = useState(false);
  const [undoing, setUndoing] = useState(false);
  // A rollback can take a while: while it is pending the button is replaced by a status, so a second confirm cannot be made.
  const confirm = () => {
    setAsking(false);
    takeSecondPress();
    const pending = onUndo();
    if (pending === undefined) return;
    setUndoing(true);
    void pending.then(() => setUndoing(false), () => setUndoing(false));
  };
  if (undoing) return <span className="quiet" role="status" data-testid={`${testId}-pending`}>Undoing…</span>;
  if (!asking) {
    return (
      <button type="button" className="text-button" data-testid={testId} title="Stop this turn and put the chat back as it was before it"
        onClick={() => setAsking(true)}>Stop and undo</button>
    );
  }
  return (
    <>
      <span className="quiet">Undo this turn? The chat goes back to before it. What the steps did outside this chat stays.</span>
      <button type="button" className="button" data-variant="danger" data-testid={`${testId}-confirm`} onClick={confirm}>Undo turn</button>
      <button type="button" className="text-button" data-testid={`${testId}-keep`} onClick={() => setAsking(false)}>Keep it</button>
    </>
  );
}
