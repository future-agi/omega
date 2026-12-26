// Home (STUDIO-10X §6.2): a centred 960 px column with Waiting for you (only when something waits), Agents, Recent
// conversations and Needs attention (only when something did not load). Loading shows nothing for 300 ms, then two
// quiet skeleton cards, then after 2 s one line said from what the page has seen (loading-note.ts): the worker starting
// or not running when the dev stream says so, else only that the agents are being read. A project with no agents says so and what to
// do. A send from a card starts a new conversation and opens it (a chat agent's as its Chat starts one, so Chat shows
// it); when Studio can tell the agent has no model key, the Add a model sheet comes first (§6.16). While the page
// cannot reach omega dev, Home keeps its words and shows no action (§6.2 "Server stopped", calm rule 5): no ask box,
// chip, Run, or row that opens something. Opened then with no words read on this page (useHome keeps the last ones), it
// says only that it shows once connected: no skeleton, and no word of a worker it cannot see. Every state has the
// page's one heading.

import { refusedOnAttempt, onSharedLink } from "../connection/caller-may.js";
import { useComposerRefusal } from "../input/composer-refusal.js";
import { heldText, holdText, takeReloaded, type HeldText } from "../input/carried-text.js";
import { Suspense, useEffect, useRef, useState, type ReactElement } from "react"; import { lazyPart } from "../app/lazy-part.js";
import type { StudioClient, StudioEntry, StudioEntryRunRequest, StudioRunOptions } from "@omega/studio-protocol/client";
import type { JsonValue } from "@omega/studio-protocol";
import { requestRailOpen } from "../threads/rail-open.js";
import { useProject } from "../changes/ProjectProvider.js";
import { useConnection, useLive } from "../connection/ConnectionProvider.js";
import { DeploymentStopNotice } from "../deployment/DeploymentStopNotice.js";
import { noteDeploymentStopRefusal } from "../deployment/stop-state.js";
import { deploymentRefusal, servedBy, STOP_REFUSED_AFTER_UNKNOWN, STOP_REFUSED_AFTER_UNKNOWN_SERVER, stopRefusalText } from "../deployment/stop-words.js";
import { serveOwnStop } from "../app/header-actions.js";
import { useDevState } from "../drift/DevEvents.js";
import { releaseBootShell } from "../app/boot-shell.js";
import { HOME_ORIENTATION_KEY, STUDIO_GUIDE_URL } from "../app/help-content.js";
import type { Navigate } from "../router/useRoute.js";
import { agentPurpose, entryInput, exampleTexts, textInput, type AgentInput } from "./agent-input.js";
import { AgentCard } from "./AgentCard.js";
import { EmptyProject } from "./EmptyProject.js";
const LazyStartFromSample = lazyPart("Start from a sample", () => import("./StartFromSample.js").then((module) => module.StartFromSample));
import { loadingView, NOTE_AFTER_MS, SKELETON_AFTER_MS } from "./loading-note.js";
import { AttentionSection, RecentSection, WaitingSection } from "./HomeSections.js";
import { switchedModelOf } from "../presets/useModelChoice.js";
import { createConversationIntent, isSendRejection, sendNeedsReview, SEND_CHANGED, SEND_REVIEW, startConversation, type ConversationIntent } from "./start-conversation.js";
import { pageOf } from "../connection/account.js"; import { captureSendIdentity, samePerson, sendIdentityCurrent, type SendIdentity } from "./send-identity.js";
import { HomeHistory } from "./HomeHistory.js";
import { useHome } from "./useHome.js";
import { useHomeKeys } from "./useHomeKeys.js";
import "./home.css";

/** Before a send: resolves true to go on, false when the person stopped (the Add a model sheet's Cancel). */
export type BeforeSend = (entry: StudioEntry) => Promise<boolean>;

/**
 * `refused`: the server refused the caller's role (403); `text` is then the one reason a control the caller's list turns off says.
 * `stopped`: the server refused the run because the deployment is stopped (503 deployment_stopped); `text` says so whole.
 */
