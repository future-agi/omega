// "↓ N new steps" and a step held at a pause point (useStoryFollow): the step is drawn while the run is paused before it,
// but it has not run. A reader who saw the pause and scrolled away hears of the step once it runs, so a decision that
// waits below is announced; one who left before the pause hears of the pause itself.
import type { RefObject } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) =>
  (await import("../presets/actions.test-helpers.js")).hookReact(
    await original<typeof import("react")>(),
  ),
);

import { useStoryFollow, type StoryFollow } from "./useStoryFollow.js";

/** The story's scroller, at its end: 1,400 px of turns in a view of 500. */
class Scroller extends EventTarget {
  readonly dataset: Record<string, string> = {};
  readonly children = [];
  readonly scrollHeight = 1400;
  readonly clientHeight = 500;
  scrollTop = 900;
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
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

interface Shown {
  readonly steps: number;
  readonly held?: number;
  readonly live?: boolean;
  readonly key?: string;
}

/** A story that shows `first`, then what each `show` says; `leave` is the reader's own scroll to its top. */
function story(first: Shown) {
  const box = new Scroller();
  const scroller = { current: box } as unknown as RefObject<HTMLDivElement | null>;
  let shown = first,
    follow: StoryFollow | undefined;
  function Story(): null {
    follow = useStoryFollow(
      scroller,
      shown.steps,
      shown.held ?? 0,
      shown.key ?? "run_1",
      1,
      shown.live === true,
    );
    return null;
  }
  const drawn = (host = new ActionHost(() => <Story />));
  return {
    show: (next: Shown) => {
      shown = next;
      drawn.render();
      return follow!.newSteps;
    },
    leave: () => {
      box.dispatchEvent(new Event("wheel"));
      box.scrollTop = 0;
      follow!.onScroll();
      drawn.render();
      return follow!.newSteps;
    },
    pick: () => {
      follow!.holdAt(0);
      drawn.render();
      return follow!.newSteps;
    },
    back: () => {
      follow!.follow();
      drawn.render();
      return follow!.newSteps;
    },
  };
}

it("a reader who saw the pause and scrolled away is told of the step once it runs", () => {
  const { show, leave } = story({ steps: 6, live: true });
  expect(show({ steps: 6, held: 1 })).toBe(0);
  expect(leave(), "they saw the pause").toBe(0);
  // Continue: the held step's row goes, and comes back as the step that asks for a decision.
  expect(show({ steps: 6, live: true })).toBe(0);
  expect(show({ steps: 7 })).toBe(1);
});

it("a reader who left before the pause is told of the pause, and the step counts once, not twice", () => {
  const { show, leave } = story({ steps: 6, live: true });
  expect(leave()).toBe(0);
  expect(show({ steps: 6, held: 1 })).toBe(1);
  expect(show({ steps: 7, live: true })).toBe(1);
});

it("a second pause counts beside the step that ran since the first", () => {
  const { show, leave } = story({ steps: 6, live: true });
  show({ steps: 6, held: 1 });
  leave();
  expect(show({ steps: 7, held: 1 })).toBe(2);
  expect(show({ steps: 8, live: true })).toBe(2);
});

it("a paused turn that is only read is not new, and its held step is once it runs", () => {
  const { show, pick } = story({ steps: 0 });
  // A turn above the end was picked, and the story holds there while the newest turn, paused, is read.
  expect(pick()).toBe(0);
  expect(show({ steps: 6, held: 1 })).toBe(0);
  expect(show({ steps: 6, live: true })).toBe(0);
  expect(show({ steps: 7 })).toBe(1);
});

it("another version shown in place starts the count again, and going back to the end clears it", () => {
  const { show, leave, back } = story({ steps: 6, live: true });
  leave();
  expect(show({ steps: 6, held: 1, key: "run_2" })).toBe(0);
  expect(show({ steps: 7, key: "run_2", live: true })).toBe(1);
  expect(back()).toBe(0);
});
