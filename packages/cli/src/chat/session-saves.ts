/**
 * What this process knows is on disk for each chat session record. The exit line reads it, so "session saved" follows
 * from a write that succeeded and never from what the screen shows.
 */
import type { Message } from "@omega/core";
import { oneShotFailureContext } from "./one-shot-turn-failure.js";
import { sessionNotSavedExitLine } from "./save-failure.js";
import { isUnsavedSessionRecord } from "./session-record-recovery.js";
import { opensTranscriptTurn } from "./transcript-turns.js";
import { isOwnProviderInUse } from "../connect/own-provider-in-use.js";
import { valueAfter } from "./utils.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

interface SessionSaveState {
  /** User messages in the last transcript read from or written to the record. */
  readonly messages: number;
  /** Why the newest save failed; absent while the newest save succeeded. */
  readonly failure?: string;
  /** User messages of the chat that the failed save would have written. */
  readonly wanted?: number;
}

const savesByRecord = new Map<string, SessionSaveState>();

const userRows = (rows: readonly Pick<Message, "role">[]): number =>
  rows.filter((row) => row.role === "user").length;

const noticesByStore = new WeakMap<object, Map<string, string | undefined>>();

/** An older version saved this session and removed what this window had saved; the save that noticed it put that back. */
export function noteOlderWindow(store: object, recordId: string): void {
  const noticesByRecord = noticesByStore.get(store) ?? new Map<string, string | undefined>();
  noticesByStore.set(store, noticesByRecord);
  const key = `older:${recordId}`;
  if (noticesByRecord.has(key)) return;
  noticesByRecord.set(
    key,
    "An older version of Omega has this session open too. Each time it saves, it removes the turns of this window; the next save here puts them back. Close the older window first, or its last save stays. /fork <name> continues here on its own.",
  );
}

/** Another window saved turns in this session. Queued once per record; the chat prints it with `takeSharedSessionNotice`. */
export function noteTurnsFromAnotherWindow(
  store: object,
  recordId: string,
  sessionId: string,
): void {
  const noticesByRecord = noticesByStore.get(store) ?? new Map<string, string | undefined>();
  noticesByStore.set(store, noticesByRecord);
  if (noticesByRecord.has(recordId)) return;
  noticesByRecord.set(
    recordId,
    `Another window is also saving to this session. Both windows' turns are kept, but this chat does not see the other's: /resume ${sessionId} loads them all, /fork <name> continues here on its own.`,
  );
}

/** The notice to print now; undefined when there is none or it was already printed. */
export function takeSharedSessionNotice(store: object, recordId: string): string | undefined {
  const notices = noticesByStore.get(store);
  for (const key of [`older:${recordId}`, recordId]) {
    const notice = notices?.get(key);
    if (notice === undefined) continue;
    notices?.set(key, undefined);
    return notice;
  }
  return undefined;
}

/** The record holds exactly these rows: they were just read from it or written to it. */
export function noteTranscriptOnDisk(
  recordId: string,
  rows: readonly Pick<Message, "role">[],
): void {
  savesByRecord.set(recordId, { messages: userRows(rows) });
}

export function noteTranscriptNotSaved(
  recordId: string,
  rows: readonly Pick<Message, "role">[],
  warning: string,
): void {
  savesByRecord.set(recordId, {
    messages: savesByRecord.get(recordId)?.messages ?? 0,
    failure: warning,
    wanted: userRows(rows),
  });
}

const runningSaves = new Map<string, Set<Promise<unknown>>>();

export function noteTranscriptSaveRuns(recordId: string, save: Promise<unknown>): void {
  const running = runningSaves.get(recordId) ?? new Set<Promise<unknown>>();
  runningSaves.set(recordId, running.add(save));
  const done = (): void => {
    running.delete(save);
    if (running.size === 0 && runningSaves.get(recordId) === running) runningSaves.delete(recordId);
  };
  save.then(done, done);
}

/** Whether a save of the record still runs, or the last one failed and the close tries once more: the exit line waits. */
export function transcriptSaveIsOpen(recordId: string): boolean {
  return runningSaves.has(recordId) || savesByRecord.get(recordId)?.failure !== undefined;
}