type HomeProblem = { readonly entryId: string; readonly text: string; readonly rejected?: boolean; readonly refused?: boolean; readonly stopped?: boolean };
interface PendingSend {
  readonly entry: StudioEntry;
  readonly input: unknown;
  readonly asked: string | undefined;
  /** Sent as the new thread's first chat message (a chat agent's card), not as a plain run. */
  readonly chat: boolean;
  readonly intent: ConversationIntent;
  readonly identity: SendIdentity;
  busy: boolean;
  /** Nothing is sent yet: the model is being checked, or its key is being asked for in the sheet over this page. */
  asking?: boolean;
  reviewOnly?: boolean;
  problem?: HomeProblem;
}
interface HomeBook { readonly sends: PendingSend[]; readonly drafts: HeldText[]; readonly listeners: Set<() => void> }
// Keep original receipts/input through navigation and identity changes, but only a CURRENT identity can block Home.
// Drafts live here, not in cards that may unmount while reaccepting a connection or reading replacement entries. They are the
// page's unsent text (input/carried-text.ts): the box an agent opens with takes its card's, and hands back what it did not send.
// Page-lifetime memory only. Neither retained drafts nor review-only sends are automatically replayed.
const homeBooks = new WeakMap<object, HomeBook>();
function bookFor(connection: object): HomeBook {
  const page = pageOf(connection);
  let book = homeBooks.get(page);
  if (book === undefined) { book = { sends: [], drafts: heldText(page), listeners: new Set() }; homeBooks.set(page, book); }
  return book;
}
function changed(book: HomeBook): void { for (const listener of book.listeners) listener(); }
function forgetConfirmed(book: HomeBook, send: PendingSend): void {
  const index = book.sends.indexOf(send);
  if (index >= 0) book.sends.splice(index, 1);
}

// A chat agent's first message from Home starts as its Chat starts one: the new thread's first chat message (after no
// reply), since Chat shows only chat turns and a plain run would open an empty chat. startConversation keeps its one
// intent, keys and checks; only its run on the new thread goes out as that message, with the same background answer and
// idempotency key. One per client, so a retry passes startConversation's same-client check.
const chatClients = new WeakMap<StudioClient, StudioClient>();
function chatClient(api: StudioClient): StudioClient {
  let chat = chatClients.get(api);
  if (chat === undefined) {
    const runOnThread = (threadId: string, request: StudioEntryRunRequest, options?: StudioRunOptions) => api.sendChatMessage(threadId,
      { message: typeof request.input === "string" ? request.input : JSON.stringify(request.input), after: null, ...(request.model === undefined ? {} : { model: request.model }) }, options);
    chat = Object.create(api, { runOnThread: { value: runOnThread } }) as StudioClient;
    chatClients.set(api, chat);
  }
  return chat;
}

/** Home opened while the page cannot reach omega dev, with nothing read on this page to show (the banner says why). */
export const HOME_AWAY = "Home shows again once the page is connected to omega dev.";
const SAVED_INPUT_RETENTION = "Saved input is kept only while this page stays open. Copy it to keep it: reloading or closing the page clears it.";

