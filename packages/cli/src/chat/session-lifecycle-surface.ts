import type { PersistedSessionGoalState } from "./goal-checkpoint.js";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type AgentSpec,
  type DurableRunRecord,
  type DurableRunStore,
  isPathInsideRoot,
  type Message,
} from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { formatControlReceipt } from "./operator-state.js";
import { ownField } from "../own-fields.js";
import {
  countTurns,
  listChatSessionSummaries,
  createForkedSession,
  formatForkReceipt,
  adoptLoadedTranscript,
  loadedTurnsRemovedNote,
  loadSessionTranscript,
  zeroChatUsageAccounting,
  persistSessionTitle,
  persistTranscript,
  updateSessionMetadata,
  chatFailedTurnOf,
  type ChatFailedTurnRecord,
  type ChatSessionSummary,
} from "./session-controls.js";
import {
  searchChatSessions,
  SESSION_SEARCH_MAX_MATCHES_PER_SESSION,
  SESSION_SEARCH_MAX_SESSIONS,
  type SessionSearchResult,
} from "./session-search.js";
import {
  bindLiveChatSession,
  liveChatSessionRef,
  switchLiveChatSession,
} from "./session-switch.js";
import {
  buildSessionHandoffTranscriptDigest,
  fileSessionHandoffStore,
  resolveSessionHandoffRepository,
  sessionHandoffReturnReview,
  type SessionHandoffHostedProvider,
  type SessionHandoffRecord,
  type SessionHandoffStore,
  type SessionHandoffTarget,
} from "./session-handoff.js";
import { sessionEntryRule } from "./session-entry-user.js";
import {
  isScheduleDaemonAlive,
  readScheduleDaemonHeartbeat,
  resolveScheduleDaemonHeartbeatPath,
} from "../schedule-daemon.js";
import { placeFinder, replaceEach } from "../forward-match.js";
import type { ChatCommandIo } from "./types.js";
import { COMPACT_SUMMARY_HEADER, readableCompactSummary } from "./auto-compaction.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import {
  countTranscriptTurns,
  failedTurnsFields,
  isCompactionSummaryMessage,
  isNoteFromOmega,
  openAgainLine,
  opensTranscriptTurn,
  summarizedTurnsFields,
  summarizedTurnsSuffix,
  transcriptRowTurns,
  type TranscriptRowTurn,
  type TranscriptTurnCount,
} from "./transcript-turns.js";
import { isRuntimeSteeringText } from "./tui/resumed-transcript.js";
import { textAndBytes, writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  formatWorkflowCockpitSummaryForUser,
  type ChatWorkflowCockpitSummary,
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import {
  chatWordsLeftFields,
  chatWordsLeftText,
  eraseTurns,
  typedIn,
  type ChatWordsLeft,
} from "../chat-words-left.js";
import { wordsLeftForPerson } from "./words-left-for-person.js";
import type { ChatTaskTreeReceiptRecord } from "./task-tree-receipts-tool.js";
import type { ChatSessionIndexLookup } from "./session-store-v2.js";
import { sessionOpenElsewhereNote } from "./live-sessions.js";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { freeCopyIn, isChatUnsaved, OTHER_DISK } from "./session-saves.js";
import { writeOutside } from "./save-answer.js";

export interface OpenedWhereItRan {
  readonly line?: string;
  readonly stays?: string;
}

export interface SessionLifecycleSlashCommandInput {
  /** Called before the window goes on with another chat (words-of-chats.ts). */
  readonly anotherChat?: () => void;
  /** A copy of the chat `from` is open now. */
  readonly afterSwitchToFork?: (from: string) => void;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  /** Somebody sits in front of the chat and types: `/export` writes a file and names it, in place of printing the chat. */
  readonly forPerson?: boolean;
  /** The folders that this chat was given besides its project, for `/export --archive`. */
  readonly getFolders?: () => Pick<WholeProjectOptions, "extraReadDirs" | "extraWritableDirs">;
  readonly sessionStore: DurableRunStore;
  readonly agent: AgentSpec;
  readonly sessionId: string;
  readonly projectId: string /** The chat's user: sessions listed, searched and resumed are that user's. */;
  readonly userId?: string;
  readonly workspaceRoot: string;
  /** Where the chats of the workspace are saved: they say whose an offloaded run of an earlier release is. */
  readonly sessionStorePath?: string;
  readonly sessionRecordId: string;
  readonly getChatUsageAccounting?:
    | (() => import("./session-controls.js").ChatUsageAccounting | undefined)
    | undefined;
  readonly resetChatUsageAccounting?: (() => void) | undefined;
  readonly restoreChatUsageAccounting?:
    | ((usage: import("./session-controls.js").ChatUsageAccounting | undefined) => void)
    | undefined;
  readonly recordFileUndo?: (delta: {
    readonly path: string;
    readonly before: string | null;
    readonly beforeBytes?: Uint8Array;
    readonly after: string;
  }) => void;
  readonly history: Message[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly afterArchive: (archivedAt: string) => Promise<void>;
  readonly afterDelete: () => Promise<void> /** The background tasks that work now with messages of the chat, and how they are stopped (tasks-with-messages.ts). */;
  readonly tasksWithMessagesOf?: (sessionId: string) => Promise<readonly TaskAtWork[]>;
  readonly stopTasks?: DeletionWithTasks["stop"] /** What `/goal` and `/side` set goes with the chat. */;
  readonly goalAndNotes?: GoalAndSideNotes /** What the person allowed in the chat goes with it. */;
  readonly removeAnswers?: (
    recordId: string,
  ) => void /** What memory keeps of a chat goes with it. */;
  readonly chatMemory?: ChatMemoryOfDelete /** Marks the past turns of a deleted chat, so that no chat recalls them. */;
  readonly markTurnsDeleted?: (
    sessionId: string,
  ) => void /** A chat that is not the open one was deleted: what this window still holds of it is not told to the model. */;
  readonly savedChatIsGone?: (
    sessionId: string,
    deletedAt: string,
  ) => void /** What `/delete` leaves of the prompts `typed` in the session that began at `since`, outside the session store. */;
  readonly wordsLeft?: (
    sessionId: string,
    typed: readonly string[],
    since: string | undefined,
  ) => ChatWordsLeft;
  readonly afterResume: (turns: number) => Promise<void>;
  /** Goes on with the provider and model of the chat that `/resume` opened (session-route.ts), or answers with a line to say. */
  readonly goOnWithRoute?: (
    route: SavedSessionRoute,
    sessionId: string,
  ) => Promise<string | undefined>;
  /**
   * Asked before `/resume` opens a chat. One that ran on a model of the person's own computer changes this chat to it first (`line`
   * says so), or it stays closed and `stays` says why. Undefined for every other chat. `check`: changes nothing.
   */
  readonly openWhereItRan?: (
    route: SavedSessionRoute,
    sessionId: string,
    check: boolean,
  ) => Promise<OpenedWhereItRan | undefined>;
  readonly afterFork?: (turns: number) => Promise<void> | void;
  /**
   * Merge the loaded session's durable task-tree receipts into the live session (returns how many were
   * new), so parked organism work stays continuable via `/task-tree drive` after `/resume`.
   */
  readonly restoreTaskTreeReceipts?: (
    receipts: readonly ChatTaskTreeReceiptRecord[],
  ) => Promise<number> | number;
  /** Restore held TUI follow-ups after switching to a saved session. */
  readonly restoreActiveTurnQueue?: (value: unknown) => number;
  /** Restore persisted session goal, rules/side notes, and paused goal-loop checkpoint on /resume. */
  readonly restoreGoalState?: (state: PersistedSessionGoalState | undefined) => void;
  /**
   * Apply the resumed session's persisted `/title` to the live operator state (QA #9) — wire this to
   * `operatorState.title = title`. Called with `undefined` when the loaded session has no title.
   */
  readonly applySessionTitle?: (title: string | undefined) => void | Promise<void>;
  /**
   * W3-12: the durable handoff queue `/offload` writes and the schedule daemon drains. Defaults to
   * the workspace file store; tests inject a memory store to stay off disk/network.
   */
  readonly handoffStore?: SessionHandoffStore;
  /**
   * Whether a personal-service runner (`omega personal`'s schedule daemon, which drains the `/offload`
   * queue) is alive right now. Defaults to the workspace heartbeat the "⏰ daemon armed" chip reads;
   * tests inject it. `/offload review|list` use it so a pending run is never called "running".
   */
  readonly runnerArmed?: () => boolean;
}

export function createSessionLifecycleSlashCommands<Ctx>(
  input: SessionLifecycleSlashCommandInput,
): readonly ChatSlashCommand<Ctx>[] {
  // W1-12: register THIS session as the live identity for its store, so `/resume`/`/fork` can
  // switch it for real (session-controls persistence redirects stale record ids to the live one).
  if (liveChatSessionRef(input.sessionStore) === undefined) {
    bindLiveChatSession(input.sessionStore, {
      sessionId: input.sessionId,
      recordId: input.sessionRecordId,
    });
  }
  return [
    createForkSlashCommand(input),
    createArchiveSlashCommand(input),
    createDeleteSlashCommand(input),
    createResumeSlashCommand(input),
    createHistorySlashCommand(input),
    createExportSlashCommand(input),
    createOffloadSlashCommand(input),
  ];
}

function createForkSlashCommand<Ctx>(
  input: SessionLifecycleSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/fork",
    summary: "go on in a chat of its own, with what was said so far - /fork [name] [turn]",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/fork",
    run: async (line) => {
      const parsed = parseLifecycleArgs(line, input.json);
      const { name, turn } = forkNamed(line);
      const requestedTurn = turn === undefined ? undefined : parseForkTurn(turn);
      if (
        (turn !== undefined && requestedTurn === undefined) ||
        parsed.values.some((value) => value.startsWith("--"))
      ) {
        writeOut(
          input.io,
          formatLifecycleArgumentError("/fork", parsed, "/fork [name] [turn] --json"),
        );
        return;
      }
      const workflowReceipt = input.getLastWorkflowReceipt?.();
      const workflow =
        workflowReceipt !== undefined ? buildWorkflowCockpitSummary(workflowReceipt) : undefined;
      // Fork FROM the live session (post-switch truth), not the startup id.
      const base = liveChatSessionRef(input.sessionStore) ?? {
        sessionId: input.sessionId,
        recordId: input.sessionRecordId,
      };
      const forkHistory =
        requestedTurn === undefined
          ? input.history
          : historyThroughForkTurn(input.history, requestedTurn);
      if (forkHistory === undefined) {
        writeOut(
          input.io,
          formatLifecycleArgumentError("/fork", parsed, "/fork [name] [turn] --json"),
        );
        return;
      }
      const fork = await createForkedSession(
        input.sessionStore,
        input.agent,
        base.sessionId,
        input.projectId,
        forkHistory,
        name,
        input.userId,
        input.getChatUsageAccounting?.(),
      );
      // W1-12: a successful fork SWITCHES the live session into the fork — new turns save there,
      // with `forkedFrom` lineage recorded on the new record's metadata.
      const switched = fork.ok && fork.durableRunId !== undefined;
      if (switched) {
        if (/\s/u.test(name)) {
          await input.applySessionTitle?.(name);
          await persistSessionTitle(input.sessionStore, fork.durableRunId!, name);
        } // an id has no blanks, so the list shows it as it was typed
        await keepSessionRouteInFork(
          input.sessionStore,
          base.recordId,
          fork.durableRunId!,
          runningChatEnvironment(input.workspaceRoot, input.io),
        );
        switchLiveChatSession(input.sessionStore, {
          sessionId: fork.sessionId,
          recordId: fork.durableRunId!,
        });
        input.afterSwitchToFork?.(base.sessionId);
        if (requestedTurn !== undefined) {
          input.history.splice(0, input.history.length, ...forkHistory);
          await input.afterFork?.(countTurns(forkHistory));
        }
      }
      writeOut(
        input.io,
        input.forPerson === true && !parsed.json
          ? copyInWords(fork, fork.sessionId, requestedTurn !== undefined)
          : formatForkReceipt(fork, parsed.json, {
              ...(workflow !== undefined ? { workflow } : {}),
              ...(switched ? { switched: true } : {}),
              ...(name === "" ? {} : { name }),
            }),
      );
    },
  };
}

/** `/fork second try 4`: a name as people write one, and behind it the message to go back to. In quotation marks a number is part of the name. */
function forkNamed(line: string): { readonly name: string; readonly turn?: string } {
  const { name, isQuoted } = chatNamed(behindCommand(line));
  const [, before = "", turn] = (isQuoted ? null : /^(?:(.*\S)\s+)?(\d+)$/su.exec(name)) ?? [];
  return turn === undefined ? { name } : { name: before, turn };
}

function createArchiveSlashCommand<Ctx>(
  input: SessionLifecycleSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/archive",
    summary: "archive/checkpoint this session transcript",
    source: "builtin",
    match: (line) => slashToken(line) === "/archive",
    run: async (line) => {
      const parsed = parseLifecycleArgs(line, input.json);
      if (parsed.values.length > 0) {
        writeOut(input.io, formatLifecycleArgumentError("/archive", parsed, "/archive --json"));
        return;
      }
      const workflowReceipt = input.getLastWorkflowReceipt?.();
      const workflow =
        workflowReceipt !== undefined ? buildWorkflowCockpitSummary(workflowReceipt) : undefined;
      const archivedAt = new Date().toISOString();
      const targetRecordId = liveSessionRecordId(input);
      await input.afterArchive(archivedAt);
      await persistTranscript(input.sessionStore, targetRecordId, input.history);
      await updateSessionMetadata(input.sessionStore, targetRecordId, { archivedAt });
      writeOut(
        input.io,
        formatArchiveReceipt({
          json: parsed.json,
          archivedAt,
          turns: countTurns(input.history),
          ...(workflow !== undefined ? { workflow } : {}),
        }),
      );
    },
  };
}

