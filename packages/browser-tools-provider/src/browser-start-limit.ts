/**
 * What the provider does with a browser that ends, or hangs for good, between its launch and its first page.
 */
import type { Browser } from "playwright";

/** As long as Playwright itself waits for a launch. A browser that has opened no page by then is ended, when the provider started it. */
export const FIRST_PAGE_LIMIT_MS = 180_000;

/**
 * Waits for `work`, and fails when the browser ends before that. Playwright's own call can stay open for ever then: when a browser ends at
 * a certain moment of `newPage()`, nothing comes back at all, and every later call of the provider would wait with it.
 */
export async function untilBrowserEnds<T>(
  browser: Browser | null | undefined,
  work: Promise<T>,
): Promise<T> {
  if (typeof browser?.once !== "function") return work;
  let ended = (): void => undefined;
  const end = new Promise<never>((_resolve, reject) => {
    ended = () => reject(new Error("The browser ended before its page was open."));
  });
  browser.once("disconnected", ended);
  if (!browser.isConnected()) ended();
  try {
    return await Promise.race([work, end]);
  } finally {
    browser.off("disconnected", ended);
  }
}

/** Calls `end` when the first page is not open in time. Returns the call that says that it is open, or that the start is over. */
export function firstPageLimit(end: () => void, ms = FIRST_PAGE_LIMIT_MS): () => void {
  const timer = setTimeout(end, ms);
  timer.unref();
  return () => clearTimeout(timer);
}
