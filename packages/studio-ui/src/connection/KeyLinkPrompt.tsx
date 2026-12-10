// The question a link's key asks in a tab that already holds another key (link-offer.ts): one concern. "Sign in as <caller> on
// <host>?" with who this tab is now and who the link signs in as, each by name, kind and id; Switch (the explicit yes) hands the link's key to the
// connection, Cancel and Escape keep the current key. A link's key the server did not accept says so and offers nothing to
// switch to: a toast titled "Link not used" in the one key-problem look (KeyProblem, RefusedNote.tsx). Names are the server's words shown as
// text only. A modal dialog: focus starts on Cancel and Tab stays in it; every action is a 44 px target. A link's key used without
// asking in a tab signed in before says "Signed in as <name> from a link" (a status toast), the name as text. Toasts sit in the
// notices strip under the header (App's #studio-notices), in the page's flow, so they push the page down and cover nothing; Escape or
// Close closes one and focus goes back where it was. The check of a link's key in flight closes on nothing, so its answer is shown. Loaded only once a link offers a key (main.tsx), so the page's first load does not carry it.

import { useEffect, useRef, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { StudioCaller } from "@omega/studio-protocol/client";
import { useModalFocus } from "../app/useModalFocus.js";
import { chipWords, isServerToken } from "./caller-words.js";
import { useConnection } from "./ConnectionProvider.js";
import { KeyProblem } from "./KeyProblem.js";
import type { GateState } from "./gate.js";
import type { LinkKeyOffers } from "./link-offer.js";
import "./link-offer.css";

/**
 * Who a caller is, in the chip's words followed by its kind and id ("Ada Lovelace (user ada)"), so two callers of the same
 * display name read apart; a server that names no caller (omega dev) signs in with a key alone.
 */
function identity(caller: StudioCaller | null | undefined, keyWords: string): string {
  if (caller === null || caller === undefined) return keyWords;
  // omega serve's token has no id and is no person: "Server token", as the chip says it.
  if (isServerToken(caller)) return chipWords(caller);
  const id = caller.id ?? (caller.unnamed === true ? caller.name : undefined);
  return `${chipWords(caller)} (${id === undefined ? caller.kind : `${caller.kind} ${id}`})`;
}

export function KeyLinkPrompt({ offers }: { readonly offers: LinkKeyOffers }): ReactElement | null {
  const offer = useSyncExternalStore(offers.subscribe, offers.snapshot);
  const { connection, gate } = useConnection();
  if (offer === undefined) return null;
  const host = window.location.host;
  // Behind omega serve signed in with its token, the link carries a server token, and every line says so.
  const own = connection.info?.caller;
  const what = connection.info?.server?.name === "omega serve" && (own === undefined || own === null || isServerToken(own)) ? "server token" : "key";
  const current = identity(own, `this tab's current ${what}`);
  if (offer.kind === "checking") return <Toast><p className="toast-note" role="status" data-testid="link-offer-checking">Checking the link's {what}…</p></Toast>;
  if (offer.kind === "signed-in") return <LinkSignedIn caller={offer.caller} close={() => offers.dismiss()} />;
  if (offer.kind === "refused") return <LinkRefused words={refusedWords(gate)} close={() => offers.dismiss()} />;
  const next = identity(offer.caller, `the link's ${what}`);
  const title = offer.caller === null ? `Sign in with the link's ${what} on ${host}?` : `Sign in as ${chipWords(offer.caller)} on ${host}?`;
  return <LinkAsk title={title} what={what} current={current} next={next} host={host}
    accept={() => offers.accept((token) => void connection.useKey(token))} cancel={() => offers.dismiss()} />;
}

function LinkAsk({ title, what, current, next, host, accept, cancel }: {
  readonly title: string; readonly what: string; readonly current: string; readonly next: string; readonly host: string; readonly accept: () => void; readonly cancel: () => void;
}): ReactElement {
  const card = useRef<HTMLDivElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  useModalFocus(card, cancel);
  useEffect(() => { keep.current?.focus(); }, []);
  return (
    <div className="link-offer-backdrop">
      <div className="link-offer" role="alertdialog" aria-modal="true" aria-labelledby="link-offer-title" aria-describedby="link-offer-body"
        ref={card} data-testid="link-offer">
        <h2 id="link-offer-title" className="link-offer-title">{title}</h2>
        <p id="link-offer-body">The link you opened carries a different {what}. This tab keeps its current sign-in unless you switch.</p>
        <dl className="link-offer-facts" data-testid="link-offer-facts">
          <div><dt>Signed in now</dt><dd data-testid="link-offer-current">{current}</dd></div>
          <div><dt>The link signs in as</dt><dd data-testid="link-offer-next">{next}</dd></div>
          <div><dt>Server</dt><dd>{host}</dd></div>
        </dl>
        <div className="link-offer-actions">
          <button type="button" className="button" data-variant="primary" data-testid="link-offer-switch" onClick={accept}>Switch</button>
          <button type="button" className="button" ref={keep} data-testid="link-offer-cancel" onClick={cancel}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

/** A toast in the notices strip under the header. Escape closes one that has `close`; once it is gone, focus goes back where it was. */
function Toast({ close, children }: { readonly close?: () => void; readonly children: ReactNode }): ReactElement {
  const shut = useRef(close);
  shut.current = close;
  useEffect(() => {
    const before = document.activeElement;
    const key = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) shut.current?.(); };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      if (before instanceof HTMLElement && before.isConnected && document.activeElement === document.body) before.focus();
    };
  }, []);
  const toast = <section className="toast-region" aria-label="Notices">{children}</section>;
  const strip = document.getElementById("studio-notices");
  return strip === null ? toast : createPortal(toast, strip);
}