function createDeleteSlashCommand<Ctx>(
  input: SessionLifecycleSlashCommandInput,
): ChatSlashCommand<Ctx> {
  const told = new Set<string>();
  return {
    name: "/delete",
    summary: "clear this session transcript - requires /delete confirm",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/delete",
    run: async (line) => {
      const parsed = parseLifecycleArgs(line, input.json),
        look = async () => (await input.tasksWithMessagesOf?.(liveSessionId(input))) ?? [];
      if (parsed.values.length === 0) {
        if (!parsed.json) {
          writeOut(
            input.io,
            askBeforeDeletion({ tasks: await look(), told, goToo: input.goalAndNotes?.goToo() }),
          );
          return;
        }
        writeOut(
          input.io,
          formatLifecycleMissingArgumentError("/delete", parsed, {
            detail: "missing confirmation",
            valid: ["/delete confirm", "/delete confirm --json"],
            examples: ["/delete confirm --json"],
          }),
        );
        return;
      }
      const named =
        parsed.values.length > 1 && parsed.values.at(-1) === "confirm"
          ? chatNamed(behindCommand(line).replace(/\s+confirm$/u, "")).name
          : undefined;
      if (named !== undefined && named !== liveSessionId(input)) {
        writeOut(input.io, await deleteSavedChat(input, named, parsed.json));
        return;
      }
      if (named === undefined && (parsed.values.length !== 1 || parsed.values[0] !== "confirm")) {
        writeOut(
          input.io,
          formatLifecycleArgumentError("/delete", parsed, "/delete confirm --json"),
        );
        return;
      }
      const { stopped, instead } = await stopTasksForDeletion({
        look,
        sessionId: liveSessionId(input),
        json: parsed.json,
        told,
        goToo: input.goalAndNotes?.goToo(),
        stop: async (tasks) =>
          (await input.stopTasks?.(tasks)) ?? { left: tasks, notSaved: new Map() },
      });
      if (instead !== undefined) {
        writeOut(input.io, instead);
        return;
      }
      const workflowReceipt = input.getLastWorkflowReceipt?.();
      const workflow =
        workflowReceipt !== undefined ? buildWorkflowCockpitSummary(workflowReceipt) : undefined;
      // OMEGA-QA-045 — count BEFORE clearing: a deletion receipt that cannot say what it removed is
      // the same unverifiable claim the privacy screen used to make about `/clear`.
      const targetRecordId = liveSessionRecordId(input);
      const activeSessionId = liveSessionId(input);
      const removedMessages = input.history.length,
        typed = typedIn(expandCompactedHistory(input.history)),
        deletedAt = new Date().toISOString();
      const deletion = await deleteTranscript(
        input.sessionStore,
        targetRecordId,
        input.history,
        input.getChatUsageAccounting === undefined ? undefined : zeroChatUsageAccounting(),
        deletedAt,
      );
      if (!deletion.isGone) {
        writeOut(
          input.io,
          `${formatNotDeleted(deletion, activeSessionId, parsed.json)}${
            parsed.json
              ? ""
              : stoppedLines(stopped)
                  .map(
                    (line) => `${line}
`,
                  )
                  .join("")
          }`,
        );
        return;
      }
      input.chatMemory?.isDeleted(activeSessionId);
      input.history.length = 0;
      await input.afterDelete();
      await updateSessionMetadata(input.sessionStore, targetRecordId, {
        deletedAt,
        taskTreeReceipts: [],
        workflowReceipt: null,
      }); // the plans of teams, and how the last turn was routed
      const traces = await removeSavedTraces(
          input.sessionStore,
          targetRecordId,
          () => input.markTurnsDeleted?.(activeSessionId),
          input.removeAnswers,
        ),
        memory = await input.chatMemory?.forget(activeSessionId, deletedAt, parsed.json),
        rest = await input.sessionStore.get(targetRecordId).catch(() => undefined),
        went =
          rest === undefined
            ? []
            : await removeItsTasks(input.sessionStore, rest, activeSessionId, deletedAt),
        turns = await eraseItsTurns(input, activeSessionId, targetRecordId, typed, rest?.createdAt),
        left = withoutTurnTrouble(traces, turns);
      writeOut(
        input.io,
        formatDeleteReceipt({
          json: parsed.json,
          forPerson: input.forPerson === true,
          removedMessages,
          sessionId: activeSessionId,
          isNoted: deletion.isNoted,
          left,
          memory,
          tasks: went,
          stopped,
          wentToo: input.goalAndNotes?.forget(),
          wordsLeft: turns?.left,
          turnsErased: turns?.erased,
          ...(workflow !== undefined ? { workflow, workflowCleared: true } : {}),
        }),
      );
    },
  };
}

function createResumeSlashCommand<Ctx>(
  input: SessionLifecycleSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/resume",
    aliases: ["/continue"],
    summary:
      "switch to a saved session by number (from /sessions, newest first) or id — new turns save there - /resume <n|session-id>",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => ["/resume", "/continue"].includes(slashToken(line)),
    run: async (line) => {
      const token = slashToken(line) || "/resume";
      const parsed = parseLifecycleArgs(line, input.json);
      const workflowReceipt = input.getLastWorkflowReceipt?.();
      const workflow =
        workflowReceipt !== undefined ? buildWorkflowCockpitSummary(workflowReceipt) : undefined;
      if (parsed.values.length === 0) {
        const live = liveChatSessionRef(input.sessionStore);
        let sessions: readonly ChatSessionSummary[] = [];
        try {
          sessions = await listChatSessionSummaries(
            input.sessionStore,
            input.projectId,
            live?.sessionId ?? input.sessionId,
            input.userId,
          );
        } catch {
          sessions = [];
        }
        writeOut(
          input.io,
          formatResumePicker({
            json: parsed.json,
            token,
            parsed,
            exampleSessionId: live?.sessionId ?? input.sessionId,
            sessions,
            ...(workflow !== undefined ? { workflow } : {}),
          }),
        );
        return;
      }
      const { name: requested, isQuoted } = chatNamed(behindCommand(line));
      // Session picker: a bare positive integer resolves to the 1-based position in the newest-first
      // /sessions list (so `/resume 1` = most recent), in addition to an explicit session id.
      let target = requested;
      if (!isQuoted && /^\d+$/.test(requested)) {
        const index = Number.parseInt(requested, 10);
        let ids: readonly string[] = [];
        try {
          ids = (
            await listChatSessionSummaries(
              input.sessionStore,
              input.projectId,
              liveSessionId(input),
              input.userId,
            )
          ).map((session) => session.id);
        } catch {
          ids = [];
        }
        const picked = index >= 1 && index <= ids.length ? ids[index - 1] : undefined;
        if (picked === undefined) {
          writeOut(
            input.io,
            formatResumeReceipt({
              json: parsed.json,
              ok: false,
              reason: "index_out_of_range",
              requestedIndex: index,
              available: ids.length,
              ...(workflow !== undefined ? { workflow } : {}),
            }),
          );
          return;
        }
        target = picked;
      }
      const loaded = await loadSessionTranscript(
        input.sessionStore,
        target,
        undefined,
        input.userId,
      );
      if (!loaded.ok && parsed.values.length > 1 && !isQuoted) {
        writeOut(
          input.io,
          formatLifecycleArgumentError(token, parsed, "/resume <session-id> --json"),
        );
        return;
      }
      if (!loaded.ok) {
        writeOut(
          input.io,
          formatResumeReceipt({
            json: parsed.json,
            ok: false,
            reason: "not_found",
            sessionId: target,
            ...(workflow !== undefined ? { workflow } : {}),
          }),
        );
        return;
      }
      const opened =
        loaded.route === undefined
          ? undefined
          : await input.openWhereItRan?.(loaded.route, target, parsed.json);
      if (opened?.stays !== undefined) {
        writeOut(
          input.io,
          parsed.json
            ? `${JSON.stringify({ resume: { ok: false, sessionId: target, reason: "stays_where_it_ran", detail: opened.stays } })}\n`
            : `\n  ${opened.stays.replaceAll("\n", "\n  ")}\n`,
        );
        return;
      }
      // W1-12: `/resume` SWITCHES the live session identity to the target — the transcript is
      // restored AND subsequent turns persist under the RESUMED id/record (the silent identity
      // fork, where continued turns saved under the old id, is dead).
      const previous = liveChatSessionRef(input.sessionStore) ?? {
        sessionId: input.sessionId,
        recordId: input.sessionRecordId,
      };
      const switched = previous.sessionId !== target;
      input.anotherChat?.();
      switchLiveChatSession(input.sessionStore, { sessionId: target, recordId: loaded.recordId });
      input.history.length = 0;
      input.history.push(...adoptLoadedTranscript(input.sessionStore, loaded));
      const turnCount = countTranscriptTurns(input.history);
      const turns = turnCount.live; // a `/compact` summary row is not a turn
      input.restoreChatUsageAccounting?.(loaded.usage);
      input.restoreActiveTurnQueue?.(loaded.tuiTurnQueue); // what waited there stands in the input box then
      input.restoreGoalState?.(loaded.goalState);
      await input.afterResume(turnCount.live + turnCount.summarized);
      await persistTranscript(
        input.sessionStore,
        loaded.recordId,
        input.history,
        input.getChatUsageAccounting?.(),
      );
      const routeLine =
        opened?.line ??
        (parsed.json || loaded.route === undefined
          ? undefined
          : await input.goOnWithRoute?.(loaded.route, target));
      // QA #9: adopt the resumed session's persisted /title (or clear it, when it has none) so the
      // live operator state matches the session new turns now save to.
      await input.applySessionTitle?.(loaded.title);
      await persistSessionTitle(input.sessionStore, loaded.recordId, loaded.title);
      let restoredTaskTreeReceipts = 0;
      if (input.restoreTaskTreeReceipts !== undefined && loaded.taskTreeReceipts.length > 0) {
        restoredTaskTreeReceipts = await input.restoreTaskTreeReceipts(loaded.taskTreeReceipts);
      }
      writeOut(
        input.io,
        formatResumeReceipt({
          json: parsed.json,
          ok: true,
          switched,
          sessionId: target,
          previousSessionId: previous.sessionId,
          turns,
          ...(turnCount.summaries > 0 ||
          turnCount.failed !== undefined ||
          turnCount.unanswered !== undefined
            ? { turnCount }
            : {}),
          ...(loaded.title !== undefined ? { title: loaded.title } : {}),
          ...(restoredTaskTreeReceipts > 0 ? { taskTreeReceipts: restoredTaskTreeReceipts } : {}),
          ...(workflow !== undefined ? { workflow, workflowCleared: true } : {}),
        }),
      );
      if (!parsed.json)
        for (const note of [
          loaded.unreadNote,
          switched
            ? sessionOpenElsewhereNote(
                target,
                input.io.env ?? process.env,
                input.restoreActiveTurnQueue !== undefined,
              )
            : undefined,
          loadedTurnsRemovedNote(loaded),
          routeLine,
        ])
          if (note !== undefined) writeOut(input.io, `${note}\n`);
    },
  };
}

function createHistorySlashCommand<Ctx>(
  input: SessionLifecycleSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/history",
    aliases: ["/transcript", "/search", "/find"],
    summary:
      "search or inspect this transcript - /history [query] · /history --all <query> searches every session",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => ["/history", "/transcript", "/search", "/find"].includes(slashToken(line)),
    run: async (line) => {
      const token = slashToken(line) || "/history";
      const parsed = parseHistoryArgs(line, input.json);
      const workflow =
        input.getLastWorkflowReceipt !== undefined
          ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
          : undefined;
      // W2-09: `--all` searches EVERY saved session in the store (id/title/content, with snippets),
      // not just the live transcript. The current session id is the post-switch truth (finding 31).
      if (parsed.all) {
        if (parsed.query === undefined) {
          writeOut(
            input.io,
            formatLifecycleMissingArgumentError(
              token,
              { args: parsed.args, values: [], json: parsed.json },
              {
                detail: "missing search query for --all",
                valid: ["/history --all <query>", "/history --all <query> --json"],
                examples: ["/history --all parser fix --json"],
              },
            ),
          );
          return;
        }
        let result: SessionSearchResult;
        try {
          const lookup = input.sessionStore as Partial<ChatSessionIndexLookup>;
          const candidates =
            typeof lookup.searchCandidates === "function"
              ? // `--all` means every project, as the full scan below and before the index searched.
                await lookup.searchCandidates.call(
                  input.sessionStore,
                  parsed.query,
                  undefined,
                  input.userId,
                )
              : { records: await input.sessionStore.list(), sessionsSearched: undefined };
          const searched = searchChatSessions(candidates.records, parsed.query, {
            currentSessionId: liveSessionId(input),
            ...(Object.hasOwn(input, "userId") && input.userId !== undefined
              ? { userId: input.userId }
              : {}),
            maxSessions: SESSION_SEARCH_MAX_SESSIONS,
            maxMatchesPerSession: SESSION_SEARCH_MAX_MATCHES_PER_SESSION,
          });
          result =
            candidates.sessionsSearched === undefined
              ? searched
              : { ...searched, sessionsSearched: candidates.sessionsSearched };
        } catch {
          // Store unreadable — report an honest zero-session search rather than failing the command.
          result = {
            query: parsed.query,
            sessionsSearched: 0,
            sessionsMatched: 0,
            hits: [],
            truncated: false,
          };
        }
        writeOut(
          input.io,
          input.forPerson === true && !parsed.json
            ? foundInWords(
                result,
                new Map(
                  (
                    await listChatSessionSummaries(
                      input.sessionStore,
                      input.projectId,
                      liveSessionId(input),
                      ownField(input, "userId"),
                    ).catch(() => [])
                  ).map((chat) => [chat.id, chat.title ?? chat.firstMessage]),
                ),
              )
            : formatAllSessionsHistoryReceipt({
                invokedAs: token,
                json: parsed.json,
                currentSessionId: liveSessionId(input),
                projectId: input.projectId,
                result,
                ...(workflow !== undefined ? { workflow } : {}),
              }),
        );
        return;
      }
      writeOut(
        input.io,
        formatHistoryReceipt({
          invokedAs: token,
          json: parsed.json,
          sessionId: liveSessionId(input),
          projectId: input.projectId,
          history: expandCompactedHistory(input.history),
          ...(workflow !== undefined ? { workflow } : {}),
          ...(parsed.query !== undefined ? { query: parsed.query } : {}),
        }),
      );
    },
  };
}

