import { fencedJsonString } from "@omega/memory/stores";
import { approvalFollowUpsOf } from "./approval-follow-up.js";
import { isPinnedSummaryMessage } from "./context-budget.js";
import {
  COMPACT_SUMMARY_TURN,
  SYNTHETIC_TURN,
  isSyntheticTurn,
  isUserTurn,
} from "./context-dropped-digest.js";
import { projectSemanticGoal } from "./semantic-goal.js";
import { ownField } from "./own-fields.js";
import type { JsonObject, Message } from "./types.js";

/**
 * What the user asked in a run's conversation, for everything that has to know it: the quoted request the context
 * manager shows once the first message is out of view, and the text its monitor, summarizer and fresh-start brief and
 * the contract verifier read as the goal. The first request says what the conversation is about, and a later message of
 * the user may change or lift any of it.
 */

/** `content` as one JSON string of at most `max` characters: escaping makes a text longer, so the bound is on the result. */
function quotedWithin(content: Message["content"], max: number): string {
  let quoted = fencedJsonString(projectSemanticGoal(content, max));
  for (
    let bound = max;
    quoted.length > max;
    quoted = fencedJsonString(projectSemanticGoal(content, bound))
  )
    bound = Math.floor((bound * max) / quoted.length);
  return quoted;
}

/** The user's own turns of a run, keyed by the run's transcript array. */
const userTurnsByTranscript = new WeakMap<readonly Message[], readonly Message[]>();
/** The reserved `omegaInputContinuation` values; each marks a runtime- or agent-authored run input. */
export const RUN_INPUT_CONTINUATIONS: ReadonlySet<unknown> = new Set([
  "handoff",
  "task_check",
  "structured_output_repair",
  "delegation",
  "orchestration",
]);
/** The run's own input, whoever wrote it, keyed the same way. */
const runInputByTranscript = new WeakMap<readonly Message[], Message>();
/** The messages a run started with, its own input last, keyed the same way. */
const startByTranscript = new WeakMap<readonly Message[], ReadonlySet<Message>>();
/** What the user said while the run worked, oldest first, keyed the same way. A fresh start drops the messages, not this. */
const saidMeanwhileByTranscript = new WeakMap<readonly Message[], readonly Message[]>();
/** The window the run's overflow guard keeps each request in, as far as it knows one, keyed the same way. */
const guardedWindowByTranscript = new WeakMap<readonly Message[], number>();
/**
 * The key, in the same two places as {@link SYNTHETIC_TURN}, for a message to which the program added text of its own
 * (an attached file, recalled facts): `[start, end, length of the whole text]` of the part the user said. It holds no
 * text, so a guardrail that redacts the input leaves no copy here, and a text of another length no longer answers to it.
 */
const USER_SPAN = "omegaUserSpan";

/** Most characters of the user's later messages the goal text lists; the newest ones are kept. */
const MAX_LATER_CHARS = 3_000;
const MIN_LATER_CHARS = 64;
/** What the number in front of a listed message adds, so that many short ones stay within the bound as well. */
const LIST_NUMBER_CHARS = 6;
/** Most characters all quotes of one request take together, escaped and with the words in front of them. */
const MAX_QUOTED_CHARS = 12_000;
/**
 * What they may take together, largest first: less when the window has little room, but the last step always. The steps are
 * few, so the quotes stay the same when the budget changes a little from turn to turn.
 */
export const QUOTED_CHAR_STEPS: readonly number[] = [
  MAX_QUOTED_CHARS,
  10_500,
  9_000,
  7_500,
  6_000,
  3_000,
  1_500,
  750,
];
/** A quote with less room than this for its text is left out, unless the text is shorter still. */
const MIN_QUOTE_TEXT_CHARS = 64;
/**
 * A note another agent or program sent into a run (`steerRun` with a `from`): a user message there, not the user's word. Theirs
 * is a steer without a sender, one of a signed-in user, one with the deployment's own token, and one spoken to a voice agent.
 */
const STEER_BY_ANOTHER =
  /^\[steer from (?!(?:the user|user|token|user:(?!unknown\])[^\]\n]+|user via [^\]\n]+)\] )/u;
