// The conversation's one filled button (calm rule 2): one concern, pure. Every card in the story and the composer ask
// this rule whether their action is the filled one, so two never are, however many turns stopped where. In order:
//   1. another panel holds the state's primary (the fork editor): nothing in the story is filled;
//   2. a decision waits for you: the open decision card (one per conversation; others are "Also waiting" lines);
//   3. the last turn shown failed and nothing runs: its failure card's Retry (an earlier turn's Retry is quiet);
//   4. the story stops at a branch note: Open that branch;
//   5. otherwise the composer: Send or Run, or the pause bar's Continue. While a turn runs it offers Cancel, never filled.

import type { StudioInterrupt } from "@omega/studio-protocol/client";
import type { RunPhase } from "../run/status.js";

export type StoryPrimary =
  | { readonly kind: "decision"; readonly interruptId: string }
  | { readonly kind: "retry"; readonly runId: string }
  | { readonly kind: "branch" }
  | { readonly kind: "composer" }
  | { readonly kind: "none" };

export interface StoryPrimaryInput {
  /** Another panel holds this state's primary action (the fork editor). */
  readonly elsewhere: boolean;
  /** The open decision shown as a card, if any. */
  readonly decision: string | undefined;
  /** The last turn shown (its version's run and status). */
  readonly last: { readonly runId: string; readonly status: RunPhase } | undefined;
  readonly anyRunning: boolean;
  /** The last turn's Retry can be offered: the server forks, and its dry run was not refused. */
  readonly canRetryLast: boolean;
  readonly branch: boolean;
}

export function storyPrimary(input: StoryPrimaryInput): StoryPrimary {
  if (input.elsewhere) return { kind: "none" };
  if (input.decision !== undefined) return { kind: "decision", interruptId: input.decision };
  if (input.last?.status === "failed" && input.canRetryLast && !input.anyRunning) return { kind: "retry", runId: input.last.runId };
  if (input.branch) return { kind: "branch" };
  return { kind: "composer" };
}

const isOpen = (item: StudioInterrupt) => item.kind !== "breakpoint" && item.status === "pending" && item.resolution === null;

/**
 * The open decision shown as a card: the one chosen ("Decide" on an Also-waiting line) while it is still open, else the
 * first open one in reading order: oldest turn first, then within a turn in the order its step rows list the steps that
 * ask (so the card is the first "Waiting for you" row, never the second), then oldest first. `turns` lists each shown
 * turn's decisions, in story order; `orders` each turn's step-row node ids, in row order (a node not listed goes last).
 */
export function activeDecision(turns: readonly (readonly StudioInterrupt[])[], chosen: string | undefined, orders: readonly (readonly string[])[] = []): string | undefined {
  const open = turns.flatMap((decisions, turn) => {
    const order = orders[turn] ?? [];
    const place = (item: StudioInterrupt) => { const at = order.indexOf(item.nodeId); return at < 0 ? Number.MAX_SAFE_INTEGER : at; };
    return [...decisions].filter(isOpen).sort((a, b) => place(a) - place(b) || a.createdAt.localeCompare(b.createdAt));
  });
  return (open.find((item) => item.id === chosen) ?? open[0])?.id;
}

/** Whether a decision is open (waiting for a person), as the cards read it. */
export function isOpenDecision(item: StudioInterrupt): boolean {
  return isOpen(item);
}