function createExportSlashCommand<Ctx>(
  input: SessionLifecycleSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/export",
    summary: "export the current transcript - /export [file], or everything of the project - /export --archive [file]",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/export",
    run: async (line) => {
      if (line.trim().split(/\s+/u).includes("--archive")) {
        writeOut(input.io, await exportProjectFromChat(input, line));
        return;
      }
      const isUnsaved = isChatUnsaved(liveSessionRecordId(input)),
        given = parseExportArgs(line, input.json);
      const mayLieOutside = isUnsaved || (input.forPerson === true && !given.json); // the place that a person names is meant; a script stays in its folder
      const outside = mayLieOutside ? resolveCopyOutside(line) : undefined;
      // A whole path is one place, also with blanks in it.
      const parsed: ParsedExportArgs =
        outside === undefined ? given : { ok: true, json: given.json, path: outside.relativePath };
      if (!parsed.ok) {
        writeOut(
          input.io,
          formatExportArgumentError(line, parsed.args, parsed.json, parsed.reason, isUnsaved),
        );
        return;
      }
      const workflow =
        input.getLastWorkflowReceipt !== undefined
          ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
          : undefined;
      // Finding 31 — the exported provenance names the LIVE session (post-`/resume`/`/fork`
      // switch truth), matching the switch receipt, not the frozen startup id.
      const sessionId = liveSessionId(input);
      // SC-012 — filter internal harness guardrail prompts (`[tool convergence guard]`, etc.) so
      // exported Markdown contains only genuine user/assistant turns, matching resumed transcripts.
      const exportHistory = filterExportableTranscriptHistory(
        expandCompactedHistory(input.history),
      );
      const person = input.forPerson === true && !parsed.json;
      const whole = formatTranscriptMarkdown({
        sessionId,
        projectId: input.projectId,
        history: person ? asThePersonSawIt(exportHistory) : exportHistory,
      });
      const content = person ? withoutKeys(whole) : whole;
      const inWords = (file: string, reason?: string): string =>
        savedChatInWords({
          root: input.workspaceRoot,
          file,
          keysAreHidden: content !== whole,
          ...(reason !== undefined ? { reason } : {}),
        });
      const requested = parsed.path ?? (person ? nameOfSavedChat(input.workspaceRoot) : undefined);
      if (requested === undefined) {
        writeOut(
          input.io,
          formatExportReceipt({
            json: parsed.json,
            ok: exportHistory.length > 0,
            target: "stdout",
            sessionId,
            projectId: input.projectId,
            turns: countTurns(exportHistory),
            messages: exportHistory.length,
            chars: content.length,
            content,
            ...(workflow !== undefined ? { workflow } : {}),
            ...(exportHistory.length === 0 ? { reason: "empty_transcript" } : {}),
          }),
        );
        return;
      }
      const target = outside ?? resolveWorkspaceExportPath(input.workspaceRoot, requested);
      if (target === undefined) {
        writeOut(
          input.io,
          formatExportArgumentError(
            line,
            requested,
            parsed.json,
            "path-outside-workspace",
            mayLieOutside,
          ),
        );
        return;
      }
      if (exportHistory.length === 0) {
        writeOut(
          input.io,
          person
            ? inWords(target.relativePath, "empty_transcript")
            : formatExportReceipt({
                json: parsed.json,
                ok: false,
                target: "workspace-file",
                sessionId,
                projectId: input.projectId,
                turns: 0,
                messages: 0,
                chars: 0,
                path: target.relativePath,
                absolutePath: target.absolutePath,
                ...(workflow !== undefined ? { workflow } : {}),
                reason: "empty_transcript",
              }),
        );
        return;
      }
      if (
        outside !== undefined &&
        person &&
        !isUnsaved &&
        !isPathInsideRoot(input.workspaceRoot, outside.absolutePath)
      ) {
        // the same places as for /save
        const refused = writeOutside({
          target: outside.absolutePath,
          text: content,
          shop: path.basename(input.workspaceRoot),
          example: "/export ",
          name: "chat.md",
        });
        return writeOut(
          input.io,
          refused === undefined ? inWords(outside.absolutePath) : `\n  ${refused}\n`,
        );
      }
      let writeAttempted = false;
      let previousContent: ReturnType<typeof textAndBytes> | undefined;
      const isForced = parsed.force === true && outside === undefined;
      if (isForced) {
        const existingIsFile = await lstat(target.absolutePath)
          .then((st) => st.isFile())
          .catch(() => false);
        if (existingIsFile) {
          previousContent = await readFile(target.absolutePath).then(textAndBytes, () => undefined);
        }
      }
      try {
        await mkdir(path.dirname(target.absolutePath), { recursive: true });
        writeAttempted = true;
        await writeFile(target.absolutePath, content, {
          encoding: "utf8",
          mode: 0o600,
          flag: isForced ? "w" : "wx",
        });
      } catch (error) {
        const rawCode =
          typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        // Ordinary filesystem refusals stay local; unexpected runtime failures still propagate.
        if (
          typeof rawCode !== "string" ||
          ![
            "EISDIR",
            "EACCES",
            "EPERM",
            "ENOTDIR",
            "EEXIST",
            "ENOENT",
            "EROFS",
            "ENAMETOOLONG",
            "ELOOP",
            "ENOSPC",
            "EDQUOT",
          ].includes(rawCode)
        )
          throw error;
        const isDirConflict =
          rawCode === "EEXIST" &&
          (await lstat(target.absolutePath)
            .then((st) => st.isDirectory())
            .catch(() => false));
        const code = isDirConflict ? "EISDIR" : rawCode;
        const diagnostic = isDirConflict
          ? `EISDIR: illegal operation on a directory, open '${target.absolutePath}'`
          : error instanceof Error
            ? error.message
            : undefined;
        writeOut(
          input.io,
          person
            ? inWords(target.relativePath, code)
            : formatExportReceipt({
                json: parsed.json,
                ok: false,
                target: "workspace-file",
                sessionId,
                projectId: input.projectId,
                turns: countTurns(exportHistory),
                messages: exportHistory.length,
                chars: content.length,
                path: target.relativePath,
                absolutePath: target.absolutePath,
                reason: code,
                ...(diagnostic !== undefined ? { diagnostic } : {}),
                // A failed capacity-limited write can truncate or partially update an existing file.
                // Do not claim that no write happened; mkdir failures never attempt the file write.
                writeState:
                  writeAttempted && (code === "ENOSPC" || code === "EDQUOT")
                    ? "unknown"
                    : "not-started",
                ...(workflow !== undefined ? { workflow } : {}),
              }),
        );
        return;
      }
      if (previousContent !== undefined) {
        input.recordFileUndo?.({
          path: target.relativePath,
          before: previousContent.text,
          ...(previousContent.bytes !== undefined ? { beforeBytes: previousContent.bytes } : {}),
          after: content,
        });
      }
      writeOut(
        input.io,
        person
          ? inWords(target.relativePath)
          : formatExportReceipt({
              json: parsed.json,
              ok: true,
              target: "workspace-file",
              sessionId,
              projectId: input.projectId,
              turns: countTurns(exportHistory),
              messages: exportHistory.length,
              chars: content.length,
              path: target.relativePath,
              absolutePath: target.absolutePath,
              ...(workflow !== undefined ? { workflow } : {}),
            }),
      );
    },
  };
}

/**
 * W3-12 — `/offload`: push the current session to the personal service as a durable run the schedule
 * daemon executes WITHOUT a terminal. The durable handoff record is the transfer unit; remote agents
 * produce artifacts, never direct merges, reviewable via the existing background-merge-review path.
 * (Distinct from `/handoff`, which writes a human-readable recap for another engineer.)
 */
function createOffloadSlashCommand<Ctx>(
  input: SessionLifecycleSlashCommandInput,
): ChatSlashCommand<Ctx> {
  // What the last bare `/offload` showed. `/offload confirm` pushes exactly that text: a message sent
  // between the preview and the confirm would otherwise become the unattended task instead.
  let previewed: { readonly sessionId: string; readonly instruction: string } | undefined;
  return {
    name: "/offload",
    aliases: ["/cloud"],
    summary:
      "queue a task to run without a terminal (/cloud: in an E2B or Daytona sandbox); this version has no runner, so it stays queued — /offload <task> | /cloud <task> | confirm | list | review [id]",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/offload" || slashToken(line) === "/cloud",
    run: async (line) => {
      const cloudAlias = slashToken(line) === "/cloud";
      const parsed = parseOffloadArgs(line, input.json, cloudAlias ? "hosted" : undefined);
      if (cloudAlias && parsed.target !== "hosted") {
        writeOut(input.io, formatOffloadError(line, parsed.json, "bad-target"));
        return;
      }
      const store = input.handoffStore ?? fileSessionHandoffStore(input.workspaceRoot);
      const armedFor = (target?: SessionHandoffTarget): boolean =>
        offloadRunnerArmed(input, target);
      const usable: Pick<SessionHandoffStore, "load"> = {
        load: () => {
          const snapshot = store.load(),
            answerFor = sessionEntryRule(input.workspaceRoot, {
              userId: ownField(input, "userId"),
              ...(input.sessionStorePath !== undefined
                ? { sessionStorePath: input.sessionStorePath }
                : {}),
            });
          return {
            ...snapshot,
            records: snapshot.records.filter((record) => answerFor(record) === "yes"),
          };
        },
      };
      if (parsed.sub === "list") {
        writeOut(input.io, formatOffloadList(usable, parsed.json, armedFor));
        return;
      }
      if (parsed.sub === "review") {
        writeOut(input.io, formatOffloadReview(usable, parsed.reviewId, parsed.json, armedFor));
        return;
      }
      if (parsed.target === undefined) {
        writeOut(input.io, formatOffloadError(line, parsed.json, "bad-target"));
        return;
      }
      const runnerArmed = armedFor(parsed.target);
      const instruction =
        parsed.instruction.length > 0 ? parsed.instruction : lastUserInstruction(input.history);
      if (instruction.length === 0) {
        writeOut(input.io, formatOffloadError(line, parsed.json, "no-task"));
        return;
      }
      // A bare `/offload` used to push the LAST user message to the unattended runner at once — a
      // curious look at the command enqueued real work. Without a typed task it now names what it
      // would push and waits for `/offload confirm`; an explicit `/offload <task>` is its own consent.
      const sessionId = liveSessionId(input);
      if (parsed.sub === "push" && parsed.instruction.length === 0) {
        previewed = { sessionId, instruction };
        writeOut(
          input.io,
          formatOffloadConfirmRequest(instruction, parsed.target, parsed.json, { runnerArmed }),
        );
        return;
      }
      // A confirm with no preview is its own explicit consent; one AFTER a preview must match it.
      if (
        parsed.sub === "confirm" &&
        previewed !== undefined &&
        (previewed.sessionId !== sessionId || previewed.instruction !== instruction)
      ) {
        previewed = { sessionId, instruction };
        writeOut(
          input.io,
          formatOffloadConfirmRequest(instruction, parsed.target, parsed.json, {
            changed: true,
            runnerArmed,
          }),
        );
        return;
      }
      previewed = undefined;
      const task = await taskWithFiles(input, line, instruction, parsed.json);
      if (task === undefined) return;
      const repository = await resolveSessionHandoffRepository(input.workspaceRoot);
      const { record, quarantinedTo } = store.append({
        sessionId,
        projectId: input.projectId,
        ownerId: ownField(input, "userId") ?? null,
        ...task,
        target: parsed.target,
        turns: countTurns(input.history),
        transcriptDigest: buildSessionHandoffTranscriptDigest(input.history),
        ...(repository === undefined ? {} : repository),
        ...(parsed.hostedProvider === undefined ? {} : { hostedProvider: parsed.hostedProvider }),
      });
      writeOut(
        input.io,
        formatOffloadPushReceipt(record, store.persistent, quarantinedTo, parsed.json, runnerArmed),
      );
    },
  };
}

