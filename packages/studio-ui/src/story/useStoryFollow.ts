// How the story follows what arrives (STUDIO-10X §6.4 "Running"): one concern. While the reader is where following puts
// the story, it follows new content, whatever grew it (a step row, a card a turn draws, a group folding, a narrower
// window, the composer folding); once the reader scrolls away it stops, and "↓ N new steps" counts the steps that arrived
// below since, a step they saw held at a pause point once it runs. A decision that waits below them is said before any
// count ("↓ Waiting for you"). Only the reader's own scroll stops it (reader-input.ts): one that comes with their wheel, touch, scroll
// key or scrollbar; while the story is changing, nothing else is (its own follow, a clamp as a card folds, a layout as a
// panel opens or the composer folds), so with nobody scrolling it never stops following; once it has been still, a move
// no change of size explains is the reader's too (assistive technology, a find in the page). The story looks at where it
// is on each scroll event and right after each change of its content (a reader's scroll whose event has not come yet is
// judged before the story moves). While it follows, the browser's scroll anchoring is off (the scroller's
// `data-following`, story.css): anchoring moves the scroll by what changed above the line it holds still, and as a turn
// ends its steps fold above that line while its answer grows below it. Once the reader is away it is on again, so their
// text stays still as what is above it changes. Following shows the end, or, while a decision waits whose card is
// taller than what the end leaves, the card's top, so its question is read first; the reader's place inside that card
// is then theirs. Once the newest turn has ended, a turn the story has room for is shown whole from its head ("You ·
// Turn N"), not cut at the top by the story's last line and the room under it (a phone's story is short).

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { readersScroll, watchReaderInput, watchStillness, type ReaderInput, type Stillness, type StoryPlace } from "./reader-input.js";

/** How far above where following puts the story the reader may be and still be following (px). */
const NEAR = 48;
/** Room kept above a waiting card shown from its top (px). */
const ROOM = 16;

/** The newest decision card that waits in the story (decided and withdrawn decisions are lines, not cards). */
export function waitingCard(box: HTMLElement): HTMLElement | null {
  const cards = box.querySelectorAll<HTMLElement>('[data-testid="decision"]');
  return cards.length === 0 ? null : cards[cards.length - 1]!;
}

/** Where following puts the story: its end, the top of a waiting card that does not fit above the end, or the head of the
 * newest turn once it has ended (the one marked at rest) when it fits whole but not above the end. */
export function followTop(box: HTMLElement): number {
  const end = Math.max(0, box.scrollHeight - box.clientHeight);
  const card = waitingCard(box) ?? box.querySelector<HTMLElement>('[data-at-rest="true"]');
  if (card === null) return end;
  const shape = card.getBoundingClientRect();
  const top = Math.max(0, Math.min(end, Math.floor(shape.top - box.getBoundingClientRect().top + box.scrollTop - ROOM)));
  return card.dataset.atRest === "true" && shape.height + ROOM > box.clientHeight ? end : top;
}

/** Whether a decision waits below what the reader sees: less of its card shows than its question takes. */
export function waitsBelow(box: HTMLElement): boolean {
  const card = waitingCard(box);
  return card !== null && card.getBoundingClientRect().top > box.getBoundingClientRect().bottom - NEAR;
}

export interface StoryFollow {
  readonly onScroll: () => void;
  /** Follows again from here: to the end, or to the waiting card's top. */
  readonly follow: () => void;
  /** Steps that arrived below while the reader was scrolled away (they stay counted once the turn ends). */
  readonly newSteps: number;
  /** A decision waits below a reader who scrolled away, also one asked inside a step that ran already or that they saw before. */
  readonly waiting: boolean;
  /** The story follows now: a card that appears takes focus only then, never one the reader cannot see. */
  readonly following: () => boolean;
  /** Shows the story from `top` and stops following there, as the reader's own scroll would (a turn picked above the end). */
  readonly holdAt: (top: number) => void;
}

/**
 * Follows the story in `scroller`. `steps` counts the steps shown that ran, `held` those the newest turn is paused before
 * (drawn, but not run), `shownKey` names the versions shown (another one shown in place is not new steps), `turnCount` the
 * turns (a new one follows again) and `live` whether a turn runs.
 */
