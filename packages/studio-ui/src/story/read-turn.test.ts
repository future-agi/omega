// S7a: the map follows the turn the reader scrolls to. The story watches its turns with an IntersectionObserver and,
// once a scroll of the reader's has settled, says the turn under its reading line (the newest turn at the story's end).
// A scroll the page made (following new rows) says nothing; with no IntersectionObserver nothing is watched.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchReaderInput } from "./reader-input.js";
import { READ_TURN_MS, watchReadTurn } from "./read-turn.js";

class StubObserver {
  static made: StubObserver[] = [];
  readonly observed = new Set<Element>();
  disconnected = false;
  constructor(readonly callback: (entries: Array<Pick<IntersectionObserverEntry, "target" | "isIntersecting">>) => void,
    readonly options: IntersectionObserverInit | undefined) { StubObserver.made.push(this); }
  observe(target: Element) { this.observed.add(target); }
  unobserve(target: Element) { this.observed.delete(target); }
  disconnect() { this.disconnected = true; this.observed.clear(); }
  /** The browser saying which turns cross the reading line. */
  cross(...targets: Element[]) { this.callback([...this.observed].map((target) => ({ target, isIntersecting: targets.includes(target) }))); }
}

const turn = (runId: string) => ({ dataset: { runId } }) as unknown as HTMLElement;
let clock = 0;
let turns: HTMLElement[];
let box: HTMLElement & { scrollTop: number };
const host = globalThis as unknown as { window: EventTarget | undefined };
const had = host.window;
const event = (type: string) => new Event(type);
/** A wheel on the story and the scroll it makes. */
function readerScrolls(top: number) { box.dispatchEvent(event("wheel")); box.scrollTop = top; box.dispatchEvent(event("scroll")); }

beforeEach(() => {
  vi.useFakeTimers();
  clock = 0; StubObserver.made = [];
  host.window = new EventTarget();
  vi.stubGlobal("IntersectionObserver", StubObserver);
  turns = [turn("run-1"), turn("run-2"), turn("run-3")];
  box = Object.assign(new EventTarget(), { scrollTop: 0, clientHeight: 600, scrollHeight: 3000,
    querySelectorAll: (selector: string) => (selector === '[data-testid="turn"]' ? turns : []) }) as unknown as HTMLElement & { scrollTop: number };
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); host.window = had; });

describe("watchReadTurn", () => {
  it("watches every turn in the story, with the story as the root", () => {
    const watch = watchReadTurn(box, () => undefined, watchReaderInput(box, () => clock));
    const [observer] = StubObserver.made;
    expect(observer!.options?.root).toBe(box);
    expect([...observer!.observed]).toEqual(turns);
    watch!.stop();
    expect(observer!.disconnected).toBe(true);
  });

  it("says the turn under the reading line once the reader's scroll has settled, once", () => {
    const read = vi.fn();
    const watch = watchReadTurn(box, read, watchReaderInput(box, () => clock));
    StubObserver.made[0]!.cross(turns[1]!);
    readerScrolls(900);
    vi.advanceTimersByTime(100);
    readerScrolls(1000);
    vi.advanceTimersByTime(READ_TURN_MS - 1);
    expect(read).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(read).toHaveBeenCalledExactlyOnceWith("run-2");
    watch!.stop();
  });

  it("says nothing for a scroll the page made (following new rows), with no input of the reader's", () => {
    const read = vi.fn();
    const watch = watchReadTurn(box, read, watchReaderInput(box, () => clock));
    StubObserver.made[0]!.cross(turns[0]!);
    box.scrollTop = 2400; box.dispatchEvent(event("scroll"));
    vi.advanceTimersByTime(10 * READ_TURN_MS);
    expect(read).not.toHaveBeenCalled();
    watch!.stop();
  });

  it("says the newest turn at the story's end, whatever crosses the line there", () => {
    const read = vi.fn();
    const watch = watchReadTurn(box, read, watchReaderInput(box, () => clock));
    StubObserver.made[0]!.cross(turns[1]!);
    readerScrolls(2400);
    vi.advanceTimersByTime(READ_TURN_MS);
    expect(read).toHaveBeenCalledExactlyOnceWith("run-3");
    watch!.stop();
  });

  it("says nothing while no turn crosses the line (the gap between two turns)", () => {
    const read = vi.fn();
    const watch = watchReadTurn(box, read, watchReaderInput(box, () => clock));
    StubObserver.made[0]!.cross();
    readerScrolls(700);
    vi.advanceTimersByTime(READ_TURN_MS);
    expect(read).not.toHaveBeenCalled();
    watch!.stop();
  });

  it("watches turns that arrive and lets go of ones that leave", () => {
    const read = vi.fn();
    const watch = watchReadTurn(box, read, watchReaderInput(box, () => clock));
    const observer = StubObserver.made[0]!;
    const fourth = turn("run-4");
    turns = [turns[1]!, turns[2]!, fourth];
    watch!.sync();
    expect([...observer.observed]).toEqual(turns);
    observer.cross(fourth);
    readerScrolls(1800);
    vi.advanceTimersByTime(READ_TURN_MS);
    expect(read).toHaveBeenCalledExactlyOnceWith("run-4");
    watch!.stop();
  });

  it("stops: a later scroll says nothing", () => {
    const read = vi.fn();
    const watch = watchReadTurn(box, read, watchReaderInput(box, () => clock));
    StubObserver.made[0]!.cross(turns[0]!);
    readerScrolls(800);
    watch!.stop();
    vi.advanceTimersByTime(READ_TURN_MS);
    readerScrolls(300);
    vi.advanceTimersByTime(READ_TURN_MS);
    expect(read).not.toHaveBeenCalled();
  });

  it("watches nothing where the browser has no IntersectionObserver", () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    const read = vi.fn();
    expect(watchReadTurn(box, read, watchReaderInput(box, () => clock))).toBeUndefined();
    readerScrolls(800);
    vi.advanceTimersByTime(READ_TURN_MS);
    expect(read).not.toHaveBeenCalled();
  });
});
