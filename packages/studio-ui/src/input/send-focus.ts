// Where a send leaves focus (STUDIO-10X §6.4 Composer, §6.8, §6.9; K5): one concern. The box a turn was sent from keeps
// focus, so the next message can be typed at once (K1); but nobody is typing in it until they use it again, so a card the
// turn raises (a failure's Add a model or Retry this step, a decision) may take focus from it, and Enter or `a` acts on
// what was raised. (Before this, a message typed into the story's composer and sent with Enter left the failure card
// without focus in every engine: the box never unmounts on a failed turn, and the card never takes focus from a field.)
// The send marks the field it was made from; the mark goes as soon as the person uses the box again (a key, a pointer,
// any input), when focus leaves it, and when the send did not go ahead (Add a model cancelled: the words are kept for
// editing). The cards ask `typingIn` before they take focus.

/** The attribute a send puts on the field it was made from. */
export const SENT_MARK = "data-sent-from";

/** What counts as a field someone types in. */
export const FIELD_SELECTOR = "input, textarea, select, [contenteditable=true]";

/** The part of an element `typingIn` reads. */
export interface FocusElement {
  closest(selectors: string): FocusElement | null;
  hasAttribute(name: string): boolean;
}

/** The part of a field that marking reads and writes. */
export interface MarkElement {
  closest(selectors: string): MarkElement | null;
  setAttribute(name: string, value: string): void;
}

/** The part of the composer's form that clearing reads. */
export interface MarkForm {
  querySelectorAll(selectors: string): Iterable<{ removeAttribute(name: string): void }>;
}

/** Someone is typing: focus is in a field, and not one a turn was just sent from (and left untouched since). */
export function typingIn(active: FocusElement | null): boolean {
  const field = active?.closest(FIELD_SELECTOR) ?? null;
  return field !== null && !field.hasAttribute(SENT_MARK);
}

/**
 * Marks the field of the composer's `form` that has focus (`active`) as the one a send was just made from. A button
 * (Send, Run) is not marked, nor a field of another form (forms do not nest, so a field's form is the closest one).
 */
export function markSent(form: object | null, active: MarkElement | null): void {
  const field = active?.closest(FIELD_SELECTOR) ?? null;
  if (form !== null && field !== null && field.closest("form") === form) field.setAttribute(SENT_MARK, "");
}

/** The person is using the composer again (or the send did not go ahead): no field of it is marked. */
export function clearSent(form: MarkForm | null): void {
  if (form === null) return;
  for (const field of form.querySelectorAll(`[${SENT_MARK}]`)) field.removeAttribute(SENT_MARK);
}