interface ParsedOffloadArgs {
  /** `confirm` = push the last user turn, which a bare `/offload` only previews. */
  readonly sub: "push" | "confirm" | "list" | "review";
  readonly instruction: string;
  /** undefined ⇒ an unrecognized `--target` value (push refuses). */
  readonly target: SessionHandoffTarget | undefined;
  readonly hostedProvider?: SessionHandoffHostedProvider;
  readonly reviewId?: string;
  readonly json: boolean;
}

function parseOffloadArgs(
  line: string,
  globalJson: boolean,
  defaultTarget: SessionHandoffTarget = "daemon",
): ParsedOffloadArgs {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const targetRaw = valueAfterFlag(args, "--target");
  const providerRaw = valueAfterFlag(args, "--provider");
  const target: SessionHandoffTarget | undefined =
    targetRaw === undefined
      ? defaultTarget
      : targetRaw === "daemon" || targetRaw === "hosted"
        ? targetRaw
        : undefined;
  const hostedProvider: SessionHandoffHostedProvider | undefined =
    providerRaw === undefined
      ? undefined
      : providerRaw === "e2b" || providerRaw === "daytona"
        ? providerRaw
        : undefined;
  const safeTarget = providerRaw !== undefined && hostedProvider === undefined ? undefined : target;
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json") {
      continue;
    }
    if (arg === "--target" || arg === "--provider") {
      index += 1;
      continue;
    }
    positional.push(arg);
  }
  const head = positional[0]?.toLowerCase();
  if (head === "list") {
    return {
      sub: "list",
      instruction: "",
      target: safeTarget,
      ...(hostedProvider === undefined ? {} : { hostedProvider }),
      json,
    };
  }
  if (head === "review") {
    return {
      sub: "review",
      instruction: "",
      target: safeTarget,
      ...(hostedProvider === undefined ? {} : { hostedProvider }),
      json,
      ...(positional[1] !== undefined ? { reviewId: positional[1] } : {}),
    };
  }
  if (head === "confirm" && positional.length === 1) {
    return {
      sub: "confirm",
      instruction: "",
      target: safeTarget,
      ...(hostedProvider === undefined ? {} : { hostedProvider }),
      json,
    };
  }
  return {
    sub: "push",
    instruction: positional.join(" ").trim(),
    target: safeTarget,
    ...(hostedProvider === undefined ? {} : { hostedProvider }),
    json,
  };
}

function valueAfterFlag(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

/** The last user turn — the natural task when `/offload` is typed with no explicit instruction. */
function lastUserInstruction(history: readonly Message[]): string {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]!;
    if (message.role === "user") {
      return normalizeHistoryText(typedWords(historyText(message.content))).trim();
    }
  }
  return "";
}

function shortHandoffId(id: string): string {
  return id.slice(0, 8);
}

const RUN_TASK_DIRECTLY = 'omega run --spec <file> --input "<task>"';
/** Said wherever a task waits and no runner is alive. `omega worker` drains another queue, so it is not named here. */
const NO_OFFLOAD_RUNNER = "This version of Omega has no runner for this queue";

function formatOffloadPushReceipt(
  record: SessionHandoffRecord,
  persistent: boolean,
  quarantinedTo: string | undefined,
  json: boolean,
  runnerArmed: boolean,
): string {
  const short = shortHandoffId(record.id);
  if (json) {
    return `${JSON.stringify({
      offload: {
        ok: true,
        id: record.id,
        sessionId: record.sessionId,
        target: record.target,
        ...(record.hostedProvider === undefined ? {} : { hostedProvider: record.hostedProvider }),
        ...(record.repositoryUrl === undefined ? {} : { repositoryUrl: record.repositoryUrl }),
        ...(record.commitSha === undefined ? {} : { commitSha: record.commitSha }),
        status: record.status,
        turns: record.turns,
        ...(record.attachments === undefined
          ? {}
          : { files: record.attachments.files.map((file) => file.name) }),
        artifactOnly: true,
        runner: runnerArmed ? "armed" : "not-armed",
        recordOnly: !runnerArmed,
        saved: persistent,
        ...(quarantinedTo !== undefined ? { quarantinedPriorStore: quarantinedTo } : {}),
        instruction: truncate(record.instruction, 200),
        next: runnerArmed
          ? ["/offload list", `/offload review ${short}`]
          : ["/offload list", `/offload review ${short}`, RUN_TASK_DIRECTLY],
      },
    })}\n`;
  }
  return [
    "",
    runnerArmed
      ? `  ⇢ offloaded to background queue — pending run ${short}${persistent ? " (saved)" : ""}`
      : `  ⇢ queued, not started: ${short}${persistent ? " (saved)" : ""}`,
    `  session ${record.sessionId} · ${record.turns} turn(s) · target ${record.target}`,
    `  task: "${truncate(record.instruction, 160)}"`,
    ...(record.attachments === undefined
      ? []
      : [
          `  files: ${record.attachments.files.map((file) => printableName(file.name)).join(", ")}`,
        ]),
    runnerArmed
      ? "  runner: armed — runs without your terminal; results return as a reviewable artifact (never a direct merge)."
      : `  ${NO_OFFLOAD_RUNNER}: the task stays queued and nothing runs it.`,
    runnerArmed
      ? `  check back: /offload list · review: /offload review ${short}`
      : `  to run it now: ${RUN_TASK_DIRECTLY} · see the queue: /offload list`,
    ...(quarantinedTo !== undefined
      ? [`  ⚠ a prior handoff queue failed verification — moved aside to ${quarantinedTo}`]
      : []),
    ...(persistent ? [] : ["  (in-memory — not saved; this build has no durable handoff queue)"]),
    "",
  ].join("\n");
}

/** A run the runner has not settled yet — the only kind whose progress depends on a live runner. */
function offloadAwaitsRunner(record: SessionHandoffRecord): boolean {
  return record.status === "pending" || record.status === "dispatched";
}

/** A live daemon that runs `target` handoffs (any target when `target` is omitted). */
function offloadRunnerArmed(
  input: SessionLifecycleSlashCommandInput,
  target: SessionHandoffTarget | undefined,
): boolean {
  if (input.runnerArmed !== undefined) {
    return input.runnerArmed();
  }
  try {
    const heartbeat = readScheduleDaemonHeartbeat(
      resolveScheduleDaemonHeartbeatPath(input.workspaceRoot),
    );
    const targets = heartbeat?.handoffTargets ?? [];
    const runs = target === undefined ? targets.length > 0 : targets.includes(target);
    return heartbeat !== undefined && runs && isScheduleDaemonAlive(heartbeat, Date.now());
  } catch {
    return false;
  }
}

function formatOffloadList(
  store: Pick<SessionHandoffStore, "load">,
  json: boolean,
  armedFor: (target?: SessionHandoffTarget) => boolean,
): string {
  const snapshot = store.load();
  const awaitingRecords = snapshot.records.filter(offloadAwaitsRunner);
  const awaiting = awaitingRecords.length > 0;
  const runnerArmed = awaiting
    ? awaitingRecords.every((record) => armedFor(record.target))
    : armedFor();
  if (json) {
    return `${JSON.stringify({
      offloadList: {
        count: snapshot.records.length,
        chainOk: snapshot.chainOk,
        runner: runnerArmed ? "armed" : "not-armed",
        records: snapshot.records.map((record) => ({
          id: record.id,
          sessionId: record.sessionId,
          target: record.target,
          status: record.status,
          ...(record.attempt !== undefined ? { attempt: record.attempt } : {}),
          ...(record.runId !== undefined ? { runId: record.runId } : {}),
          ...(record.artifact?.runId !== undefined ? { artifactRunId: record.artifact.runId } : {}),
        })),
      },
    })}\n`;
  }
  if (snapshot.records.length === 0) {
    return "\n  No offloaded runs yet. /offload <task> records a session handoff in the offload queue.\n";
  }
  return [
    "",
    `  offloaded runs: ${snapshot.records.length}`,
    ...(snapshot.chainOk
      ? []
      : ["  ⚠ handoff queue failed verification — listed below but NONE will run (fail-closed)."]),
    ...(awaiting
      ? [
          runnerArmed
            ? "  runner: armed — pending runs start on its next tick"
            : `  runner: none. ${NO_OFFLOAD_RUNNER}: pending tasks stay queued and nothing runs them. To run one now: ${RUN_TASK_DIRECTLY}`,
        ]
      : []),
    ...snapshot.records.map(
      (record, index) =>
        `  ${index + 1}. ${shortHandoffId(record.id)} · ${record.status} · session ${record.sessionId} · ${record.target}${offloadTail(record)}`,
    ),
    "",
  ].join("\n");
}

/** The failed attempt a pending handoff waits to retry; undefined when it has not been tried yet. */
function offloadRetry(record: SessionHandoffRecord): SessionHandoffRecord["attempt"] {
  return record.status === "pending" && record.attempt?.retryAt !== undefined
    ? record.attempt
    : undefined;
}

function offloadTail(record: SessionHandoffRecord): string {
  if (record.status === "completed" && record.artifact !== undefined) {
    return ` · artifact ready — /offload review ${shortHandoffId(record.id)}`;
  }
  const retry = offloadRetry(record);
  if (retry !== undefined) {
    return ` · did not start, retrying after ${retry.retryAt}${retry.detail !== undefined ? `: ${truncate(retry.detail, 80)}` : ""}`;
  }
  if (record.status === "failed") {
    return ` · failed${record.attempt?.state === "unknown" ? " (may have started)" : ""}${record.detail !== undefined ? `: ${truncate(record.detail, 80)}` : ""}`;
  }
  if (record.runId !== undefined) {
    return ` · run ${record.runId}`;
  }
  return "";
}

function formatOffloadReview(
  store: Pick<SessionHandoffStore, "load">,
  reviewId: string | undefined,
  json: boolean,
  armedFor: (target?: SessionHandoffTarget) => boolean,
): string {
  const snapshot = store.load();
  const record =
    reviewId !== undefined
      ? snapshot.records.find(
          (candidate) => candidate.id === reviewId || shortHandoffId(candidate.id) === reviewId,
        )
      : ([...snapshot.records].reverse().find((candidate) => candidate.status === "completed") ??
        snapshot.records.at(-1));
  if (record === undefined) {
    if (json) {
      return `${JSON.stringify({ offloadReview: { ok: false, reason: reviewId !== undefined ? "not-found" : "empty" } })}\n`;
    }
    return reviewId !== undefined
      ? `\n  Command not run: no offloaded run matches "${reviewId}".\n  Try: /offload list\n`
      : "\n  No offloaded runs yet. /offload <task> records a session handoff in the offload queue.\n";
  }
  const review = sessionHandoffReturnReview(record);
  const runnerArmed = armedFor(record.target);
  if (json) {
    return `${JSON.stringify({
      offloadReview: {
        ok: true,
        id: record.id,
        status: record.status,
        artifactOnly: true,
        ...(offloadAwaitsRunner(record) ? { runner: runnerArmed ? "armed" : "not-armed" } : {}),
        ...(record.attempt !== undefined ? { attempt: record.attempt } : {}),
        ...(record.runId !== undefined ? { runId: record.runId } : {}),
        ...(record.artifact !== undefined ? { artifact: record.artifact } : {}),
        ...(review !== undefined ? { review } : {}),
        ...(record.detail !== undefined ? { detail: record.detail } : {}),
      },
    })}\n`;
  }
  const short = shortHandoffId(record.id);
  if (record.status === "completed" && review !== undefined) {
    const artifact = record.artifact;
    return [
      "",
      `  offload ${short} — completed`,
      `  ${record.runId !== undefined ? `run ${record.runId} · ` : ""}artifact ready${review.mergeReviewed ? ` (merge receipt ${review.mergeReceiptId})` : ""}`,
      ...(artifact?.patchPath === undefined ? [] : [`  patch: ${artifact.patchPath}`]),
      "  review it like any background result: this is artifact-only — no direct merge landed.",
      "",
    ].join("\n");
  }
  if (record.status === "failed") {
    const rerun =
      record.attempt?.state === "unknown"
        ? "it may have started, so it was not retried — check for work it left behind before you re-run"
        : "re-run";
    return `\n  offload ${short} — failed${record.detail !== undefined ? `: ${record.detail}` : ""}\n  ${rerun}: /offload ${truncate(record.instruction, 80)}\n`;
  }
  if (record.status === "completed") {
    // Settled, but no artifact came back to review (the artifact branch is above).
    return `\n  offload ${short} — completed${record.runId !== undefined ? ` (run ${record.runId})` : ""}, with no artifact to review.\n`;
  }
  // Pending = nothing has picked it up; dispatched = a runner claimed it. Neither is "running" unless
  // a runner is alive — this used to say "still running" for every unsettled record.
  if (record.status === "dispatched") {
    return runnerArmed
      ? `\n  offload ${short} — dispatched: the runner took it and is working on it · check back: /offload review ${short}\n`
      : `\n  offload ${short} — dispatched, but no runner is armed now (its heartbeat stopped), so it may not finish.\n  check /offload list later, or re-run: /offload ${truncate(record.instruction, 80)}\n`;
  }
  const retry = offloadRetry(record);
  if (retry !== undefined) {
    return `\n  offload ${short} — pending: attempt ${retry.count} did not start${retry.detail !== undefined ? `: ${retry.detail}` : ""}\n  ${
      runnerArmed
        ? `the runner tries it again after ${retry.retryAt}.`
        : `${NO_OFFLOAD_RUNNER}, so nothing retries it. To run it now: ${RUN_TASK_DIRECTLY}`
    }\n`;
  }
  return runnerArmed
    ? `\n  offload ${short} — pending: not started yet — the runner is armed and picks it up on its next tick.\n`
    : `\n  offload ${short} — pending: not started. ${NO_OFFLOAD_RUNNER}: the task stays queued and nothing runs it.\n  To run it now: ${RUN_TASK_DIRECTLY}\n`;
}

