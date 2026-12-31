// Where the keyboard goes when a card comes (one concern). A run asks what still waits again, as another question, when one of
// its questions is answered, and shows the next one when the open one is: a card can be replaced at any moment, by somebody
// else too, while the person goes on typing. No letter may approve then. So the keys `a` and `r` are held on every card that
// comes by itself, until the person does something on it (`held`): that is every card but the first one, one the person went to
// or chose, and the next one after their own answer. Why a card went is not asked: the page's list can learn of it later than
// its cards do. The field the person typed in has the focus again, with the text so far, when the same question is asked
// again; a card that asks something else takes no focus from somebody who types. The rest of a sentence whose field went is
// no key of the page either: `d`, `k` or `b` would change what is shown.

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { typingIn } from "../input/send-focus.js";
import { decidedHere } from "./decided-here.js";
import { askedNow, asksTheSame } from "./kept-drafts.js";

type Field = HTMLInputElement | HTMLTextAreaElement;
interface Shown {
  readonly item: StudioInterrupt;
  readonly cameAt: number;
  /** When its card went; undefined while it is there. */
  leftAt: number | undefined;
  /** It came because of the person's own answer. */
  readonly next: boolean;
  held: boolean;
  /** Lets its keys work. */
  release: (() => void) | undefined;
}
/** What the person writes, and for which question: it outlives the card, until they go to something else. */
interface Writing {
  readonly item: StudioInterrupt;
  /** The field by what every card of its kind names it. */
  readonly field: string;
  readonly caret: number | undefined;
}
/** The card that is open, or was last. */
let shown: Shown | undefined;
let writing: Writing | undefined;
/** The question whose row or "Decide" the person pressed last, until its card came. */
let chosen: string | undefined;
/** When the person last used something outside the open card, and when they last typed a letter. */
let wentAt = 0;
let letterAt = 0;

/** A person who typed a letter this long ago may be in the middle of a sentence. */
const TYPING_MS = 2_000;
/** What a person did just before a card went is why it went. */
const JUST_BEFORE_MS = 500;
const USED = "a[href], button, summary, select, input, [role='button'], [role='option']";

const nameOf = (field: Element): string =>
  field.getAttribute("data-field") ?? field.getAttribute("data-testid") ?? "";
const elementOf = (target: EventTarget | null): Element | undefined =>
  typeof Element !== "undefined" && target instanceof Element ? target : undefined;
const questionOf = (target: Element | undefined): string | undefined =>
  target?.closest("[data-interrupt-id]")?.getAttribute("data-interrupt-id") ?? undefined;
const fieldOf = (target: Element | undefined): Field | undefined =>
  target !== undefined && typingIn(target)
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

/** Takes `item` as the card that is open now, and says whether it came by itself. */
function comes(item: StudioInterrupt): boolean {
  const last = shown;
  const now = Date.now();
  const own = last !== undefined && decidedHere(last.item.id);
  // After that answer the run asks the next one anew: the same card once more, and still the person's doing.
  const once = last?.next === true && asksTheSame(last.item, item) && letterAt <= last.cameAt;
  const picked = chosen !== undefined && askedNow(chosen, [item]) === item.id;
  if (picked || (own && writing?.item.id === last.item.id)) writing = undefined;
  const held = ((): boolean => {
    if (writing !== undefined) return true;
    if (own || picked || once) return false;
    if (now - letterAt < TYPING_MS) return true;
    if (last === undefined || last.item.id === item.id) return last?.held === true;
    return wentAt < (last.leftAt ?? now) - JUST_BEFORE_MS;
  })();
  shown = {
    item,
    cameAt: now,
    leftAt: undefined,
    next: own || once,
    held,
    release: undefined,
  };
  chosen = undefined;
  return held;
}

/** Puts the focus into the field `text` was written in, where it goes on; only while nothing has it. */
function backInto(card: HTMLElement | null, text: Writing): void {
  if (document.activeElement !== null && document.activeElement !== document.body) return;
  const field = [...(card?.querySelectorAll<Field>("input, textarea") ?? [])].find(
    (item) => nameOf(item) === text.field,
  );
  if (field === undefined) return;
  field.focus({ preventScroll: true });
  const caret = text.caret ?? field.value.length;
  try {
    field.setSelectionRange(caret, caret);
  } catch {
    // A number field takes no caret: written again, its text has it at the end.
    const value = field.value;
    field.value = "";
    field.value = value;
  }
}

