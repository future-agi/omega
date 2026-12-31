// How a node card reads (STUDIO-10X §6.5 "Node card", calm rules 4 and 7): one concern, pure. Line 1 is the status
// icon, the node's name and its kind; line 2 says what the node is before it ran and what it did after; line 3 is the
// status in words with its own time and a person's wait. A card on the declared graph (no run shown) is two lines. A step a version took as it was from the run it came from reads Reused (↺); a run paused before a node
// says so on that node. With a run shown, a card that has not run says "Not run" (muted, no icon) on line 3, and a card
// dimmed back to an earlier step says it too. A step a person's reject of its approval stopped reads Rejected, not Failed. While a plan is previewed, a step it runs again says ↻ "Will run" and one
// it no longer reaches "Won't run". No tokens or cost ever sit on a card. A step that ran more than once
// says ×N on line 3 beside its time, the sum of its runs' own times (Aggregated), or lists each run in order with its
// pass, output and time (Expanded); a step running now inside a loop says which pass it is in ("pass 2 · max 3").

import { NODE_STATUS_LOOK, REJECTED_LOOK, type NodeStatus, type StatusLook } from "../run/status.js";
import type { CardFacts, StudioNodeData } from "./flow.js";
import { shorten, type PreviewText } from "./node-preview.js";
import { RUNS_SHOWN, type NodeRun } from "./node-runs.js";
import { aboutLine, kindWord, nodeName } from "./node-words.js";

export interface CardLook {
  readonly name: string;
  readonly kind: string;
  /** The status as icon, word and tone; undefined on the declared graph (no run shown: two lines, no status line). */
  readonly look: StatusLook | undefined;
  /** A text glyph beside the name where the status has no icon (↺ for Reused). */
  readonly glyph: string | undefined;
  readonly line2: PreviewText | undefined;
  readonly time: string | undefined;
  readonly wait: string | undefined;
  readonly error: PreviewText | undefined;
  /** The marks on the card's top edge, in words. */
  readonly marks: readonly CardMark[];
  /** The `data-status` the card carries: the status shown, or `static` for the declared graph. */
  readonly status: NodeStatus | "static";
  /** "×3" on a step that ran more than once (its full words, "Ran 3 times", for the title). */
  readonly repeat: { readonly text: string; readonly words: string } | undefined;
  /** "pass 2 · max 3" on a step running now inside a loop. */
  readonly pass: string | undefined;
  /** Each run of the step, listed on an Expanded card. */
  readonly runs: readonly NodeRun[] | undefined;
  /** How many runs an Expanded card leaves out of its list ("and 4 more"). */
  readonly moreRuns: number;
}

export interface CardMark {
  readonly kind: "edited" | "uses-edit" | "pause";
  readonly text: string;
}

const REUSED: StatusLook = { word: "Reused", icon: "none", tone: "muted" };
/** A previewed plan's steps (§6.5 preview mode): what runs again has not run yet, so it says what it will do. */
const WILL_RUN: StatusLook = { word: "Will run", icon: "none", tone: "info" };
const WONT_RUN: StatusLook = { word: "Won't run", icon: "none", tone: "muted" };
const WAITING_TO_RUN: StatusLook = { word: "Waiting to run", icon: "none", tone: "muted" };
const PAUSED_BEFORE: StatusLook = { word: "Paused before", icon: "pause", tone: "warning" };

/** Statuses that have run (or are running): a card with one of them is three lines. */
const HAS_RUN: ReadonlySet<NodeStatus> = new Set(["running", "done", "failed", "waiting", "paused", "interrupted", "cancelled"]);

/**
 * A step's status as the words outside the card say it (the screen-reader outline, its announcement and the fallback Map
 * list), from the same overlay the card reads: a failed step a person's reject of its approval stopped is Rejected there too.
 */
export function listedStatusLook(status: NodeStatus, facts: Pick<CardFacts, "rejected"> | undefined, rejected = false): StatusLook {
  return status === "failed" && (facts?.rejected === true || rejected) ? REJECTED_LOOK : NODE_STATUS_LOOK[status];
}

export function cardLook(data: Pick<StudioNodeData, "node" | "graph" | "status" | "edited" | "usesEdit" | "inherited" | "dimmed" | "facts" | "pause" | "plan" | "expanded" | "waitingToRun" | "rejected">): CardLook {
  const { node, graph, status, facts } = data;
  const ran = status !== undefined && HAS_RUN.has(status) && data.dimmed !== true;
  const reused = ran && status === "done" && data.inherited === true;
  const about = aboutLine(node, graph);
  const runs = facts?.runs;
  const listed = ran && data.expanded === true ? runs?.runs : undefined;
  // In a run every card says its status in words (calm rule 7), "Not run" included; the declared graph has none.
  const look = status === undefined ? undefined : data.plan === "will-run" ? WILL_RUN : data.plan === "wont-run" ? WONT_RUN : !ran ? (data.waitingToRun === true && data.dimmed !== true ? WAITING_TO_RUN : NODE_STATUS_LOOK["not-run"])
    : reused ? REUSED : status === "paused" && data.pause === "before" ? PAUSED_BEFORE
    : listedStatusLook(status, facts, data.rejected === true);
  const marks: CardMark[] = [];
  if (data.edited === true) marks.push({ kind: "edited", text: "◆ Edited" });
  if (data.usesEdit === true) marks.push({ kind: "uses-edit", text: "Uses edit" });
  if (data.pause !== undefined && data.dimmed !== true) marks.push({ kind: "pause", text: `⏸ ${data.pause}` });
  return {
    name: nodeName(node),
    kind: kindWord(node.kind),
    look,
    glyph: reused ? "↺" : data.plan === "will-run" ? "↻" : undefined,
    line2: ran && facts?.preview !== undefined ? facts.preview : about === undefined ? undefined : shorten(about),
    time: ran && !reused ? facts?.time : undefined,
    wait: ran && !reused ? facts?.wait : undefined,
    error: ran && status === "failed" ? facts?.error : undefined,
    marks,
    status: status === undefined ? "static" : status,
    repeat: ran && runs !== undefined ? { text: `×${runs.count}`, words: `Ran ${runs.count} times` } : undefined,
    pass: ran && status === "running" ? facts?.pass : undefined,
    runs: listed?.slice(0, RUNS_SHOWN),
    moreRuns: Math.max(0, (listed?.length ?? 0) - RUNS_SHOWN)
  };
}
