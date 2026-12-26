// Where the keyboard goes when a card is replaced under the person (one concern). A run asks what still waits again, as another
// question, when somebody else answers one of its questions: the card that was open is gone and another stands in its place. The
// next letter of a sentence must not approve that one. So the field the person typed in has the focus again, with the text so
// far, when the same is asked again, and nothing has it when something else is; and `a` and `r` do nothing on the new card until
// the person did something on it (`held`). A card that comes because the person decided, or chose another one, works at once.

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { typingIn } from "../input/send-focus.js";
import { decidedHere } from "./decided-here.js";
import { asksAtOnePlace, asksTheSame, stoppedWaitingAt } from "./kept-drafts.js";

type Field = HTMLInputElement | HTMLTextAreaElement;
interface Typing {
  /** The field by what every card of its kind names it. */
  readonly field: string;
  caret: number | undefined;
}
interface Shown {
  readonly item: StudioInterrupt;
  /** When its card went; undefined while it is there. */
  leftAt: number | undefined;
  typing: Typing | undefined;
  /** It came because the person answered another one, and they did nothing on it yet. */
  next: boolean;
}
/** The card the person has before them, or had last. */
let shown: Shown | undefined;

/** Two clocks of one change: the page's list and its cards do not learn of it in the same moment. */
const SAME_MOMENT_MS = 1_000;

const nameOf = (field: Element): string =>
  field.getAttribute("data-field") ?? field.getAttribute("data-testid") ?? "";
const fieldOf = (target: EventTarget | null): Field | undefined =>
  typeof HTMLElement !== "undefined" && target instanceof HTMLElement && typingIn(target)
    ? (target.closest<Field>("input, textarea") ?? undefined)
    : undefined;
/** Where the text goes on; a number field does not say. */
const caretOf = (field: Field): number | undefined => {
  try {
    return field.selectionEnd ?? undefined;
  } catch {
    return undefined;
  }
};

/** What the card of `item` took the place of, when that went under the person's hands; undefined when the person did it. */
function tookPlaceOf(item: StudioInterrupt): Shown | undefined {
  const last = shown;
  const answered = last !== undefined && decidedHere(last.item.id);
  // The run asks the next one anew because of that answer: still the person's own doing.
  const next = answered || (last?.next === true && asksTheSame(last.item, item));
  shown = { item, leftAt: undefined, typing: undefined, next };
  if (last === undefined || last.item.id === item.id || next) return undefined;
  const left = last.leftAt ?? Date.now();
  const stopped = stoppedWaitingAt(last.item.id);
  const under =
    stopped !== undefined
      ? left >= stopped - SAME_MOMENT_MS
      : asksAtOnePlace(last.item, item) && Date.now() - left < SAME_MOMENT_MS;
  return under ? last : undefined;
}

/** Puts the focus into the field `typing` names, where its text goes on; only while nothing has it. */
function backInto(card: HTMLElement | null, typing: Typing): void {
  if (document.activeElement !== null && document.activeElement !== document.body) return;
  const field = [...(card?.querySelectorAll<Field>("input, textarea") ?? [])].find(
    (item) => nameOf(item) === typing.field,
  );
  if (field === undefined) return;
  field.focus({ preventScroll: true });
  const caret = typing.caret ?? field.value.length;
  try {
    field.setSelectionRange(caret, caret);
  } catch {
    // A number field takes no caret: written again, its text has it at the end.
    const text = field.value;
    field.value = "";
    field.value = text;
  }
}

export interface CardFocus {
  /** The card came under the person's hands: its keys do nothing until `touch`. */
  readonly held: boolean;
  /** The person did something on this card. */
  readonly touch: () => void;
  readonly onFocus: (event: { readonly target: EventTarget }) => void;
  readonly onBlur: (event: { readonly relatedTarget: EventTarget | null }) => void;
  readonly onType: (event: { readonly target: EventTarget }) => void;
  readonly onCaret: (event: { readonly target: EventTarget }) => void;
}

/** `formKey` changes when the card's form is opened anew with the text that was carried to it. */
export function useCardFocus({
  item,
  open,
  card,
  formKey,
  mayTakeFocus,
}: {
  readonly item: StudioInterrupt;
  readonly open: boolean;
  readonly card: RefObject<HTMLElement>;
  readonly formKey: string;
  readonly mayTakeFocus: (() => boolean) | undefined;
}): CardFocus {
  const [held, setHeld] = useState(false);
  const typed = useRef<Typing | undefined>(undefined);
  useLayoutEffect(() => {
    if (!open) return;
    return () => {
      if (shown?.item.id === item.id) shown.leftAt ??= Date.now();
    };
  }, [item.id, open]);
  useEffect(() => {
    if (!open) return;
    const before = tookPlaceOf(item);
    if (before !== undefined) setHeld(true);
    if (before?.typing !== undefined) {
      typed.current = asksTheSame(before.item, item) ? before.typing : undefined;
      return;
    }
    if (mayTakeFocus?.() === false || typingIn(document.activeElement)) return;
    card.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id]);
  useEffect(() => {
    if (typed.current !== undefined) backInto(card.current, typed.current);
  }, [item.id, formKey, card]);
  // A press anywhere else ends the typing, and one made after the card went is the person going on by themselves. A press on
  // what names this question (the card, its row in the waiting list) is the person choosing it.
  useEffect(() => {
    if (!open || typeof document === "undefined" || typeof document.addEventListener !== "function")
      return;
    const page = document;
    const press = (event: Event) => {
      const named =
        event.target instanceof Element ? event.target.closest("[data-interrupt-id]") : null;
      if (named?.getAttribute("data-interrupt-id") === item.id) setHeld(false);
      if (shown === undefined) return;
      if (shown.leftAt !== undefined) shown = undefined;
      else if (fieldOf(event.target) === undefined) shown.typing = undefined;
    };
    page.addEventListener("pointerdown", press, true);
    page.addEventListener("click", press, true);
    return () => {
      page.removeEventListener("pointerdown", press, true);
      page.removeEventListener("click", press, true);
    };
  }, [open, item.id]);
  const note = (target: EventTarget | null) => {
    if (shown?.item.id !== item.id) return;
    const field = fieldOf(target);
    if (field !== undefined) shown.next = false;
    shown.typing =
      field === undefined ? undefined : { field: nameOf(field), caret: caretOf(field) };
  };
  return {
    held,
    touch: () => setHeld(false),
    onFocus: (event) => note(event.target),
    onBlur: (event) => {
      if (event.relatedTarget !== null) note(event.relatedTarget);
    },
    onType: (event) => {
      typed.current = undefined;
      note(event.target);
    },
    onCaret: (event) => note(event.target),
  };
}