export function HomeScreen({ navigate, beforeSend, onHelp }: { readonly navigate: Navigate; readonly beforeSend?: BeforeSend | undefined; readonly onHelp?: (() => void) | undefined }): ReactElement {
  const home = useHome();
  const { connection } = useConnection();
  const live = useLive();
  // A send starts a conversation and runs it: Retry this send is off, with the reason, for a caller the list refuses either.
  const sendRefused = useComposerRefusal(true);
  const { decisions } = useProject();
  const dev = useDevState();
  const root = useRef<HTMLElement | null>(null);
  const book = bookFor(connection);
  const [, refreshSends] = useState(0);
  const mounted = useRef(true);
  const opening = useRef<SendIdentity | undefined>();
  useEffect(() => {
    mounted.current = true;
    const update = () => refreshSends((value) => value + 1);
    book.listeners.add(update);
    // The box this page came back from hands its text back as it closes, after this page was first drawn.
    if (book.drafts.length > 0) update();
    return () => { mounted.current = false; book.listeners.delete(update); };
  }, [book]);
  const [historyEntry, setHistoryEntry] = useState<string | undefined>();
  const [historyAsked, setHistoryAsked] = useState(0);
  const [problem, setProblem] = useState<(HomeProblem & { identity: SendIdentity }) | undefined>();
  const identity = captureSendIdentity(connection); takeReloaded(connection, identity);
  const pending = book.sends.find((send) => !send.reviewOnly && sendIdentityCurrent(connection, send.identity));
  const sending = pending?.busy === true ? pending.entry.id : undefined;
  // The loading words count only while the page can reach omega dev: stopped, nothing is loading.
  const waited = useWaited(home.entries.state === "loading" && live);
  // The boot shell (app/boot-shell.ts) stays over Home while Home draws nothing (its first 300 ms of loading). Home's
  // page takes it away as it attaches with something to show: a ref runs before that frame paints.
  const painted = !(home.entries.state === "loading" && live && !loadingView(dev, waited).skeleton);
  const page = (element: HTMLElement | null) => {
    root.current = element;
    if (element !== null && painted) releaseBootShell();
  };
  const { agents, attention } = home.lists;
  // Wait for the first card's schema before focusing its primary control.
  const firstSchema = home.schemaStates.get(agents[0]?.id ?? "");
  useHomeKeys(root, firstSchema !== undefined && firstSchema.state !== "loading");
  const projectName = connection.info?.project.name ?? "this project";
  const orientationKey = HOME_ORIENTATION_KEY(projectName);
  const [orientationDismissed, setOrientationDismissed] = useState<boolean>(() => {
    try { return typeof window !== "undefined" && window.localStorage.getItem(orientationKey) === "1"; } catch { return false; }
  });
  useEffect(() => {
    try { setOrientationDismissed(typeof window !== "undefined" && window.localStorage.getItem(orientationKey) === "1"); } catch { setOrientationDismissed(false); }
  }, [orientationKey]);
  const dismissOrientation = () => {
    setOrientationDismissed(true);
    try { window.localStorage.setItem(orientationKey, "1"); } catch { /* private browsing */ }
  };
  const labels = new Map(home.entries.state === "ready" ? home.entries.value.map((entry) => [entry.id, entry.label]) : []);

  // What a card holds is for a new conversation; text typed in one that exists waits in its own box.
  const cardDraft = (entryId: string) => book.drafts.find((draft) => draft.identity === identity && draft.thread === undefined && draft.entry.id === entryId);
  const writeDraft = (entry: StudioEntry, text: string, shape: AgentInput) => {
    if (!mounted.current || !sendIdentityCurrent(connection, identity)) return;
    holdText(connection, identity, { id: entry.id, label: entry.label }, undefined, text === "" ? undefined : { text, input: shape.kind === "text" ? textInput(shape, text) : text });
    changed(book);
  };

  // One send per accepted identity, including the model check. Read the book at the event boundary (not a stale render).
  const ask = async (entry: StudioEntry, input: unknown, asked: string | undefined, chat: boolean) => {
    const current = () => mounted.current && sendIdentityCurrent(connection, identity);
    if (!current() || opening.current === identity) return;
    const held = book.sends.find((send) => !send.reviewOnly && sendIdentityCurrent(connection, send.identity));
    if (held?.busy) return;
    if (held !== undefined && (held.entry.id !== entry.id || JSON.stringify(held.input) !== JSON.stringify(input) || held.asked !== asked)) {
      held.problem = { entryId: held.entry.id, text: "Review the original send before starting another." };
      changed(book);
      return;
    }
    const send: PendingSend = held ?? { entry, input, asked, chat, intent: createConversationIntent(), identity, busy: false };
    const card = cardDraft(entry.id);
    const submittedText = card !== undefined && card.text.trim() === asked ? card.text : undefined;
    if (held === undefined) book.sends.push(send);
    send.busy = true;
    send.asking = beforeSend !== undefined;
    changed(book);
    try {
      const goes = beforeSend === undefined || await beforeSend(entry);
      if (send.asking) { send.asking = false; changed(book); }
      if (!goes) {
        if (held === undefined) forgetConfirmed(book, send); // User cancelled before any write; card draft stays.
        return;
      }
      if (!current()) throw new Error(SEND_CHANGED);
      setProblem(undefined);
      if (send.intent.model === undefined) send.intent.model = await connection.call((api) => switchedModelOf(api, entry.id)) ?? null;
      if (!current()) throw new Error(SEND_CHANGED);
      const started = await connection.call((api) => startConversation(send.chat ? chatClient(api) : api, entry.id, input as JsonValue,
        asked, `${entry.label} chat`, send.intent, current));
      if (!current()) throw new Error(SEND_CHANGED);
      forgetConfirmed(book, send);
      if (submittedText !== undefined && cardDraft(entry.id)?.text === submittedText) holdText(connection, identity, entry, undefined, undefined);
      opening.current = identity; // Close the accepted send until navigation unmounts Home, including queued Enter events.
      navigate({ kind: "thread", threadId: started.threadId, runId: started.runId, xray: 0 });
    } catch (error) {
      const rejected = isSendRejection(error) && send.intent.uncertain !== true;
      // A refused send is a refusal this page has met: the caller popover lists it under "You can't", and it is said in the one
      // reason, as a card the caller's list refuses says it (the conversation's create, else its run, was refused).
      const said = refusedOnAttempt(error, send.intent.threadId === undefined ? "threads:create" : "run", connection.info);
      // A stopped deployment is a definite refusal: nothing ran. Said whole (no "Send rejected" or "not confirmed"), unless an
      // earlier attempt of this send has an unknown outcome, which the review keeps saying.
      const stop = said === undefined ? deploymentRefusal(error) : undefined;
      const served = servedBy(connection.info), serveOwn = serveOwnStop(connection.info);
      if (stop !== undefined) noteDeploymentStopRefusal(served, stop);
      const text = said ?? (stop === undefined ? error instanceof Error ? error.message : String(error)
        : rejected ? stopRefusalText(stop, served, serveOwn) : serveOwn ? STOP_REFUSED_AFTER_UNKNOWN_SERVER : STOP_REFUSED_AFTER_UNKNOWN);
      const failure = { entryId: entry.id, text, rejected, ...(said === undefined ? {} : { refused: true }), ...(stop !== undefined && rejected ? { stopped: true } : {}) };
      if (rejected && current()) { forgetConfirmed(book, send); setProblem({ ...failure, identity }); }
      else send.problem = failure;
    } finally { send.busy = false; send.asking = false; changed(book); }
  };
  // What another person typed or sent on this page is theirs alone: it stays in the book until they sign in again.
  const sends = book.sends.filter((send) => samePerson(send.identity, identity));
  // Outside agent cards: a removed entry or a replacement project must never hide a retained send or lock new Home.
  // Nothing is said of a send while the sheet over this page asks for its key: nothing went out, and its card holds the words.
  const reviewed = sends.filter((send) => !(send.asking === true && live && sendIdentityCurrent(connection, send.identity)
    && agents.some((entry) => entry.id === send.entry.id)));
  const review = reviewed.length === 0 ? null : (
    <section className="home-section" data-testid="home-send-review" aria-label="Send review">
      {reviewed.map((send) => {
        const same = sendIdentityCurrent(connection, send.identity);
        const confirmed = send.intent.started !== undefined;
        const canRetry = !confirmed && same && !send.reviewOnly && !sendNeedsReview(send.intent)
          && agents.some((entry) => entry.id === send.entry.id);
        return <div className="home-send-problem" key={send.intent.threadKey}>
          <p>{send.identity.label} · {send.entry.label}</p>
          <p className="problem" role="status">{confirmed ? "Send confirmed in its original project."
            : same && send.problem?.refused === true ? send.problem.text
            : same && send.problem?.stopped === true ? send.problem.text // A stop refusal is definite: nothing ran.
            : <>Send not confirmed: {same ? send.problem?.text ?? "Starting…" : SEND_CHANGED}</>}</p>
          {!confirmed && same && sendNeedsReview(send.intent) && <p>{SEND_REVIEW}</p>}
          {live ? <details><summary>Saved input</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{send.asked ?? JSON.stringify(send.input, null, 2)}</pre></details>
            : <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{send.asked ?? JSON.stringify(send.input, null, 2)}</pre>}
          {live && canRetry && <button type="button" className="button" data-variant="secondary" disabled={send.busy || sendRefused !== null}
            title={sendRefused ?? undefined} data-testid="home-send-retry"
            onClick={() => { if (sendRefused === null && sendIdentityCurrent(connection, send.identity) && !send.reviewOnly) void ask(send.entry, send.input, send.asked, send.chat); }}>Retry this send</button>}
          {live && same && <button type="button" className="button" data-variant="secondary"
            onClick={() => {
              if (!sendIdentityCurrent(connection, send.identity)) return;
              if (send.intent.threadId !== undefined) navigate({ kind: "thread", threadId: send.intent.threadId, runId: send.intent.started?.runId, xray: 0 });
              else { setHistoryEntry(send.entry.id); setHistoryAsked((value) => value + 1); requestRailOpen(); }
            }}>Show chats</button>}
          {live && same && !send.reviewOnly && !send.busy && send.problem?.stopped !== true && <>
            <p>A separate send may repeat work from the original send. Keep the saved input for review, then send separately from an agent's card.</p>
            <button type="button" className="button" data-variant="secondary" style={{ whiteSpace: "normal", height: "auto", minHeight: 32 }} onClick={() => {
              if (!sendIdentityCurrent(connection, send.identity) || send.busy) return;
              send.reviewOnly = true; changed(book);
            }}>Keep saved input for review</button>
          </>}
        </div>;
      })}
    </section>
  );

  // No durable project UUID is available: even a same-descriptor reacceptance gets a new, empty send field.
  // Retired drafts stay separately selectable/copyable, including when their original card no longer exists.
  // Submitted text already retained by the pending-send review is shown there, not as a second recovery record.
  const savedDrafts = book.drafts.filter((draft) => samePerson(draft.identity, identity)
    && (draft.identity !== identity || !live || !agents.some((entry) => entry.id === draft.entry.id))
    && !sends.some((send) => send.identity === draft.identity && send.entry.id === draft.entry.id && send.asked === draft.text.trim()));
  const wordsOf = (draft: HeldText) => draft.text !== "" ? draft.text : draft.raw ?? JSON.stringify(draft.input, null, 2);
  const draftReview = savedDrafts.length === 0 ? null : (
    <section className="home-section" data-testid="home-draft-review" aria-label="Saved input">
      {savedDrafts.map((draft, index) => <div className="home-send-problem" key={index}>
        <p>{draft.identity.label} · {draft.entry.label}</p>
        {live ? <details><summary>Saved input</summary><textarea aria-label="Saved input" readOnly rows={3} value={wordsOf(draft)}
          style={{ width: "100%", boxSizing: "border-box", resize: "vertical" }} /></details>
          : <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{wordsOf(draft)}</pre>}
      </div>)}
    </section>
  );

  const recovery = review !== null || savedDrafts.length > 0 ? (
    <div data-testid="home-recovery">
      <p data-testid="home-retention-note">{SAVED_INPUT_RETENTION}</p>
      {review}
      {draftReview}
    </div>
  ) : null;

  if (home.entries.state !== "ready" && !live) {
    return (
      <main className="home-page" data-testid="entries-home" data-state="away" ref={page}>
        <h1 className="sr-only">Home</h1>
        <div className="home-column">{recovery}<p className="muted home-away" data-testid="home-away">{HOME_AWAY}</p></div>
      </main>
    );
  }
  if (home.entries.state === "loading") {
    const view = loadingView(dev, waited);
    return (
      <main className="home-page" aria-busy="true" data-testid="entries-home" data-state="loading" ref={page}>
        <h1 className="sr-only">Home</h1>
        <div className="home-column">
          {recovery}
          {view.skeleton && (
            <div className="agent-grid" aria-hidden="true" data-testid="home-skeleton"><div className="skeleton-card" /><div className="skeleton-card" /></div>
          )}
          {view.note !== undefined && (
            <p className="muted" role="status" data-testid="home-wait" data-reason={view.note.reason}>{view.note.text}</p>
          )}
        </div>
      </main>
    );
  }
  if (home.entries.state === "failed") {
    return (
      <main className="home-page" data-testid="entries-home" data-state="failed" ref={page}>
        <h1 className="sr-only">Home</h1>
        <div className="home-column" aria-busy={home.retrying}>
          {recovery}
          {live && historyEntry !== undefined && <HomeHistory entryId={historyEntry} asked={historyAsked} navigate={navigate} />}
          <p className="problem" role="alert">Studio could not read this project's agents: {home.entries.message}</p>
          {live && <button type="button" className="button" data-variant="primary" data-testid="home-retry" disabled={home.retrying}
            onClick={home.retryEntries}>Read agents again</button>}
        </div>
      </main>
    );
  }
  const threadTitle = (threadId: string | null) => (threadId === null ? undefined : home.titles.get(threadId) ?? undefined);
  return (
    <main className="home-page" data-testid="entries-home" data-state={agents.length === 0 && attention.length === 0 ? "empty" : "ready"} data-live={live}
      ref={page}>
      <div className="home-column">
        {recovery}
        {live && <DeploymentStopNotice />}
        {live && historyEntry !== undefined && <HomeHistory entryId={historyEntry} asked={historyAsked} navigate={navigate} />}
        {agents.length === 0 && attention.length === 0 ? (
          <EmptyProject project={projectName} found={connection.info?.project.found ?? []} skipped={connection.info?.project.skipped ?? []}
            start={<Suspense fallback={null}><LazyStartFromSample project={projectName} /></Suspense>} />
        ) : (
          <>
            <h1 className="sr-only">Home</h1>
            {agents.length > 0 && !orientationDismissed && (
              <section className="home-orientation" data-testid="home-orientation" aria-label="Getting started">
                <p className="home-orientation-copy">
                  {onSharedLink(connection.info) ? "Look at the agents and runs of this project."
                    : <>New to Omega Studio? Ask any agent below to start a chat, switch to Graph to set pause points (⏸) or fork from a checkpoint, or press <kbd>?</kbd> anytime for help and shortcuts.</>}
                </p>
                <div className="home-orientation-actions">
                  <a href={STUDIO_GUIDE_URL} target="_blank" rel="noopener noreferrer" className="link-button" data-testid="home-guide-link">
                    Read the Studio guide
                  </a>
                  {live && onHelp !== undefined && (
                    <button type="button" className="link-button" data-testid="home-help-open" onClick={onHelp}>
                      Help &amp; shortcuts (?)
                    </button>
                  )}
                  {live && (
                    <button type="button" className="text-button" data-testid="home-orientation-dismiss" onClick={dismissOrientation}>
                      Dismiss
                    </button>
                  )}
                </div>
              </section>
            )}
            <WaitingSection items={decisions} agentOf={(id) => (id === null ? "An agent" : labels.get(id) ?? "An agent")} titleOfThread={threadTitle}
              now={home.now} live={live} known={home.known} />
            {agents.length > 0 && (
              <section className="home-section" aria-labelledby="home-agents">
                <div className="home-section-head">
                  <h2 id="home-agents" className="home-section-title">Agents and workflows</h2>
                </div>
                <div className="agent-grid">
                  {agents.map((entry) => {
                    const schemas = home.schemas.get(entry.id);
                    const schemaRead = home.schemaStates.get(entry.id);
                    const shape = entryInput(entry, schemas?.input?.schema ?? null);
                    const chat = shape.kind === "text" && shape.chat === true;
                    return (
                      <div key={entry.id} className="agent-slot">
                        <AgentCard
                          entry={entry} draft={{ text: cardDraft(entry.id)?.text ?? "",
                            onChange: (text) => writeDraft(entry, text, shape) }} shape={shape} purpose={agentPurpose(entry)} examples={exampleTexts(entry, schemas, shape)}
                          last={home.last.get(entry.id)} asked={home.asked?.get(entry.id)} now={home.now} sending={sending === entry.id} live={live} known={home.known}
                          schemaState={schemaRead?.state ?? "loading"} schemaProblem={schemaRead?.state === "failed" ? schemaRead.message : undefined}
                          onAsk={(input, asked) => void ask(entry, input, asked, chat)}
                          // What was typed on the card waits in the drafts for the box the agent opens with.
                          onOpen={() => navigate({ kind: "entry", entryId: entry.id, runId: undefined, xray: 0 })}
                        />
                        {problem?.entryId === entry.id && sendIdentityCurrent(connection, problem.identity) && (
                          <p className="problem" role="alert">{problem.refused === true || problem.stopped === true ? "" : problem.rejected ? "Send rejected: " : "Send not confirmed: "}{problem.text}</p>
                        )}
                        {live && home.last.get(entry.id) !== undefined && <button type="button" className="button" data-variant="secondary" data-testid="home-history"
                          onClick={() => { setHistoryEntry(entry.id); setHistoryAsked((value) => value + 1); requestRailOpen(); }}>Show chats</button>}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
            {agents.length === 0 && <p className="muted home-none">No agent in {projectName} can run yet. Needs attention says why.</p>}
            <RecentSection rows={home.recent} titles={home.titles} now={home.now} live={live} known={home.known} />
            <AttentionSection items={attention} />
          </>
        )}
      </div>
    </main>
  );
}

/** How long (ms) `loading` has been true, in steps that matter to the loading state. */
function useWaited(loading: boolean): number {
  const [waited, setWaited] = useState(0);
  useEffect(() => {
    if (!loading) { setWaited(0); return; }
    const timers = [SKELETON_AFTER_MS, NOTE_AFTER_MS].map((ms) => setTimeout(() => setWaited(ms), ms));
    return () => { for (const timer of timers) clearTimeout(timer); };
  }, [loading]);
  return waited;
}
