// One thread's chat on the page: one concern. It reads the chat view (the branch ending at the selected
// reply), follows the thread's active reply on its run stream (text and tool calls as they arrive; a reply
// that waits `queued` for a slot is followed from the moment it is accepted, so it can be stopped; a reply this page
// started is followed from the write's answer, before the view read after it is in), and
// sends, edits, retries and stops. Every write starts in the background and moves the page to the new reply
// (the URL's `run` is the branch's leaf). A refused send says why in words; `thread_busy` reads the view
// again, so the reply that keeps the thread busy is followed and can be stopped.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  StudioClientError, type StudioChatView, type StudioClient, type StudioPresetRef, type StudioReasoningEffort, type StudioRunView
} from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt } from "../connection/caller-may.js";
import { gateForFailure, type ServerKind } from "../connection/gate.js";
import { deploymentStopView, noteDeploymentStopRefusal, subscribeDeploymentStop } from "../deployment/stop-state.js";
import { deploymentRefusal, servedBy, STOP_REFUSED, STOP_REFUSED_SERVER, STOP_REGRESSED } from "../deployment/stop-words.js";
import { isMadeUpName } from "../home/conversation-title.js";
import { conversationName } from "../input/composer-shape.js";
import { deletedPresetWords } from "../presets/deleted-preset.js";
import { rememberCreatedThread } from "../threads/created-threads.js";
import { createNamedThread } from "../threads/run-target.js";
import { afterViewRead, applyChatFrame, liveReply, replyToFollow, sendAfter, type LiveReply, type StartedReply } from "./chat-model.js";

export const BUSY_COPY = "Wait for the answer or stop it";
/**
 * A write a stopped deployment refused (503 deployment_stopped): nothing ran (deployment/stop-words.ts). Chat offers
 * Resume beside it (ChatStop.tsx); the stopped notice above the message box gives the resume path.
 */
export { STOP_REFUSED, STOP_REFUSED_SERVER };
/** How many times a page follows replies afresh after their stream gave up (then the view alone is read). */
const MAX_REFOLLOWS = 5;

export interface ChatControls {
  readonly view: StudioChatView | undefined;
  readonly live: LiveReply | undefined;
  readonly loading: boolean;
  readonly problem: string | undefined;
  /** The run the address names when it is no reply of this thread's chat (it was started in Graph): Chat shows the thread's own chat instead. */
  readonly graphRun: string | undefined;
  /** A write is being sent. */
  readonly sending: boolean;
  /** Each resolves true once the reply's run started, false when the write was refused (the problem says why). */
  send(message: string): Promise<boolean>;
  edit(turnId: string, message: string): Promise<boolean>;
  retry(runId: string): Promise<boolean>;
  stop(): void;
}

