// The Studio page's entry point. Before anything renders, the key is taken out of the address bar; the
// page then talks only to the server that served it (its own origin), with the key as a header. Framed by a
// host (`?embed=1`, omega-embed/1), it takes the key from the host instead, waiting briefly for it before
// the first request when this tab holds none, and tells the host its route and gate.

import { StrictMode, Suspense, useSyncExternalStore, type ReactElement } from "react"; import { lazyPart } from "./lazy-part.js";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/base.css";
import "../theme/studio.css";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { embeddedIn, embedGateState, startEmbedChild } from "../connection/embed.js";
import { followKeyLinks, linkKeyArrived, startsAnewFromCache, tabKeyMarks } from "../connection/key-links.js";
import { LinkKeyOffers, separateProbe } from "../connection/link-offer.js";
import { forgetToken, forgetTokenIf, intakeToken, keyStorage, slotKey, storeToken, tabStorage } from "../connection/token.js";
import { DevEventsProvider } from "../drift/DevEvents.js";
import { parseRoute, routeHash } from "../router/routes.js";
import { requestThemeChoice } from "../theme/theme.js";
import { ProjectProvider } from "../changes/ProjectProvider.js";
import { StudioErrorBoundary } from "../telemetry/ErrorBoundary.js";
import { installBrowserCrashHandlers, studioTelemetry } from "../telemetry/client.js";
import { App } from "./App.js"; import { restoreText } from "./reload-keeping-text.js";

const KEY_WAIT_MS = 3_000;
/** This browser's localStorage, or undefined where the browser refuses it. */
function sharedStorage(): Storage | undefined { try { return window.localStorage; } catch { return undefined; } }

// Framed by a host, the key lives in this page's memory only (keyStorage): decided before the key is read.
const embedders = embeddedIn(window);
const storage = keyStorage(embedders !== undefined, tabStorage());
// A link's key is taken out of the address bar here, before any request. A tab holding another key keeps it (`offered`).
const { token, offered, linkRefused } = intakeToken(window.location, window.history, storage);
// Each change of the slot is marked for the pages of this tab that the browser keeps (tabKeyMarks).
const marks = tabKeyMarks(storage, sharedStorage());
const changing = (change: () => void) => { const was = slotKey(storage); change(); if (was !== slotKey(storage)) marks.moved(); };
// A key the server answers 401 for leaves this tab's slot (while the slot still holds it), so a reload does not send it again.
const connection = new StudioConnection(window.location.origin, token, (next) => changing(() => storeToken(storage, next)), () => changing(() => forgetToken(storage)),
  (refused) => changing(() => forgetTokenIf(storage, refused)));
connection.linkRefused = linkRefused === true;
studioTelemetry.setTransport({ requestJson: (path, init) => connection.requestJson(path, init) });
installBrowserCrashHandlers(studioTelemetry); restoreText();
// A reload or a close cuts the page's requests short: that says nothing about the server, so the gate is not asked.
window.addEventListener("pagehide", () => connection.setLeaving(true));
window.addEventListener("pageshow", (event) => {
  const anew = startsAnewFromCache(event.persisted, marks, {
    root: document.documentElement, reload: () => window.location.reload(),
    dropOwnKey: () => { const held = slotKey(storage); if (held !== undefined && connection.holdsKey(held)) changing(() => forgetToken(storage)); }
  });
  if (!anew) connection.setLeaving(false);
});
// A link's key in a tab holding another key never switches it on its own: it is asked about with a client of its own, and the
// tab switches only on an explicit yes (link-offer.ts). Its question loads as a chunk of its own, only when a link offers a key.
const offers = new LinkKeyOffers(separateProbe(window.location.origin));
const KeyLinkPrompt = lazyPart("The question about the new key", async () => (await import("../connection/KeyLinkPrompt.js")).default, true);
function LinkOffer(): ReactElement | null {
  const offer = useSyncExternalStore(offers.subscribe, offers.snapshot);
  return offer === undefined ? null : <Suspense fallback={null}><KeyLinkPrompt offers={offers} /></Suspense>;
}
// A link pasted into this tab's address bar changes only the fragment: its key is taken out at once (before the router reads
// the fragment, so the router never sees the key), used by a tab holding none, else offered.
// A tab signed in before that takes a link's key without asking says so once the key is accepted.
// A ready tab on omega dev asks with its own dialog instead (connection.ts offerKey): the tab's key opened again reconnects, and
// another key is sent with nothing before Use the new key.
followKeyLinks(window, window.location, window.history, (next) => {
  if (connection.gate.kind === "ready" && connection.server === "dev" && connection.hasKey) { connection.offerKey(next); return; }
  linkKeyArrived(next, connection, (key) => offers.offer(key), (answer) => offers.signedIn(answer));
});
if (offered !== undefined && !connection.holdsKey(offered)) offers.offer(offered);

let keyArrived: () => void = () => undefined;
const firstKey = new Promise<void>((resolve) => { keyArrived = resolve; });
if (embedders !== undefined) {
  const child = startEmbedChild(window, embedders, {
    onKey: (key) => { keyArrived(); void connection.useKey(key); },
    onNavigate: (path) => {
      const hash = routeHash(parseRoute(`#${path}`));
      if (window.location.hash !== hash) window.location.hash = hash;
    },
    onTheme: (mode) => requestThemeChoice(mode)
  });
  connection.subscribe((gate) => {
    const state = embedGateState(gate.kind);
    if (state !== undefined) child.reportGate(state);
  });
}

// Framed with no key in this tab: render once the host hands one over (or after a short wait), so the page
// does not flash "open the link omega dev printed" while the host is about to send it.
const ready = embedders !== undefined && token === undefined
  ? Promise.race([firstKey, new Promise<void>((resolve) => setTimeout(resolve, KEY_WAIT_MS))])
  : Promise.resolve();

// The boot shell in #root stays over the page until the first view has painted (boot-shell.ts), so the page mounts
// beside it rather than in its place.
const root = document.getElementById("root");
if (root !== null) {
  const page = root.appendChild(document.createElement("div"));
  void ready.then(() => createRoot(page).render(
    <StrictMode>
      <ConnectionProvider connection={connection}>
        <DevEventsProvider>
          <ProjectProvider>
            <StudioErrorBoundary telemetry={studioTelemetry}>
              <App />
              <LinkOffer />
            </StudioErrorBoundary>
          </ProjectProvider>
        </DevEventsProvider>
      </ConnectionProvider>
    </StrictMode>
  ));
}