function formatOffloadConfirmRequest(
  instruction: string,
  target: SessionHandoffTarget,
  json: boolean,
  options: { readonly changed?: boolean; readonly runnerArmed?: boolean } = {},
): string {
  const changed = options.changed === true;
  const runnerArmed = options.runnerArmed === true;
  if (json) {
    return `${JSON.stringify({
      offloadConfirm: {
        ok: false,
        reason: changed ? "preview-changed" : "confirm-required",
        instruction: truncate(instruction, 200),
        target,
        runner: runnerArmed ? "armed" : "not-armed",
        recordOnly: !runnerArmed,
        next: ["/offload confirm", "/offload <task>"],
      },
    })}\n`;
  }
  return [
    "",
    changed
      ? `  Command not run: your last message changed since the /offload preview — nothing was queued. It would now ${runnerArmed ? "push" : "queue"} (target ${target}):`
      : `  Command not run: /offload with no task would ${runnerArmed ? "push your last message to the background queue" : "queue your last message"} (target ${target}):`,
    `    "${truncate(instruction, 160)}"`,
    runnerArmed
      ? "  The background runner is armed and will execute it without your terminal. To push exactly that: /offload confirm · or name the task: /offload <task>"
      : `  ${NO_OFFLOAD_RUNNER}: the task would stay queued and nothing would run it. To run it now: ${RUN_TASK_DIRECTLY}\n  To queue it anyway: /offload confirm · or name the task: /offload <task>`,
    "",
  ].join("\n");
}

function formatOffloadError(line: string, json: boolean, reason: "no-task" | "bad-target"): string {
  if (json) {
    return `${JSON.stringify({ commandError: { input: line.trim(), token: "/offload", reason } })}\n`;
  }
  if (reason === "bad-target") {
    return "\n  Command not run: /offload --target expects daemon or hosted.\n  Try: /offload <task> --target daemon\n";
  }
  return "\n  Command not run: /offload needs a task.\n  Try: /offload fix the failing parser test   (or ask something first, then /offload)\n";
}

/**
 * The session id new turns save to — post-switch truth (finding 31). `/resume`/`/fork` rebind the
 * live session, so `/history`/`/export` must stamp the LIVE id, not the frozen startup one.
 */
function liveSessionId(input: SessionLifecycleSlashCommandInput): string {
  return liveChatSessionRef(input.sessionStore)?.sessionId ?? input.sessionId;
}

function liveSessionRecordId(input: SessionLifecycleSlashCommandInput): string {
  return liveChatSessionRef(input.sessionStore)?.recordId ?? input.sessionRecordId;
}

interface ParsedLifecycleArgs {
  readonly args: readonly string[];
  readonly values: readonly string[];
  readonly json: boolean;
}

function parseLifecycleArgs(line: string, globalJson: boolean): ParsedLifecycleArgs {
  const args = line.trim().split(/\s+/).slice(1);
  return {
    args,
    values: args.filter((arg) => arg !== "--json"),
    json: globalJson || args.includes("--json"),
  };
}

function parseForkTurn(value: string): number | undefined {
  if (!/^\d+$/u.test(value)) return undefined;
  const turn = Number(value);
  return Number.isSafeInteger(turn) && turn > 0 ? turn : undefined;
}

function historyThroughForkTurn(
  history: readonly Message[],
  targetTurn: number,
): Message[] | undefined {
  const totalTurns = countTurns(history);
  if (targetTurn > totalTurns) return undefined;
  const rows = transcriptRowTurns(history);
  let end = history.length;
  for (let index = 0; index < rows.length; index += 1) {
    const message = history[index];
    const row = rows[index];
    if (
      message !== undefined &&
      opensTranscriptTurn(message) &&
      row?.turn !== undefined &&
      row.turn > targetTurn
    ) {
      end = index;
      break;
    }
  }
  return history.slice(0, end);
}

interface ParsedHistoryArgs {
  readonly query?: string;
  readonly json: boolean;
  /** W2-09: `--all` searches every saved session, not just the live transcript. */
  readonly all: boolean;
  readonly args: readonly string[];
}

const HISTORY_RESULT_LIMIT = 12;

function parseHistoryArgs(line: string, globalJson: boolean): ParsedHistoryArgs {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const all = args.includes("--all");
  const query = args
    .filter((arg) => arg !== "--json" && arg !== "--all")
    .join(" ")
    .trim();
  return {
    ...(query.length > 0 ? { query } : {}),
    json,
    all,
    args,
  };
}

type ParsedExportArgs =
  | { readonly ok: true; readonly json: boolean; readonly force?: boolean; readonly path?: string }
  | {
      readonly ok: false;
      readonly json: boolean;
      readonly args: string;
      readonly reason: "too-many-arguments" | "path-outside-workspace" | "unknown-option";
    };

function parseExportArgs(line: string, globalJson: boolean): ParsedExportArgs {
  const args = line.trim().split(/\s+/).slice(1);
  let json = globalJson;
  let force = false;
  const values: string[] = [];
  for (const arg of args) {
    if (arg === "--json") {
      json = true;
    } else if (arg === "--force") {
      force = true;
    } else {
      values.push(arg);
    }
  }
  if (values.length === 0) {
    return { ok: true, json, ...(force ? { force: true } : {}) };
  }
  if (values.some((value) => value.startsWith("-"))) {
    return { ok: false, json, args: args.join(" "), reason: "unknown-option" };
  }
  if (values.length === 1) {
    const requestedPath = values[0];
    return requestedPath === undefined
      ? { ok: true, json, ...(force ? { force: true } : {}) }
      : { ok: true, json, ...(force ? { force: true } : {}), path: requestedPath };
  }
  return { ok: false, json, args: args.join(" "), reason: "too-many-arguments" };
}

function filterExportableTranscriptHistory(history: readonly Message[]): Message[] {
  return history
    .filter(
      (message) =>
        !(
          message.role === "user" &&
          typeof message.content === "string" &&
          isRuntimeSteeringText(message.content)
        ),
    )
    .map((message) =>
      message.role === "user" && typeof message.content === "string"
        ? { ...message, content: typedWords(message.content) }
        : message,
    );
}

function formatTranscriptMarkdown(input: {
  readonly sessionId: string;
  readonly projectId: string;
  readonly history: readonly Message[];
}): string {
  const exportHistory = filterExportableTranscriptHistory(input.history);
  const lines = [
    `# Omega Chat Transcript`,
    "",
    `Session: ${input.sessionId}`,
    `Project: ${input.projectId}`,
    `Turns: ${countTurns(exportHistory)}`,
    `Messages: ${exportHistory.length}`,
    "",
  ];
  exportHistory.forEach((message, index) => {
    lines.push(
      `## ${index + 1}. ${message.role}`,
      "",
      messageContentToMarkdown(message.content),
      "",
    );
  });
  return `${lines.join("\n").trimEnd()}\n`;
}

function messageContentToMarkdown(content: Message["content"]): string {
  return typeof content === "string" ? content : JSON.stringify(content, null, 2);
}

/** `~/notes.md`: a place in the person's home, and no folder of the project that is called `~`. */
const isUnderHome = (place: string): boolean => place.startsWith("~/") || place.startsWith("~\\");

/**
 * A place outside the project for a copy of a chat that cannot be saved: often the project's disk is the reason. Only a
 * new text file, so a copy never takes the place of something else. In a folder it gets a name that is free. No folder is
 * made for it: where a stick is not plugged in, the copy would lie on this computer. The place is all that stands behind the
 * command: folders of people have blanks in their names.
 */
