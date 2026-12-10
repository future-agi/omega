// The Studio page framed by a host (omega-embed/1), child side: one concern. Only a page opened as `?embed=1`
// inside a frame, with origins in its `studio-embedders` meta (omega dev names them; the CSP lets only those
// frame it), takes part. It says `embed.hello` to its parent; it takes a key, a route or a theme only from its
// parent window on one of those origins, and after the first such message only from that origin. The key
// goes to the connection (in memory only while framed: token.ts keyStorage), never into a URL. Routes and gate states go back to
// the parent, addressed to its exact origin (to each listed origin until the parent's is known).

import {
  OMEGA_EMBED_PROTOCOL, parseEmbedParentMessage, parseStudioEmbedders, STUDIO_EMBED_QUERY_KEY, STUDIO_EMBEDDERS_META,
  type EmbedChildMessage, type EmbedGateState, type EmbedThemeMode
} from "@omega/studio-protocol/client";

/** What the page receives from its host. */
export interface EmbedHandlers {
  onKey(token: string): void;
  /** A route path (the hash without `#`), already validated as one. */
  onNavigate(path: string): void;
  onTheme(mode: EmbedThemeMode): void;
}

interface ParentLike { postMessage(message: unknown, targetOrigin: string): void }
/** The parts of `window` the child uses (a test passes a stand-in). */
export interface EmbedWindow {
  readonly parent: ParentLike;
  readonly location: { readonly search: string; readonly ancestorOrigins?: ArrayLike<string> };
  readonly document: { querySelector(selector: string): { getAttribute(name: string): string | null } | null };
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
}

export interface EmbedChild {
  /** The parent's origin, once it has sent a message (or the browser named it). */
  readonly parentOrigin: string | undefined;
  reportRoute(path: string): void;
  reportGate(state: EmbedGateState): void;
  stop(): void;
}

const HELLO_EVERY_MS = 250;
const HELLO_TRIES = 40;

/** The origins that may frame this page, when it was opened as `?embed=1` inside a frame; else undefined. */
export function embeddedIn(win: EmbedWindow): readonly string[] | undefined {
  if ((win.parent as unknown) === win) return undefined;
  if (new URLSearchParams(win.location.search).get(STUDIO_EMBED_QUERY_KEY) !== "1") return undefined;
  const embedders = parseStudioEmbedders(win.document.querySelector(`meta[name="${STUDIO_EMBEDDERS_META}"]`)?.getAttribute("content"));
  return embedders.length === 0 ? undefined : embedders;
}

let current: EmbedChild | undefined;
/** Whether this page runs framed by a host (the header then leaves the brand to the host). */
export const isEmbedded = (): boolean => current !== undefined;
/** The route reached the host when framed; a no-op otherwise. */
export const reportRouteToHost = (path: string): void => { current?.reportRoute(path); };

export function startEmbedChild(win: EmbedWindow, embedders: readonly string[], handlers: EmbedHandlers): EmbedChild {
  // Chromium and WebKit name the parent's origin up front; Firefox only through its first message.
  const named = win.location.ancestorOrigins?.[0];
  let parentOrigin: string | undefined = named !== undefined && embedders.includes(named) ? named : undefined;
  let hello: unknown;
  let done = false;
  let lastRoute: string | undefined;
  let lastGate: EmbedGateState | undefined;
  const post = (message: EmbedChildMessage) => {
    for (const origin of parentOrigin === undefined ? embedders : [parentOrigin]) win.parent.postMessage(message, origin);
  };
  const listener = (event: MessageEvent) => {
    if (event.source !== win.parent || !embedders.includes(event.origin)) return;
    if (parentOrigin !== undefined && event.origin !== parentOrigin) return;
    const message = parseEmbedParentMessage(event.data);
    if (message === undefined) return;
    parentOrigin = event.origin;
    if (message.type === "embed.key") { stopHello(); handlers.onKey(message.token); }
    else if (message.type === "embed.navigate") handlers.onNavigate(message.path);
    else handlers.onTheme(message.mode);
  };
  win.addEventListener("message", listener);
  const stopHello = () => { done = true; win.clearInterval(hello); };
  let tries = 0;
  const sayHello = () => {
    if (done || tries >= HELLO_TRIES) { stopHello(); return; }
    tries += 1;
    post({ type: "embed.hello", protocol: OMEGA_EMBED_PROTOCOL });
  };
  // Again until a key arrives or the page is ready: the parent's listener may attach after this script runs.
  hello = win.setInterval(sayHello, HELLO_EVERY_MS);
  sayHello();
  const child: EmbedChild = {
    get parentOrigin() { return parentOrigin; },
    reportRoute(path) {
      if (path === lastRoute) return;
      lastRoute = path;
      post({ type: "embed.route", path });
    },
    reportGate(state) {
      if (state === "ready") stopHello();
      if (state === lastGate) return;
      lastGate = state;
      post({ type: "embed.gate", state });
    },
    stop() {
      stopHello();
      win.removeEventListener("message", listener);
      if (current === child) current = undefined;
    }
  };
  current = child;
  return child;
}

/** The gate state a host is told for the page's gate, or undefined for states it need not act on. */
export function embedGateState(kind: string): EmbedGateState | undefined {
  return kind === "ready" ? "ready" : kind === "no-token" ? "needs-key" : kind === "rejected" ? "refused" : undefined;
}
