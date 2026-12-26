// The reconnect page (STUDIO-10X §6.1) in place of the page, or over it: a 560 px card with one primary action, in
// the page's main landmark, and focus moves into it. A tab with no key or an old one (a 401) reads where the key is
// and a command that prints a working link, and pastes the link (focus starts there; Enter opens), and whatever route the address bar holds (a pending action) opens once the key is accepted. A
// server that does not answer is asked again every 2 s (Try again now asks at once), so the same omega dev answering
// again opens the page by itself; a restarted one has a new key, so the words say to open the link it prints. Over a
// page already shown that is a quiet banner under the header; the page behind it keeps its words and shows no controls.
// A card over a page already shown is modal (aria-modal; Tab stays in it; App makes the header and view inert).

import { Suspense, useEffect, useRef, useState, type FormEvent, type ReactElement, type RefObject } from "react"; import { lazyPart } from "../app/lazy-part.js";
import { isStudioToken } from "@omega/studio-protocol/client";
import { useModalFocus } from "../app/useModalFocus.js";
import { useBootShellRelease } from "../app/boot-shell.js";
import { Icon, StudioMark } from "../icons/icons.js";
import { CopyButton } from "./CopyButton.js";
import { useConnection } from "./ConnectionProvider.js";
import type { ServerKind, StudioServerKind } from "./gate.js";
import { keyFacts } from "./key-facts-load.js";
import { isEmbedded } from "./embed.js";
import {
  DEV_KEY_LABEL, DEV_KEY_PLACEHOLDER, DEV_NO_KEY_BODY, DEV_NO_KEY_TITLE, NEUTRAL_BODY, NEUTRAL_KEY_LABEL, NEUTRAL_KEY_PLACEHOLDER, NEUTRAL_TITLE, REJECTED_KEY,
  SERVE_BODY, SERVE_EMPTY, SERVE_KEY_LABEL, SERVE_KEY_PLACEHOLDER, SERVE_NOT_A_TOKEN, SERVE_REJECTED, SERVE_TITLE, DEV_EMPTY, LINK_NOT_ACCEPTED, NEUTRAL_NOT_A_LINK, SIGNIN_EMPTY, SIGNIN_NOT_A_KEY,
  EMBED_EMPTY, EMBED_KEY_LABEL, EMBED_KEY_PLACEHOLDER, KEY_OFFER, EMBED_OLD_KEY, EMBED_RECONNECT_BODY, EMBED_RECONNECT_TITLE, DEV_KEY_FILE_LINE, KEY_COMMAND, OTHER_DEVICE_LINE, PRESS_O_LINE,
  NOT_A_LINK, NOT_RUNNING_BODY, PASTE_FIRST, NOT_RUNNING_TITLE, OFFLINE_STATUS, OLD_KEY, RECONNECT_BODY, RECONNECT_POLL_MS, RECONNECT_TITLE, reconnectLook, SKEW_TITLE, skewBody,
  START_COMMAND, stoppedBanner, CONNECTING, DEV_KEY_CHANGED, SERVE_TOKEN_CHANGED, SERVE_CHANGED_TITLE, DEV_CHANGED_TITLE, TAB_ONLY_LINE, EMBED_MEMORY_LINE, isTokenDigest, SERVE_DIGEST_REFUSED, FORBIDDEN_BODY, FORBIDDEN_TITLE, SIGNIN_BODY, SIGNIN_OLD_KEY, SIGNIN_TITLE, SIGNED_OUT,
  SIGNIN_SIGNED_OUT, SERVE_SIGNED_OUT, DEV_SIGNED_OUT, keptKeyRefused, NEXT_STEP_ACCESS_KEY, NEXT_STEP_KEY, NEXT_STEP_SERVER_TOKEN
} from "./reconnect-copy.js";
import { takeSignedOut } from "./signed-out.js";
import { keyProjectName, rememberKeyProject, startedWithKeptKey, tabStorage, tokenFromPaste } from "./token.js";
import "./reconnect.css";

/** Shown only when "Connecting…" has lasted this long, so a fast answer never flashes it. */
const CONNECTING_AFTER_MS = 400;