export function useChat(entryId: string, threadId: string | undefined, leaf: string | undefined,
  open: (threadId: string, runId: string) => void, preset?: StudioPresetRef | null, model?: string,
  reasoningEffort?: StudioReasoningEffort, project?: string): ChatControls {
  const { connection, epoch, gate } = useConnection();
  const [readView, setView] = useState<StudioChatView | undefined>();
  const view = readView !== undefined && readView.threadId === threadId ? readView : undefined;
  const [live, setLive] = useState<LiveReply | undefined>();
  const [transientProblem, setProblem] = useState<string | undefined>();
  const [stopRefusal, setStopRefusal] = useState<string | undefined>();
  // Why the last message, edit or retry was refused: it stays until the next one goes, or another conversation is shown.
  const [refused, setRefused] = useState<string | undefined>();
  // It did not reach the server: that is said until the server answers again.
  const [away, setAway] = useState<string | undefined>();
  const problem = stopRefusal ?? refused ?? away ?? transientProblem;
  const [graphRun, setGraphRun] = useState<string | undefined>();
  const [sending, setSending] = useState(false);
  const [reads, setReads] = useState(0);
  const [refollow, setRefollow] = useState(0);
  const [started, setStarted] = useState<StartedReply | undefined>();
  const readsNow = useRef(reads);
  readsNow.current = reads;
  const ready = gate.kind === "ready";
  useEffect(() => { setGraphRun(undefined); }, [threadId]);
  const reload = useCallback(() => setReads((count) => count + 1), []);

  // A refusal belongs to the conversation that produced it, not the next conversation on this page.
  useEffect(() => { setStopRefusal(undefined); setRefused(undefined); setProblem(undefined); }, [threadId]);
  useEffect(() => { setAway(undefined); setProblem(undefined); }, [threadId, epoch]);
  // The conversation made for a first message that was refused, and the name it was given: the next try goes into it, so none is left empty in the list.
  const made = useRef<{ readonly entryId: string; readonly connection: object; readonly thread: string; readonly name: string } | undefined>();

  // A chat read does not settle a refused write; a confirmed return to running does.
  useEffect(() => {
    let mode = deploymentStopView().mode;
    return subscribeDeploymentStop(() => {
      const next = deploymentStopView().mode;
      if (next === "running" && mode !== next) setStopRefusal(undefined);
      mode = next;
    });
  }, []);

  useEffect(() => {
    if (threadId === undefined || !ready) { if (threadId === undefined) setView(undefined); return; }
    let current = true;
    const read = reads;
    connection.call((api) => api.chat(threadId, leaf)).then(
      (next) => { if (current) { setView(next); setProblem(undefined); setStarted((reply) => afterViewRead(reply, read)); } },
      (error: unknown) => {
        if (!current) return;
        // The URL's run is not a reply of this chat (a Graph run whose input is no chat message): say so, never its id.
        if (leaf !== undefined && error instanceof StudioClientError && error.code === "not_found" && error.details?.leaf === leaf) { setGraphRun(leaf); return; }
        setProblem(words(error));
      }
    );
    return () => { current = false; };
  }, [connection, threadId, leaf, epoch, ready, reads]);

  // The active reply (executing, or queued until it starts), followed from its first event so its text is whole;
  // when it ends, the view is read again. A reply this page just started is followed from the write's answer.
  const followed = replyToFollow(view, threadId, started);
  useEffect(() => {
    if (followed === undefined || !ready) { setLive(undefined); return; }
    const controller = new AbortController();
    setLive(liveReply(followed));
    const stream = connection.api.streamRun(followed, {
      lastEventId: "0", signal: controller.signal,
      onFrame: (frame) => setLive((current) => applyChatFrame(current?.runId === followed ? current : liveReply(followed), frame)),
      onReconnect: (_attempt, error) => { if (error !== undefined) connection.report(error); }
    });
    stream.done.then(() => { if (!controller.signal.aborted) reload(); }, (error: unknown) => {
      if (controller.signal.aborted) return;
      // The stream gave up: read the view again and, while the reply still runs, follow it afresh.
      connection.report(error);
      setRefollow((count) => (count < MAX_REFOLLOWS ? count + 1 : count));
      reload();
    });
    return () => controller.abort();
  }, [connection, followed, ready, epoch, reload, refollow]);

  const write = useCallback(async (start: (api: StudioClient, thread: string) => Promise<StudioRunView>, text = true, first?: string): Promise<boolean> => {
    setSending(true);
    setStopRefusal(undefined);
    setRefused(undefined);
    setAway(undefined);
    setProblem(undefined);
    const waiting = made.current?.entryId === entryId && made.current.connection === connection ? made.current : undefined;
    let creating = threadId === undefined && waiting === undefined;
    try {
      // The chat goes by its first message, in this list as on Home.
      const name = first === undefined ? "" : conversationName(first);
      const fresh = creating
        ? await connection.call((api) => name === "" ? createNamedThread(api, entryId) : api.createThread({ entryId, name }).then(rememberCreatedThread)) : undefined;
      creating = false;
      if (fresh !== undefined) made.current = { entryId, connection, thread: fresh.id, name: fresh.name };
      const thread = threadId ?? fresh?.id ?? waiting!.thread;
      const run = await connection.call((api) => start(api, thread));
      made.current = undefined;
      if (name !== "" && fresh === undefined) void connection.call((api) => nameByFirstMessage(api, thread, name, waiting?.thread === thread ? waiting.name : undefined)).catch(() => undefined);
      setStarted({ thread, run: run.id, after: readsNow.current + 1 });
      open(thread, run.id);
      reload();
      return true;
    } catch (error) {
      // Busy: another reply started meanwhile (another tab, the API); reading the view again follows it.
      // A stopped deployment refused it: nothing ran, and the stop is noted so the stopped notice shows (stop-state.ts).
      // A refusal (403) is said in the words a control the caller's list turns off says.
      const role = refusedOnAttempt(error, creating ? "threads:create" : "run", connection.info);
      if (role === undefined && deploymentRefusal(error) !== undefined) setStopRefusal(refusal(error, servedBy(connection.info)));
      else if (error instanceof StudioClientError && error.code === "thread_busy") setProblem(BUSY_COPY);
      else if (gateForFailure(error, true)?.kind === "unreachable") setAway(awayWords(connection.server, text));
      else setRefused(role ?? deletedPresetWords(connection, entryId, error) ?? words(error));
      // It was deleted meanwhile: the next try makes another.
      if (error instanceof StudioClientError && error.status === 404 && error.code !== "preset_not_found") made.current = undefined;
      reload();
      return false;
    } finally { setSending(false); }
  }, [connection, entryId, threadId, open, reload]);

  const background = { background: true } as const;
  // Every message, edit and retry runs with the preset chosen in the chat bar (W12): null is the agent as written.
  // The model and the reasoning effort chosen in the chat bar ride along too; none chosen sends no field at all. A new message
  // (not an edit or retry, which keep their run's project) also names the tracing project chosen there.
  const withPreset = {
    ...(preset === undefined ? {} : { preset }), ...(model === undefined ? {} : { model }), ...(reasoningEffort === undefined ? {} : { reasoningEffort })
  };
  return {
    view: threadId === undefined ? undefined : view, live, loading: threadId !== undefined && view === undefined && problem === undefined,
    problem, graphRun, sending,
    // On a thread, a message follows the branch shown: until its chat is read, nothing is sent (it would start a new branch).
    send: (message) => (threadId !== undefined && view === undefined ? Promise.resolve(false)
      : write((api, thread) => api.sendChatMessage(thread, { message, after: threadId === undefined ? null : sendAfter(view), ...withPreset, ...(project === undefined || project === "" ? {} : { project }) }, background), true,
        threadId === undefined || view?.transcript.length === 0 ? message : undefined)),
    edit: (turnId, message) => write((api, thread) => api.editChatMessage(thread, turnId, { message, ...withPreset }, background)),
    retry: (runId) => write((api, thread) => api.retryChatReply(thread, runId, background, withPreset), false),
    stop: () => {
      if (followed === undefined) return;
      void connection.call((api) => api.cancel(followed)).then(reload, (error: unknown) => { setProblem(words(error)); reload(); });
    }
  };
}

