// "↓ Waiting for you" (useStoryFollow, NewStepsPill): a reader who scrolled away is told of a decision that waits below what
// they see, also when no step is new (it was asked inside a step that ran already) or they saw the card before.
import { renderToStaticMarkup } from "react-dom/server";
import type { RefObject } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) =>
  (await import("../presets/actions.test-helpers.js")).hookReact(
    await original<typeof import("react")>(),
  ),
);

import { NewStepsPill } from "./NewStepsPill.js";
import { useStoryFollow, type StoryFollow } from "./useStoryFollow.js";

/** The story's scroller: 1,400 px of turns in a view of 500, and the cards that wait, each by where it starts in the turns. */
class Scroller extends EventTarget {
  readonly dataset: Record<string, string> = {};
  readonly children = [];
  readonly scrollHeight = 1400;
  readonly clientHeight = 500;
  scrollTop = 900;
  cards: number[] = [];
  getBoundingClientRect() {
    return { top: 100, bottom: 600 };
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return this.cards.map((at) => ({
      dataset: { interruptId: `ask-${at}` },
      getBoundingClientRect: () => ({ top: 100 + at - this.scrollTop, height: 200 }),
    }));
  }
}

let host: ActionHost | undefined;
beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("requestAnimationFrame", () => 0);
});
afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.unstubAllGlobals();
});

function story() {
  const box = new Scroller();
  const scroller = { current: box } as unknown as RefObject<HTMLDivElement | null>;
  let follow: StoryFollow | undefined;
  function Story(): null {
    follow = useStoryFollow(scroller, 6, 0, "run_1", 1, true);
    return null;
  }
  host = new ActionHost(() => <Story />);
  const drawn = host;
  const now = () => {
    drawn.render();
    return { waiting: follow!.waiting, newSteps: follow!.newSteps };
  };
  return {
    box,
    now,
    /** The reader's own scroll. */
    scroll: (top: number) => {
      box.dispatchEvent(new Event("wheel"));
      box.scrollTop = top;
      follow!.onScroll();
      return now();
    },
    /** The story changed under the reader (the page looks again at each change). */
    changed: () => {
      follow!.onScroll();
      return now();
    },
    pick: (top: number) => {
      follow!.holdAt(top);
      return now();
    },
    back: () => {
      follow!.follow();
      return now();
    },
  };
}

it("a decision asked inside a step that ran already waits below: it is said although no step is new", () => {
  const { box, scroll, changed } = story();
  expect(scroll(0)).toEqual({ waiting: false, newSteps: 0 });
  box.cards = [1150];
  expect(changed()).toEqual({ waiting: true, newSteps: 0 });
  // Answered: nothing waits any more.
  box.cards = [];
  expect(changed()).toEqual({ waiting: false, newSteps: 0 });
});

it("a reader who saw the card and scrolls up is told where it is; not while its question is in view, nor once they are back", () => {
  const { box, now, scroll, back } = story();
  box.cards = [1150];
  expect(now().waiting, "it follows, so the card is on screen").toBe(false);
  // The card starts 460 px down a view of 500 (its edge shows), then 410 px down: its question shows.
  expect(scroll(690).waiting).toBe(true);
  expect(scroll(740).waiting).toBe(false);
  expect(scroll(0).waiting).toBe(true);
  expect(scroll(900).waiting).toBe(false);
  scroll(0);
  expect(back().waiting).toBe(false);
});

it("a story held at a picked turn says it too, and a card above the reader is not below them", () => {
  const { box, pick, changed, scroll } = story();
  box.cards = [1150];
  expect(pick(100).waiting).toBe(true);
  expect(changed().waiting).toBe(true);
  box.cards = [20];
  expect(scroll(400).waiting).toBe(false);
});

it("the pill says what waits before any count, and nothing when there is nothing", () => {
  const words = (count: number, waiting: boolean) =>
    renderToStaticMarkup(
      <NewStepsPill count={count} waiting={waiting} onFollow={() => undefined} />,
    ).replace(/<[^>]+>/g, "");
  expect(words(3, true)).toBe("↓ Waiting for you");
  expect(words(0, true)).toBe("↓ Waiting for you");
  expect(words(3, false)).toBe("↓ 3 new steps");
  expect(words(1, false)).toBe("↓ 1 new step");
  expect(words(0, false)).toBe("");
});
