/**
 * Watches a line-mode or one-shot turn for a model that makes the same tool call again and again with the same result.
 *
 * For a script (stdout is not a terminal, or a one-shot anywhere) it only watches. Asking a build or a deployment for its state, with a pause
 * between, is the same few calls with the same answers, and must go on as long as it did in 1.9.0; a word to the model
 * could end it as well. Core's context manager ends a turn after sixteen identical rounds in a row, as in 1.9.0, with an
 * empty answer: then `stopped` says why there is none.
 *
 * For a person at the prompt of a terminal core's tracker says when one call came back unchanged three times. The model is then told to
 * change its approach, and told again after every three more. With notice {@link LAST_NOTICE} for one call it is told to
 * answer now, late enough to leave a model that polls something slow alone for a while, and the same call once more ends
 * the turn. The person can let it go on with one word.
 * Any call or result the turn has not seen before starts the count again, so running one passing check after each of many
 * edits is no loop. A read refused because it was repeated unchanged counts as the unchanged result it stands for.
 * `OMEGA_TOOL_REPETITION_GUARD=advisory` keeps only the notices, and `off` neither, as in the full-screen chat.
 */
import { createHash } from "node:crypto";
import {
  createToolRepetitionTracker,
  type Message,
  type ToolCall,
  type ToolResult,
} from "@omega/core";
import { isRepeatedReadRefusal } from "./exploration-budget.js";
import { isInteractiveChatIo, writeBesideAnswer } from "./terminal-io.js";
import { safeTuiDetailText } from "./tui/error-safety.js";
import {
  resolveToolRepetitionGuardMode,
  type ToolRepetitionGuardResponse,
} from "./tui/tool-repetition-guard.js";
import type { TurnWithoutAnswer } from "./turn-without-answer.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

const LAST_NOTICE = 5;
const ANSWER_NOW =
  "This is the last notice. Write your answer now, from what you have; the same call once more ends this turn without one.";

export interface RepeatedCall {
  readonly tool: string;
  readonly times: number;
  /** Nobody is at the prompt to type the next message. */
  readonly script: boolean;
}

export interface RepeatedCallStop {
  /** The call that came back unchanged more than fifteen times, with nothing new since. */
  readonly stopped: RepeatedCall | undefined;
  /** The same call, when this guard took the tools away for it: never for a script. */
  readonly ended: RepeatedCall | undefined;
  /** What the runtime's `onToolResult` hook answers for this result. */
  record(call: ToolCall, result: ToolResult): ToolRepetitionGuardResponse;
}

export function createRepeatedCallStop(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly script: boolean },
): RepeatedCallStop {
  const mode = resolveToolRepetitionGuardMode(env.OMEGA_TOOL_REPETITION_GUARD);
  const tracker = createToolRepetitionTracker();
  const noticesByCall = new Map<string, number>();
  const seen = new Set<string>();
  const lastByCall = new Map<string, ToolResult>();
  let last: { readonly outcome: string; readonly times: number } | undefined;
  let stopped: RepeatedCall | undefined;
  let ended: RepeatedCall | undefined;
  return {
    get stopped() {
      return stopped;
    },
    get ended() {
      return ended;
    },
    record(call, settled) {
      if (mode === "off" || ended !== undefined) return undefined;
      const callKey = JSON.stringify([call.name, call.arguments]);
      const result = isRepeatedReadRefusal(settled)
        ? (lastByCall.get(callKey) ?? settled)
        : settled;
      lastByCall.set(callKey, result);
      const outcome = callOutcome(call, result);
      if (!seen.has(outcome)) {
        seen.add(outcome);
        tracker.reset();
        noticesByCall.clear();
        last = undefined;
        stopped = undefined;
      }
      if (outcome === last?.outcome) {
        last = { outcome, times: last.times + 1 };
        stopped = {
          tool: safeTuiDetailText(call.name, 64),
          times: last.times,
          script: options.script,
        };
        if (options.script) return undefined;
        ended = stopped;
        return { action: "finalize" };
      }
      const notice = tracker
        .record({ call, result })
        .notices.find((entry) => entry.kind === "same_call_stagnation");
      if (notice === undefined) return undefined;
      tracker.reset(); // the tracker announces a call once: count the next three afresh
      const key = notice.signatureHash ?? call.name;
      const notices = (noticesByCall.get(key) ?? 0) + 1;
      noticesByCall.set(key, notices);
      const isLast = mode === "enforce" && notices >= LAST_NOTICE;
      if (isLast) last = { outcome, times: notices * notice.count };
      if (options.script) return undefined;
      const messages: Message[] = [
        {
          role: "user",
          content: `[tool convergence guard]\n${notice.modelInstruction}${isLast ? ` ${ANSWER_NOW}` : ""}`,
          metadata: { omegaSyntheticTurn: "steering" },
        },
      ];
      return messages;
    },
  };
}

/** One call with what it returned, the same parts of the result that the tracker compares. */
function callOutcome(call: ToolCall, result: ToolResult): string {
  const { ok, content, error, media } = result;
  return createHash("sha256")
    .update(JSON.stringify([call.name, call.arguments, ok, content, error, media]))
    .digest("hex");
}

/** Why a turn that a repeated call ended has no answer, and what to do. */
export function repeatedCallWithoutAnswer(
  stopped: RepeatedCall,
  calledAgain = false,
): TurnWithoutAnswer {
  const end = calledAgain
    ? ", and called a tool again instead of answering"
    : " and gave no answer";
  return {
    kind: "repeated-call",
    detail: `the model made the same ${stopped.tool} call ${stopped.times} times with the same result${end}`,
    fix: `${stopped.script ? 'Run `omega chat --continue -p "continue"`' : "Type continue in this session"} to let it go on, word the request differently, or pick another model.`,
  };
}

/**
 * Says after a completed turn that a repeated call ended it. 1.9.0 ended such a turn without a word, so for a script the
 * reason goes to stderr and stdout stays as it was; a person at a terminal reads it in the chat.
 */
export function writeRepeatedCallStop(
  io: ChatCommandIo,
  stopped: RepeatedCall,
  turn: { readonly answered: boolean; readonly json: boolean; readonly record: boolean },
): void {
  if (turn.answered) {
    if (!turn.json)
      writeBesideAnswer(
        io,
        `  stopped: the model made the same ${stopped.tool} call ${stopped.times} times with the same result\n`,
      );
    return;
  }
  const { detail, fix } = repeatedCallWithoutAnswer(stopped);
  if (!turn.json && isInteractiveChatIo(io)) {
    writeOut(io, `\n  ✗ The turn ended without an answer: ${detail}.\n  Fix: ${fix}\n`);
    return;
  }
  const field = turn.record ? ' The JSON record\'s "noAnswer" field has this too.' : "";
  (io.stderr ?? process.stderr).write(`omega chat: ${detail}. ${fix}${field}\n`);
}
