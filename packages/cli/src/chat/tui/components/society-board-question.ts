import type { SocietyBoardMember, SocietyBoardModel } from "@omega/studio-protocol";
import { replaceControlCharsWithSpaces } from "../../terminal-text-sanitizer.js";

/**
 * Whom a control of the society board is for, and the question a stop, an approval or a rejection asks
 * before it is sent.
 *
 * The board changes by itself while a key is on its way: members end, start another task, or move to the
 * top because they need a decision. So a control is never for "the row under the cursor". It is for one
 * member and the task it had when the key was pressed, and {@link boardTargetFault} says when that is gone.
 */
export interface BoardTarget {
  readonly board: SocietyBoardModel;
  readonly memberId: string;
  readonly taskId: string;
  readonly task: string | null;
  /** The task, or the member when it has none: how notices name the target. */
  readonly label: string;
  /** Member and task: how a question names the target. */
  readonly named: string;
}

/** Characters of a task a question shows: enough to know it by, and `y/n` always stays on the screen. */
const TASK_CHARS = 120;

function oneLine(text: string): string {
  const line = replaceControlCharsWithSpaces(text).replace(/\s+/gu, " ").trim();
  const chars = Array.from(line);
  return chars.length <= TASK_CHARS ? line : `${chars.slice(0, TASK_CHARS - 1).join("")}…`;
}

export function boardTargetOf(board: SocietyBoardModel, member: SocietyBoardMember): BoardTarget {
  const { id, role, task } = member;
  const who = oneLine(role === null || role === id ? id : `${role} ${id}`);
  return {
    board,
    memberId: id,
    taskId: member.taskId ?? id,
    task,
    label: oneLine(task ?? id),
    named: task === null ? who : `${who} · ${oneLine(task)}`,
  };
}

/** A member in one of these has no work left that a control could reach. */
const ENDED: ReadonlySet<SocietyBoardMember["status"]> = new Set([
  "ok",
  "failed",
  "stopped",
  "abandoned",
]);

export function boardMemberEnded(member: SocietyBoardMember): boolean {
  return ENDED.has(member.status);
}

/** Why a control can no longer go to its target on the board of now, or undefined while it can. */
export function boardTargetFault(
  target: BoardTarget,
  board: SocietyBoardModel,
): string | undefined {
  if (target.board !== board) return `${target.label} belongs to an earlier run`;
  const member = board.members.get(target.memberId);
  if (member === undefined || boardMemberEnded(member)) return `${target.label} has ended`;
  const { taskId, task } = boardTargetOf(board, member);
  return taskId === target.taskId && task === target.task
    ? undefined
    : `${target.label} has moved on to another task`;
}

export type BoardVerb = "stop" | "approve" | "reject";

/** A control that waits for `y`. */
export interface BoardQuestion {
  readonly verb: BoardVerb;
  readonly target: BoardTarget;
  /** What the member waited for when the question was asked; undefined for a stop. */
  readonly approval?: BoardApprovalWait;
}

export interface BoardApprovalWait {
  /** The tools that wait, for the question. */
  readonly tools: string;
  /** Says whether it is still the same request: the approval itself is not part of the control call. */
  readonly key: string;
}

/** What a member waits for now, or undefined when nothing of it waits for a decision. */
export function boardApprovalWaitOf(
  board: SocietyBoardModel,
  member: SocietyBoardMember,
): BoardApprovalWait | undefined {
  if (!member.needsYouReasons.includes("awaiting_approval")) return undefined;
  const groups = board.approvalGroups.filter((group) => group.memberIds.includes(member.id));
  return {
    tools: oneLine([...new Set(groups.map((group) => group.tool))].join(", ")) || "a request",
    key: JSON.stringify(groups.map((group) => group.fingerprint).sort()),
  };
}

export function boardQuestionText({ verb, target, approval }: BoardQuestion): string {
  const what = approval === undefined ? target.named : `${approval.tools} for ${target.named}`;
  return `${verb} ${what}? y/n`;
}

const NOT_DONE: Readonly<Record<BoardVerb, string>> = {
  stop: "nothing was stopped",
  approve: "nothing was approved",
  reject: "nothing was rejected",
};

export function boardQuestionRefused(verb: BoardVerb, why?: string): string {
  return why === undefined ? NOT_DONE[verb] : `${why}: ${NOT_DONE[verb]}`;
}

/** Why the question on the screen no longer holds on the board of now, or undefined while it does. */
export function boardQuestionFault(
  question: BoardQuestion,
  board: SocietyBoardModel,
): string | undefined {
  const fault = boardTargetFault(question.target, board);
  if (fault !== undefined || question.approval === undefined) return fault;
  const member = board.members.get(question.target.memberId);
  const wait = member === undefined ? undefined : boardApprovalWaitOf(board, member);
  return wait?.key === question.approval.key
    ? undefined
    : `${question.target.label} no longer waits for this approval`;
}

/**
 * The board keys a chunk of typed text stands for, with the text that belongs to the input the last one
 * opens (pure), or undefined when it is prose: "paused" must not pause, and "exit" must not ask to stop.
 */
export function splitBoardKeys(
  chunk: string,
): { readonly keys: readonly string[]; readonly text: string } | undefined {
  const match = /^([jkpgHh]*)(?:([xar][yYnN]?|[qR])|([s/])(.*))?$/su.exec(chunk);
  if (match === null) return undefined;
  const [, run = "", last = "", opens = "", text = ""] = match;
  return { keys: Array.from(run + last + opens), text };
}
