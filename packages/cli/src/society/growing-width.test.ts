import { describe, expect, it, vi } from "vitest";
import { createGrowingWidth } from "./growing-width.js";

/** Work that ends when it is told to. */
function held() {
  const ends: Array<(error?: Error) => void> = [];
  const work = () =>
    new Promise<void>((resolve, reject) => {
      ends.push((error) => (error === undefined ? resolve() : reject(error)));
    });
  return { ends, work };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("how many members work at once", () => {
  it("begins at four, and each member that finishes makes room for one more, up to the most", async () => {
    const width = createGrowingWidth(4, 10);
    const { ends, work } = held();
    const all = Array.from({ length: 30 }, () => width.run(work));
    await settle();
    expect(ends).toHaveLength(4);
    for (const end of ends.slice(0, 4)) end();
    await settle();
    expect(ends).toHaveLength(12); // 4 done, 8 at once
    for (const end of ends.slice(4, 12)) end();
    await settle();
    expect(ends).toHaveLength(22); // 12 done, 10 at once
    for (let from = 12; ends.length > from; ) {
      const upTo = ends.length;
      for (const end of ends.slice(from, upTo)) end();
      from = upTo;
      await settle();
    }
    await Promise.all(all);
    expect(ends).toHaveLength(30);
  });

  it("halves once for calls refused together, starts nobody above that, and grows again after", async () => {
    const width = createGrowingWidth(8, 32);
    const { ends, work } = held();
    const all = Array.from({ length: 20 }, () => width.run(work));
    await settle();
    expect(ends).toHaveLength(8);
    for (let i = 0; i < 5; i += 1) width.refused();
    expect(width.current()).toBe(4);
    for (const end of ends.slice(0, 4)) end();
    await settle();
    expect(ends).toHaveLength(8); // four are still at work: no room yet
    expect(width.current()).toBe(4); // they were at work while calls were refused
    for (const end of ends.slice(4, 8)) end();
    await settle();
    expect(ends).toHaveLength(12);
    for (const end of ends.slice(8, 12)) end();
    await settle();
    expect(width.current()).toBe(5); // one more for as many as may work at once
    for (let from = 12; ends.length > from; ) {
      const upTo = ends.length;
      for (const end of ends.slice(from, upTo)) end();
      from = upTo;
      await settle();
    }
    await Promise.all(all);
  });

  it("lets one more in every second while nothing is refused, and none by time after that", async () => {
    vi.useFakeTimers();
    try {
      const width = createGrowingWidth(4, 32);
      const { ends, work } = held();
      const all = Array.from({ length: 10 }, () => width.run(work));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(ends).toHaveLength(7);
      width.refused();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ends).toHaveLength(7);
      expect(width.current()).toBe(3);
      while (ends.length > 0) {
        for (const end of ends.splice(0)) end();
        await vi.advanceTimersByTimeAsync(0);
      }
      await Promise.all(all);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never falls below one", async () => {
    const width = createGrowingWidth(1, 32);
    width.refused();
    await width.run(async () => undefined);
    width.refused();
    expect(width.current()).toBe(1);
  });

  it("gives the room back when a member fails, and a cancel ends the wait", async () => {
    const width = createGrowingWidth(1, 1);
    const { ends, work } = held();
    const first = width.run(work);
    const cancel = new AbortController();
    const second = width.run(work, cancel.signal);
    const third = width.run(work);
    await settle();
    cancel.abort(new Error("stopped"));
    await expect(second).rejects.toThrow("stopped");
    ends[0]!(new Error("failed"));
    await expect(first).rejects.toThrow("failed");
    await settle();
    expect(ends).toHaveLength(2);
    ends[1]!();
    await third;
  });
});