/** Settles when no save of the record runs any more; undefined when none runs now. */
export function runningTranscriptSaves(recordId: string): Promise<void> | undefined {
  const running = runningSaves.get(recordId);
  if (running === undefined) return undefined;
  return Promise.allSettled(running).then(() => runningTranscriptSaves(recordId));
}

/**
 * The exit line of a chat that had a turn. `resume` is the command that reopens it. A record this process never read
 * or wrote (a remote controller's) keeps the plain line.
 */
export function sessionExitLine(input: {
  readonly recordId: string;
  readonly resume: string;
}): string {
  if (input.recordId.startsWith("chat-ephemeral-")) return sessionNotSavedExitLine(input.recordId);
  const state =
    savesByRecord.get(input.recordId) ??
    (isUnsavedSessionRecord(input.recordId) ? { messages: 0 } : undefined);
  if (runningSaves.has(input.recordId) && state?.failure === undefined && state?.messages !== 0)
    return `session saved only up to an earlier message (the last save did not finish before the chat closed) — ${input.resume}\n`;
  if (state === undefined || (state.failure === undefined && state.messages > 0))
    return `session saved — ${input.resume}\n`;
  if (state.messages === 0)
    return `session not saved — ${state.failure ?? "the chat closed before its first message was written"}, so there is nothing to resume\n`;
  const missing = (state.wanted ?? 0) - state.messages;
  const last = missing === 1 ? "message" : `${missing} messages`;
  return missing > 0
    ? `session saved without your last ${last} (${state.failure}) — ${input.resume}\n`
    : `session saved only up to an earlier message (${state.failure}) — ${input.resume}\n`;
}

/**
 * The same for a chat whose stdout is not a terminal. A script may read the line 1.x printed there, so stdout keeps it
 * byte for byte for a session that can be resumed. The command that also names the model, and the reason a save failed,
 * go to stderr.
 */
export function sessionExitForScript(input: {
  readonly recordId: string;
  readonly resume: string;
  readonly plainResume: string;
}): { readonly stdout: string; readonly stderr: string } {
  if (input.recordId.startsWith("chat-ephemeral-")) return { stdout: "", stderr: "" }; // said at the start of the chat
  const line = sessionExitLine(input);
  if (line.startsWith("session not saved")) return { stdout: "", stderr: line };
  const named = input.resume === input.plainResume ? "" : `with the same model — ${input.resume}\n`;
  return {
    stdout: `session saved — ${input.plainResume}\n`,
    stderr: line === `session saved — ${input.resume}\n` ? named : line,
  };
}
/** The launch named its provider or model, so a bare `--continue` would reopen the session on the saved default instead. */
export function resumeHint(input: {
  readonly launchArgs: readonly string[];
  readonly launchModel: string;
  readonly model: string;
  readonly sessionId: string;
  readonly recordId: string;
}): string {
  const named =
    input.launchArgs.some((arg) => /^--(?:backend|model)(?:=|$)/u.test(arg)) &&
    input.model === input.launchModel &&
    !isOwnProviderInUse(valueAfter(input.launchArgs, "--backend")) // a new start means Omega's own backend by that name
      ? oneShotFailureContext(input.launchArgs, input.model, input.sessionId, input.recordId).resume
      : undefined;
  const flags = named?.slice(`omega chat --session ${input.sessionId}`.length) ?? "";
  return `resume: omega chat --continue${flags} (or --session ${input.sessionId}${flags})`;
}

/**
 * A submitted message is saved before its model call, except beside a verified answer's receipt: that receipt is the
 * record's current authority until the new turn replaces it, so the message is saved with the replacement instead.
 */
export function canSaveSubmittedMessage(lastReceipt: ChatWorkflowTurnReceipt | undefined): boolean {
  return lastReceipt?.execution.candidateResolution === undefined;
}

/**
 * Shown on resume when the transcript ends in a message nobody answered; undefined when it ends in an answer. Rows the
 * chat wrote itself (a `/compact` summary, the brief `/new --carry` starts with) are nobody's message.
 */
export function unansweredMessageNote(history: readonly Message[]): string | undefined {
  const last = history.filter((row) => row.role !== "user" || opensTranscriptTurn(row)).at(-1);
  return last?.role === "user"
    ? "Your last message has no saved answer: the chat closed or the turn was stopped before it finished. Send it again to get one."
    : undefined;
}
