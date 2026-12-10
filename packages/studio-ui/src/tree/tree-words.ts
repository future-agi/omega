// The task tree's words (UX spec §4.15, §8.2): one concern, pure. A verdict chip is always a word with its colour
// token (Pass, Fail, Uncertain, Not checked); a task's status is a word too; internal names never reach a label.

import type { StudioTreeFoldNode, StudioTreeNodeStatus, StudioTreeVerdict } from "@omega/studio-protocol/client";
import type { StatusTone } from "../run/status.js";

export interface VerdictLook {
  readonly word: string;
  readonly tone: StatusTone;
}

export function verdictLook(verdict: StudioTreeVerdict | null): VerdictLook {
  switch (verdict) {
    case "pass": return { word: "Pass", tone: "success" };
    case "fail": return { word: "Fail", tone: "error" };
    case "insufficient": return { word: "Uncertain", tone: "warning" };
    case null: return { word: "Not checked", tone: "muted" };
  }
}

const STATUS_WORDS: Readonly<Record<StudioTreeNodeStatus, string>> = {
  pending: "Not started",
  solving: "Working",
  decomposed: "Split",
  verified: "Verified",
  abandoned: "Gave up",
  pruned: "Pruned"
};

export function taskStatusWord(status: StudioTreeNodeStatus): string {
  return STATUS_WORDS[status];
}

/** The quiet word a revised or pruned task carries on its dashed card, or undefined. */
export function taskMark(node: Pick<StudioTreeFoldNode, "status" | "revised">): "pruned" | "revised" | undefined {
  if (node.status === "pruned") return "pruned";
  return node.revised ? "revised" : undefined;
}

/** What a task panel says for a certificate whose evidence was too long for its event (`evidenceLeftOut`). */
export function evidenceLeftOutWords(length: number): string {
  return `This evidence is ${length.toLocaleString("en-US")} characters, too long for the live tree. The tree step's output has all of it.`;
}

/** "×2" on a task solved more than once. */
export function attemptsMark(attempts: number): string | undefined {
  return attempts > 1 ? `×${attempts}` : undefined;
}

/** What one event did, in words, for the scrubber's label. */
export function eventWords(kind: string, goal: string | undefined): string {
  const words: Record<string, string> = {
    enter: "started", solve: "is being worked on", certify: "was checked", compose_certify: "was checked against its parts",
    verified: "verified", abandon: "was given up", decompose: "was split into steps", dispatch: "handed out its steps",
    decompose_decided: "will be split", tree_add: "added steps", tree_remove: "pruned a step", tree_revise: "revised a step",
    recall: "was recalled from memory", recall_rejected: "had a recalled result that did not pass", end: "The tree finished"
  };
  const what = words[kind] ?? kind.replace(/_/g, " ");
  return kind === "end" || goal === undefined ? what : `${goal} ${what}`;
}