/** Names a chat made empty ("Chat 3", from New chat) by its first message; `given`: the name this page made it with, for a message that was refused. A name someone gave it stays. */
async function nameByFirstMessage(api: StudioClient, threadId: string, name: string, given: string | undefined): Promise<void> {
  const now = (await api.getThread(threadId)).name;
  if (now !== name && (now === given || isMadeUpName(now))) await api.updateThread(threadId, { name });
}

/**
 * A refused write in words: busy and stopped say so; anything else is the server's own message. A stopped deployment's
 * refusal is noted in the page's stop state (`served`: this server is omega serve), so the stopped notice shows.
 */
export function refusal(error: unknown, served: boolean = deploymentStopView().served): string {
  if (error instanceof StudioClientError && error.code === "thread_busy") return BUSY_COPY;
  const stop = deploymentRefusal(error);
  if (stop === undefined) return words(error);
  noteDeploymentStopRefusal(served, stop);
  // Under omega serve for a project (the page's stop reader says so), the refusal names this server.
  return stop === "regressed" ? STOP_REGRESSED : deploymentStopView().serveOwn === true ? STOP_REFUSED_SERVER : STOP_REFUSED;
}

/** A write that nothing answered, by the server's name; `text`: the person had written something, which stays in its box. */
export function awayWords(server: ServerKind | undefined, text = true): string {
  const name = server === "dev" ? "omega dev" : server === "serve" ? "omega serve" : "The server";
  return `${name} isn't answering. ${text ? "Your text is kept: send it again" : "Try again"} when it is back.`;
}

function words(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