/** What the person does anywhere on the page, before the page itself does anything with it. */
function follows(page: Document): () => void {
  const press = (event: Event) => {
    const target = elementOf(event.target);
    letterAt = 0;
    if (fieldOf(target) === undefined) writing = undefined;
    const question = questionOf(target);
    if (question !== undefined && question === shown?.item.id) shown.release?.();
    else if (question !== undefined) chosen = question;
    if (question !== shown?.item.id && target?.closest(USED) != null) wentAt = Date.now();
  };
  const key = (event: KeyboardEvent) => {
    const now = Date.now();
    const letter = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
    const goesOn = letter && writing !== undefined && now - letterAt < TYPING_MS;
    if (goesOn && fieldOf(elementOf(event.target)) === undefined) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    letterAt = letter ? now : 0;
    // A message that is sent, or a link that is followed.
    if (event.key === "Enter" && questionOf(elementOf(event.target)) === undefined) wentAt = now;
  };
  // Another field, on the card or not, is where the person writes now; a button or a link ends it.
  const focus = (event: Event) => {
    if (questionOf(elementOf(event.target)) === undefined) writing = undefined;
  };
  const went = () => {
    wentAt = Date.now();
  };
  page.addEventListener("pointerdown", press, true);
  page.addEventListener("click", press, true);
  page.addEventListener("keydown", key, true);
  page.addEventListener("focusin", focus, true);
  const view = page.defaultView;
  view?.addEventListener("popstate", went);
  view?.addEventListener("hashchange", went);
  return () => {
    page.removeEventListener("pointerdown", press, true);
    page.removeEventListener("click", press, true);
    page.removeEventListener("keydown", key, true);
    page.removeEventListener("focusin", focus, true);
    view?.removeEventListener("popstate", went);
    view?.removeEventListener("hashchange", went);
  };
}
let following = false;
/** From the first card on, for as long as the page is there: what a person does between two cards counts too. */
function follow(): void {
  if (following || typeof document === "undefined") return;
  if (typeof document.addEventListener !== "function" || document.defaultView == null) return;
  following = true;
  follows(document);
}

/** Forgets what the person did (the tests' reset between cases). */
export function forgetCards(): void {
  shown = writing = chosen = undefined;
  wentAt = letterAt = 0;
}

export interface CardFocus {
  /** The card came by itself: its keys do nothing until `touch`. Undefined while that is not known yet. */
  readonly held: boolean | undefined;
  /** The person did something on this card. */
  readonly touch: () => void;
  readonly onFocus: (event: { readonly target: EventTarget }) => void;
  readonly onType: (event: { readonly target: EventTarget }) => void;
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
  // Undefined until it is known how the card came: its keys do nothing yet either.
  const [held, setHeld] = useState<boolean | undefined>(undefined);
  const text = useRef<Writing | undefined>(undefined);
  useLayoutEffect(() => {
    if (!open) return;
    return () => {
      if (shown?.item.id === item.id) shown.leftAt ??= Date.now();
    };
  }, [item.id, open]);
  useEffect(() => {
    if (!open) return;
    follow();
    const before = writing;
    const byItself = comes(item);
    setHeld(byItself);
    if (shown !== undefined)
      shown.release = () => {
        if (shown?.item.id === item.id) shown.held = false;
        setHeld(false);
      };
    text.current =
      writing !== undefined && before !== undefined && asksTheSame(before.item, item)
        ? before
        : undefined;
    if (byItself && (before !== undefined || Date.now() - letterAt < TYPING_MS)) return;
    if (mayTakeFocus?.() === false || typingIn(document.activeElement)) return;
    // Nor from the branches' switcher: a key moved to this branch, and the next key goes on to another (story/VersionsSwitcher.tsx).
    if (document.activeElement?.closest(".version-switch") != null) return;
    card.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id]);
  useEffect(() => {
    if (text.current !== undefined) backInto(card.current, text.current);
  }, [item.id, formKey, card]);
  const touch = () => {
    if (shown?.item.id === item.id) shown.held = false;
    setHeld(false);
  };
  const note = (target: EventTarget) => {
    const field = fieldOf(elementOf(target));
    writing =
      field === undefined ? undefined : { item, field: nameOf(field), caret: caretOf(field) };
  };
  return {
    held,
    touch,
    onFocus: (event) => note(event.target),
    onType: (event) => note(event.target),
  };
}
