// A component whose code is a separate chunk: the import starts when the caller's module loads, after the page's initial
// load (build/budgets.mjs), so the chunk stays out of the initial graph; with `whenShown` it starts when the view is first
// shown, or once an agent's page is quiet (loadRest). Open instances share that attempt and render the
// same view type once it succeeds. A failed attempt keeps the shell and is retried from there, by a later mount, or by itself
// while the shell is shown, up to the third attempt; the shell says why each attempt failed and which it was. A file the
// server no longer has (Omega was updated after the page was opened) is not asked for again: the shell offers a reload.
// Without a shell it shows nothing while the chunk is held, and nothing when it does not load unless a failure component
// was provided.

import { Suspense, createContext, createElement, lazy, useState, useSyncExternalStore, type Attributes, type ComponentType, type ReactElement } from "react";
import { ModalSlot, newModalSlot } from "./modal-stack.js"; import { reloadKeepingText } from "./reload-keeping-text.js";

export interface ChunkShellState {
  readonly failed: boolean;
  readonly retry?: (() => void) | undefined;
  readonly takeFocus?: true;
}

/** What a view shows while its chunk is loading or has failed to load. */
export interface ChunkShell<P extends object> {
  readonly label: string;
  readonly Shell: ComponentType<P & ChunkShellState>;
  /** Its import starts when it is first shown or once an agent's page is quiet (loadRest), not when the caller's module loads: a sheet registered in Home's own modules, so the first load does not ask for it. */
  readonly whenShown?: true;
}

let retryId = 0;

/** Why the last attempt failed and which attempt it was, beside the shell's Try again (app/chunk-frame.tsx). */
export const ChunkNote = createContext<string | undefined>(undefined);
const TRIES = 3;
const causeOf = (error: unknown): string => globalThis.navigator?.onLine === false ? "You are offline."
  : (error as { reason?: string } | undefined)?.reason ?? "The request failed.";

/** The answer to a chunk the server no longer has. What is typed for an agent and not sent stays over the reload. */
const GONE = "Omega was updated after you opened this page, so this part of it is no longer there. Reload the page to open it. What you have typed for an agent and not sent stays.";
/** A shell's `retry` when only a reload helps (app/chunk-frame.tsx names the button by it). */
export const reloadPage = reloadKeepingText;

/** How long no request of the page may have ended before the rest of its code is asked for, and how long that is waited for at most. */
const QUIET_MS = 3_000, LATEST_MS = 20_000;
/** The views marked `whenShown` whose chunk nothing has asked for in advance yet. */
const rest = new Set<() => Promise<void>>();

/**
 * Asks for the chunks of the views marked `whenShown`, one after the other, once the page has been quiet for QUIET_MS. So the
 * first view waits for none of them, and a page that stays open while Omega is updated opens them all the same: the new
 * server no longer has the old files. Returns what stops it; the next call goes on with the ones left.
 */
export function loadRest(): () => void {
  const began = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined, stopped = false;
  const load = async () => {
    for (const next of rest) {
      if (stopped) return;
      rest.delete(next);
      await next();
    }
  };
  const look = () => {
    const now = performance.now();
    const last = (performance.getEntriesByType?.("resource") as PerformanceResourceTiming[] | undefined ?? []).reduce((latest, { responseEnd }) => Math.max(latest, responseEnd), began);
    const wait = Math.min(last + QUIET_MS, began + LATEST_MS) - now;
    if (wait > 0) timer = setTimeout(look, wait); else void load();
  };
  look();
  return () => { stopped = true; clearTimeout(timer); };
}

/** Recover the built graph on retry, including dependency failures the browser cached by URL. */
export function importChunk<M>(retry: boolean, name: string, load: () => Promise<M>): Promise<M> {
  const built = (chunk: string) => globalThis.document?.getElementById?.("studio-module")?.getAttribute(`data-${chunk}`);
  const file = retry && built(name);
  if (!file) return load();
  const url = `/assets/${file}`, id = ++retryId;
  // A failed request for the helper is cached by URL as well; load it again at a fresh URL.
  const helper = import("./chunk-reimport.js").catch((error: unknown) => {
    const own = built("chunk-reimport");
    return own ? import(/* @vite-ignore */ `/assets/${own}?retry=${id}`) as Promise<typeof import("./chunk-reimport.js")> : Promise.reject(error);
  });
  return helper.then(
    ({ retryChunk }) => retryChunk(url, id),
    () => import(/* @vite-ignore */ `${url}?retry=${id}`),
  ) as Promise<M>;
}