export function ReconnectView({ overlay }: { readonly overlay: boolean }): ReactElement | null {
  const { connection, gate } = useConnection();
  const look = reconnectLook(gate.kind, overlay);
  // The project an accepted key opened, kept for this tab (memory only when framed), so a key that stops working is named.
  const project = gate.kind === "ready" ? gate.info.project?.name : undefined;
  useEffect(() => {
    if (project !== undefined && project.trim() !== "") rememberKeyProject(isEmbedded() ? undefined : tabStorage(), project);
  }, [project]);
  // Not answering: ask again every 2 s until it does (then the gate says ready, or that the key is old). Also while the browser
  // says it has no network: an omega dev on this computer can answer again without it, and then no `online` event comes.
  useEffect(() => {
    if (gate.kind !== "unreachable" && gate.kind !== "offline") return;
    const timer = setInterval(() => void connection.probe(), RECONNECT_POLL_MS);
    return () => clearInterval(timer);
  }, [connection, gate.kind]);
  const slow = useAfter(look === "connecting", CONNECTING_AFTER_MS);
  // Standing alone, a card or the "Connecting…" words take the boot shell's place (app/boot-shell.ts).
  useBootShellRelease(!overlay && look !== "none" && (look !== "connecting" || slow));
  // A card that opens takes focus (an alert dialog), unless its paste field already did.
  const card = useRef<HTMLDivElement>(null);
  const cardKind = look === "card" ? gate.kind : undefined;
  useEffect(() => {
    const element = card.current;
    if (element !== null && !element.contains(document.activeElement)) element.focus();
  }, [cardKind]);
  if (look === "none") return <KeyBanners />;
  if (look === "connecting") {
    // The empty page stands from the start (nothing project-shaped shows before the server answers); its words wait
    // 400 ms, so a fast answer never flashes them.
    return overlay ? null : (
      <main className="reconnect-page" data-testid="gate" data-gate="checking" aria-busy="true">
        {slow && <p className="muted" role="status">{CONNECTING}</p>}
      </main>
    );
  }
  if (look === "banner" || look === "offline") {
    // The stopped banner names the server the page reached (omega dev's words only on omega dev); one that answered without
    // naming itself answered as omega dev did before it named itself (connection.ts linkCarriesKey).
    const reached = connection.server ?? (connection.wasReady ? "dev" : undefined);
    return <div className={look === "offline" ? "connection-banner" : "connection-banner stopped-banner"} role="status" data-testid="gate" data-gate={gate.kind}>
      {look === "offline" ? OFFLINE_STATUS : <><span>{stoppedBanner(reached)}</span>{" "}<TryAgain /></>}
    </div>;
  }
  return (
    <main className={overlay ? "reconnect-page reconnect-overlay" : "reconnect-page"} data-testid="gate" data-gate={gate.kind}
      data-server={gate.kind === "no-token" || gate.kind === "rejected" ? gate.via ?? gate.server : undefined}>
      <div className="reconnect-card" role="alertdialog" aria-modal={overlay ? true : undefined} aria-labelledby="gate-title" aria-describedby="gate-body"
        tabIndex={-1} ref={card}>
        {overlay && <KeepFocus card={card} />}
        <p className="reconnect-mark"><StudioMark /> <span>Studio</span></p>
        {(gate.kind === "no-token" || gate.kind === "rejected") && (gate.served !== true && gate.via === undefined && gate.server !== undefined && !isEmbedded()
          ? <ServerKeyForm rejected={gate.kind === "rejected"} server={gate.server} />
          : <KeyForm rejected={gate.kind === "rejected"} served={gate.served === true} via={gate.via} />)}
        {gate.kind === "forbidden" && (
          <>
            <h1 id="gate-title" className="reconnect-title">{FORBIDDEN_TITLE}</h1>
            <p id="gate-body">{FORBIDDEN_BODY}</p>
          </>
        )}
        {gate.kind === "unreachable" && (
          <>
            <h1 id="gate-title" className="reconnect-title">{NOT_RUNNING_TITLE}</h1>
            <p id="gate-body">{NOT_RUNNING_BODY} <TryAgain /></p>
            <StartLine lead="Start it:" />
          </>
        )}
        {gate.kind === "skew" && (
          <>
            <h1 id="gate-title" className="reconnect-title">{SKEW_TITLE}</h1>
            <p id="gate-body">{skewBody(gate.serverVersions)}</p>
            <button type="button" className="button" data-variant="primary" data-testid="gate-primary" onClick={() => window.location.reload()}>Reload</button>
          </>
        )}
      </div>
    </main>
  );
}

