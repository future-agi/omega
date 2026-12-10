// Which turn the reader reads (S7a): the map shows it. The story's turns are watched with an IntersectionObserver against
// a reading line a fifth of the way down the story; once a scroll of the reader's (reader-input.ts) has settled, the turn
// on that line is said, or the newest turn at the story's end. A scroll the page made says nothing, and a browser with
// no IntersectionObserver watches nothing. Its code is a chunk of its own (read-turn-loader.ts).

import { watchReaderInput, type ReaderInput } from "./reader-input.js";

/** How long the reader's scroll must have been still before the turn read is said. */
export const READ_TURN_MS = 150;

export interface ReadTurn {
  /** Watches the turns the story shows at this point (after turns come or go). */
  readonly sync: () => void;
  readonly stop: () => void;
}

export function watchReadTurn(box: HTMLElement, onRead: (runId: string) => void, reader: ReaderInput = watchReaderInput(box)): ReadTurn | undefined {
  if (typeof IntersectionObserver === "undefined") { reader.stop(); return undefined; }
  const crossing = new Map<Element, boolean>();
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) if (crossing.has(entry.target)) crossing.set(entry.target, entry.isIntersecting);
  }, { root: box, rootMargin: "-20% 0px -79% 0px" });
  const turns = () => [...box.querySelectorAll<HTMLElement>('[data-testid="turn"]')];
  const sync = () => {
    const shown = turns();
    for (const target of crossing.keys()) if (!shown.includes(target as HTMLElement)) { observer.unobserve(target); crossing.delete(target); }
    for (const target of shown) if (!crossing.has(target)) { crossing.set(target, false); observer.observe(target); }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const say = () => {
    timer = undefined;
    if (box.clientHeight === 0) return;
    const shown = turns();
    const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 2;
    const read = atEnd ? shown.at(-1) : shown.find((target) => crossing.get(target) === true);
    const runId = read?.dataset.runId;
    if (runId !== undefined) onRead(runId);
  };
  const onScroll = () => {
    if (!reader.active()) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(say, READ_TURN_MS);
  };
  sync();
  box.addEventListener("scroll", onScroll, { passive: true });
  return {
    sync,
    stop: () => {
      if (timer !== undefined) clearTimeout(timer);
      box.removeEventListener("scroll", onScroll);
      observer.disconnect();
      reader.stop();
    }
  };
}