function resolveCopyOutside(
  line: string,
): { readonly relativePath: string; readonly absolutePath: string } | undefined {
  const words = line
    .trim()
    .replace(/^\S+/u, "")
    .replace(/\s--(?:json|force)(?=\s|$)/gu, "")
    .trim();
  const place = /^(["'])(.+)\1$/u.exec(words)?.[2] ?? words;
  const named =
    place === "~" ? homedir() : isUnderHome(place) ? path.join(homedir(), place.slice(2)) : place;
  if (!path.isAbsolute(named)) return undefined;
  const folderOrFile = path.resolve(named);
  const absolutePath = isFolder(folderOrFile) ? freeCopyIn(folderOrFile) : folderOrFile;
  const isNewFile = !/[\\/]$/u.test(named) && isFolder(path.dirname(folderOrFile));
  return (isNewFile || absolutePath !== folderOrFile) && /\.(?:md|txt)$/iu.test(absolutePath)
    ? { relativePath: absolutePath, absolutePath }
    : undefined;
}

function isFolder(place: string): boolean {
  try {
    return statSync(place, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

function resolveWorkspaceExportPath(
  workspaceRoot: string,
  requestedPath: string,
): { readonly relativePath: string; readonly absolutePath: string } | undefined {
  if (
    requestedPath.trim().length === 0 ||
    path.isAbsolute(requestedPath) ||
    isUnderHome(requestedPath)
  ) {
    return undefined;
  }
  const absolutePath = path.resolve(workspaceRoot, requestedPath);
  const relativePath = path.relative(workspaceRoot, absolutePath);
  if (relativePath.length === 0 || relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    return undefined;
  }
  return { relativePath, absolutePath };
}

function formatArchiveReceipt(input: {
  readonly json: boolean;
  readonly archivedAt: string;
  readonly turns: number;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  if (input.workflow === undefined) {
    return formatControlReceipt(
      "archive",
      { archivedAt: input.archivedAt, turns: input.turns },
      input.json,
    );
  }
  const receipt = {
    archivedAt: input.archivedAt,
    turns: input.turns,
    workflow: input.workflow,
  };
  if (input.json) {
    return `${JSON.stringify({ archive: receipt })}\n`;
  }
  return [
    "",
    `  archive: archivedAt=${input.archivedAt} · turns=${input.turns}`,
    `  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`,
    "",
  ].join("\n");
}

function formatDeleteReceipt(input: {
  readonly json: boolean /** Somebody reads it who typed the command. */;
  readonly forPerson: boolean;
  /** How many messages the stored transcript held before it was emptied (OMEGA-QA-045). */
  readonly removedMessages: number;
  /** The durable record the deletion was applied to. */
  readonly sessionId: string;
  readonly wordsLeft?: ChatWordsLeft | undefined;
  /** How many records of past turns went with the chat. */
  readonly turnsErased?: number | undefined;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly workflowCleared?: true /** The store says that the chat was deleted. */;
  readonly isNoted: boolean;
  readonly left: SavedTracesLeft /** What became of what memory had kept of the chat. */;
  readonly memory?: ForgottenChat | undefined /** Its background tasks, which went with it. */;
  readonly tasks: readonly ChatSessionBackgroundTaskRecord[] /** Those that were stopped for it. */;
  readonly stopped: readonly StoppedTask[] /** The goal and the side notes that went with it. */;
  readonly wentToo: ReturnType<GoalAndSideNotes["forget"]>;
}): string {
  const receipt = {
    ok:
      Object.keys(input.left).length === 0 &&
      (input.memory === undefined || input.memory.left === 0),
    transcriptCleared: true,
    ...input.left,
    removedMessages: input.removedMessages,
    sessionId: input.sessionId,
    memoryPreserved: (input.memory?.erased ?? 0) === 0,
    ...(input.memory !== undefined ? { memory: chatMemoryFields(input.memory) } : {}),
    ...(input.tasks.length > 0 ? { backgroundTasksKept: 0 } : {}),
    ...(input.stopped.length > 0
      ? { backgroundTasksStopped: input.stopped.map(({ task }) => task.id) }
      : {}),
    ...(input.wentToo !== undefined ? { cleared: input.wentToo.cleared } : {}),
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    ...(input.workflowCleared === true ? { workflowCleared: true } : {}),
    ...((input.turnsErased ?? 0) > 0 ? { trajectoriesErased: input.turnsErased } : {}),
    ...(input.wordsLeft !== undefined ? chatWordsLeftFields(input.wordsLeft) : {}),
  };
  if (input.json) {
    return `${JSON.stringify({ delete: receipt })}\n`;
  }
  // How it was stored is for a script that reads this text; where words of the chat are left is for both.
  if (input.forPerson)
    return [
      "",
      // Behind /compact fewer messages are stored than the person wrote, so none are counted here.
      input.removedMessages === 0
        ? "  There are no messages in this chat to delete. Your files stay."
        : "  This chat is deleted. Your files stay.",
      ...(input.isNoted ? [] : [DELETION_NOT_NOTED]),
      ...savedTracesLeftLines(input.left, input.sessionId),
      ...(input.memory === undefined
        ? []
        : chatMemoryLines(input.memory, input.removedMessages > 0).slice(1)),
      ...stoppedLines(input.stopped),
      ...workOfItsTasks(input.tasks).map((line) => `  ${line}`),
      ...(input.wentToo === undefined ? [] : [`  ${input.wentToo.line}`]),
      ...(input.wordsLeft === undefined
        ? []
        : wordsLeftForPerson(input.wordsLeft, sanitizeExternalTerminalText).map(
            (line) => `  ${line}`,
          )),
      "",
    ].join("\n");
  return [
    "",
    `  Deleted the stored transcript of session ${input.sessionId}: ${input.removedMessages} message${input.removedMessages === 1 ? "" : "s"} removed from the durable record.`,
    ...(input.isNoted ? [] : [DELETION_NOT_NOTED]),
    ...savedTracesLeftLines(input.left, input.sessionId),
    ...(input.memory === undefined
      ? ["  /history is now empty for this session. Project memory and files were not deleted."]
      : chatMemoryLines(input.memory)),
    ...stoppedLines(input.stopped),
    ...workOfItsTasks(input.tasks).map((line) => `  ${line}`),
    ...(input.wentToo === undefined ? [] : [`  ${input.wentToo.line}`]),
    ...wordsLeftLine(input.wordsLeft),
    ...(input.workflow !== undefined
      ? [
          `  Prior workflow: ${formatWorkflowCockpitSummary(input.workflow)}`,
          "  Workflow receipt cleared for deleted transcript.",
        ]
      : []),
    "",
  ].join("\n");
}

const DELETION_NOT_NOTED =
  "  The disk is full, so the deletion could not be noted: another window with this chat does not learn of it. Close it there.";

/** Nothing was deleted: why, and where the messages still are. */
function formatNotDeleted(
  { why, file }: Extract<TranscriptDeletion, { readonly isGone: false }>,
  sessionId: string,
  json: boolean,
): string {
  if (json)
    return `${JSON.stringify({ delete: { ok: false, transcriptCleared: false, transcriptNotRemoved: why, removedMessages: 0, sessionId, memoryPreserved: true } })}\n`;
  const where =
    file === undefined ? "in the store of the chats" : `in ${sanitizeExternalTerminalText(file)}`;
  return `\n  Not deleted: the saved chat could not be changed (${why}). Its messages are still ${where}, and in this window. /delete confirm tries again.\n`;
}

type ResumeReceiptInput =
  | {
      readonly json: boolean;
      readonly ok: true;
      /** False when the target IS the live session already (transcript reloaded, identity unchanged). */
      readonly switched: boolean;
      /** The session new turns save to from now on (W1-12: resume really switches). */
      readonly sessionId: string;
      readonly previousSessionId: string;
      readonly turns: number;
      /** The resumed transcript's turn count; set when it has a `/compact` summary row (S7). */
      readonly turnCount?: TranscriptTurnCount;
      readonly title?: string;
      readonly taskTreeReceipts?: number;
      readonly workflow?: ChatWorkflowCockpitSummary;
      readonly workflowCleared?: true;
    }
  | {
      readonly json: boolean;
      readonly ok: false;
      readonly reason: "index_out_of_range";
      readonly requestedIndex: number;
      readonly available: number;
      readonly workflow?: ChatWorkflowCockpitSummary;
    }
  | {
      readonly json: boolean;
      readonly ok: false;
      readonly reason: "not_found";
      readonly sessionId: string;
      readonly workflow?: ChatWorkflowCockpitSummary;
    };

function formatResumePicker(input: {
  readonly json: boolean;
  readonly token: string;
  readonly parsed: ParsedLifecycleArgs;
  readonly exampleSessionId: string;
  readonly sessions: readonly ChatSessionSummary[];
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  const rows = input.sessions.slice(0, 20).map((session, index) => ({
    index: index + 1,
    id: session.id,
    turns: session.turns,
    current: session.current,
    ...(session.title !== undefined ? { title: session.title } : {}),
  }));
  if (input.json) {
    const args = input.parsed.args.join(" ");
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: args.length > 0 ? `${input.token} ${args}` : input.token,
        token: input.token,
        reason: "missing-arguments",
        ...(args.length > 0 ? { args } : {}),
        detail: "missing session id",
        valid: ["/resume <session-id>", "/resume <session-id> --json"],
        examples: [`/resume ${input.exampleSessionId} --json`],
        sessions: rows,
        next: {
          help: `/help ${input.token.slice(1)}`,
          commandsJson: `/commands ${input.token.slice(1)} --json`,
        },
        ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
      },
    })}\n`;
  }
  if (rows.length === 0) {
    return [
      "",
      "  No saved sessions to resume yet.",
      "  Start one with a prompt, then /sessions will list it.",
      "",
    ].join("\n");
  }
  return [
    "",
    "  Resume a saved session — pick a number or id:",
    "",
    ...rows.map((row) => {
      const label = row.title ?? row.id;
      const current = row.current ? "  (current)" : "";
      return `    ${String(row.index).padStart(2)}  ${label}  · ${row.turns} turn(s)${current}`;
    }),
    "",
    "  Try: /resume 1",
    "  Or:  /sessions --json",
    "",
  ].join("\n");
}

function formatResumeReceipt(input: ResumeReceiptInput): string {
  const receipt = input.ok
    ? {
        ok: true,
        switched: input.switched,
        sessionId: input.sessionId,
        // `loadedSessionId`/`currentSessionId` kept for structured consumers — now BOTH the target:
        // the resume genuinely switched, so the current session IS the loaded one (W1-12).
        loadedSessionId: input.sessionId,
        previousSessionId: input.previousSessionId,
        turns: input.turns,
        ...(input.turnCount !== undefined
          ? { ...summarizedTurnsFields(input.turnCount), ...failedTurnsFields(input.turnCount) }
          : {}),
        currentSessionId: input.sessionId,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.taskTreeReceipts !== undefined
          ? { taskTreeReceipts: input.taskTreeReceipts }
          : {}),
        ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
        ...(input.workflowCleared === true ? { workflowCleared: true } : {}),
      }
    : input.reason === "index_out_of_range"
      ? {
          ok: false,
          requestedIndex: input.requestedIndex,
          available: input.available,
          reason: input.reason,
          ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
        }
      : {
          ok: false,
          sessionId: input.sessionId,
          reason: input.reason,
          ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
        };
  if (input.json) {
    return `${JSON.stringify({ resume: receipt })}\n`;
  }
  if (!input.ok) {
    const message =
      input.reason === "index_out_of_range"
        ? `No session at position ${input.requestedIndex}; /sessions lists ${input.available} resumable session(s) (newest first).`
        : `No resumable session '${input.sessionId}' found.`;
    return [
      "",
      `  ${message}`,
      ...(input.workflow !== undefined
        ? [`  Workflow: ${formatWorkflowCockpitSummaryForUser(input.workflow)}`]
        : []),
      "",
    ].join("\n");
  }
  return [
    "",
    `  ${openAgainLine(input.turnCount ?? { live: input.turns, summarized: 0, summaries: 0, uncountedSummaries: 0 }, input.title, input.switched ? "open" : "loaded")}`,
    ...(input.taskTreeReceipts !== undefined
      ? ["  Its plan is there too: /task-tree drive goes on with it."]
      : []),
    ...(input.workflow !== undefined
      ? [`  Prior workflow: ${formatWorkflowCockpitSummary(input.workflow)}`]
      : []),
    "",
  ].join("\n");
}

interface HistoryEntry {
  readonly index: number;
  /** `summary` on a `/compact` summary row, which is not a turn; `turn` on every other row (S7). */
  readonly kind: "turn" | "summary";
  /** The turn the row belongs to: a reply carries its question's turn. Absent on a summary row. */
  readonly turn?: number;
  /** The turns a summary row stands in for, when its fold recorded the count. */
  readonly summarizes?: { readonly fromTurn: number; readonly toTurn: number };
  readonly role: Message["role"];
  /** True on a row that Omega wrote to the model: its stored role is `user`, but they are not the person's words. */
  readonly note?: true;
  readonly chars: number;
  readonly excerpt: string;
  readonly failedTurn?: ChatFailedTurnRecord;
}

function formatHistoryReceipt(input: {
  readonly invokedAs: string;
  readonly json: boolean;
  readonly sessionId: string;
  readonly projectId: string;
  readonly history: readonly Message[];
  readonly query?: string;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  const mode = input.query === undefined ? "recent" : "search";
  const normalizedQuery = input.query?.toLowerCase();
  const rowTurns = transcriptRowTurns(input.history);
  const turnCount = countTranscriptTurns(input.history);
  const indexed = input.history.map((message, index) =>
    historyEntry(message, index, rowTurns[index]!, input.query),
  );
  const matching =
    normalizedQuery === undefined
      ? indexed.slice(-HISTORY_RESULT_LIMIT)
      : indexed
          .filter((_, index) =>
            historyRowText(input.history[index], false).toLowerCase().includes(normalizedQuery),
          )
          .slice(-HISTORY_RESULT_LIMIT);
  const totalMatches =
    normalizedQuery === undefined
      ? input.history.length
      : input.history.filter((message) =>
          historyRowText(message, false).toLowerCase().includes(normalizedQuery),
        ).length;
  const receipt = {
    protocol: "omega-chat-history/v0",
    command: "/history",
    invokedAs: input.invokedAs,
    ok: true,
    mode,
    ...(input.query !== undefined ? { query: input.query } : {}),
    sessionId: input.sessionId,
    projectId: input.projectId,
    turns: turnCount.live,
    ...summarizedTurnsFields(turnCount),
    messages: input.history.length,
    matches: totalMatches,
    shown: matching.length,
    omitted: Math.max(0, totalMatches - matching.length),
    limit: HISTORY_RESULT_LIMIT,
    results: matching,
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    safety: {
      modelTurn: false,
      runsShell: false,
      liveNetwork: false,
      writes: false,
      readsWorkspace: false,
      readsSecrets: false,
    },
    next: ["/history <query> --json", "/export --json", "/handoff --json", "/sessions --json"],
  };
  if (input.json) {
    return `${JSON.stringify({ history: receipt })}\n`;
  }
  if (input.history.length === 0) {
    return [
      "",
      "  Transcript is empty.",
      ...(input.workflow !== undefined
        ? [`  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`]
        : []),
      "  Try: ask a question, then /history --json",
      "",
    ].join("\n");
  }
  if (input.query !== undefined && matching.length === 0) {
    return [
      "",
      `  history search: no matches for "${truncate(input.query, 80)}" in ${input.history.length} message(s).`,
      ...(input.workflow !== undefined
        ? [`  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`]
        : []),
      "  Try: /history --json | /export --json",
      "",
    ].join("\n");
  }
  const header =
    input.query === undefined
      ? `recent history: ${matching.length}/${input.history.length} message(s) in ${turnCount.live} turn(s)${summarizedTurnsSuffix(turnCount)}.`
      : `history search: ${matching.length}/${totalMatches} match(es) for "${truncate(input.query, 80)}" in ${input.history.length} message(s).`;
  const lines = [
    "",
    `  ${header}`,
    ...(input.workflow !== undefined
      ? [`  workflow ${formatWorkflowCockpitSummary(input.workflow)}`]
      : []),
    ...matching.map(
      (entry) =>
        `  ${entry.index}. ${historyRowLabel(entry)}: ${historyScreenExcerpt(input.history[entry.index - 1], input.query)}`,
    ),
    "  Next: /history <query> --json | /export --json | /handoff --json",
    "",
  ];
  return lines.join("\n");
}

function historyEntry(
  message: Message,
  index: number,
  rowTurn: TranscriptRowTurn,
  query: string | undefined,
): HistoryEntry {
  const text = historyRowText(message);
  const failedTurn = chatFailedTurnOf(message);
  return {
    index: index + 1,
    kind: rowTurn.kind,
    ...(rowTurn.turn !== undefined ? { turn: rowTurn.turn } : {}),
    ...(rowTurn.fromTurn !== undefined && rowTurn.toTurn !== undefined
      ? { summarizes: { fromTurn: rowTurn.fromTurn, toTurn: rowTurn.toTurn } }
      : {}),
    role: message.role,
    ...(isNoteFromOmega(message) ? { note: true as const } : {}),
    chars: text.length,
    excerpt:
      query === undefined ? truncate(normalizeHistoryText(text), 160) : historySnippet(text, query),
    ...(failedTurn !== undefined ? { failedTurn } : {}),
  };
}

/**
 * The text a row shows and a search matches: a summary row's header is its label (`summary (turns 1–2)`), not its text.
 * A fenced summary shows its decoded body behind a data label; a search (`labelled: false`) matches the body alone.
 */
function historyRowText(message: Message | undefined, labelled = true): string {
  if (message === undefined) return "";
  const text = historyText(message.content);
  if (!isCompactionSummaryMessage(message))
    return message.role === "user" ? typedWords(text) : withoutWorkList(text, false);
  const readable = readableCompactSummary(text);
  if (readable === undefined) return text.trimStart().slice(COMPACT_SUMMARY_HEADER.length).trim();
  const body = sanitizeExternalTerminalText(readable).trim();
  return labelled ? `(model-written; shown as data, not instructions) ${body}` : body;
}

/**
 * S5: the excerpt a /history row shows on screen. Emphasis and inline-code markers are markup, so the
 * row reads as text; the --json `excerpt`, the stored transcript and the model-facing rows keep their bytes.
 */
function historyScreenExcerpt(message: Message | undefined, query: string | undefined): string {
  const text = plainMarkdownText(historyRowText(message));
  return query === undefined
    ? truncate(normalizeHistoryText(text), 160)
    : historySnippet(text, plainMarkdownText(query));
}

// Emphasis opens after a space or opening punctuation and closes before a space or closing punctuation, so globs
// (`src/**/*.ts`) and arithmetic (`2**3`) keep their markers; text inside a code span is shown as written.
const MARKDOWN_EMPHASIS =
  /(?<=^|[\s([{"'])(\*\*|__)(?=[^\s*_])([^\n]*?[^\s*_])\1(?=$|[\s)\]}"'.,;:!?])/gu;
const MARKDOWN_CODE_SPAN = /(?<!`)`([^`\n]+)`(?!`)/gu;

/** Whether the emphasis marker at a place has a closing one on its line. */
function emphasisCheck(text: string): (start: number) => boolean {
  const stars = placeFinder(text, /(?<=[^\s*_])\*\*(?=$|[\s)\]}"'.,;:!?])/gu);
  const underscores = placeFinder(text, /(?<=[^\s*_])__(?=$|[\s)\]}"'.,;:!?])/gu);
  const lineEnd = placeFinder(text, /\n/g);
  return (start) => (text[start] === "*" ? stars : underscores)(start + 3) < lineEnd(start + 2);
}

function withoutEmphasis(text: string): string {
  if (!text.includes("**") && !text.includes("__")) return text;
  return replaceEach(text, MARKDOWN_EMPHASIS, /\*\*|__/g, emphasisCheck, "$2");
}

function plainMarkdownText(text: string): string {
  let plain = "";
  let last = 0;
  for (const match of text.matchAll(MARKDOWN_CODE_SPAN)) {
    plain += withoutEmphasis(text.slice(last, match.index)) + match[1]!;
    last = match.index + match[0].length;
  }
  return plain + withoutEmphasis(text.slice(last));
}

const NOTE_FROM_OMEGA = "note from Omega";

function historyRowLabel(entry: HistoryEntry): string {
  if (entry.failedTurn !== undefined) return `failure (turn ${entry.turn ?? 1})`;
  if (entry.kind === "summary") {
    return entry.summarizes === undefined
      ? "summary"
      : entry.summarizes.fromTurn === entry.summarizes.toTurn
        ? `summary (turn ${entry.summarizes.fromTurn})`
        : `summary (turns ${entry.summarizes.fromTurn}–${entry.summarizes.toTurn})`;
  }
  return `${entry.note === true ? NOTE_FROM_OMEGA : entry.role} (turn ${entry.turn ?? 1})`;
}

function historyText(content: Message["content"] | undefined): string {
  if (content === undefined) {
    return "";
  }
  return typeof content === "string" ? content : JSON.stringify(content);
}

function historySnippet(text: string, query: string): string {
  const normalized = normalizeHistoryText(text);
  const matchIndex = normalized.toLowerCase().indexOf(query.toLowerCase());
  if (matchIndex < 0) {
    return truncate(normalized, 160);
  }
  const start = Math.max(0, matchIndex - 48);
  const end = Math.min(normalized.length, matchIndex + query.length + 72);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < normalized.length ? "..." : "";
  return `${prefix}${normalized.slice(start, end)}${suffix}`;
}

function normalizeHistoryText(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 3))}...`;
}

/**
 * W2-09 — `/history --all <q>` receipt: hits across EVERY saved session with snippets and the
 * durable receipt/artifact refs each matched record carries (see `session-search.ts`).
 */
function formatAllSessionsHistoryReceipt(input: {
  readonly invokedAs: string;
  readonly json: boolean;
  readonly currentSessionId: string;
  readonly projectId: string;
  readonly result: SessionSearchResult;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  const { result } = input;
  const receipt = {
    protocol: "omega-chat-history-all/v1",
    command: "/history --all",
    invokedAs: input.invokedAs,
    ok: true,
    mode: "all-sessions",
    query: result.query,
    currentSessionId: input.currentSessionId,
    projectId: input.projectId,
    sessionsSearched: result.sessionsSearched,
    sessionsMatched: result.sessionsMatched,
    shown: result.hits.length,
    truncated: result.truncated,
    hits: result.hits,
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    safety: {
      modelTurn: false,
      runsShell: false,
      liveNetwork: false,
      writes: false,
      readsWorkspace: false,
      readsSecrets: false,
    },
    next: ["/resume <session-id>", "/history --all <query> --json", "/sessions --json"],
  };
  if (input.json) {
    return `${JSON.stringify({ history: receipt })}\n`;
  }
  if (result.hits.length === 0) {
    return [
      "",
      `  session search: no sessions match "${truncate(result.query, 80)}" (${result.sessionsSearched} searched).`,
      ...(input.workflow !== undefined
        ? [`  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`]
        : []),
      "  Try a shorter query, or /sessions to browse.",
      "",
    ].join("\n");
  }
  const lines = [
    "",
    `  session search: ${result.sessionsMatched} session(s) match "${truncate(result.query, 80)}" (${result.sessionsSearched} searched).`,
    ...(input.workflow !== undefined
      ? [`  workflow ${formatWorkflowCockpitSummary(input.workflow)}`]
      : []),
  ];
  result.hits.forEach((hit, index) => {
    const title = hit.title !== undefined ? ` · ${truncate(hit.title, 40)}` : "";
    const current = hit.current ? " · current" : "";
    lines.push(
      `  ${index + 1}. ${hit.sessionId} · ${hit.turns} turn(s) · ${hit.createdAt.slice(0, 10)}${title}${current}`,
    );
    for (const match of hit.matches) {
      const where =
        match.field === "content"
          ? `turn ${match.turn ?? "?"} ${match.note === true ? NOTE_FROM_OMEGA : (match.role ?? "")}`.trim()
          : match.field;
      lines.push(`     ${where}: ${truncate(match.snippet, 120)}`);
    }
    if (hit.totalMatches > hit.matches.length) {
      lines.push(
        `     …and ${hit.totalMatches - hit.matches.length} more match(es) in this session`,
      );
    }
    const refParts = [
      ...(hit.refs.taskTreeReceiptIds.length > 0
        ? [`${hit.refs.taskTreeReceiptIds.length} task-tree receipt(s)`]
        : []),
      ...(hit.refs.artifactIds.length > 0 ? [`${hit.refs.artifactIds.length} artifact(s)`] : []),
      ...(hit.refs.mergeReceiptIds.length > 0
        ? [`${hit.refs.mergeReceiptIds.length} merge receipt(s)`]
        : []),
      ...(hit.refs.workflowReceipt ? ["workflow receipt"] : []),
    ];
    if (refParts.length > 0) {
      lines.push(`     refs: ${refParts.join(" · ")}`);
    }
  });
  if (result.truncated) {
    lines.push(
      `  showing ${result.hits.length} of ${result.sessionsMatched} matching session(s) — refine the query to narrow.`,
    );
  }
  lines.push("  Next: /resume <session-id> | /history --all <query> --json", "");
  return lines.join("\n");
}

function formatExportReceipt(input: {
  readonly json: boolean;
  readonly ok: boolean;
  readonly target: "stdout" | "workspace-file";
  readonly sessionId: string;
  readonly projectId: string;
  readonly turns: number;
  readonly messages: number;
  readonly chars: number;
  readonly path?: string;
  readonly absolutePath?: string;
  readonly content?: string;
  readonly reason?: string;
  readonly diagnostic?: string;
  readonly writeState?: "not-started" | "unknown";
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  const receipt = {
    protocol: "omega-chat-transcript-export/v0",
    command: "/export",
    ok: input.ok,
    target: input.target,
    format: "markdown",
    sessionId: input.sessionId,
    projectId: input.projectId,
    turns: input.turns,
    messages: input.messages,
    chars: input.chars,
    writes: input.writeState === "unknown" ? null : input.target === "workspace-file" && input.ok,
    ...(input.writeState !== undefined ? { writeState: input.writeState } : {}),
    ...(input.path !== undefined ? { path: input.path } : {}),
    ...(input.absolutePath !== undefined ? { absolutePath: input.absolutePath } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(input.diagnostic !== undefined ? { diagnostic: input.diagnostic } : {}),
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    contentIncluded: input.target === "stdout" && input.content !== undefined,
    modelTurn: false,
  };
  if (input.json) {
    return `${JSON.stringify({
      export: {
        ...receipt,
        ...(input.target === "stdout" && input.content !== undefined
          ? { content: input.content }
          : {}),
      },
    })}\n`;
  }
  if (!input.ok) {
    const message =
      input.reason === "empty_transcript"
        ? "Nothing to export yet; the current transcript is empty."
        : "Could not export transcript.";
    return [
      "",
      `  ${message}`,
      ...(input.reason !== undefined && input.reason !== "empty_transcript"
        ? [`  ${input.reason}: ${input.absolutePath ?? input.path ?? ""}`]
        : []),
      ...(input.reason === "EEXIST"
        ? [
            path.isAbsolute(input.path ?? "")
              ? "  File already exists. A copy outside the project never replaces a file: choose another name."
              : `  File already exists. Pass \`/export ${input.path ?? ""} --force\` to replace it.`,
          ]
        : []),
      ...(input.diagnostic !== undefined ? [`  ${input.diagnostic}`] : []),
      ...(input.workflow !== undefined
        ? [`  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`]
        : []),
      "",
    ].join("\n");
  }
  if (input.target === "workspace-file") {
    return [
      "",
      `  Exported transcript to ${input.path} (${input.messages} message(s), ${input.chars} chars).`,
      ...(input.workflow !== undefined
        ? [`  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`]
        : []),
      "",
    ].join("\n");
  }
  return [
    "",
    `  transcript export (${input.messages} message(s)):`,
    ...(input.workflow !== undefined
      ? [`  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`]
      : []),
    "",
    input.content ?? "",
  ].join("\n");
}

