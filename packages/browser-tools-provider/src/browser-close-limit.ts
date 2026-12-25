/**
 * What the provider does with a browser that hangs while it is being left.
 *
 * When the main process of a browser hangs, nothing that asks it for something comes to an end: not `context.close()`, not a read of
 * its cookies. So the provider waits a few seconds, and then ends the process it started ITSELF. All calls that still wait for
 * that browser then fail, and the next use starts a new one. A browser it only attached to is let go of and never ended.
 */
import type { Browser, BrowserContext } from "playwright";

/** How long a browser may take to close, or to answer a simple question, before the provider ends the process it started. */
export const BROWSER_CLOSE_LIMIT_MS = 5_000;
/** After the process has ended, the calls that waited for it settle within this time. */
const AFTER_END_MS = 1_000;
/** How often a browser that is being left is asked whether it still answers. The first question comes after this time, so a quick end asks nothing. */
const ASK_EVERY_MS = 1_000;

function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const settled = work.then(
    () => true,
    () => true,
  );
  return Promise.race([settled, late]).finally(() => clearTimeout(timer));
}

/**
 * Ends the process that `launch` started for this browser, with its children, and resolves when it is gone. `undefined` when there is no
 * such process: the browser was attached to, runs on another machine, or has ended already.
 *
 * Playwright has no public call for this, so its own object is read. Playwright starts every browser as the leader of a process group and its
 * `kill` ends that group (the process tree on Windows); it does nothing once the process has ended, so it never hits another one that got the
 * same number. browser-close-limit-live.test.ts fails when an update of Playwright moves it.
 */
export function endOfLaunchedProcess(
  browser: Browser | undefined,
): (() => Promise<void>) | undefined {
  try {
    const connection = (
      browser as unknown as { _connection?: { toImpl?: (object: unknown) => unknown } } | undefined
    )?._connection;
    const own = connection?.toImpl?.(browser) as
      | {
          options?: {
            browserProcess?: { process?: { pid?: unknown }; kill?: () => Promise<void> };
          };
        }
      | undefined;
    const started = own?.options?.browserProcess;
    if (typeof started?.process?.pid !== "number" || typeof started.kill !== "function")
      return undefined;
    return async () => {
      await started.kill!();
    };
  } catch {
    return undefined;
  }
}

/** Whether the browser answers a question that needs no page, within this time. A browser that has just closed answers with an error, which counts. */
export async function browserAnswers(
  context: BrowserContext | undefined,
  ms: number,
): Promise<boolean> {
  if (typeof context?.cookies !== "function") return true;
  return within(context.cookies("https://omega.invalid/"), ms);
}

/**
 * Calls `silent` once when the browser no longer answers at all for {@link BROWSER_CLOSE_LIMIT_MS}. A browser that is only slow answers, and is
 * left alone however long its work takes. Returns the call that stops asking.
 */
export function watchForSilence(
  context: () => BrowserContext | undefined,
  silent: () => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ask = async (): Promise<void> => {
    const answered = await browserAnswers(context(), BROWSER_CLOSE_LIMIT_MS);
    if (stopped) return;
    if (answered) next();
    else silent();
  };
  const next = (): void => {
    timer = setTimeout(() => {
      void ask();
    }, ASK_EVERY_MS);
  };
  next();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/**
 * The limit of one close. `passed` resolves when the time is over and `end` has run; what was waited for has failed by then, or is left behind.
 * Call `stop` when the browser has closed.
 */
export function closeLimit(
  end: () => Promise<void>,
  ms = BROWSER_CLOSE_LIMIT_MS,
): { readonly passed: Promise<void>; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const passed = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      void within(end(), AFTER_END_MS).then(() => resolve());
    }, ms);
  });
  return { passed, stop: () => clearTimeout(timer) };
}
