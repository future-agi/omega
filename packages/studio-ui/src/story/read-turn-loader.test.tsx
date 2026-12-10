// The story's hook for the turn read (read-turn-loader.ts) loads its watcher as a chunk, watches the story's turns, says
// the one the reader scrolled to, watches turns that arrive, and stops when the step view takes the story's place.
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { READ_TURN_MS } from "./read-turn.js";
import { useReadTurn } from "./read-turn-loader.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const observers: Array<{ observed: Set<Element>; callback: (entries: Array<Pick<IntersectionObserverEntry, "target" | "isIntersecting">>) => void; disconnected: boolean }> = [];
class StubObserver {
  readonly observed = new Set<Element>();
  disconnected = false;
  constructor(readonly callback: (entries: Array<Pick<IntersectionObserverEntry, "target" | "isIntersecting">>) => void) { observers.push(this); }
  observe(target: Element) { this.observed.add(target); }
  unobserve(target: Element) { this.observed.delete(target); }
  disconnect() { this.disconnected = true; }
}
const turn = (runId: string) => ({ dataset: { runId } }) as unknown as HTMLElement;
let turns: HTMLElement[];
let box: HTMLElement & { scrollTop: number };
let on: boolean;
let key: string;
const read = vi.fn();
const scroller: { current: HTMLElement | null } = { current: null };
function Story() {
  useReadTurn(scroller, key, read, on);
  return null;
}
const host = globalThis as unknown as { window: EventTarget | undefined };
const had = host.window;
const loaded = () => vi.dynamicImportSettled();

beforeEach(() => {
  observers.length = 0; read.mockClear(); on = true;
  host.window = new EventTarget();
  vi.stubGlobal("IntersectionObserver", StubObserver);
  turns = [turn("run-1"), turn("run-2")]; key = "run-1|run-2";
  box = Object.assign(new EventTarget(), { scrollTop: 0, clientHeight: 600, scrollHeight: 3000, querySelectorAll: () => turns }) as unknown as HTMLElement & { scrollTop: number };
  scroller.current = box;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); host.window = had; });

describe("useReadTurn", () => {
  it("says the turn the reader scrolled to, and watches a turn that arrives", async () => {
    const story = new ActionHost(() => createElement(Story));
    await loaded();
    vi.useFakeTimers();
    const [observer] = observers;
    expect([...observer!.observed]).toEqual(turns);
    turns = [...turns, turn("run-3")]; key = "run-1|run-2|run-3"; story.render();
    expect(observer!.observed.has(turns[2]!)).toBe(true);
    observer!.callback([{ target: turns[2]!, isIntersecting: true }]);
    box.dispatchEvent(new Event("wheel")); box.scrollTop = 1200; box.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(READ_TURN_MS);
    expect(read).toHaveBeenCalledExactlyOnceWith("run-3");
    story.unmount();
    expect(observer!.disconnected).toBe(true);
  });

  it("stops watching while the step view takes the story's place", async () => {
    const story = new ActionHost(() => createElement(Story));
    await loaded();
    on = false; story.render();
    expect(observers[0]!.disconnected).toBe(true);
    story.unmount();
  });
});
