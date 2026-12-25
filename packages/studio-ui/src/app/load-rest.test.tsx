// @vitest-environment jsdom
// The chunks of the views marked `whenShown` are asked for one after the other once an agent's page has been quiet for a
// while: never before, not after the page left, and one that does not load does not hold up the next.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Loader = () => Promise<() => null>;
const View = () => null;
let ended: { readonly responseEnd: number }[] = [];
let modules: typeof import("./lazy-chunk.js");

beforeEach(async () => {
  vi.useFakeTimers();
  ended = [];
  vi.spyOn(performance, "getEntriesByType").mockImplementation(
    () => ended as unknown as PerformanceEntryList,
  );
  // Each test starts with no view registered.
  vi.resetModules();
  modules = await import("./lazy-chunk.js");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const sheet = (load: Loader) =>
  modules.lazyChunk<object>(load, { label: "Sheet", whenShown: true, Shell: () => null });

it("waits until no request has ended for three seconds, then asks for one after the other", async () => {
  const asked: string[] = [];
  let first: (view: () => null) => void = () => undefined;
  sheet(() => {
    asked.push("first");
    return new Promise((resolve) => {
      first = resolve;
    });
  });
  sheet(async () => {
    asked.push("second");
    return View;
  });
  modules.loadRest();
  await vi.advanceTimersByTimeAsync(2_000);
  // The story's last file comes two seconds after the page stood.
  ended = [{ responseEnd: performance.now() }];
  await vi.advanceTimersByTimeAsync(2_900);
  expect(asked).toEqual([]);
  await vi.advanceTimersByTimeAsync(200);
  expect(asked).toEqual(["first"]);
  first(View);
  await vi.advanceTimersByTimeAsync(0);
  expect(asked).toEqual(["first", "second"]);
});

it("does not wait for ever on a page that keeps reading", async () => {
  const load = vi.fn<Loader>(async () => View);
  sheet(load);
  modules.loadRest();
  for (let second = 0; second < 19; second++) {
    ended = [{ responseEnd: performance.now() }];
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(load).not.toHaveBeenCalled();
  ended = [{ responseEnd: performance.now() }];
  await vi.advanceTimersByTimeAsync(1_100);
  expect(load).toHaveBeenCalledOnce();
});

it("goes on after a chunk that does not load, and takes in a view registered meanwhile", async () => {
  const later = vi.fn<Loader>(async () => View);
  sheet(async () => {
    throw new Error("fixture chunk failure");
  });
  sheet(async () => {
    sheet(later);
    return View;
  });
  modules.loadRest();
  await vi.advanceTimersByTimeAsync(3_100);
  expect(later).toHaveBeenCalledOnce();
});

it("stops when the page is left and goes on with the rest on the next one", async () => {
  const load = vi.fn<Loader>(async () => View);
  sheet(load);
  modules.loadRest()();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(load).not.toHaveBeenCalled();
  modules.loadRest();
  await vi.advanceTimersByTimeAsync(3_100);
  expect(load).toHaveBeenCalledOnce();
  modules.loadRest();
  await vi.advanceTimersByTimeAsync(3_100);
  expect(load).toHaveBeenCalledOnce();
});