export function useStoryFollow(scroller: RefObject<HTMLDivElement | null>, steps: number, held: number, shownKey: string, turnCount: number, live: boolean): StoryFollow {
  const pinned = useRef(true);
  // Whether the story follows, said on the scroller too: its scroll anchoring is off then (story.css), on once the reader
  // is away. Set where it changes, before anything else can move the story.
  const setPinned = useCallback((value: boolean) => {
    pinned.current = value;
    const box = scroller.current;
    // Written only when it changes: the story watches its own attributes too (below), and a write is a change to it.
    if (box !== null && box.dataset.following !== String(value)) box.dataset.following = String(value);
  }, [scroller]);
  // The waiting card following shows from its top, and where it left the story then: while the reader stays there the
  // story keeps the card's top in view as what is above it changes; once they scroll inside the card, their place is kept.
  const shownCard = useRef<string | undefined>(undefined);
  const cardAt = useRef<number | undefined>(undefined);
  const [awayAt, setAwayAt] = useState<number | undefined>(undefined);
  const [waiting, setWaiting] = useState(false);
  const noteWaiting = useCallback((box: HTMLElement) => { setWaiting(!pinned.current && waitsBelow(box)); }, []);
  // Only steps a running turn brings are new: those of finished turns being read (as Graph opens on a turn picked in
  // Chat) are left out of the count. A turn's last steps may come as it ends, so a draw right after it ran still counts.
  // Once a turn has run here, every later step counts: a run's last steps may be read after it ends.
  const read = useRef({ steps, live, ran: live, extra: 0 });
  if (live) read.current.ran = true;
  const reading = !live && !read.current.live && !read.current.ran;
  if (steps !== read.current.steps) {
    if (reading) read.current.extra += steps - read.current.steps;
    read.current.steps = steps;
  }
  read.current.live = live;
  // The held steps the reader knows of: those drawn while the story follows, read with a finished turn, or shown with
  // another version. One held since is new to them (the run waits there), and one they know of is new once it runs.
  const heldSeen = useRef(held);
  const shownBefore = useRef(shownKey);
  if (pinned.current || reading || shownKey !== shownBefore.current) heldSeen.current = held;
  shownBefore.current = shownKey;
  const arrived = steps - read.current.extra;
  const stepsRef = useRef(arrived);
  stepsRef.current = arrived;
  // Where the story's own last move left it, until that move's scroll event comes; where it was when it last looked; and
  // what the reader does that scrolls it.
  const moved = useRef<number | undefined>(undefined);
  const seen = useRef<StoryPlace | undefined>(undefined);
  const reader = useRef<ReaderInput | undefined>(undefined);
  const stillness = useRef<Stillness | undefined>(undefined);
  // A turn picked above the end holds the story where it is shown until the reader scrolls or following starts again:
  // while the turns are still short (their steps not read yet) the end is near that place, and the story would follow.
  const holding = useRef(false);

  const keep = useCallback((box: HTMLElement) => {
    // Do not yank the scroller out from under an active pointer press (e.g. a retry-plan arrival resizing a card between mousedown and mouseup).
    if (reader.current?.pressing() === true) return;
    const to = (top: number) => {
      const before = box.scrollTop;
      box.scrollTop = top;
      if (box.scrollTop !== before) moved.current = box.scrollTop;
    };
    const end = Math.max(0, box.scrollHeight - box.clientHeight);
    const target = followTop(box);
    if (target >= end) {
      shownCard.current = undefined;
      cardAt.current = undefined;
      to(box.scrollHeight);
    } else {
      // The waiting card shown from its top, or the newest turn shown from its head (""): held the same way.
      const card = waitingCard(box)?.dataset.interruptId ?? "";
      if (shownCard.current !== card || box.scrollTop === cardAt.current || box.scrollTop < target) {
        shownCard.current = card;
        to(target);
        cardAt.current = box.scrollTop;
      }
    }
    seen.current = { top: box.scrollTop, height: box.scrollHeight, view: box.clientHeight };
  }, []);

  // The story looks at where it is: on each scroll event, and right after each change of its content (below), so a move
  // is judged before anything else moves the story. While it is out of sight (the map open on a narrow window takes its
  // place) its box has no size: nothing read there says where the reader is, and the browser keeps their place for when
  // it shows again.
  const look = useCallback((box: HTMLElement) => {
    if (box.clientHeight === 0) return;
    const was = seen.current;
    const now = { top: box.scrollTop, height: box.scrollHeight, view: box.clientHeight };
    seen.current = now;
    const theirs = readersScroll({ active: reader.current?.active() === true, still: stillness.current?.still() === true, was, now, moved: moved.current });
    moved.current = undefined;
    // Not the reader's scroll: while following, it follows on from where the story is now; held at a picked turn, it stays.
    if (pinned.current && !theirs) { keep(box); return; }
    if (holding.current && !theirs) { noteWaiting(box); return; }
    holding.current = false;
    // The reader's scroll, or a reader already away: following again once they are back where following puts the story.
    // Near where following puts the story, or near the end; a reader inside a turn shown from its head is away.
    const top = followTop(box);
    setPinned(Math.abs(box.scrollTop - top) <= NEAR || box.scrollTop >= Math.max(0, box.scrollHeight - box.clientHeight) - NEAR);
    setAwayAt((at) => (pinned.current ? undefined : at ?? stepsRef.current));
    noteWaiting(box);
  }, [keep, noteWaiting, setPinned]);
  const onScroll = useCallback(() => { if (scroller.current !== null) look(scroller.current); }, [look, scroller]);

  const follow = useCallback(() => {
    holding.current = false;
    setPinned(true);
    shownCard.current = undefined;
    setAwayAt(undefined);
    setWaiting(false);
    // Out of sight (no size: a turn sent from the map on a narrow window) there is no place to keep; following resumes
    // when the story shows again and its box is measured.
    const box = scroller.current;
    if (box !== null && box.clientHeight > 0) keep(box);
  }, [keep, scroller, setPinned]);

  const holdAt = useCallback((top: number) => {
    const box = scroller.current;
    if (box === null) return;
    holding.current = true;
    setPinned(false);
    shownCard.current = undefined;
    setAwayAt((at) => at ?? stepsRef.current);
    const before = box.scrollTop;
    box.scrollTop = Math.max(0, Math.min(top, box.scrollHeight - box.clientHeight));
    if (box.scrollTop !== before) moved.current = box.scrollTop;
    seen.current = { top: box.scrollTop, height: box.scrollHeight, view: box.clientHeight };
    noteWaiting(box);
  }, [noteWaiting, scroller, setPinned]);

  // Another version shown in place (◂ ▸) is not new steps: the count starts again from what it shows.
  useEffect(() => { setAwayAt((at) => (at === undefined ? undefined : stepsRef.current)); }, [shownKey]);

  // A new turn (a message sent, a conversation opened) brings the story to its end and follows it again.
  const turnsBefore = useRef(turnCount);
  useEffect(() => {
    if (turnCount > turnsBefore.current) follow();
    turnsBefore.current = turnCount;
  }, [turnCount, follow]);

  // Whatever changes the size of the story or of its box, while following the story stays where following puts it, so
  // after Done the answer is on screen at any width with no click (calm rule 1). Each child of the story is watched (a
  // new turn is a new child), so a card a turn draws from its own data is followed as a row is.
  useEffect(() => {
    const box = scroller.current;
    if (box === null) return;
    if (box.dataset.following !== String(pinned.current)) box.dataset.following = String(pinned.current);
    const input = watchReaderInput(box);
    const still = watchStillness();
    reader.current = input;
    stillness.current = still;
    const stop = () => { input.stop(); still.stop(); reader.current = undefined; stillness.current = undefined; };
    if (typeof ResizeObserver === "undefined") return stop;
    const sizes = new ResizeObserver(() => {
      still.changed();
      if (box.clientHeight === 0) return;
      if (pinned.current) keep(box); else noteWaiting(box);
    });
    const watch = () => {
      sizes.observe(box);
      for (const child of box.children) sizes.observe(child);
    };
    watch();
    const children = new MutationObserver(watch);
    children.observe(box, { childList: true });
    // And at every change in the story or its composer (a row, a group folding, the answer, the composer folding), the
    // story looks again right then, before the next change: a reader's scroll whose event has not come yet is theirs,
    // judged before the story moves (the story's own attribute aside).
    const changes = new MutationObserver((records) => {
      if (records.every((record) => record.target === box && record.attributeName === "data-following")) return;
      still.changed();
      look(box);
    });
    changes.observe(box.closest('[data-testid="story"]') ?? box, { childList: true, subtree: true, characterData: true, attributes: true });
    return () => { sizes.disconnect(); children.disconnect(); changes.disconnect(); stop(); };
  }, [keep, look, noteWaiting, scroller]);

  // Once a step ran since, the held steps they knew of are behind it: one held now is another.
  const newSteps = awayAt === undefined ? 0 : arrived > awayAt ? arrived - awayAt + held : Math.max(0, held - heldSeen.current);
  const following = useCallback(() => pinned.current, []);
  return { onScroll, follow, newSteps, waiting, following, holdAt };
}