function LinkSignedIn({ caller, close }: { readonly caller: StudioCaller | null; readonly close: () => void }): ReactElement {
  return (
    <Toast close={close}>
      <div className="toast-note" role="status" data-testid="link-signed-in">
        <span data-testid="link-signed-in-words">{caller === null ? "Signed in from a link" : `Signed in as ${chipWords(caller)} from a link`}</span>
        <button type="button" className="button" data-testid="link-signed-in-close" onClick={close}>Close</button>
      </div>
    </Toast>
  );
}

/**
 * A refused link, its credential named as the key page names it: omega serve's server token (a sign-in's access key), omega dev's
 * Studio key. The tab is said to stay signed in only while its own credential is one the server accepted (the gate is ready).
 */
function refusedWords(gate: GateState): string {
  const info = gate.kind === "ready" ? gate.info : undefined;
  const via = info === undefined ? (gate.kind === "rejected" || gate.kind === "no-token" ? gate.via : undefined)
    : info.server?.name === "omega dev" ? "dev" : info.server?.name === "omega serve" ? "serve" : undefined;
  const caller = info?.caller;
  const what = via === "dev" ? "Studio key" : caller?.kind === "user" ? "access key" : caller !== undefined && caller !== null && !isServerToken(caller) ? "key"
    : via === "serve" ? "server token" : "key";
  const refused = `The link's ${what} was not accepted.`;
  if (info === undefined) return refused;
  return caller === undefined || caller === null || isServerToken(caller) ? `${refused} This tab stays signed in with its own ${what}.`
    : `${refused} This tab stays signed in as ${identity(caller, "")}.`;
}

function LinkRefused({ words, close }: { readonly words: string; readonly close: () => void }): ReactElement {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => { button.current?.focus(); }, []);
  return (
    <Toast close={close}>
      <KeyProblem title="Link not used" testId="link-offer-refused">
        <p>{words}</p>
        <button type="button" className="button" ref={button} data-testid="link-offer-close" onClick={close}>Close</button>
      </KeyProblem>
    </Toast>
  );
}

export default KeyLinkPrompt;
