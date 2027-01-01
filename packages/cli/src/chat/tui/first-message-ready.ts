/**
 * Gets the chat ready for its first message while nobody waits.
 *
 * Before a message goes out, Omega asks itself some questions about its words: does it ask for helpers, is it a short
 * question, does it name a file, and so on. Hundreds of patterns answer them, and the engine makes the program of each
 * pattern when it is used first. At the first message that all happened between Enter and the request, and held the
 * screen as well. Here the same functions read two everyday sentences right after the chat has opened: nothing is sent,
 * saved or shown, and the results are thrown away. On Linux the last piece starts the short probe of the sandbox that the
 * first message started before.
 */
import { screenMemoryRecordFactWrite } from "@omega/memory";
import { loopTurn } from "../../loop-turn.js";
import { societyFanOutPlan } from "../../society/engagement-gate.js";
import { answerChecksFor } from "../answer-checks.js";
import { answerContractTaskShape } from "../answer-contract-audit.js";
import { helpersRequested } from "../approval-orchestration.js";
import { detectAttachmentRefs } from "../image-input.js";
import { shellCommandTypedInChatNotice } from "../input-workflow.js";
import { decideOrganismWorkflowChoice } from "../organism-workflow-choice.js";
import { classifyChatTaskEffort } from "../task-effort-routing.js";
import { isTrivialChatPrompt } from "../trivial-turn.js";
import { isTuiCapabilityInquiry } from "../tui-self-awareness.js";
import { createBrowserCompletionGuard } from "./browser-completion-guard.js";
import { wantsAnotherModel } from "./model-wish.js";
import { deriveTaskHeading } from "./terminal-title.js";
import { terminalInputAt } from "./terminal-input-guard.js";
import { createImplementationProgressGuard } from "./turn-progress-guard.js";

const EVERYDAY = [
  "What does this project do, and how do I run its tests?",
  "Please fix the bug in src/app.ts, then run the tests again.",
];

type Piece = () => unknown;

const ABOUT_WORDS: readonly ((text: string) => unknown)[] = [
  (text) => deriveTaskHeading(text),
  // what the memory looks for in a message and in its answer
  (text) =>
    screenMemoryRecordFactWrite(undefined, {
      scope: "session",
      content: text,
      tags: [],
      importance: 0,
    }),
  (text) => helpersRequested(text),
  (text) => decideOrganismWorkflowChoice({ text, autoRoute: false, modelDecides: true }),
  (text) => [classifyChatTaskEffort(text), isTrivialChatPrompt(text)],
  (text) => wantsAnotherModel(text),
  (text) => createImplementationProgressGuard(text, { completionAudit: "proportional" }),
  (text) => [createBrowserCompletionGuard(text), shellCommandTypedInChatNotice(text)],
  (text) => [
    answerChecksFor({ task: text, benchmark: false, configured: undefined, env: {} }),
    answerContractTaskShape(text),
  ],
  (text) => isTuiCapabilityInquiry(text),
  (text) => societyFanOutPlan({ text, requestText: text }),
  (text) => detectAttachmentRefs(text, () => false),
];

/**
 * One question about one sentence is a piece. The engine makes a quick program of a pattern at its first use and the fast one
 * at a later use, so everything is asked twice.
 */
export const wordPieces = (): Piece[] =>
  [1, 2].flatMap(() => ABOUT_WORDS.flatMap((about) => EVERYDAY.map((text) => () => about(text))));

/**
 * The same for a message that was sent while the session was still starting: it goes out with the first moment of the session, so there is
 * no quiet moment before it. What it needs is made just ahead of it, each function in a turn of the event loop of its own.
 */
export async function readyForWaitingMessage(isOver: () => boolean): Promise<void> {
  for (const piece of ABOUT_WORDS.flatMap((about) => EVERYDAY.map((text) => () => about(text)))) {
    if (isOver()) return;
    try {
      piece();
    } catch {
      // The message itself does it again, and says what is wrong.
    }
    await loopTurn();
  }
}

export interface ReadyForFirstMessage {
  /** A message is on its way, or the chat is gone: what is left would only be in the way. */
  readonly isOver: () => boolean;
  /** What only the chat itself can get ready, after the words. */
  readonly more?: readonly Piece[];
  readonly pauseMs?: number;
  /** When the last key was read, by `Date.now()`. */
  readonly inputAt?: () => number;
}

/**
 * No piece begins within this time (ms) after a key. What comes behind an Esc is judged by how soon it comes, and each time the event loop is
 * late the wait for it begins anew (terminal-input-guard.ts): an Enter behind an Esc that closed a list would be taken for a part of it.
 */
const QUIET_MS = 250;

/** One piece at a time with a pause behind it, so that a key pressed meanwhile is drawn at once. */
export function getReadyForFirstMessage({
  isOver,
  more = [],
  pauseMs = 8,
  inputAt = terminalInputAt,
}: ReadyForFirstMessage): void {
  const pieces = [...wordPieces(), ...more];
  const next = (): void => {
    if (pieces.length === 0 || isOver()) return;
    if (Math.abs(Date.now() - inputAt()) < QUIET_MS) return later();
    const piece = pieces.shift();
    try {
      piece?.();
    } catch {
      // The message itself does it again, and says what is wrong.
    }
    later();
  };
  // Behind the pause input is read first: a timer runs in one go with what came right before it.
  const later = (): void => void setTimeout(() => setImmediate(next), pauseMs).unref?.();
  later();
}
