// Home's three lists (STUDIO-10X §6.2): Waiting for you (only when something waits; each row opens the conversation
// with its decision in front; below them, quietly, the questions that a cut-off run took along, with the reason), Recent conversations (the five newest, titled as conversation-title.ts says: a name of
// their own, else what was asked; never an id) and Needs attention
// (only when an agent did not load or cannot run here; collapsed, with the server's words and its fix). While the page
// cannot reach omega dev (`live` false), a row keeps its words and opens nothing (calm rule 5).

import type { ReactElement } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { Icon } from "../icons/icons.js";
import { decisionLink } from "../interrupts/WaitingBadge.js";
import { waitingQuestion } from "../interrupts/decision-words.js";
import { routeHash } from "../router/routes.js";
import { StatusMark } from "../run/StatusMark.js";
import { plural, relativeTime, titleOf, waitingWhat, withdrawnWhat, type AttentionItem, type RecentRow } from "./home-model.js";
import { EntryMetadata } from "./EntryMetadata.js";
import { countWords } from "../threads/rail-turns.js";

export function WaitingSection({ items, withdrawn = [], agentOf, titleOfThread, now, live = true }: {
  readonly items: readonly StudioInterrupt[];
  /** Questions nobody can answer any more (withdrawn-questions.ts), each with why. */
  readonly withdrawn?: readonly { readonly item: StudioInterrupt; readonly why: string }[] | undefined;
  readonly agentOf: (entryId: string | null) => string;
  readonly titleOfThread: (threadId: string | null) => string | undefined;
  readonly now: number;
  readonly live?: boolean;
  /** Accepted from Home (the change stream's first snapshot); the section's words do not change with it. */
  readonly known?: boolean | undefined;
}): ReactElement | null {
  const shared = onSharedLink(useOptionalConnection()?.connection.info); if (items.length === 0 && withdrawn.length === 0) return null; // It waits for the person at the machine, not for who opened a shared link.
  // One row per conversation: its questions count together and the row opens the first (oldest) one.
  const groups = new Map<string, StudioInterrupt[]>();
  // A run outside any conversation is its own: its questions group by run.
  const keyOf = (item: StudioInterrupt) => item.threadId ?? `run:${item.runId}`;
  for (const item of items) groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), item]);
  const rows = [...groups.values()].map((group) => ({ item: [...group].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]!, count: group.length }));
  return (
    <section className="home-section" aria-labelledby="home-waiting" data-testid="home-waiting">
      <h2 id="home-waiting" className="home-section-title">{items.length === 0 ? "Withdrawn questions" : shared ? "Waiting for an answer" : "Waiting for you"}</h2>
      <ul className="home-rows" data-density="content">
        {rows.map(({ item, count }) => {
          const title = titleOfThread(item.threadId);
          const question = count > 1 ? undefined : waitingQuestion(item);
          const words = (
            <>
              <Icon name="hand" />
              <span className="wait-row-what">{count > 1 ? (shared ? `${agentOf(item.entryId)} has ${count} questions waiting` : `${agentOf(item.entryId)} has ${count} questions waiting for you`) : waitingWhat(item, agentOf(item.entryId), shared)}</span>
              {question !== undefined && (
                <span className="wait-row-title wait-row-question" title={question} data-testid="home-waiting-question">“<span className="wait-row-words">{question}</span>”</span>
              )}
              {title !== undefined && (
                // The quotes sit outside the cut words, so a title cut to fit still closes its quote.
                <span className="wait-row-title" title={title}>“<span className="wait-row-words">{titleOf(title, 48)}</span>”</span>
              )}
              <span className="wait-row-time">{relativeTime(item.createdAt, now)}</span>
            </>
          );
          return (
            <li key={item.id}>
              {live ? (
                <a className="wait-row" href={decisionLink(item)} data-testid="home-waiting-row" data-interrupt-id={item.id}>
                  {words}<span className="wait-row-go">{shared ? "Open" : "Review"} <Icon name="arrow" size={14} /></span>
                </a>
              ) : <div className="wait-row" data-testid="home-waiting-row" data-interrupt-id={item.id}>{words}</div>}
            </li>
          );
        })}
        {withdrawn.map(({ item, why }) => {
          const title = titleOfThread(item.threadId);
          const words = (
            <>
              <Icon name="hand" />
              <span className="wait-row-what">{withdrawnWhat(item, agentOf(item.entryId))}</span>
              {title !== undefined && <span className="wait-row-title" title={title}>“<span className="wait-row-words">{titleOf(title, 48)}</span>”</span>}
              <span className="wait-row-why">{why}</span>
              <span className="wait-row-time">{relativeTime(item.updatedAt, now)}</span>
            </>
          );
          return (
            <li key={item.id}>
              {live && item.threadId !== null ? (
                <a className="wait-row" data-withdrawn href={routeHash({ kind: "thread", threadId: item.threadId, runId: item.runId, xray: 0 })}
                  title="Opens the chat, where you can ask again" data-testid="home-withdrawn-row">{words}<span className="wait-row-go">Open <Icon name="arrow" size={14} /></span></a>
              ) : <div className="wait-row" data-withdrawn data-testid="home-withdrawn-row">{words}</div>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function RecentSection({ rows, titles, now, live = true }: {
  readonly rows: readonly RecentRow[];
  /** By thread id: the title, null when there are no words to title it by, absent while its first input is read. */
  readonly titles: ReadonlyMap<string, string | null>;
  readonly now: number;
  readonly live?: boolean;
  /** Accepted from Home (the change stream's first snapshot); the section's words do not change with it. */
  readonly known?: boolean | undefined;
}): ReactElement | null {
  if (rows.length === 0) return null;
  return (
    <section className="home-section" aria-labelledby="home-recent" data-testid="home-recent">
      <h2 id="home-recent" className="home-section-title">Recent chats</h2>
      {live ? <a data-testid="recent-newest" href={routeHash({ kind: "thread", threadId: rows[0]!.threadId, runId: undefined, xray: 0 })}>Open newest chat</a> : null}
      <ul className="home-list" data-density="content">
        {rows.map((row) => {
          const title = titles.get(row.threadId);
          const words = (
            <>
              <span className="recent-status">{row.look === undefined ? <span className="muted">No runs</span> : <StatusMark look={row.look} compact />}</span>
              <span className="recent-agent">{row.agent}</span>
              <span className="recent-title" title={title ?? undefined} data-testid="recent-title">
                {title === null ? <span className="muted">No text input</span> : title === undefined ? null : titleOf(title)}
              </span>
              <span className="recent-time">{relativeTime(row.at, now)}</span>
              <span className="recent-turns">{countWords({ turns: row.turns, branches: row.branches ?? 0 })}</span>
            </>
          );
          return (
            <li key={row.threadId}>
              {live ? (
                <a className="recent-row" href={routeHash({ kind: "thread", threadId: row.threadId, runId: undefined, xray: 0 })}
                  data-testid="recent-row" data-thread-id={row.threadId}>{words}</a>
              ) : <div className="recent-row" data-testid="recent-row" data-thread-id={row.threadId}>{words}</div>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function AttentionSection({ items }: { readonly items: readonly AttentionItem[] }): ReactElement | null {
  if (items.length === 0) return null;
  return (
    <section className="home-section" data-testid="home-attention">
      <details className="attention">
        <summary className="attention-summary" data-testid="attention-summary">
          <Icon name="chevron" size={14} className="attention-chevron" />Needs attention ({items.length})
        </summary>
        <ul className="attention-list" data-density="content">
          {items.map((item) => (
            <li key={item.entryId} className="attention-item" data-testid="attention-item" data-entry-id={item.entryId}>
              <span className="attention-name">{item.label}</span>
              <span className="attention-problem">{item.problem}</span>
              {item.fix !== undefined && <span className="attention-fix">{item.fix}</span>}
              {item.metadata !== undefined && <EntryMetadata metadata={item.metadata} />}
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { onSharedLink } from "../connection/caller-may.js";