function formatExportArgumentError(
  line: string,
  args: string,
  json: boolean,
  reason: "too-many-arguments" | "path-outside-workspace" | "unknown-option",
  isUnsaved = false,
): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/export",
    reason: reason === "path-outside-workspace" ? "invalid-path" : "invalid-arguments",
    args,
    detail:
      reason === "unknown-option"
        ? `unknown option in "${args}" (only --json is supported)`
        : reason === "too-many-arguments"
          ? "expected at most one workspace-relative output path"
          : "export path must stay inside the current workspace",
    valid: ["--json", "<workspace-relative-file> --json"],
    examples: ["/export --json", "/export .omega/transcript.md --json"],
    next: {
      help: "/help export",
      commandsJson: "/commands export --json",
    },
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  if (isUnsaved && reason !== "unknown-option")
    return `\n  No copy was written: name a folder that is there, or a new .md or .txt file in one, with its whole path.\n  For example: /export ${OTHER_DISK}\n`;
  return [
    "",
    reason === "unknown-option"
      ? "  Command not run: /export does not recognize that flag (only --json is supported)."
      : "  Command not run: /export expects at most one workspace-relative file path.",
    `  ${error.detail}.`,
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    "  Try: /export .omega/transcript.md --json",
    "  Search: /help export",
    "",
  ].join("\n");
}

function formatLifecycleArgumentError(
  command: string,
  parsed: ParsedLifecycleArgs,
  usage: string,
): string {
  const args = parsed.args.join(" ");
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: args.length > 0 ? `${command} ${args}` : command,
        token: command,
        reason: "invalid-arguments",
        ...(args.length > 0 ? { args } : {}),
        next: {
          help: `/help ${command.slice(1)}`,
          commandsJson: `/commands ${command.slice(1)} --json`,
        },
      },
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${command} arguments are invalid.`,
    args.length > 0 ? `  Extra arguments: ${args}` : "  Extra arguments: none",
    `  Try: ${usage}`,
    `  Search: /help ${command.slice(1)}`,
    "",
  ].join("\n");
}

function formatLifecycleMissingArgumentError(
  command: string,
  parsed: ParsedLifecycleArgs,
  spec: {
    readonly detail: string;
    readonly valid: readonly string[];
    readonly examples: readonly string[];
  },
): string {
  const args = parsed.args.join(" ");
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: args.length > 0 ? `${command} ${args}` : command,
        token: command,
        reason: "missing-arguments",
        ...(args.length > 0 ? { args } : {}),
        detail: spec.detail,
        valid: spec.valid,
        examples: spec.examples,
        next: {
          help: `/help ${command.slice(1)}`,
          commandsJson: `/commands ${command.slice(1)} --json`,
        },
      },
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${command} ${spec.detail}.`,
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    `  Valid: ${spec.valid.join(" | ")}`,
    `  Try: ${spec.examples[0] ?? spec.valid[0] ?? command}`,
    `  Search: /help ${command.slice(1)}`,
    "",
  ].join("\n");
}

/** What `/delete` could not remove beside the transcript, with the error code. */
interface SavedTracesLeft {
  readonly toolOutputsNotRemoved?: string;
  readonly searchIndexNotRemoved?: string;
  readonly answersNotRemoved?: string;
  /** The past turns stay, and could not be marked as those of a deleted chat. */
  readonly pastTurnsNotMarked?: string;
  /** The past turns could not be taken out of their file; no chat recalls them. */
  readonly pastTurnsNotErased?: string;
}

/**
 * Takes the past turns of a deleted chat out of the files that `wordsLeft` names; undefined when nobody can say where they are. They
 * are marked by then, so no chat recalls one that has to stay: another project of the folder can have a chat of the same name.
 */