/** The paste field and Open. A key the server refuses (typed or from a link) shows the not-accepted card in place. Framed by a
 * host, the words ask for the key or the Open in Future AGI link ("press o" would open Studio outside the host). Under
 * omega serve the card asks for the server token instead of omega dev's key and link; omega dev's card names where the key
 * is and a command that prints a working link (KeyFacts.tsx, loaded with the 401 that calls for it). */
function KeyForm({ rejected, served, via }: { readonly rejected: boolean; readonly served: boolean; readonly via: ServerKind | undefined }): ReactElement {
  const { connection } = useConnection();
  const framed = isEmbedded();
  // Whose words: a project sign-in, a host frame, omega serve's bearer token, omega dev, or (the refusal names none) neutral.
  const who = served ? "signin" : framed ? "embed" : via === "serve" ? "serve" : via === "dev" ? "dev" : "neutral";
  const facts = who === "dev" ? keyFacts() : undefined;
  // omega serve's card, the first one and a refused token alike, names where the server reads its token (KeyFacts.tsx ServeTokenWhere,
  // loaded with the 401): the --token-file file and a command that prints it, or OMEGA_SERVE_TOKEN (docs/studio/serve.md).
  const serveWhere = who === "serve" ? keyFacts() : undefined;
  // The key this tab signed in with, refused afterwards, is the server's key that changed: no paste is blamed for it.
  const changed = rejected && connection.acceptedKeyRefused;
  const [sent, setSent] = useState(false);
  // A key this tab had kept (a reload, or a 401 once the page was shown) refused with nothing pasted stopped working: said by the
  // project it opened. A refusal on a sign-in, omega serve or a server the page cannot name ends with the next step, in the card's term.
  // omega serve's and omega dev's own key that changed say so in their own words; on omega serve they still end with the next step.
  const kept = rejected && !sent && (connection.wasReady || startedWithKeptKey()) && (who === "signin" || who === "serve" || who === "neutral");
  const keyChanged = changed && (who === "serve" || who === "dev");
  const refusedWords = keyChanged ? (who === "serve" ? SERVE_TOKEN_CHANGED : DEV_KEY_CHANGED)
    : kept ? keptKeyRefused(keyProjectName(isEmbedded() ? undefined : tabStorage()))
    : who === "embed" ? EMBED_OLD_KEY : who === "dev" ? OLD_KEY : who === "serve" ? SERVE_REJECTED : who === "signin" ? SIGNIN_OLD_KEY : REJECTED_KEY;
  const next = who === "signin" ? NEXT_STEP_ACCESS_KEY : who === "serve" ? NEXT_STEP_SERVER_TOKEN : who === "neutral" ? NEXT_STEP_KEY : undefined;
  const oldKey = next === undefined ? refusedWords : `${refusedWords} ${next}`;
  // Each card names its own credential: omega serve's server token, a sign-in's access key, omega dev's Studio key.
  const empty = who === "serve" ? SERVE_EMPTY : who === "signin" ? SIGNIN_EMPTY : who === "neutral" ? PASTE_FIRST : who === "embed" ? EMBED_EMPTY : DEV_EMPTY;
  const notAKey = who === "serve" ? SERVE_NOT_A_TOKEN : who === "signin" ? SIGNIN_NOT_A_KEY : who === "neutral" ? NEUTRAL_NOT_A_LINK : NOT_A_LINK;
  // "Lost its connection" only after a key that worked stops working; a page that never had a key says how to get one.
  const devWords = connection.wasReady ? { title: RECONNECT_TITLE, body: RECONNECT_BODY, label: DEV_KEY_LABEL, placeholder: DEV_KEY_PLACEHOLDER }
    : { title: DEV_NO_KEY_TITLE, body: DEV_NO_KEY_BODY, label: DEV_KEY_LABEL, placeholder: DEV_KEY_PLACEHOLDER };
  const words = {
    signin: { title: SIGNIN_TITLE, body: SIGNIN_BODY, label: "Your access key", placeholder: "Paste your access key" },
    embed: { title: EMBED_RECONNECT_TITLE, body: EMBED_RECONNECT_BODY, label: EMBED_KEY_LABEL, placeholder: EMBED_KEY_PLACEHOLDER },
    serve: { title: SERVE_TITLE, body: SERVE_BODY, label: SERVE_KEY_LABEL, placeholder: SERVE_KEY_PLACEHOLDER },
    dev: devWords,
    neutral: { title: NEUTRAL_TITLE, body: NEUTRAL_BODY, label: NEUTRAL_KEY_LABEL, placeholder: NEUTRAL_KEY_PLACEHOLDER }
  }[who];
  // The server's key changed (refused after this tab signed in with it): the title says so, on the server that names it
  // (omega dev's card in the same page load keeps its lost-connection title).
  const title = changed && who === "serve" ? SERVE_CHANGED_TITLE : changed && who === "dev" && !connection.wasReady ? DEV_CHANGED_TITLE : words.title;
  const [pasted, setPasted] = useState("");
  // A #t= link whose token the page could not take says so on the card that opens in its place (no key at all), once: a card
  // about a key the tab held (refused, perhaps after a restart) is not about the link.
  const [problem, setProblem] = useState<string | undefined>(() => connection.linkRefused && !rejected ? LINK_NOT_ACCEPTED : undefined);
  useEffect(() => { connection.linkRefused = false; }, [connection]);
  // Editing the key field takes a stale problem away: what it said was about the key before the edit.
  const [edited, setEdited] = useState(false);
  const [shown, setShown] = useState(false);
  // A link's key refused while the card was open says so too, whatever was typed or said before it came.
  useEffect(() => { if (rejected) { setEdited(false); setProblem(undefined); } }, [rejected]);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { field.current?.focus(); }, []);
  useEffect(() => { if (sent && rejected) { setProblem(oldKey); field.current?.focus(); } }, [sent, rejected, oldKey]);
  // A key the server refused (a link, a stored key) says so in place, before anything is pasted, as a pasted one does.
  // A page with no key (no-token) says nothing.
  const shownProblem = problem ?? (rejected && !edited ? oldKey : undefined);
  const out = connection.wasReady ? null : takeSignedOut();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // A whole link gives up its key on every card. Only omega dev's own key has a shape of its own (isStudioToken); a sign-in's
    // access key ("sk-ada-0001"), omega serve's token, or a key for a server the page cannot name takes any printable key, and the server decides (isTypedKey).
    const token = tokenFromPaste(pasted, who === "dev" || who === "embed" ? isStudioToken : undefined);
    // omega serve's token file may hold only the token's digest: a pasted digest is said for what it is (and not sent).
    if (who === "serve" && isTokenDigest(pasted)) { setProblem(SERVE_DIGEST_REFUSED); field.current?.focus(); return; }
    if (token === undefined) { setProblem(pasted.trim() === "" ? empty : notAKey); field.current?.focus(); return; }
    setProblem(undefined);
    setSent(false);
    // The typed text stays in its masked field, so a refused key can be checked and corrected in place.
    void connection.useKey(token).then((gate) => { if (gate.kind === "rejected") setSent(true); });
  };
  return (
    <>
      <h1 id="gate-title" className="reconnect-title">{title}</h1>
      {/* omega dev's card, once its facts loaded: the key file and a command that prints a working link, then its words. */}
      {facts === undefined ? <p id="gate-body">{words.body}</p> : <facts.KeyFacts CopyButton={CopyButton} body={words.body} />}
      {/* This tab signed out (the caller popover) and reloaded: what happened and how to get back in, read once. */}
      {out !== null && shownProblem === undefined && <p role="status" data-testid="gate-signed-out">{who === "signin" ? SIGNIN_SIGNED_OUT : who === "serve" ? SERVE_SIGNED_OUT : who === "neutral" ? SIGNED_OUT : DEV_SIGNED_OUT}</p>}
      <form className="reconnect-form" onSubmit={submit}>
        <label className="sr-only" htmlFor="gate-key">{words.label}</label>
        <span className="reconnect-field">
          <input id="gate-key" ref={field} type={shown ? "text" : "password"} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={pasted} placeholder={words.placeholder}
            onChange={(event) => { setPasted(event.target.value); setProblem(undefined); setEdited(true); }} data-testid="gate-key" aria-invalid={shownProblem !== undefined}
            aria-describedby={shownProblem === undefined ? undefined : "gate-problem"} />
          {/* Show reveals the paste so a link or key can be checked by eye (it reads Hide while shown); the field stays masked otherwise. */}
          <button type="button" className="reconnect-show" aria-controls="gate-key" aria-pressed={shown} data-testid="gate-key-show"
            onClick={() => setShown(!shown)}>{shown ? "Hide" : "Show"}</button>
        </span>
        <button type="submit" className="button" data-variant="primary" data-testid="gate-primary">Open</button>
      </form>
      {/* One card for a refused key, typed or from a link (and for a paste that is no key): the one key-problem look (KeyProblem.tsx's markup, inline to keep it off the first load) at the card's text size. */}
      {shownProblem !== undefined && <div id="gate-problem" role="alert" className="key-problem reconnect-problem" data-testid="gate-problem"><Icon name="warning" className="key-problem-icon" />{shownProblem}</div>}
      {serveWhere !== undefined && <serveWhere.ServeTokenWhere CopyButton={CopyButton} />}
      {/* How long the sign-in lasts: this tab's sessionStorage, or (framed) the page's memory. */}
      <p className="reconnect-also" data-testid="gate-tab-only">{who === "embed" ? EMBED_MEMORY_LINE : TAB_ONLY_LINE}</p>
      {/* omega dev's ways back in that need no terminal here: a command that prints the key, and a line for another device. */}
      {who === "dev" && (
        <>
          <p className="reconnect-start"><span>{DEV_KEY_FILE_LINE}</span>
            <span className="command-line"><code>{KEY_COMMAND}</code><CopyButton text={KEY_COMMAND} testId="copy-key-command" /></span></p>
          <p className="reconnect-also">{PRESS_O_LINE}</p>
          <p className="reconnect-also">{OTHER_DEVICE_LINE}</p>
        </>
      )}
      {(who === "dev" || who === "embed") && <StartLine lead="Not running? Start it in your project:" />}
    </>
  );
}

