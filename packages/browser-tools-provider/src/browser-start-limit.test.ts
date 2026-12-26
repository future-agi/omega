import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright";
import { FIRST_PAGE_LIMIT_MS, firstPageLimit, untilBrowserEnds } from "./browser-start-limit.js";

function fakeBrowser(connected = true) {
  const browser = Object.assign(new EventEmitter(), { isConnected: () => connected });
  return { browser: browser as unknown as Browser, events: browser };
}
const never = new Promise<never>(() => undefined);
afterEach(() => {
  vi.useRealTimers();
});

describe("work that waits for a browser", () => {
  it("fails when the browser ends, and when it has ended before", async () => {
    const { browser, events } = fakeBrowser();
    const waits = untilBrowserEnds(browser, never);
    events.emit("disconnected");
    await expect(waits).rejects.toThrow("The browser ended before its page was open.");
    await expect(untilBrowserEnds(fakeBrowser(false).browser, never)).rejects.toThrow("ended");
  });

  it("gives its own answer or error, and leaves no listener behind", async () => {
    const { browser, events } = fakeBrowser();
    await expect(untilBrowserEnds(browser, Promise.resolve("page"))).resolves.toBe("page");
    await expect(untilBrowserEnds(browser, Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(events.listenerCount("disconnected")).toBe(0);
    await expect(untilBrowserEnds(null, Promise.resolve(1))).resolves.toBe(1);
  });
});

it("a first page has as long as Playwright gives a launch, and no longer", () => {
  vi.useFakeTimers();
  const end = vi.fn();
  firstPageLimit(end);
  vi.advanceTimersByTime(FIRST_PAGE_LIMIT_MS - 1);
  expect(end).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(end).toHaveBeenCalledTimes(1);
  const opened = firstPageLimit(end);
  opened();
  vi.advanceTimersByTime(2 * FIRST_PAGE_LIMIT_MS);
  expect(end).toHaveBeenCalledTimes(1);
});
