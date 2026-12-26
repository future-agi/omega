/**
 * Scoped Per-Squad `#seq` Message Board (`board/<swarmId>/<scopeNodeId>`).
 *
 * Isolates traffic to each squad scope so 100,000+ agents never create an
 * O(N^2) broadcast storm, while preserving deterministic `#seq` cursors,
 * `@mention` wakeup routing, status badges, and live subscriptions.
 */

import { randomUUID } from "node:crypto";
import { ownField } from "./internal/own.js";
import type { BoardBadge, BoardMessage } from "./types.js";

const BADGE_LIST: readonly BoardBadge[] = [
  "[done]",
  "[VERIFIED PASS]",
  "[HITL]",
  "[blocked]",
  "[handover]",
];

const MENTION_PATTERN = /@([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})/g;

/** Input for posting a message to a scoped squad board. */
export interface PostBoardMessageInput {
  readonly swarmId: string;
  readonly scopeNodeId: string;
  readonly authorNodeId: string;
  readonly text: string;
  readonly badges?: readonly BoardBadge[] | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

/** Cursor-based read options for a scoped board. */
export interface ReadBoardOptions {
  readonly since?: number | undefined;
  readonly seqs?: readonly number[] | undefined;
  readonly limit?: number | undefined;
  readonly mentionsFor?: string | undefined;
  readonly badge?: BoardBadge | undefined;
}

/** Listener invoked synchronously when a message lands on a subscribed board. */
export type BoardSubscriber = (message: BoardMessage) => void;

/** Construct canonical scoped board key `board/<swarmId>/<scopeNodeId>`. */
export function formatBoardKey(swarmId: string, scopeNodeId: string): string {
  return `board/${swarmId}/${scopeNodeId}`;
}

/** Extract unique `@mention` targets from message text. */
export function extractMentions(text: string): readonly string[] {
  const seen = new Set<string>();
  const matches = text.matchAll(MENTION_PATTERN);
  for (const match of matches) {
    const target = match[1];
    if (target !== undefined) {
      seen.add(target);
    }
  }
  return [...seen];
}

/** Extract recognized status badges from message text plus explicit badge list. */
export function extractBadges(
  text: string,
  explicit?: readonly BoardBadge[],
): readonly BoardBadge[] {
  const seen = new Set<BoardBadge>(explicit ?? []);
  for (const badge of BADGE_LIST) {
    if (text.includes(badge)) {
      seen.add(badge);
    }
  }
  return [...seen];
}

/** Multi-board scoped `#seq` message broker for fractal squads. */
export class ScopedMessageBoard {
  private readonly boards = new Map<string, BoardMessage[]>();
  private readonly subscribers = new Map<string, Set<BoardSubscriber>>();
  private readonly globalSubscribers = new Set<BoardSubscriber>();

  /** Append a message to `board/<swarmId>/<scopeNodeId>` and notify matching subscribers. */
  post(input: PostBoardMessageInput): BoardMessage {
    const boardKey = formatBoardKey(input.swarmId, input.scopeNodeId);
    let list = this.boards.get(boardKey);
    if (list === undefined) {
      list = [];
      this.boards.set(boardKey, list);
    }
    const seq = list.length + 1;
    const mentions = extractMentions(input.text);
    const explicitBadges = ownField(input, "badges");
    const badges = extractBadges(input.text, explicitBadges);
    const metadata = ownField(input, "metadata");

    const message: BoardMessage = {
      seq,
      messageId: `msg_${randomUUID()}`,
      boardKey,
      swarmId: input.swarmId,
      scopeNodeId: input.scopeNodeId,
      authorNodeId: input.authorNodeId,
      text: input.text,
      mentions,
      badges,
      timestampMs: Date.now(),
      ...(metadata !== undefined ? { metadata } : {}),
    };
    list.push(message);

    const scopedSubs = this.subscribers.get(boardKey);
    if (scopedSubs !== undefined) {
      for (const subscriber of scopedSubs) {
        subscriber(message);
      }
    }
    for (const subscriber of this.globalSubscribers) {
      subscriber(message);
    }
    return message;
  }

  /** Read messages from one scoped board using `since`, `seqs`, `mentionsFor`, `badge`, and `limit`. */
  read(swarmId: string, scopeNodeId: string, options?: ReadBoardOptions): readonly BoardMessage[] {
    const boardKey = formatBoardKey(swarmId, scopeNodeId);
    const list = this.boards.get(boardKey);
    if (list === undefined || list.length === 0) {
      return [];
    }

    const seqs = ownField(options, "seqs");
    if (seqs !== undefined && seqs.length > 0) {
      const result: BoardMessage[] = [];
      for (const seq of seqs) {
        const msg = list[seq - 1];
        if (msg !== undefined) {
          result.push(msg);
        }
      }
      return result;
    }

    const since = ownField(options, "since");
    const mentionsFor = ownField(options, "mentionsFor");
    const badge = ownField(options, "badge");
    const limit = ownField(options, "limit") ?? 50;

    let filtered: BoardMessage[];
    if (since !== undefined) {
      filtered = list.slice(Math.max(0, since));
    } else {
      filtered = list.slice();
    }

    if (mentionsFor !== undefined) {
      filtered = filtered.filter(
        (m) => m.mentions.includes(mentionsFor) || m.mentions.includes("all"),
      );
    }
    if (badge !== undefined) {
      filtered = filtered.filter((m) => m.badges.includes(badge));
    }

    if (since === undefined && filtered.length > limit) {
      return filtered.slice(filtered.length - limit);
    }
    return filtered.slice(0, limit);
  }

  /** Return the highest `#seq` currently posted on a scoped board (`0` if empty). */
  latestSeq(swarmId: string, scopeNodeId: string): number {
    const list = this.boards.get(formatBoardKey(swarmId, scopeNodeId));
    return list !== undefined ? list.length : 0;
  }

  /** List all active board keys for a given swarm. */
  listBoards(swarmId: string): readonly string[] {
    const prefix = `board/${swarmId}/`;
    const out: string[] = [];
    for (const key of this.boards.keys()) {
      if (key.startsWith(prefix)) {
        out.push(key);
      }
    }
    return out.sort();
  }

  /** Subscribe to a specific scoped board; returns an unsubscribe callback. */
  subscribe(swarmId: string, scopeNodeId: string, listener: BoardSubscriber): () => void {
    const boardKey = formatBoardKey(swarmId, scopeNodeId);
    let set = this.subscribers.get(boardKey);
    if (set === undefined) {
      set = new Set<BoardSubscriber>();
      this.subscribers.set(boardKey, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) {
        this.subscribers.delete(boardKey);
      }
    };
  }

  /** Subscribe to all board messages across all swarms; returns an unsubscribe callback. */
  subscribeAll(listener: BoardSubscriber): () => void {
    this.globalSubscribers.add(listener);
    return () => {
      this.globalSubscribers.delete(listener);
    };
  }
}