/** The key card for a refusal that names no server, the server read from its public health answer (connection.ts): omega
 * dev's card names where the key is and a command that prints a working link; omega serve's asks for its access token.
 * A pasted key the server refuses says so in place (reconnect-key-refusal.test.tsx, reconnect-serve.test.tsx). */
function ServerKeyForm({ rejected, server }: { readonly rejected: boolean; readonly server: StudioServerKind }): ReactElement {
  const { connection } = useConnection();
  const facts = keyFacts();
  const serve = facts !== undefined && server === "serve" ? facts.SERVE_FORM : undefined;
  const oldKey = serve?.oldToken ?? OLD_KEY;
  const [pasted, setPasted] = useState("");
  // A #t= link whose token the page could not take says so here too, once (as KeyForm does).
  const [problem, setProblem] = useState<string | undefined>(() => connection.linkRefused && !rejected ? LINK_NOT_ACCEPTED : undefined);
  useEffect(() => { connection.linkRefused = false; }, [connection]);
  const [sent, setSent] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { field.current?.focus(); }, []);
  useEffect(() => { if (sent && rejected) { setProblem(oldKey); field.current?.focus(); } }, [sent, rejected, oldKey]);
  const out = connection.wasReady ? null : takeSignedOut();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // omega dev's own key has a shape of its own (isStudioToken); omega serve's token takes any printable key, and the server decides.
    const token = tokenFromPaste(pasted, serve === undefined ? isStudioToken : undefined);
    if (token === undefined) { setProblem(serve?.notAToken ?? NOT_A_LINK); field.current?.focus(); return; }
    setProblem(undefined);
    setSent(false);
    setPasted("");
    void connection.useKey(token).then((gate) => { if (gate.kind === "rejected") setSent(true); });
  };
  return (
    <>
      <h1 id="gate-title" className="reconnect-title">{serve?.title ?? RECONNECT_TITLE}</h1>
      {facts === undefined ? <p id="gate-body">{RECONNECT_BODY}</p> : serve !== undefined ? <facts.ServeTokenFacts CopyButton={CopyButton} />
        : <facts.KeyFacts CopyButton={CopyButton} body={RECONNECT_BODY} />}
      {/* This tab signed out (the caller popover) and reloaded: what happened and how to get back in, read once. */}
      {out !== null && problem === undefined && <p role="status" data-testid="gate-signed-out">{server === "serve" ? SERVE_SIGNED_OUT : SIGNED_OUT}</p>}
      <form className="reconnect-form" onSubmit={submit}>
        <label className="sr-only" htmlFor="gate-key">{serve?.label ?? "The link omega dev printed"}</label>
        <input id="gate-key" ref={field} type="password" autoComplete="off" spellCheck={false} value={pasted}
          placeholder={serve?.placeholder ?? "Paste the link omega dev printed"}
          onChange={(event) => setPasted(event.target.value)} data-testid="gate-key" aria-invalid={problem !== undefined}
          aria-describedby={problem === undefined ? undefined : "gate-problem"} />
        <button type="submit" className="button" data-variant="primary" data-testid="gate-primary">Open</button>
      </form>
      {problem !== undefined && <div id="gate-problem" role="alert" className="key-problem reconnect-problem" data-testid="gate-problem"><Icon name="warning" className="key-problem-icon" />{problem}</div>}
      {serve === undefined && <StartLine lead="Not running? Start it in your project:" />}
    </>
  );
}