export function lazyChunk<P extends object>(load: (retry: boolean) => Promise<ComponentType<P>>, options?: ChunkShell<P> | ComponentType<P>, focus?: Pick<ChunkShellState, "takeFocus">): ((props: P) => ReactElement | null) & { readonly shell?: ChunkShell<P>; readonly load: () => Promise<void> } {
  // A shell (its label and loading view), or the view shown in its place when the chunk does not load.
  const shell = typeof options === "object" && "Shell" in options ? options : undefined;
  const failure = shell === undefined ? options as ComponentType<P> | undefined : undefined;
  // The view, or why its last attempt failed (a new text each attempt, so the shell shows each one), or undefined while loading.
  // `again`: the failed view's automatic attempt is scheduled or running, so the shell offers no Try again.
  let view: ComponentType<P> | string | undefined, pending = false, again = false, gone = false, tries = 0, timer: ReturnType<typeof setTimeout> | undefined;
  let attempt: Promise<void> = Promise.resolve();
  const listeners = new Set<() => void>();
  const snapshot = () => view;
  const subscribe = (changed: () => void) => { listeners.add(changed); return () => { listeners.delete(changed); }; };
  const notify = () => { for (const changed of listeners) changed(); };
  const finish = (result: ComponentType<P> | string) => { view = result; pending = false; notify(); };
  // A failed attempt is tried again by itself while the view is shown, up to the last of TRIES; Try again starts over.
  const fail = (error: unknown) => {
    gone = (error as { gone?: true } | undefined)?.gone === true;
    if (gone) { again = false; finish(GONE); return; }
    again = tries < TRIES;
    if (again) timer = setTimeout(() => { if (listeners.size) start(true); }, 2_000);
    finish(`${causeOf(error)} Attempt ${tries} of ${TRIES}.${again ? " Trying again…" : ""}`);
  };
  // An automatic attempt keeps the last cause on screen without Try again, so focus stays where it is; Try again comes
  // with the last attempt's failure.
  const start = (auto?: true) => {
    const retry = typeof view == "string";
    if (pending || (view && !retry)) return;
    clearTimeout(timer);
    if (tries >= TRIES) tries = 0;
    tries++;
    if (auto !== true) view = undefined;
    pending = true;
    attempt = Promise.resolve().then(() => { notify(); return load(retry); }).then(finish, fail);
  };
  const ask = (): Promise<void> => { start(); return attempt; };
  if (shell?.whenShown === true) rest.add(ask); else start();
  return Object.assign(function ChunkComponent(props: P): ReactElement | null {
    useState(start);
    // The shell and the loaded view are one sheet in the open modal stack (app/useModalFocus.ts).
    const [slot] = useState(newModalSlot);
    const View = useSyncExternalStore(subscribe, snapshot, snapshot);
    const failed = typeof View == "string";
    const shown = View && !failed ? createElement(View, props as P & Attributes) : shell === undefined ? (failed && failure !== undefined ? createElement(failure, props as P & Attributes) : null) : createElement(ChunkNote.Provider, { value: View },
      createElement(shell.Shell, { ...props, ...focus, failed, retry: failed && !again ? gone ? reloadPage : start : undefined } as P & ChunkShellState & Attributes));
    return shown === null ? null : createElement(ModalSlot.Provider, { value: slot }, shown);
  }, { /** Asks for the chunk before the view is shown; settles when that attempt has ended, whether it loaded or not. */ load: ask, ...(shell === undefined ? {} : { shell }) });
}

/**
 * A view whose chunk starts loading the first time it renders, not when the caller's module loads: a route the first
 * screen does not show (an agent's workspace from Home), so its code is not part of the page's initial load
 * (build/budgets.mjs). While the chunk is in flight, and when it does not load, it shows its shell, as lazyChunk does.
 */
export function lazyRouteChunk<P extends object>(load: () => Promise<ComponentType<P>>, shell: ChunkShell<P>): ((props: P) => ReactElement) & { readonly shell: ChunkShell<P> } {
  let loaded: ComponentType<P> | undefined;
  let loading: Promise<{ default: ComponentType<P> }> | undefined;
  const failedView = (props: P): ReactElement => createElement(shell.Shell, { ...props, failed: true });
  const start = (): Promise<{ default: ComponentType<P> }> => loading ??= load().then((component) => { loaded = component; return { default: component }; },
    () => ({ default: failedView as ComponentType<P> }));
  const Lazy = lazy(start) as unknown as ComponentType<P>;
  return Object.assign(function RouteChunkComponent(props: P): ReactElement {
    const [atMount] = useState(() => loaded);
    const attributes = props as P & Attributes;
    if (atMount !== undefined) return createElement(atMount, attributes);
    return createElement(Suspense, { fallback: createElement(shell.Shell, { ...props, failed: false }) }, createElement(Lazy, attributes));
  }, { shell });
}
