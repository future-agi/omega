/**
 * What the `omega web` page shows of one turn besides its question: the text of the answer so far, each answer that a
 * check refused, and one line for what needed a yes and could not be asked about, such as a call that is too long to show whole
 * (web-approval-gate.ts); the model hears why, and the person has to hear it too.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  builtInToolCallName,
  type ContentPart,
  type Message,
  type ModelStreamEvent,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type TraceSink,
} from "@omega/core";
import { shownCommand } from "./chat/interactive-verification.js";
import {
  createRefusedAnswers,
  goesOnLine,
  type RefusedAnswer,
  type RefusedAnswers,
} from "./chat/refused-answer.js";
import {
  RUN_FAILED_RETRACTION_REASON,
  streamRetractionReason,
} from "./chat/tui/live-controller-stream-draft.js";
import { commandLineFromArgs } from "./chat/utils.js";
import { ownField } from "./own-fields.js";

/** The text of a message's content; other parts, such as pictures, carry none. */
export function webTextOf(content: string | readonly ContentPart[]): string {
  return typeof content === "string"
    ? content
    : content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

export interface WebPageText {
  onEvent(event: ModelStreamEvent, context?: { readonly turn?: number }): void;
  /** The run delivered `accepted`: the whole text of the turn, with the answer at its end. */
  settle(accepted: string): string;
  /** The turn goes on with an empty text: what stood there is shown for itself. */
  beginAgain(): void;
}

/**
 * The text of one turn. What the model wrote before a tool call stays, with an empty line after it. A draft that the
 * runtime takes back leaves the text, except when the run failed: then what was written stays, and the page marks it. An answer
 * after which the agent goes on by itself is handed to `goesOn` with why: it is shown for itself, once for the same words.
 */
export function createWebPageText(
  show: (text: string) => void,
  goesOn: (earlier: { readonly answer: string; readonly note: string }) => void = () => undefined,
): WebPageText {
  let text = "";
  let shownForItself = "";
  /** Where the text of the model call that runs now begins. */
  let from = 0;
  let turn: number | undefined;
  let isNewCall = true;
  const next = (): void => {
    from = text.length;
    isNewCall = true;
  };
  return {
    onEvent(event, context) {
      if (event.kind === "model.stream.started") {
        next();
        turn = context?.turn;
      } else if (event.kind === "model.stream.delta") {
        const delta = webTextOf(event.content ?? "");
        if (delta.length === 0) return;
        if (isNewCall && text.length > 0) text = `${text.trimEnd()}\n\n`;
        isNewCall = false;
        text += delta;
        show(text);
      } else if (event.kind === "model.stream.completed") {
        // The text before a tool call is not the answer: nothing replaces it later.
        if ((event.response?.toolCalls?.length ?? 0) > 0) next();
      } else if (event.kind === "model.stream.retracted") {
        const taken = ownField(event.metadata ?? {}, "turn");
        if (
          streamRetractionReason(event.metadata) === RUN_FAILED_RETRACTION_REASON ||
          (typeof taken === "number" && turn !== undefined && taken !== turn)
        )
          return;
        const reason = streamRetractionReason(event.metadata);
        const note = goesOnLine(reason);
        const draft = text.slice(from).trim();
        if (note !== undefined && draft !== "" && draft !== shownForItself) {
          shownForItself = draft;
          goesOn({ answer: text, note });
          here.getStore()?.refused.wentOn(text, reason); // what the page shows, the model knows too
          text = "";
          return next();
        }
        text = text.slice(0, from);
        isNewCall = true;
        show(text);
      }
    },
    settle(accepted) {
      const answer = accepted.trim();
      if (answer.length === 0 || text.trimEnd().endsWith(answer)) return text;
      const before = text.slice(0, from).trimEnd();
      text = before.length === 0 ? accepted : `${before}\n\n${accepted}`;
      return text;
    },
    beginAgain() {
      text = "";
      next();
    },
  };
}

/** The turn that this code runs in: what needed a yes, and which answers a check refused. */
const here = new AsyncLocalStorage<{
  readonly needed: Set<string>;
  readonly refused: RefusedAnswers;
  readonly onChecking: (isChecking: boolean) => void;
}>();

/** For the check of one server (`onRefused` of buildLocalSurfaceOrgans): a page shows a refused answer, a script does not. */
export const pageShowsRefused = (refused: RefusedAnswer): boolean =>
  here.getStore()?.refused.refused(refused) === true;

/** For the same check (`onCheck`): the page says while it goes on, and what this returns ends that. */
export const pageSaysCheck = (): (() => void) | undefined => {
  const turn = here.getStore();
  turn?.onChecking(true);
  return turn === undefined ? undefined : () => turn.onChecking(false);
};

/** Each turn of a page hears from the trace of its own run whether the agent went back to work. */
export function listenForRefused(trace: Pick<TraceSink, "record">): void {
  const record = trace.record.bind(trace);
  trace.record = async (event) => {
    await record(event);
    here.getStore()?.refused.observe(event);
  };
}

/** Whether a refusal came only because nobody can be asked, by the words of web-approval-gate.ts. */
const isForWantOfAYes = (decision: ToolApprovalDecision): boolean =>
  !decision.approved && /\bnon-interactive\b/u.test(decision.reason ?? "");

/** The gate as it is; it only remembers what it refused because it cannot ask. */
export function rememberWhatNeededAYes(
  approve: (request: ToolApprovalRequest) => Promise<ToolApprovalDecision>,
): (request: ToolApprovalRequest) => Promise<ToolApprovalDecision> {
  return async (request) => {
    const decision = await approve(request);
    if (isForWantOfAYes(decision)) here.getStore()?.needed.add(wantedCall(request));
    return decision;
  };
}

/** What a page hears of its turn while it runs. */
export interface WebPageTurnListener {
  /** One line that says what did not run for want of a yes. */
  readonly onNote: (line: string) => void;
  /** A check refused this finished answer, and the agent goes on working. */
  readonly onRefused: (refused: RefusedAnswer) => void;
  /** The refused answers that were shown, for the model's next turn. */
  readonly onShown: (rows: readonly Message[]) => void;
  /** The finished answer is being checked, or no longer. */
  readonly onChecking?: (isChecking: boolean) => void;
}

/** Runs a turn of a page. The note and the shown answers come at its end, however it ends. `run` gets the {@link RefusedAnswers.goOnAfterCut} for its options. */
export async function inPageTurn<T>(
  listener: WebPageTurnListener,
  run: (goOnAfterCut: object) => Promise<T>,
): Promise<T> {
  const turn = {
    needed: new Set<string>(),
    refused: createRefusedAnswers(listener.onRefused),
    onChecking: (isChecking: boolean): void => listener.onChecking?.(isChecking),
  };
  try {
    return await here.run(turn, run, turn.refused.goOnAfterCut);
  } finally {
    if (turn.needed.size > 0) listener.onNote(needsAYesLine([...turn.needed]));
    listener.onShown(turn.refused.takeRows());
  }
}

const NAMED = 3;

export function needsAYesLine(calls: readonly string[]): string {
  const more = calls.length - NAMED;
  return `omega web can't ask you yet, so this did not run: ${calls.slice(0, NAMED).join("; ")}${more > 0 ? `; and ${String(more)} more` : ""}. To be asked, use \`omega chat\` in a terminal.`;
}

/** A call in a person's words, secrets masked, on one line and bounded. */
function wantedCall(
  request: Pick<ToolApprovalRequest, "toolName" | "arguments" | "annotations">,
): string {
  const command = commandLineFromArgs(request.arguments, true);
  if (command.length > 0) return `\`${shownCommand(command)}\``;
  const tool = builtInToolCallName(request);
  const named = ownField(request.arguments, tool === "file_delete" ? "path" : "url");
  if (typeof named === "string" && tool === "file_delete") return `delete ${shownCommand(named)}`;
  if (typeof named === "string") return `open ${shownCommand(named)}`;
  return `use ${shownCommand(String(request.toolName))}`;
}

/** The same note for a step that is refused before the gate sees it, because a rule wants a question. */
export function pageNeedsAYes(request: Parameters<typeof wantedCall>[0]): void {
  here.getStore()?.needed.add(wantedCall(request));
}