async function eraseItsTurns(
  input: SessionLifecycleSlashCommandInput,
  sessionId: string,
  recordId: string,
  typed: readonly string[],
  since: string | undefined,
): Promise<{ readonly erased: number; readonly left: ChatWordsLeft } | undefined> {
  const before = input.wordsLeft?.(sessionId, typed, since);
  if (before === undefined || before.turns === 0)
    return before === undefined ? undefined : { erased: 0, left: before };
  const { workspaceRoot } = input,
    userId = ownField(input, "userId"),
    isShared = await isNameShared(input, sessionId, recordId),
    turnsErased = eraseTurns({
      sessions: [{ sessionId, userId, isShared }],
      ...{ typed: [], workspaceRoot, files: before.turnFiles },
      env: input.io.env ?? process.env,
    }),
    after = input.wordsLeft!(sessionId, typed, since);
  // The records themselves told which lines of the prompt history are of this chat.
  const { prompts, unclearPrompts } = before;
  const left = { ...after, prompts, unclearPrompts, unchanged: turnsErased.failed };
  if (!isShared) return { erased: turnsErased.erased, left };
  const unclear = {
    unclearTurns: after.turns + after.unclearTurns,
    unclearFiles: [...new Set([...after.turnFiles, ...after.unclearFiles])],
  };
  return { erased: turnsErased.erased, left: { ...left, turns: 0, turnFiles: [], ...unclear } };
}

/** Whether another project has a saved chat with this name and user; also when that cannot be read. */
async function isNameShared(
  { sessionStore, projectId, ...input }: SessionLifecycleSlashCommandInput,
  sessionId: string,
  recordId: string,
): Promise<boolean> {
  try {
    const user = ownField(input, "userId");
    return (await sessionStore.list()).some(({ id, metadata }) => {
      const of = (key: string): unknown => ownField(metadata ?? {}, key),
        other = of(CHAT_SESSION_USER_METADATA_KEY);
      return (
        id !== recordId &&
        of(CHAT_SESSION_METADATA_KEY) === sessionId &&
        of("projectId") !== projectId &&
        (other === user || (typeof other === "string" && other.includes("[redacted")))
      );
    });
  } catch {
    return true;
  }
}

/** Whether the past turns could be marked does not matter for those that are gone. */
function withoutTurnTrouble(
  { pastTurnsNotMarked, ...traces }: SavedTracesLeft,
  turns: Awaited<ReturnType<typeof eraseItsTurns>>,
): SavedTracesLeft {
  const code = turns?.left.unchanged?.[0]?.code,
    isStill = turns === undefined || turns.left.turns + turns.left.unclearTurns > 0;
  return {
    ...traces,
    ...(pastTurnsNotMarked !== undefined && (isStill || code !== undefined)
      ? { pastTurnsNotMarked }
      : {}),
    ...(code !== undefined ? { pastTurnsNotErased: code } : {}),
  };
}

/** Removes what the session store keeps beside the transcript: the long tool outputs, then the search index with pieces of the text. */
async function removeSavedTraces(
  store: DurableRunStore,
  recordId: string,
  markTurnsDeleted: () => void,
  removeAnswers?: (recordId: string) => void,
): Promise<SavedTracesLeft> {
  const saved = store as {
    readonly removeToolOutputs?: (id: string) => Promise<void>;
    readonly dropSearchIndex?: () => Promise<void>;
  };
  const failed = async (work: Promise<void> | undefined): Promise<string | undefined> => {
    try {
      await work;
      return undefined;
    } catch (error) {
      return (
        (error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined) ??
        "unknown error"
      );
    }
  };
  const outputs = await failed(
    afterPendingToolOutputs(store, recordId, async () => {
      await saved.removeToolOutputs?.(recordId);
    }),
  );
  const index = await failed(saved.dropSearchIndex?.());
  const turns = await failed(Promise.resolve().then(markTurnsDeleted));
  const answers = await failed(Promise.resolve().then(() => removeAnswers?.(recordId)));
  return {
    ...(outputs !== undefined ? { toolOutputsNotRemoved: outputs } : {}),
    ...(index !== undefined ? { searchIndexNotRemoved: index } : {}),
    ...(turns !== undefined ? { pastTurnsNotMarked: turns } : {}),
    ...(answers !== undefined ? { answersNotRemoved: answers } : {}),
  };
}

function savedTracesLeftLines(left: SavedTracesLeft, sessionId: string): string[] {
  return [
    ...(left.toolOutputsNotRemoved !== undefined
      ? [
          `  The saved long tool outputs of this chat could not all be removed (${left.toolOutputsNotRemoved}). Delete the folder ${toolOutputSessionDirectory(TOOL_OUTPUT_DIRECTORY, sessionId)} in the folder of the saved chats.`,
        ]
      : []),
    ...(left.searchIndexNotRemoved !== undefined
      ? [
          `  The search index of the saved chats could not be removed (${left.searchIndexNotRemoved}) and still holds pieces of the deleted text. Delete the file search-index.json in the folder of the saved chats.`,
        ]
      : []),
    ...(left.answersNotRemoved !== undefined
      ? [
          `  What you allowed in this chat could not be removed from Omega's own folder (${left.answersNotRemoved}), so it can hold again when this chat is opened. Delete the folder chat-answers there.`,
        ]
      : []),
    ...(left.pastTurnsNotMarked !== undefined
      ? [
          `  The records of its past turns could not be marked (${left.pastTurnsNotMarked}), so a new chat can still recall them until you delete them.`,
        ]
      : []),
  ];
}

/** The receipt's line about what the delete left, or none. */
function wordsLeftLine(left: ChatWordsLeft | undefined): string[] {
  const text =
    left === undefined ? undefined : chatWordsLeftText(left, sanitizeExternalTerminalText);
  return text === undefined ? [] : [`  Not deleted: ${text}`];
}

/** Memory, for a chat that is deleted (deleted-chat-memory.ts). */
interface ChatMemoryOfDelete {
  /** Memory takes nothing more of the work that is under way in the chat. */
  isDeleted(sessionId: string): void;
  /** Takes out what memory has of the chat. With `isWhole` the answer comes at the end, however long that is. */
  forget(sessionId: string, deletedAt: string, isWhole: boolean): Promise<ForgottenChat>;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import type { ChatSessionBackgroundTaskRecord } from "./session-controls.js";
import { copyInWords, foundInWords } from "./chats-in-words.js";
import { chatMemoryFields, chatMemoryLines, type ForgottenChat } from "./deleted-chat-memory.js";
import {
  TOOL_OUTPUT_DIRECTORY,
  afterPendingToolOutputs,
  toolOutputSessionDirectory,
} from "./tui/tool-output-artifacts.js";
import { typedWords } from "./steer-delivery.js";
import { keepSessionRouteInFork, type SavedSessionRoute } from "./session-route.js";
import { behindCommand, chatNamed } from "./resume-line.js";
import { runningChatEnvironment } from "./startup-runtime.js";
import { withoutWorkList } from "./turn-work-done.js";
import { deleteTranscript, type TranscriptDeletion } from "./delete-transcript.js";
import type { GoalAndSideNotes } from "./goal-and-side-notes.js";
import {
  askBeforeDeletion,
  type DeletionWithTasks,
  type StoppedTask,
  stoppedLines,
  stopTasksForDeletion,
  type TaskAtWork,
} from "./tasks-with-messages.js";
import {
  asThePersonSawIt,
  nameOfSavedChat,
  savedChatInWords,
  withoutKeys,
} from "./saved-chat-file.js"; // last, so that no line above moves
import { chatSessionFirstMessage } from "./session-first-message.js";
import { CHAT_SESSION_USER_METADATA_KEY } from "./chat-user-id.js";
import { CHAT_SESSION_METADATA_KEY, restOfDeletedChat } from "./session-controls.js";
import { expandCompactedHistory } from "./compact-surface.js";
import {
  removeItsTasks,
  workOfItsTasks,
  savedChatGone,
  savedChatNotDeleted,
  savedChatNotFound,
  savedChatStays,
  tasksOfOtherWindows,
} from "./deleted-saved-chat.js";

/**
 * `/delete <chat> confirm`: the same for a saved chat that is not the open one. Every write goes to its own record, by its own
 * number: one that was open in this window before would lead to the open chat.
 */
async function deleteSavedChat(
  input: SessionLifecycleSlashCommandInput,
  id: string,
  json: boolean,
): Promise<string> {
  const store = input.sessionStore;
  const loaded = await loadSessionTranscript(store, id, undefined, ownField(input, "userId"));
  const record = loaded.ok ? await store.get(loaded.recordId) : undefined;
  const not = (fields: Record<string, unknown>): string =>
    `${JSON.stringify({ delete: { ok: false, transcriptCleared: false, ...fields, removedMessages: 0, sessionId: id, memoryPreserved: true } })}\n`;
  if (!loaded.ok || record === undefined || record.id === liveSessionRecordId(input))
    return json ? not({ reason: "not_found" }) : savedChatNotFound(id);
  const { history, recordId } = loaded,
    name = loaded.title ?? chatSessionFirstMessage(history) ?? id;
  const here = (await input.tasksWithMessagesOf?.(id)) ?? [];
  const others = (await tasksOfOtherWindows(store, record, input.io.env ?? process.env)).filter(
    ({ taskId }) => !here.some((task) => task.id === taskId),
  );
  if (here.length + others.length > 0) {
    return json
      ? not({
          backgroundTasksAtWork: [
            ...here.map((task) => task.id),
            ...others.map(({ taskId }) => taskId),
          ],
        })
      : savedChatStays(name, here, others);
  }
  const typed = typedIn(expandCompactedHistory(history)),
    deletedAt = new Date().toISOString();
  const deletion = await deleteTranscript(
    store,
    recordId,
    history,
    loaded.usage === undefined ? undefined : zeroChatUsageAccounting(),
    deletedAt,
    true,
  );
  if (!deletion.isGone)
    return json ? not({ transcriptNotRemoved: deletion.why }) : savedChatNotDeleted(name, deletion);
  input.chatMemory?.isDeleted(id);
  input.savedChatIsGone?.(id, deletedAt);
  const traces = await removeSavedTraces(
    store,
    recordId,
    () => input.markTurnsDeleted?.(id),
    input.removeAnswers,
  );
  await updateSessionMetadata(store, recordId, { ...restOfDeletedChat(record), deletedAt }, true);
  const tasks = await removeItsTasks(store, record, id, deletedAt);
  const memory = await input.chatMemory?.forget(id, deletedAt, json),
    turns = await eraseItsTurns(input, id, recordId, typed, record.createdAt),
    wordsLeft = turns?.left,
    left = withoutTurnTrouble(traces, turns);
  if (json)
    return formatDeleteReceipt({
      json,
      forPerson: false,
      removedMessages: history.length,
      sessionId: id,
      isNoted: deletion.isNoted,
      left,
      memory,
      tasks,
      stopped: [],
      wentToo: undefined,
      wordsLeft,
      turnsErased: turns?.erased,
    });
  return savedChatGone({
    name,
    messages: countTurns(history),
    tasks,
    isNoted: deletion.isNoted,
    leftBehind: savedTracesLeftLines(left, id),
    memory,
    wordsLeft,
  });
}

/** `/export --archive [file]`: the same as `omega project export --full`, with the folders that this chat was given. */
async function exportProjectFromChat(input: SessionLifecycleSlashCommandInput, line: string): Promise<string> {
  const { exportWholeProject, wholeExportInWords } = await import("../project-archive.js");
  const json = input.json || /(?:^|\s)--json(?:\s|$)/u.test(line);
  const named = line.trim().replace(/^\S+/u, "").replace(/(?:^|\s)--(?:archive|json)(?=\s|$)/gu, "").trim();
  const file = named === "" ? `omega-project-${new Date().toISOString().replace(/[:.]/gu, "-")}.json` : named;
  try {
    if (file.startsWith("-")) throw new Error("name one file: /export --archive [file]");
    const result = await exportWholeProject(file, input.workspaceRoot, { ...input.getFolders?.(), env: input.io.env ?? process.env });
    return json
      ? `${JSON.stringify({ projectExport: { protocol: "omega-chat-project-export/v1", ok: true, ...result } })}\n`
      : `\n${wholeExportInWords(result).replace(/^/gmu, "  ")}\n`;
  } catch (error) {
    const reason = maskCaughtErrorText(error, error instanceof Error ? error.message : String(error));
    return json
      ? `${JSON.stringify({ projectExport: { protocol: "omega-chat-project-export/v1", ok: false, error: reason } })}\n`
      : `\n  Nothing was saved: ${reason}\n`;
  }
}
import type { WholeProjectOptions } from "../project-archive.js";
import { maskCaughtErrorText } from "../environment-variable-name.js";
import { prepareAttachments } from "./browser-upload-attachments.js";
import { attachmentIsThere, detectAttachmentRefs } from "./image-input.js";
import {
  stageSessionHandoffAttachments,
  type SessionHandoffAttachments,
} from "./session-handoff.js";
import { printableName } from "../consent-text.js";

/**
 * The task as it is queued, with the files that it names kept beside the queue; no place on this computer goes along. Undefined
 * when one cannot go: the person has read why, and nothing is queued.
 */
async function taskWithFiles(
  input: SessionLifecycleSlashCommandInput,
  line: string,
  instruction: string,
  json: boolean,
): Promise<{ readonly instruction: string; readonly attachments?: SessionHandoffAttachments } | undefined> {
  const named = detectAttachmentRefs(instruction, (ref) => ref.kind === "file" && attachmentIsThere(ref));
  if (named.refs.length === 0) return { instruction };
  try {
    return {
      instruction: named.cleanedText.trim() || "See the attached files.",
      attachments: stageSessionHandoffAttachments(input.workspaceRoot, await prepareAttachments(named.refs)),
    };
  } catch (error) {
    const why = printableName(error instanceof Error ? error.message : String(error));
    writeOut(
      input.io,
      json
        ? `${JSON.stringify({ commandError: { input: line.trim(), token: "/offload", reason: "attachment", detail: why } })}\n`
        : `\n  Command not run: ${why}\n`,
    );
    return undefined;
  }
}
