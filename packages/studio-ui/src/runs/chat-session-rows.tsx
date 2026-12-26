// The saved `omega chat` sessions on the Runs page. Under omega serve the run list read with include=chat
// (studio chat-session-runs.ts) also holds the project's saved chat sessions, each a run list item with chatSession: kind
// chat, source cli, its user turns and the command that reopens it, the numbers `omega runs list` prints. Such a row is
// read-only: it has no run detail, checkpoints, totals or review queue here, so it opens nothing and has no actions menu;
// it shows the command that reopens the session in a terminal.
import type { ReactElement } from "react";
import { isStudioChatSessionRun, STUDIO_RUN_LIST_INCLUDE_CHAT, type StudioChatSessionRunListItem, type StudioClient, type StudioRunListItem, type StudioRunListPage, type StudioRunListQuery } from "@omega/studio-protocol/client";
import { relativeTime } from "../annotation-queues/run-words.js";

export { isStudioChatSessionRun };

/**
 * The Runs page's list read: the filters and paging of listRuns, with the saved omega chat sessions asked for too. They have no
 * agent and no model, and the server does not hold them to a time, so with one of those filters on they are not asked for.
 */
export function listRunsWithChatSessions(api: StudioClient, query: StudioRunListQuery): Promise<StudioRunListPage> {
  const { since, until, entry, model } = query;
  return api.listRuns([since, until, entry, model].some((part) => part !== undefined) ? query : { ...query, include: STUDIO_RUN_LIST_INCLUDE_CHAT });
}

/** The same read without the chat sessions, for who opened a shared link: the terminal chats are not theirs to see. */
export function listRunsOnly(api: StudioClient, query: Parameters<typeof listRunsWithChatSessions>[1]): Promise<StudioRunListPage> {
  return api.listRuns(query);
}

/** The runs Studio holds, without the chat sessions: the ones each per-run read (titles, totals, branches) is for. */
export function studioRuns(rows: readonly StudioRunListItem[]): readonly StudioRunListItem[] {
  return rows.some(isStudioChatSessionRun) ? rows.filter((run) => !isStudioChatSessionRun(run)) : rows;
}

/** "1 turn", "3 turns": the count `omega runs list` prints for the session. */
export function chatTurnsWords(turns: number): string {
  return `${turns} ${turns === 1 ? "turn" : "turns"}`;
}

/** One saved omega chat session in the list: what it is, when it started, its turns and the command that reopens it. */
export function ChatSessionRow({ run }: { readonly run: StudioChatSessionRunListItem }): ReactElement {
  const session = run.chatSession;
  return <li className="runs-item runs-chat-item" data-testid="runs-chat-row" data-run-id={run.id}>
    <div className="preset-row runs-row runs-chat-row">
      <span className="preset-row-name" data-testid="runs-chat-title">omega chat session</span>
      <span className="runs-row-meta">
        <span className="quiet preset-row-detail" data-testid="runs-chat-meta">Chat from the CLI · <time dateTime={run.createdAt} title={run.createdAt.replace("T", " ").replace(/\.\d+Z$/, " UTC")}>{relativeTime(run.createdAt)}</time> · {chatTurnsWords(session.turns)}</span>
        <span className="quiet preset-row-detail" data-testid="runs-chat-open">Open it in a terminal: <code>{session.command}</code></span>
      </span>
    </div>
  </li>;
}