/** Over a page already shown, Tab and Shift+Tab stay in the card (the header and view behind it are inert). */
function KeepFocus({ card }: { readonly card: RefObject<HTMLDivElement> }): null {
  // Nothing closes this card but a key omega dev accepts, so Escape does nothing.
  useModalFocus(card, () => undefined);
  return null;
}

const KeyDialogs = lazyPart("The question about the key", async () => (await import("./KeyDialogs.js")).default, true);

/** The Another key dialog and its refusal alert load with their first use, so the first page carries only this shell.
 * Once loaded they stay, so the kept status can speak after the dialog closes. */
function KeyBanners(): ReactElement | null {
  const { connection, offered, offerRefused } = useConnection();
  const [used, setUsed] = useState(false);
  if (!used && (offered === true || offerRefused !== undefined)) setUsed(true);
  if (!used && offered !== true && offerRefused === undefined) return null;
  return <Suspense fallback={null}><KeyDialogs connection={connection} offered={offered === true} refused={offerRefused} text={KEY_OFFER} useModalFocus={useModalFocus} /></Suspense>;
}

/** Asks omega dev again now, for someone who would rather not wait the 2 s. */
function TryAgain(): ReactElement {
  const { connection } = useConnection();
  return <button type="button" className="link-button try-again" data-testid="gate-primary" onClick={() => void connection.probe()}>Try again now</button>;
}

function StartLine({ lead }: { readonly lead: string }): ReactElement {
  return (
    <p className="reconnect-start">
      <span>{lead}</span>
      <span className="command-line"><code>{START_COMMAND}</code><CopyButton text={START_COMMAND} testId="copy-start" /></span>
    </p>
  );
}

/** Whether `on` has held for `ms`. */
function useAfter(on: boolean, ms: number): boolean {
  const [after, setAfter] = useState(false);
  useEffect(() => {
    if (!on) { setAfter(false); return; }
    const timer = setTimeout(() => setAfter(true), ms);
    return () => clearTimeout(timer);
  }, [on, ms]);
  return after;
}