/** Any note sent into a run under way: it comes after the run's own input. */
const STEER = /^\[steer from /u;

const QUOTED_REQUEST_HEADER =
  "[ANCHOR:GOAL] What the user asked earlier in this conversation, quoted as history because that message is no longer shown here in full. " +
  "Later messages of the user may change or lift any of it.";
const QUOTED_SUMMARY_HEADER =
  "[ANCHOR:GOAL] The summary of the earlier part of this conversation, quoted because that message is no longer shown here in full. " +
  "A model wrote it, not the user.";
const QUOTED_INPUT_HEADER =
  "[ANCHOR:GOAL] What the user asked in the message this run answers, quoted because that message is no longer shown here in full. " +
  "Where it differs from what they asked before it, this one counts.";
const QUOTED_TASK_HEADER =
  "[ANCHOR:GOAL] The task of this run, quoted because that message is no longer shown here in full. " +
  "The program or another agent wrote it, not the user.";
const QUOTED_ADDITION_HEADER =
  "[ANCHOR:GOAL] What the program added to the message this run answers, quoted because that message is no longer shown here in full. " +
  "The user did not write it.";
/** The mark of a quoted addition, under {@link SYNTHETIC_TURN}. */
const PROGRAM_ADDITION = "program-addition";
/** Stands in a quoted addition where the user's own words were. */
const USER_WORDS_PLACE = "[the user's own words stood here]";
const LATER_MESSAGES_HEADER =
  "What the user said after that, oldest first, each as one JSON string. Where messages disagree, the newest one counts, also against the first request above.";

/**
 * Whether a message is a turn of the user's: a `user` message that neither the runtime nor the context manager wrote (a
 * continuation, a fresh start's brief, a dropped-context digest, a pinned progress summary), and no delegation or
 * synthetic turn of the program's.
 */
export function isConversationTurn(message: Message): boolean {
  if (!isUserTurn(message) || isPinnedSummaryMessage(message)) return false;
  return message.metadata?.delegationThread !== true;
}

/** The mark of the run's metadata that its input message carries; no other run metadata goes into a message. */
export function conversationTurnMarks(metadata: JsonObject | undefined): { metadata?: JsonObject } {
  if (metadata === undefined) return {};
  const synthetic = ownField(metadata, SYNTHETIC_TURN);
  if (typeof synthetic === "string") return { metadata: { [SYNTHETIC_TURN]: synthetic } };
  const span = userSpan(metadata);
  return span === undefined ? {} : { metadata: { [USER_SPAN]: span } };
}

/** The marks of a turn whose row is written anew with `text`: who wrote it, and which part the user said while it is whole. */
export function marksOfTurn(turn: Message, text: string): { metadata?: JsonObject } {
  const isWhole = text === conversationTurnText(turn.content);
  const marks = isWhole || isSyntheticTurn(turn) ? conversationTurnMarks(turn.metadata) : {};
  return isMarkedAsSaid(turn) ? { metadata: { ...marks.metadata, [SAID_MEANWHILE]: true } } : marks;
}

function userSpan(
  metadata: JsonObject | undefined,
): [start: number, end: number, length: number] | undefined {
  const span = metadata === undefined ? undefined : ownField(metadata, USER_SPAN);
  if (
    !Array.isArray(span) ||
    span.length !== 3 ||
    !span.every((at) => Number.isSafeInteger(at) && Number(at) >= 0)
  )
    return undefined;
  return [Number(span[0]), Number(span[1]), Number(span[2])];
}

/** The text of a turn of the user's to which the program added text, cut into what the user said and what stands around it. */
function markedParts(turn: Message): { before: string; words: string; after: string } | undefined {
  const span = userSpan(turn.metadata);
  const text = conversationTurnText(turn.content);
  if (span === undefined || text.length !== span[2]) return undefined;
  const [start, end] = span;
  return { before: text.slice(0, start), words: text.slice(start, end), after: text.slice(end) };
}

/** What the user said in a turn of theirs: the whole message, or the part the program marked as the user's. */
function userWords(turn: Message): Message["content"] {
  const parts = markedParts(turn);
  if (parts === undefined) return turn.content;
  return typeof turn.content === "string"
    ? parts.words
    : [{ type: "text", text: parts.words }, ...turn.content.filter((part) => part.type !== "text")];
}

/** What the program added to a turn of the user's, in front of their words and after them; empty when it added nothing. */
function programAddition(turn: Message): string {
  const parts = markedParts(turn);
  const before = parts?.before.trim() ?? "";
  const after = parts?.after.trim() ?? "";
  return before && after ? `${before}\n${USER_WORDS_PLACE}\n${after}` : before || after;
}

export function conversationTurnText(content: Message["content"]): string {
  return typeof content === "string"
    ? content
    : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/**
 * Records the user's own turns of a run from its starting transcript `[system, ...history, input]`, after audio
 * transcription, the run's own input last. A run resumed from a pending tool turn has its transcript from its checkpoint.
 */
export function rememberConversationUserTurns(
  messages: readonly Message[],
  startingTranscript: boolean,
): void {
  let turns: Message[];
  // What came during a run about one call: Omega's note and a reviewer's answer are no turn of the user's, and no answer is the run's input.
  const followUps = approvalFollowUpsOf(messages);
  const isTurn = (message: Message): boolean => {
    const about = followUps.get(message);
    return isConversationTurn(message) && about?.another !== true && about?.decision !== "changed";
  };
  if (startingTranscript) {
    const last = messages.at(-1);
    const lastIsTurn = last !== undefined && isTurn(last);
    const currentText = lastIsTurn ? conversationTurnText(userWords(last)) : "";
    const prior = messages
      .slice(1, -1)
      .filter(
        (message) =>
          isTurn(message) &&
          (currentText.length === 0 || conversationTurnText(userWords(message)) !== currentText),
      );
    turns = lastIsTurn ? [...prior, last] : prior;
  } else {
    turns = messages.slice(1).filter(isTurn);
  }
  userTurnsByTranscript.set(messages, turns);
  const input = startingTranscript ? messages.at(-1) : messages.slice(1).reverse().find((message) => !followUps.has(message) && isRunInput(message));
  if (input !== undefined) runInputByTranscript.set(messages, input);
  const start = input === undefined ? 0 : messages.lastIndexOf(input) + 1;
  startByTranscript.set(messages, new Set(messages.slice(0, start)));
  // The turns of a run taken up again hold these already.
  const isSaid = (message: Message): boolean =>
    isMarkedAsSaid(message) ||
    followUps.has(message) ||
    STEER.test(conversationTurnText(message.content));
  saidMeanwhileByTranscript.set(
    messages,
    turns.filter(
      (turn) => isSaid(turn) && !isSteerByAnother(turn) && messages.indexOf(turn) >= start,
    ),
  );
}

/** The mark, in a message's metadata, by which a host tells a user's words from its own notes when it folds both into a run. */
const SAID_MEANWHILE = "omegaSaidMeanwhile";

/** Whether the host that folded this message into a run says that they are the user's words. Without the mark they are not. */
export const isMarkedAsSaid = (message: Message): boolean =>
  ownField(message.metadata ?? {}, SAID_MEANWHILE) === true;

/**
 * Records those of `words` that are the user's, as turns of theirs in this run: a note of the program's, another agent's steer
 * and another reviewer's answer are none. The record keeps the mark, so a fresh start's rows still say what they are.
 */
export function noteSaidMeanwhile(messages: readonly Message[], words: readonly Message[]): void {
  const said = words
    .filter((message) => isConversationTurn(message) && !isSteerByAnother(message))
    .map((message) => ({
      ...message,
      metadata: { ...message.metadata, [SAID_MEANWHILE]: true },
    }));
  if (said.length === 0) return;
  saidMeanwhileByTranscript.set(messages, [
    ...(saidMeanwhileByTranscript.get(messages) ?? []),
    ...said,
  ]);
  userTurnsByTranscript.set(messages, [...(userTurnsByTranscript.get(messages) ?? []), ...said]);
}

const isSteerByAnother = (message: Message): boolean =>
  STEER_BY_ANOTHER.test(conversationTurnText(message.content));

/**
 * Stands behind the user's later words in the check's task. Without it an answer to "which file are you at?" passed for the end
 * of the work, or the check asked for that answer again when all was done.
 */
const STILL_ASKED =
  "A later message counts where it changes, ends or adds to what was asked for. One that only asks how the work is going, or gives thanks, changes nothing: everything asked for before it still has to be done in this run, and once that is done it needs no answer any more.";

/** Under this key the check of an answer gets the parts of its `task`: what the run was asked, and what the user said after it. */
export const ASKED_IN_PARTS: unique symbol = Symbol.for("omega.adversarial-verify.asked-in-parts");

/**
 * The task as the check of a run's answer has to know it: the run's input, and behind it what the user said while the run
 * worked. With the input alone it calls the rest missing after "stop after file 2", and sends the agent on against that word.
 * `goal` stands in for an input that nobody recorded. It is the newest user message at the run's start, so in a run taken up
 * from its checkpoint it can be another agent's note or a fresh start's brief.
 */
export function askedOfRun(
  goal: string,
  messages: readonly Message[],
): {
  readonly task: string;
  readonly [ASKED_IN_PARTS]?: { readonly first: string; readonly later: readonly string[] };
} {
  const said = saidMeanwhileByTranscript.get(messages) ?? [];
  const input = runInputByTranscript.get(messages);
  const first = input === undefined ? goal : projectSemanticGoal(input.content);
  const lines = laterMessages(said);
  if (lines.length === 0) return { task: first };
  const later = said.map((turn) => conversationTurnText(userWords(turn)));
  return {
    task: [`${first}\n`, ...lines, STILL_ASKED].join("\n"),
    [ASKED_IN_PARTS]: { first, later },
  };
}

/** Says, before each request, which window the run's overflow guard keeps it in; undefined when it knows none. */
export function noteGuardedWindow(messages: readonly Message[], tokens: number | undefined): void {
  if (tokens === undefined) guardedWindowByTranscript.delete(messages);
  else guardedWindowByTranscript.set(messages, tokens);
}

/** Whether the overflow guard of the run with this transcript cuts a request that is over `windowTokens`. */
export function isGuarded(messages: readonly Message[], windowTokens: number): boolean {
  return (guardedWindowByTranscript.get(messages) ?? Infinity) <= windowTokens;
}

/**
 * Keeps the record true when the runtime rewrites messages after the run began: `change` gives the recorded form of each
 * turn, and `row` is the new row of the run's own input, which still counts as one the run started with.
 */
export function rewriteRecordedTurns(
  messages: readonly Message[],
  change: (turn: Message) => Message,
  row?: Message,
): void {
  // The input is one of the turns: both keep to the same object.
  const changed = new Map<Message, Message>();
  const recorded = (turn: Message): Message => {
    const next = changed.get(turn) ?? change(turn);
    changed.set(turn, next);
    return next;
  };
  const turns = userTurnsByTranscript.get(messages);
  if (turns !== undefined) userTurnsByTranscript.set(messages, turns.map(recorded));
  const said = saidMeanwhileByTranscript.get(messages);
  if (said !== undefined) saidMeanwhileByTranscript.set(messages, said.map(recorded));
  const input = runInputByTranscript.get(messages);
  if (input !== undefined) runInputByTranscript.set(messages, recorded(input));
  const start = startByTranscript.get(messages);
  if (row !== undefined && start !== undefined)
    startByTranscript.set(messages, new Set([...start, row]));
}

/** A user turn without the leading `<recalled-memory>` block the turn placement gave it; any other turn as it is. */
export function withoutRecalledMemoryBlock(message: Message): Message {
  const { content } = message;
  if (typeof content === "string") {
    const rest = textAfterRecalledMemoryBlock(content);
    return rest === undefined ? message : { ...message, content: rest };
  }
  const head = content[0];
  return head?.type === "text" && textAfterRecalledMemoryBlock(head.text) === ""
    ? { ...message, content: content.slice(1) }
    : message;
}

/**
 * The text after a leading `<recalled-memory>` block: `""` for the block alone (the leading part of a parts input),
 * the rest for `<block>\n\n<text>`, and `undefined` for any other text. The first closing tag ends the block, since
 * the block escapes any closing tag inside it.
 */
export function textAfterRecalledMemoryBlock(text: string): string | undefined {
  const closing = "\n</recalled-memory>";
  if (!text.startsWith("<recalled-memory>\n")) return undefined;
  const end = text.indexOf(closing);
  if (end < 0) return undefined;
  const after = text.slice(end + closing.length);
  return after === "" ? "" : after.startsWith("\n\n") ? after.slice(2) : undefined;
}

/** Whether a user row of a run's checkpoint can be the run's own input: no note or continuation that came during the run. */
function isRunInput(message: Message): boolean {
  if (isUserTurn(message))
    return !STEER.test(conversationTurnText(message.content)) && !isMarkedAsSaid(message);
  return (
    message.role === "user" &&
    (isSyntheticTurn(message) ||
      RUN_INPUT_CONTINUATIONS.has(ownField(message.metadata ?? {}, "runtimeContinuation")))
  );
}

/**
 * What a run has to answer when its transcript ends with its input or with a later message of the user's: the words without what the program
 * added to them, and no picture or file. Undefined behind anything else, such as a tool's result.
 */
export function messageToAnswer(
  messages: readonly Message[],
): { readonly words: string; readonly isOfUser: boolean } | undefined {
  const last = messages.at(-1);
  if (last?.role !== "user") return undefined;
  const isOfUser = isConversationTurn(last) && !isSteerByAnother(last);
  if (!isOfUser && last !== runInputByTranscript.get(messages)) return undefined;
  return { words: conversationTurnText(userWords(last)).trim(), isOfUser };
}

/** The user's own turns that the run with this transcript began with, oldest first; undefined for a transcript no run recorded. */
export function conversationUserTurns(
  messages: readonly Message[],
): readonly Message[] | undefined {
  const said = saidMeanwhileByTranscript.get(messages) ?? [];
  return userTurnsByTranscript.get(messages)?.filter((turn) => !said.includes(turn));
}

/** The user's own turns, then the run's own input when a program marked it as not the user's: what the run was asked, oldest first. */
export function requestTurns(messages: readonly Message[]): readonly Message[] {
  const input = runInputByTranscript.get(messages);
  const turns = userTurnsByTranscript.get(messages) ?? [];
  return input === undefined || !isSyntheticTurn(input) ? turns : [...turns, input];
}

/**
 * The goal of a multi-turn run: the conversation's first request, so a short follow-up ("Yes, proceed") does not replace
 * the task the conversation is about, then what the user said after it, so a rule the user has lifted no longer holds.
 * Undefined for a single-shot run in which the user said nothing more: it keeps its own input as the goal.
 */
export function conversationGoal(messages: readonly Message[]): string | undefined {
  const turns = userTurnsByTranscript.get(messages) ?? [];
  const said = saidMeanwhileByTranscript.get(messages) ?? [];
  // Where a program wrote the run's input, what the user says during the run is not what it is about.
  const asked =
    firstTurnWithText(turns.filter((turn) => !said.includes(turn))) ??
    (said.length > 0 ? runInputByTranscript.get(messages) : undefined);
  if (requestTurns(messages).length < 2 || asked === undefined) return undefined;
  const first = projectSemanticGoal(userWords(asked));
  const later = laterMessages(
    turns.slice(turns.indexOf(asked) + 1).filter((turn) => !isSteerByAnother(turn)),
  );
  return later.length === 0 ? first : [`${first}\n`, ...later].join("\n");
}

/** What the user said in `turns`, as numbered lines under their header, the newest that fit; empty when no turn holds text. */
function laterMessages(turns: readonly Message[]): string[] {
  const later: string[] = [];
  let left = MAX_LATER_CHARS;
  let omitted = 0;
  for (const turn of [...turns].reverse()) {
    const text = conversationTurnText(userWords(turn));
    if (text.trim().length === 0) continue;
    if (omitted > 0 || left < MIN_LATER_CHARS) {
      omitted += 1;
      continue;
    }
    const quoted = quotedWithin(text, left);
    later.unshift(quoted);
    left -= quoted.length + LIST_NUMBER_CHARS;
  }
  if (later.length === 0) return [];
  return [
    LATER_MESSAGES_HEADER,
    ...(omitted > 0
      ? [`(${omitted} older ${omitted === 1 ? "message is" : "messages are"} not listed.)`]
      : []),
    ...later.map((text, index) => `${index + 1}. ${text}`),
  ];
}

function firstTurnWithText(turns: readonly Message[]): Message | undefined {
  return turns.find((turn) => conversationTurnText(userWords(turn)).trim().length > 0);
}

/** The first request, bounded, with each part that is not text named by its type; undefined when no turn holds text. */
export function firstRequest(turns: readonly Message[]): string | undefined {
  const asked = firstTurnWithText(turns);
  return asked === undefined ? undefined : projectSemanticGoal(userWords(asked));
}

/**
 * The one question memory is asked with on every turn of a run, so that its answers, which stand at the start of each
 * request, stay the same: the conversation's first request, or the run's input when that is all it began with. Undefined
 * while the run's goal is that text already.
 */
export function steadyQuestion(messages: readonly Message[]): string | undefined {
  const turns = conversationUserTurns(messages) ?? [];
  if (turns.length > 1) return firstRequest(turns);
  const input = runInputByTranscript.get(messages);
  if (input === undefined || (saidMeanwhileByTranscript.get(messages) ?? []).length === 0)
    return undefined;
  return (
    (isSyntheticTurn(input) ? firstRequest(turns) : undefined) ?? projectSemanticGoal(input.content)
  );
}

/** The newest message that a program marked as the summary of the conversation before it. */
export function conversationSummary(messages: readonly Message[]): Message | undefined {
  return [...messages]
    .reverse()
    .find((message) => ownField(message.metadata ?? {}, SYNTHETIC_TURN) === COMPACT_SUMMARY_TURN);
}

/** One quote, given the most characters it may take. */
type Quote = (most: number) => string;
const NO_QUOTE: Quote = () => "";

function quote(header: string, content: Message["content"]): Quote {
  return (most) => {
    const room = most - header.length - 1;
    const text = quotedWithin(content, Math.max(room, MIN_QUOTE_TEXT_CHARS));
    return text.length > room ? "" : `${header}\n${text}`;
  };
}

/**
 * Two quotes within `most` characters: each may take half of them, and what the other leaves of its half. When there is
 * room for one only, it is `a`.
 */
function sharedQuotes(most: number, a: Quote, b: Quote): [a: string, b: string] {
  const first = a(most - b(Math.floor(most / 2)).length) || a(most);
  return [first, first === "" && a !== NO_QUOTE ? "" : b(most - first.length)];
}

/** The largest step that takes at most a third of `budgetTokens`, the room for the messages in view; at least the last one. */
export function quotedCharsWithin(budgetTokens: number): number {
  return (
    QUOTED_CHAR_STEPS.find((most) => most / 4 <= budgetTokens / 3) ?? QUOTED_CHAR_STEPS.at(-1)!
  );
}

/**
 * What a run must not forget, for a request whose `shown` messages no longer hold it: the newest summary of the
 * conversation, the first request as a message of the user's, quoted as history, and the run's own input, under words that
 * say whether the user wrote it. What the program added to an input of the user's is quoted by itself. Each has the rank it
 * had, and none is still shown (it would only be a second copy). Together they take at most `most` characters. The run's
 * own input holds back what it needs, at most a third; while it is still shown, a first request that fits into
 * {@link MAX_QUOTED_CHARS} gets that room as well. The first request comes whole when it fits beside what is held back, and
 * the summary takes what is left. A first request that has to be cut anyway leaves the summary up to a quarter of its
 * room. What is cut is cut in steps of a twelfth, so the start of the request stays the same from one short input to the
 * next.
 */
export function quotedRequests(
  transcript: readonly Message[],
  shown: readonly Message[],
  most: number = MAX_QUOTED_CHARS,
): readonly Message[] {
  const asked = firstTurnWithText(userTurnsByTranscript.get(transcript) ?? []);
  const summary = conversationSummary(transcript);
  const input = runInputByTranscript.get(transcript);
  const fromUser = input !== undefined && isConversationTurn(input);
  const words = input === undefined ? "" : fromUser ? userWords(input) : input.content;
  const addition = fromUser ? programAddition(input) : "";

  const summaryText = summary === undefined ? "" : conversationTurnText(summary.content);
  const request = asked === undefined ? NO_QUOTE : quote(QUOTED_REQUEST_HEADER, userWords(asked));
  // A summary says itself what it is, so it comes back as it was when there is room for it.
  const summaryWithin = (room: number, cut: number): string =>
    summaryText.length <= room ? summaryText : quote(QUOTED_SUMMARY_HEADER, summaryText)(cut);
  const ownWords =
    input === asked || projectSemanticGoal(words).trim() === ""
      ? NO_QUOTE
      : quote(fromUser ? QUOTED_INPUT_HEADER : QUOTED_TASK_HEADER, words);
  const addedWords = addition === "" ? NO_QUOTE : quote(QUOTED_ADDITION_HEADER, addition);

  const isShown = (row: Message, contents: readonly Message["content"][]): boolean =>
    shown.some((message) => {
      if (message.role !== "user") return false;
      const text = conversationTurnText(message.content);
      const asked = conversationTurnText(row.content);
      // The record leaves out the memory a run put in front of its input, and a fresh start's brief opens with the goal.
      return (
        text === asked ||
        conversationTurnText(withoutRecalledMemoryBlock(message).content) === asked ||
        contents.some((content) => text.startsWith(`[ANCHOR:GOAL] ${projectSemanticGoal(content)}`))
      );
    });
  const inputShown = input !== undefined && isShown(input, [input.content]);

  const free = most - sharedQuotes(Math.floor(most / 3), ownWords, addedWords).join("").length;
  const whole = request(2 * MAX_QUOTED_CHARS);
  // An input still shown is not quoted: a first request that can come whole at all gets what it holds back.
  const room = inputShown && whole.length > free && whole.length <= MAX_QUOTED_CHARS ? most : free;
  const cut = Math.floor((Math.floor((room * 12) / most) * most) / 12);
  const quarter = Math.floor(cut / 4);
  const first =
    whole.length <= room ? whole : request(cut - summaryWithin(quarter, quarter).length);
  const before = summaryWithin(room - first.length, cut - first.length);
  const [own, added] = sharedQuotes(most - first.length - before.length, ownWords, addedWords);

  const turn = (row: Message | undefined, content: string): Message[] => {
    if (row === undefined || content === "") return [];
    const mark = isConversationTurn(row) ? undefined : row.metadata;
    const parts = mark === undefined ? [userWords(row), row.content] : [row.content];
    return isShown(row, parts)
      ? []
      : [{ role: "user", content, ...(mark === undefined ? {} : { metadata: mark }) }];
  };
  const addedTurn: Message[] =
    added === "" || inputShown
      ? []
      : [{ role: "user", content: added, metadata: { [SYNTHETIC_TURN]: PROGRAM_ADDITION } }];
  return [...turn(summary, before), ...turn(asked, first), ...turn(input, own), ...addedTurn];
}

/**
 * What the run added to its transcript behind the `front` leading instructions: the messages the overflow guard may cut.
 * Like the guard, it knows a message by its object, so a rule the run started with is not the run's when a host hook
 * returns it again. Empty for a transcript no run recorded.
 */
export function addedByRun(messages: readonly Message[], front: number): readonly Message[] {
  const start = startByTranscript.get(messages);
  return start === undefined ? [] : messages.slice(front).filter((message) => !start.has(message));
}
