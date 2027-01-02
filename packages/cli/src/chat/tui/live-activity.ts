/**
 * live-activity — what the one live activity line says while the chat is busy. PURE: no React, no
 * timers, no I/O. The Ink leaf (components/WorkingIndicator.tsx) owns the ticking clock and calls
 * {@link describeLiveActivity} with the current time, so every countdown and "no data for N s"
 * notice is derived from timestamps, never from a label someone has to keep re-sending.
 *
 * The line always answers four questions, in this order of importance:
 *   1. Is something happening?            an animated glyph (a still `●` with motion off)
 *   2. What is it doing?                  a phase: "thinking", "reading 3 files", "running tests",
 *                                         "waiting for provider", "retrying in 4s", or the
 *                                         controller's own specific label
 *   3. How long has it been?              the turn's elapsed time, and a token estimate once text streams
 *   4. What can I do about it?            "esc to interrupt", or, over a stalled stream, the way out
 *
 * Silence is never shown as progress: when a model-bound phase has received nothing for
 * {@link QUIET_NOTICE_MS} the line says so ("no data for 18s"), and past {@link STALL_NOTICE_MS} it
 * turns to a warning with the action to take. A model call that has sent nothing to show for that
 * long is no longer called "thinking": the line says it is {@link WAITING_PHASE}. Before the first word of an answer it
 * says after {@link LATE_ANSWER_MS} who has not answered yet, or what Omega does itself before it asks. A running tool is not silence (a test suite is quiet
 * while it works), so the line says for how long a command runs and what it printed last, and in a quiet tone that nothing has come from
 * it for a while. A tool of which nothing can be heard gets a "still running" note after {@link SLOW_TOOL_NOTICE_MS}.
 */
import type { QuickShellNoResult } from "./quick-shell-cancel.js";
import type { TuiToolState } from "./types.js";
import { reasoningStatusPhrase } from "./reasoning-status.js";
import { screenToolName } from "./plain-screen.js";
import { salientToolDetail } from "./tool-format.js";
import type { ToolWait } from "../tool-wait.js";
import type { AnswerWait } from "../own-wait.js";

/** Spinner cadence for the activity line: 10 frames a second (100ms), the ceiling for TUI animation, on the shared motion clock. */
export const ACTIVITY_SPINNER_MS = 100;
/** A message that has waited this long for the first word of its answer is told what it waits for. */
export const LATE_ANSWER_MS = 5_000;
/** A model-bound phase silent this long gets a calm "no data for N s" note. */
export const QUIET_NOTICE_MS = 15_000;
/** A model-bound phase silent this long turns into a warning that names the way out. */
export const STALL_NOTICE_MS = 30_000;
/** A tool running this long gets a "still running" note (tools are allowed to be quiet). */
export const SLOW_TOOL_NOTICE_MS = 60_000;
/** A tool whose own work has not started, or has ended without a result yet, says what it waits for after this long. */
export const TOOL_WAIT_NOTICE_MS = 3_000;
/** The time of a command is no news before. */
const COMMAND_TIME_MS = 3_000;
/** So much of a command stays in a narrow window before its last line gives way. */
const LEAST_COMMAND = 16;
/** A shorter piece of a summary says nothing. */
const LEAST_SUMMARY = 12;
/** How long a provider failover stays named on the line after it happened. */
export const FAILOVER_NOTICE_MS = 15_000;
/** How long a one-off status notice (see {@link isStatusNotice}) rides along on the line. */
export const STATUS_NOTICE_MS = 8_000;
/** The glyph the line shows instead of a spinner when motion is off (reduced motion, not a TTY). */
export const STILL_ACTIVITY_GLYPH = "●";

/** How the line is coloured: calm work, a quiet wait, a stall, a retry/failover, a slow tool. */
export type ActivityTone = "working" | "quiet" | "stalled" | "retry" | "slow";

/** What is heard of the tools that run now (live-activity-tracker.ts). Left out where their output cannot be heard. */
export interface ToolNow {
  /** When the command began, while it is the only tool that runs. */
  readonly since?: number;
  /** The last line that it printed. */
  readonly line?: string;
  /** Nothing has come from any of them for a while: `no output for 40s`, `no answer for 40s`. */
  readonly quiet?: string;
}

/** The slice of a live tool row the line reads. */
export interface ActivityTool {
  readonly id: string;
  readonly name: string;
  readonly state: TuiToolState;
  readonly detail?: string;
}

/** Everything {@link describeLiveActivity} needs; times are epoch milliseconds. */
export interface LiveActivityInput {
  /** What the model does, in the words of the running rows (run-block.ts): they stand in place of the phase and of "no data for". */
  readonly aboutModel?: string;
  /** The model has begun and nothing of its answer has come: a long silence is usual then, and no fault. */
  readonly awaitsFirstWord?: boolean;
  readonly now: number;
  /** When this busy period started. */
  readonly busySince: number;
  /** The last moment anything arrived: a stream delta, reasoning, a tool event, a new label. */
  readonly lastDataAt: number;
  /** The controller's current status label (`state.status.statusLabel`). */
  readonly statusLabel: string;
  /** When {@link statusLabel} last changed, so a "waiting 4s" retry label can count down. */
  readonly labelSince: number;
  /** This turn's live tool rows. */
  readonly tools: readonly ActivityTool[];
  /** When the oldest still-running tool started (undefined when none runs). */
  readonly oldestToolSince?: number;
  /** The reasoning text streamed so far, when the provider exposes it. */
  readonly thinkingText?: string;
  /**
   * The newest reasoning summary seen this busy period. The controller mirrors it into the label and
   * the live reasoning is cleared at the next tool call, so this is how a stale mirrored label is known.
   */
  readonly reasoningLabel?: string;
  readonly thinkingStreaming?: boolean;
  /** True once answer text has streamed in the current segment. */
  readonly answerStreaming: boolean;
  /** Answer + reasoning characters received this busy period (for the token estimate). */
  readonly outputChars: number;
  /** A provider failover the controller announced during this busy period. */
  readonly failover?: FailoverNotice & { readonly at: number };
  /** A one-off note the controller put in the status label (see {@link isStatusNotice}). */
  readonly statusNotice?: { readonly text: string; readonly at: number };
  /** Override the quiet / stall thresholds (tests, and `OMEGA_TUI_STALL_NOTICE_MS`). */
  readonly quietAfterMs?: number;
  readonly stallAfterMs?: number;
  /** What a running tool waits for while its own work does not run (`tool-wait.ts`). */
  readonly toolWait?: ToolWait;
  readonly toolNow?: ToolNow;
  /** What stands between the message and the first word of its answer (own-wait.ts, held-request.ts). */
  readonly answerWait?: AnswerWait;
  /** What a silent local server does meanwhile ("the server is loading the model"): work to wait for, not a stall. */
  readonly waitingFor?: string;
}

/** What the line renders; {@link fitLiveActivity} turns it into width-bounded segments. */
export interface LiveActivityView {
  readonly tone: ActivityTone;
  /** What it is doing: "thinking", "reading 3 files", "retrying in 4s". */
  readonly phase: string;
  /** Thoughts of the model come right now: without them nobody can say that it thinks. */
  readonly thinks?: true;
  /** How long the command of {@link phase} runs: "for 45s". It stays when the phase is cut. */
  readonly runs?: string;
  /** What a tool lets hear stands here: the way out and the silence stay longest. */
  readonly ofTool?: true;
  /** A secondary detail: the reasoning summary, a retry's reason, the failover target, the last line of a command. */
  readonly summary?: string;
  /** Silence or slowness, stated as a fact: "no data for 34s", "still running after 1m 02s". */
  readonly notice?: string;
  /** Elapsed time of the busy period: "12s", "1m 04s". */
  readonly elapsed: string;
  /** {@link phase} says a time of its own: no second one stands beside it. */
  readonly hasOwnTime?: true;
  /** It thinks and has given no sign for a minute: the sign in front stands still, and nothing is called wrong. */
  readonly rests?: true;
  /** Streamed output so far: "~1.2k tokens". */
  readonly counter?: string;
  /** The action available now. */
  readonly hint: string;
  /** What {@link phase} waits for, when the answer is late, and since when. */
  readonly answerWait?: AnswerWait;
}

import { formatActivityElapsed, hasOwnTime } from "./elapsed-words.js";
export { formatActivityElapsed };

/** Streamed characters as a token estimate (chars / 4): `~840 tokens` · `~1.2k tokens` · `~12k tokens`. */
export function formatTokenEstimate(chars: number): string | undefined {
  if (!Number.isFinite(chars) || chars <= 0) return undefined;
  const tokens = Math.max(1, Math.round(chars / 4));
  const shown =
    tokens < 1000
      ? String(tokens)
      : tokens < 10_000
        ? `${(tokens / 1000).toFixed(1)}k`
        : `${Math.round(tokens / 1000)}k`;
  return `~${shown} token${tokens === 1 ? "" : "s"}`;
}

/**
 * How many characters `next` appended to `prev`. The controller keeps only the newest 4,000 reasoning
 * characters, so once that window slides `next` no longer starts with `prev`; the overlap is then found
 * by locating `prev`'s tail inside `next`. Unrelated text (a new reasoning stream) counts in full.
 */
export function appendedChars(prev: string, next: string): number {
  if (next.length === 0) return 0;
  if (next.startsWith(prev)) return next.length - prev.length;
  const probe = prev.slice(-48);
  if (probe.length >= 8) {
    const at = next.lastIndexOf(probe);
    if (at >= 0) return Math.max(0, next.length - (at + probe.length));
  }
  return next.length;
}

const TEST_COMMAND =
  /\b(?:test|tests|vitest|jest|pytest|mocha|ava|rspec|phpunit|ctest|tox|nox)\b|\bgo\s+test\b|\bcargo\s+(?:test|nextest)\b|\bmvn\b.*\btest\b|\bgradlew?\b.*\btest\b/i;

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * One line of plain text: control characters (an escape sequence in a model's reasoning summary or a
 * tool argument) become spaces, so nothing the line shows can drive the terminal.
 */
export function plainLine(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function clip(text: string, max: number): string {
  const one = plainLine(text);
  return one.length > max ? `${one.slice(0, Math.max(1, max - 1))}…` : one;
}

/** The phrase one kind of running tool contributes, keyed so like tools group ("reading 3 files"). */
function toolPhrase(tool: ActivityTool): {
  readonly key: string;
  readonly phrase: (count: number) => string;
} {
  const display = screenToolName(tool.name);
  const detail = salientToolDetail(tool.detail ?? "", 48);
  switch (display) {
    case "Read":
      return { key: "read", phrase: (n) => `reading ${plural(n, "file")}` };
    case "Write":
    case "Edit":
    case "Delete":
      return { key: "edit", phrase: (n) => `editing ${plural(n, "file")}` };
    case "List":
    case "Find":
    case "Search":
    case "Grep":
      return { key: "search", phrase: () => "searching the code" };
    case "Shell": {
      if (TEST_COMMAND.test(detail)) return { key: "tests", phrase: () => "running tests" };
      const head = detail.split(/\s+/).slice(0, 2).join(" ");
      return head.length > 0
        ? {
            key: `shell:${head}`,
            phrase: (n) =>
              n > 1 ? `running ${plural(n, "command")}` : `running ${clip(head, 24)}`,
          }
        : { key: "shell", phrase: (n) => `running ${plural(n, "command")}` };
    }
    case "Web search":
      return { key: "web", phrase: () => "searching the web" };
    case "Fetch": {
      const host = /^[a-z][a-z0-9+.-]*:\/\/([^/\s]+)/i.exec(detail)?.[1];
      return {
        key: `fetch:${host ?? ""}`,
        phrase: (n) =>
          host !== undefined && n === 1
            ? `fetching ${clip(host, 28)}`
            : `fetching ${plural(n, "page")}`,
      };
    }
    case "Plan tasks":
    case "Continue plan":
    case "Check plan":
      return { key: "plan", phrase: () => "planning tasks" };
    case "Run agents":
      return { key: "agents", phrase: () => "running agents" };
    case "Run a script with agents":
      return { key: "agents", phrase: () => "running a script with agents" };
    case "Remember":
    case "Recall":
    case "Forget":
      return { key: "memory", phrase: () => "checking memory" };
    case "Tool search":
      return { key: "tool-search", phrase: () => "looking for a tool" };
    default:
      if (display.endsWith(" status")) return { key: "status", phrase: () => "checking its own state" };
      if (/ background /u.test(display)) return { key: "background", phrase: () => "handling background work" };
      if (display.startsWith("Browser"))
        return { key: "browser", phrase: () => "using the browser" };
      if (display.startsWith("Team "))
        return { key: "team", phrase: (n) => `${plural(n, "helper")} working` };
      return { key: `tool:${display}`, phrase: () => `using ${clip(display, 28)}` };
  }
}

/**
 * One phrase for the tools running now: "reading 3 files", "running tests",
 * "reading 2 files · searching the code", "+1 more" past two kinds. Undefined when none runs.
 */
export function runningToolsPhrase(tools: readonly ActivityTool[]): string | undefined {
  const groups = new Map<string, { phrase: (count: number) => string; count: number }>();
  for (const tool of tools) {
    if (tool.state !== "running") continue;
    const { key, phrase } = toolPhrase(tool);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { phrase, count: 1 });
    else group.count += 1;
  }
  if (groups.size === 0) return undefined;
  const parts = [...groups.values()].map((g) => g.phrase(g.count));
  return parts.length <= 2
    ? parts.join(" · ")
    : `${parts.slice(0, 2).join(" · ")} · +${parts.length - 2} more`;
}

/** A retry wait as the controller labels it (turn-retry.ts): `↻ retrying 1/2 — rate limited, waiting 1.2s`. */
export interface RetryWait {
  readonly kind: "retrying" | "reconnecting";
  readonly attempt: number;
  readonly max: number;
  readonly reason: string;
  readonly delayMs: number;
}

const RETRY_LABEL = /^↻ (retrying|reconnecting) (\d+)\/(\d+) — (.+), waiting (\d+(?:\.\d+)?)s$/u;

/** Parse a turn or transport retry label; undefined for anything else. */
export function parseRetryLabel(label: string): RetryWait | undefined {
  const m = RETRY_LABEL.exec(label.trim());
  if (m === null) return undefined;
  return {
    kind: m[1] === "reconnecting" ? "reconnecting" : "retrying",
    attempt: Number(m[2]),
    max: Number(m[3]),
    reason: m[4]!.trim(),
    delayMs: Math.round(Number(m[5]) * 1000),
  };
}

/** A wait for the provider's own limit (turn-retry.ts): `↻ The provider asks for a pause; trying again in 11.4s`. */
const PAUSE_LABEL = /^↻ The (provider [^;]+); trying again in (\d+(?:\.\d+)?)s$/u;

/** Core's stream-idle guard label (model-stream-stall.ts): a stalled stream sent once more. */
const STREAM_STALL_LABEL = /^Model stream stalled; retrying/u;

/** The controller's failover receipt (durable-turn.ts `formatFailoverReceipt`). */
export interface FailoverNotice {
  readonly from: string;
  readonly to: string;
  readonly reason: string;
}

const FAILOVER_RECEIPT = /^⇄ failover — (.+?) was (.+?); switched to (.+?), re-running this turn(?: · .+)?$/u;

/** Parse a failover receipt; undefined for any other message. */
export function parseFailoverNotice(text: string): FailoverNotice | undefined {
  const m = FAILOVER_RECEIPT.exec(text.trim());
  return m === null ? undefined : { from: m[1]!.trim(), reason: m[2]!.trim(), to: m[3]!.trim() };
}

/** The codes a turn-ending failure carries (turn-error-copy.ts): the whole turn stopped, not one tool. */
const TURN_FAILURE_CODE = /\[TUI-(?:TURN-001|CREDITS-402)\]/u;

/**
 * The one-line reason when `text` is a system message announcing that the turn failed, else
 * undefined. The first line of the classified copy is its plain-words cause.
 */
export function turnFailureReason(text: string): string | undefined {
  if (!TURN_FAILURE_CODE.test(text)) return undefined;
  const first =
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !TURN_FAILURE_CODE.test(line)) ?? "";
  const reason = first.replace(/^(?:✗\s*)?(?:Message failed|Not finished):\s*/iu, "").replace(/[.:]\s*$/u, "");
  return reason.length > 0 ? clip(reason, 72) : "the turn could not finish";
}

/**
 * What a command that asks a model prints when it has no result, as text and as `--json`: the first
 * sentence of the reason in the card, or the words the line says instead.
 */
const NO_RESULT: readonly (readonly [command: string, card: RegExp, reason?: string])[] = [
  ["/btw", /^\s*Side question failed: (.+?)(?:\. .*|\.)?(?:\n|$)/u],
  ["/btw", /^\{"sideAnswer":\{.*"ok":false/u, "no answer"],
  ["/plan", /^ *⚠ could not draft a plan: (?:Not finished: )?(.+?)(?:\. .*|\.)?$/mu],
  [
    "/plan",
    /^ *⚠ I couldn't turn that into a runnable plan|^\{"plan":"(?:error|unparseable)"/mu,
    "no runnable plan",
  ],
  [
    "/plan",
    /^ *plan \w+ ·.* [1-9]\d* failed|^\{"planExecution":\{.*"status":"failed"/mu,
    "a step of the plan failed",
  ],
  // A step that went round in a circle after a call in it was not approved is `denied`, and says that it is not finished.
  [
    "/plan",
    /^(?: *✗ step \d+ denied — |\{"planExecution":\{.*"status":"denied","detail":")Not finished: the last steps brought nothing new/mu,
    "a step of the plan is not finished",
  ],
];

/** The command a status label names: `running /delegate`, also with its last output line behind it. */
export function commandOfLabel(label: string): string | undefined {
  return /^running (\/\S+)/u.exec(label.trim())?.[1];
}

/** The one-line reason when `text` is the message in which `command` says that it failed, else undefined. */
export function commandFailureReason(text: string, command: string): string | undefined {
  const [heading = "", cause = "", ...rest] = text.split("\n");
  // The card of slash-failure-copy.ts: the command and the code, the cause, the next step. Not every card has a cause.
  if (heading.startsWith(`${command} `) && heading.endsWith("[TUI-COMMAND-001]")) {
    const said = rest.length === 0 ? "" : cause.replace(/^Message failed(?::\s*|\.$)/u, "");
    const reason = said || (/^Provider: (.+)$/mu.exec(text)?.[1] ?? "");
    return clip(reason.replace(/[.:]\s*$/u, ""), 72) || "the command could not finish";
  }
  for (const [name, card, reason] of NO_RESULT) {
    const found = name === command.toLowerCase() ? card.exec(text) : null;
    if (found !== null) return reason ?? clip(found[1]!, 72);
  }
  return undefined;
}

/**
 * A one-off note the controller shows in the status label rather than the transcript, such
 * as `sleep-inhibitor: … unavailable — this machine may sleep during long turns.` It is not what the
 * turn is doing: the line keeps the phase it had and shows the note beside it for a few seconds, and
 * it is not data from the model (it never resets the silence clock).
 */
export function isStatusNotice(label: string): boolean {
  return /^sleep-inhibitor: /u.test(label.trim());
}

/** What the line shows for that note: what it means for the person, short enough to stay whole at 80 columns. */
export const SLEEP_NOTICE = "this machine may go to sleep";

/** Labels that only say "busy" — the line replaces them with what the stream shows. */
const GENERIC_BUSY_LABELS = new Set([
  "",
  "thinking",
  "working",
  "running tools",
  "streaming",
  "answering directly",
  "planning the work",
]);

/**
 * Labels of busy work that is not a model call: a slash command (`running /plan`, with its last output
 * line), a `!` shell (`shell: npm`), session start-up, and the controller's idle words.
 */
const NON_MODEL_LABEL =
  /^(?:running \/|shell: |starting$|setup complete$|no backend$|no model\b|ready$|interrupted$|failed$|error$|compacting\b)/iu;

function isNonModelLabel(label: string): boolean {
  return NON_MODEL_LABEL.test(label.trim());
}

/**
 * The phase of a model call that has sent nothing for {@link QUIET_NOTICE_MS} with no reasoning to
 * show: nothing seen says the model is thinking, only that the chat is waiting on the provider.
 */
export const WAITING_PHASE = "waiting for provider";

/** The hint shown on a normal busy line. Kept verbatim: tests and docs name it. */
export const INTERRUPT_HINT = "esc to interrupt";
/** The hint over a stalled stream. Both keys in order: a message sent again without Esc is a second question. */
export const STALLED_HINT = "esc to stop, then ↑ to resend";
/** Quiet waiting sentence shown after 3 minutes of pre-answer silence. */
const LONG_THOUGHT_ADVICE_MS = 180_000;
const LONG_THOUGHT_ADVICE = "A long thought can take minutes. Esc stops.";

const STILL_RUNNING = ", still running";
const STILL_WAITING = ", still waiting";

/** Decide what the activity line says right now. Pure; call it on every tick with the current time. */
export function describeLiveActivity(input: LiveActivityInput): LiveActivityView {
  const now = input.now;
  const elapsed = formatActivityElapsed(now - input.busySince);
  const counter = formatTokenEstimate(input.outputChars);
  const quietAfter = input.quietAfterMs ?? QUIET_NOTICE_MS;
  const stallAfter = Math.max(quietAfter, input.stallAfterMs ?? STALL_NOTICE_MS);
  const label = input.statusLabel.trim();
  const base = { elapsed, ...(counter !== undefined ? { counter } : {}) };
  const failoverSummary =
    input.failover !== undefined && now - input.failover.at < FAILOVER_NOTICE_MS
      ? `switched to ${clip(input.failover.to, 32)} (${input.failover.from} ${input.failover.reason})`
      : input.statusNotice !== undefined && now - input.statusNotice.at < STATUS_NOTICE_MS
        ? SLEEP_NOTICE
        : undefined;

  // The next try is under way: how that one goes says more than how the last one ended.
  if (input.aboutModel !== undefined && input.waitingFor === undefined && /, try \d+\b/u.test(input.aboutModel) && !GENERIC_BUSY_LABELS.has(label.toLowerCase()) && isAboutTries(label)) {
    const quietTry = Math.max(0, now - input.lastDataAt);
    const isDead = input.awaitsFirstWord !== true && hasOwnTime(input.aboutModel) && quietTry >= stallAfter;
    const isLongWait = !isDead && !input.answerStreaming && !hasOwnTime(input.aboutModel) && quietTry >= LONG_THOUGHT_ADVICE_MS;
    return {
      ...base,
      tone: isDead ? "stalled" : "quiet",
      phase: input.aboutModel,
      ...ownTime(input.aboutModel),
      ...(resting(input.aboutModel).rests === true || (!isDead && quietTry >= 60_000) ? { rests: true as const } : {}),
      hint: isDead ? STALLED_HINT : isLongWait ? LONG_THOUGHT_ADVICE : INTERRUPT_HINT,
    };
  }

  // 1. A service that cannot be reached is named, while the next try is waited for and while it runs.
  if (input.answerWait?.kind === "failed" && input.waitingFor === undefined)
    return { ...base, answerWait: input.answerWait, tone: "retry", phase: input.answerWait.text, hint: "esc to cancel" };

  // A retry or reconnect wait: count it down from when the label appeared.
  const retry = parseRetryLabel(label);
  if (retry !== undefined) {
    const remaining = retry.delayMs - Math.max(0, now - input.labelSince);
    const verb = retry.kind === "reconnecting" ? "reconnecting" : "retrying";
    return {
      ...base,
      tone: "retry",
      phase:
        remaining > 0 ? `${verb} in ${Math.max(1, Math.ceil(remaining / 1000))}s` : `${verb} now`,
      summary: `${retry.reason} · attempt ${retry.attempt} of ${retry.max}`,
      hint: "esc to cancel",
    };
  }
  const pause = PAUSE_LABEL.exec(label);
  if (pause !== null) {
    const remaining = Number(pause[2]) * 1000 - Math.max(0, now - input.labelSince);
    return {
      ...base,
      tone: "retry",
      // The time comes first: a narrow screen drops the rest.
      phase: `trying again ${remaining > 0 ? `in ${Math.max(1, Math.ceil(remaining / 1000))} s` : "now"}`,
      summary: `the ${pause[1]}`,
      hint: "esc to stop",
    };
  }
  if (STREAM_STALL_LABEL.test(label)) {
    return {
      ...base,
      tone: "retry",
      phase: "stream stalled · sending again",
      summary: "the provider went quiet",
      hint: INTERRUPT_HINT,
    };
  }
  if (label.endsWith("replacing the cut-off reply")) {
    return {
      ...base,
      tone: "retry",
      phase: "reconnecting now",
      summary: "the line dropped",
      hint: INTERRUPT_HINT,
    };
  }
  if (label === "recovering after provider error") {
    return {
      ...base,
      tone: "retry",
      phase: "recovering after a provider error",
      hint: INTERRUPT_HINT,
    };
  }

  // 2. Tools running: they are allowed to be quiet; name them, and say when one is slow.
  const toolPhraseNow = runningToolsPhrase(input.tools);
  if (toolPhraseNow !== undefined) {
    const runFor = input.oldestToolSince !== undefined ? now - input.oldestToolSince : 0;
    const wait = runFor >= TOOL_WAIT_NOTICE_MS && input.toolWait !== undefined && now - input.toolWait.since >= 1_000 ? input.toolWait.what : undefined;
    const { since, line, quiet } = wait === undefined ? (input.toolNow ?? {}) : {};
    const runs = since !== undefined && now - since >= COMMAND_TIME_MS ? `for ${formatActivityElapsed(now - since)}` : undefined;
    const slow = wait !== undefined || (runFor >= SLOW_TOOL_NOTICE_MS && runs === undefined && quiet === undefined);
    const summary = failoverSummary ?? line;
    return {
      ...base,
      tone: slow ? "slow" : quiet !== undefined ? "quiet" : "working",
      phase: toolPhraseNow,
      ...(runs !== undefined ? { runs } : {}),
      ...(runs !== undefined || line !== undefined || quiet !== undefined ? { ofTool: true as const } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(slow
        ? { notice: wait ?? `still running after ${formatActivityElapsed(runFor)}` }
        : quiet !== undefined
          ? { notice: `${quiet}${quiet.startsWith("no answer") ? STILL_WAITING : STILL_RUNNING}` }
          : {}),
      hint: INTERRUPT_HINT,
    };
  }

  // 3. Not waiting on a model: a command, a `!` shell, start-up. Its label is the phase, and silence
  //    is expected (a command prints when it prints). At start-up it can be said what takes so long.
  const late = lateAnswer(input, Math.min(LATE_ANSWER_MS, quietAfter));
  if (isNonModelLabel(label) && !(late?.kind === "own" && /^starting$/iu.test(label))) {
    return {
      ...base,
      tone: "working",
      phase: label.replace(/^shell: (?=\S)/u, "running "), // a `!` line is said as every other command
      ...(failoverSummary !== undefined ? { summary: failoverSummary } : {}),
      hint: INTERRUPT_HINT,
    };
  }

  // 4. Everything else waits on a model, so silence is worth naming. The phase is "writing" while the
  //    answer streams and "thinking" while reasoning streams or the label is generic or a reasoning
  //    summary the controller mirrored into it (that summary goes stale once the reasoning ends, so it
  //    never stands as a phase of its own); a specific pass label ("verifying answer grounding") stays.
  const thinkingPhrase =
    input.thinkingText !== undefined ? reasoningStatusPhrase(input.thinkingText) : "";
  const labelIsReasoning =
    label.length > 0 && (label === thinkingPhrase || label === input.reasoningLabel);
  const generic = GENERIC_BUSY_LABELS.has(label.toLowerCase());
  // Reasoning this model call produced (the controller clears it at the next tool call).
  const reasoningNow = thinkingPhrase.length > 0;
  const phase =
    input.answerStreaming && (generic || labelIsReasoning)
      ? "writing"
      : labelIsReasoning || (generic && reasoningNow)
        ? "thinking"
        : label.length > 0
          ? label
          : "thinking";
  const summary =
    failoverSummary ??
    (reasoningNow && !input.answerStreaming && (generic || labelIsReasoning)
      ? thinkingPhrase
      : undefined);
  const thinks = !input.answerStreaming && (reasoningNow || input.thinkingStreaming === true);
  const quiet = Math.max(0, now - input.lastDataAt);
  // Silence under a label that only says "busy", with no reasoning or answer to show, is a wait on
  // the provider, not thinking anyone can see. A specific pass label keeps its name.
  const shownPhase = late !== undefined && (generic || labelIsReasoning || late.kind === "own") ? late.text :
    (quiet >= quietAfter || input.waitingFor !== undefined) && (generic || labelIsReasoning) && !reasoningNow && !input.answerStreaming
      ? input.waitingFor ?? WAITING_PHASE
      : phase;
  // Omega's own work and a provider that shows it is there are something to wait for, not a stall.
  const isSilent = input.waitingFor === undefined && input.awaitsFirstWord !== true && (late === undefined || late.kind === "silent");
  const wait = late !== undefined ? { answerWait: late } : {};
  if (input.aboutModel !== undefined && input.waitingFor === undefined && (generic || labelIsReasoning) && late?.kind !== "own") {
    const hasEmbeddedTime = hasOwnTime(input.aboutModel);
    if (!input.answerStreaming && !hasEmbeddedTime) {
      const isLongWait = quiet >= LONG_THOUGHT_ADVICE_MS;
      const rests = resting(input.aboutModel).rests === true || quiet >= 60_000;
      return {
        ...base,
        ...wait,
        tone: failoverSummary !== undefined ? "retry" : rests ? "quiet" : "working",
        phase: input.aboutModel,
        ...(rests ? { rests: true as const } : {}),
        ...(thinks ? { thinks } : {}),
        ...(summary !== undefined ? { summary } : {}),
        hint: isLongWait ? LONG_THOUGHT_ADVICE : INTERRUPT_HINT,
      };
    }
    return {
      ...base,
      ...wait,
      tone: quiet >= stallAfter && isSilent ? "stalled" : quiet >= quietAfter && isSilent ? "quiet" : failoverSummary !== undefined ? "retry" : "working",
      phase: input.aboutModel,
      ...ownTime(input.aboutModel),
      ...resting(input.aboutModel),
      ...(thinks ? { thinks } : {}),
      ...(summary !== undefined ? { summary } : {}),
      hint: quiet >= stallAfter && isSilent ? STALLED_HINT : INTERRUPT_HINT,
    };
  }
  if (quiet >= stallAfter && isSilent) {
    return {
      ...base,
      ...wait,
      tone: "stalled",
      phase: shownPhase,
      ...(thinks ? { thinks } : {}),
      ...(summary !== undefined ? { summary } : {}),
      notice: `no data for ${formatActivityElapsed(quiet)}`,
      hint: STALLED_HINT,
    };
  }
  return {
    ...base,
    ...wait,
    tone: quiet >= quietAfter ? "quiet" : failoverSummary !== undefined ? "retry" : "working",
    phase: shownPhase,
    ...(thinks ? { thinks } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(quiet >= quietAfter && isSilent ? { notice: `no data for ${formatActivityElapsed(quiet)}` } : {}),
    hint: INTERRUPT_HINT,
  };
}

/** A label that says nothing but "busy", or that a try failed. Omega's own work under another label is told as before. */
const isAboutTries = (label: string): boolean =>
  GENERIC_BUSY_LABELS.has(label.toLowerCase()) ||
  parseRetryLabel(label) !== undefined ||
  PAUSE_LABEL.test(label) ||
  STREAM_STALL_LABEL.test(label) ||
  label.endsWith("replacing the cut-off reply") ||
  label === "recovering after provider error";

const resting = (words: string): Pick<LiveActivityView, "rests"> => (/, no sign for \d/u.test(words) ? { rests: true } : {});
const ownTime = (words: string): Pick<LiveActivityView, "hasOwnTime"> => (hasOwnTime(words) ? { hasOwnTime: true } : {});

/** What the first word waits for, once that is long. Omega's own work counts from the message on, a request from when it went out. */
function lateAnswer(input: LiveActivityInput, after: number): AnswerWait | undefined {
  const wait = input.waitingFor === undefined ? input.answerWait : undefined;
  if (wait === undefined) return undefined;
  const from = wait.kind === "own" ? Math.min(wait.since, input.lastDataAt) : wait.since;
  return input.now - from >= after ? wait : undefined;
}

/** One painted piece of the line, with the role that picks its colour. */
export interface ActivitySegment {
  readonly role: "phase" | "summary" | "notice" | "meta" | "hint";
  readonly text: string;
}

/**
 * Lay the view out in at most `columns - 3` cells (the glyph and its space take two, and one is spare
 * so a terminal never wraps). Pieces give way in order of importance: the token counter first, then
 * the summary (clipped while 12 cells of it still fit, else dropped), then the hint (it becomes a short
 * "esc to stop"; a calm line drops that too, a stall keeps it), then the phase is clipped, and a stall gives up its elapsed
 * time before its "no data for N s" notice is clipped. A stall keeps its notice and its way out longest.
 * Of a tool the time of the whole turn goes first, then a long command is cut, and only then the last line that it printed.
 */
export function fitLiveActivity(
  view: LiveActivityView,
  columns: number,
): readonly ActivitySegment[] {
  const budget = Math.max(8, Math.floor(columns) - 3);
  const ofTool = view.ofTool === true;
  const urgent = view.tone === "stalled" || view.tone === "slow" || (ofTool && view.tone === "quiet");
  const cells = (text: string): number => [...text].length;
  let phase = plainLine(view.phase);
  let summary = view.summary !== undefined ? plainLine(view.summary) : undefined;
  let notice = view.notice !== undefined ? plainLine(view.notice) : undefined;
  // A command that began with the turn has the same time: it is said once.
  let elapsed: string | undefined =
    view.hasOwnTime === true || view.runs === `for ${view.elapsed}` ? undefined : view.elapsed;
  let counter = view.counter;
  let hint: string | undefined = view.hint;
  let runs = view.runs;
  const build = (): ActivitySegment[] => {
    const out: ActivitySegment[] = [{ role: "phase", text: phase }];
    if (runs !== undefined) out.push({ role: "meta", text: ` ${runs}` });
    if (summary !== undefined) out.push({ role: "summary", text: ` · ${summary}` });
    if (notice !== undefined) out.push({ role: "notice", text: ` — ${notice}` });
    const meta = [elapsed, counter].filter((part): part is string => part !== undefined);
    if (meta.length > 0) out.push({ role: "meta", text: `  ${meta.join(" · ")}` });
    if (hint !== undefined) out.push({ role: "hint", text: ` · ${hint}` });
    return out;
  };
  const over = (): number => build().reduce((n, s) => n + cells(s.text), 0) - budget;
  if (over() > 0) counter = undefined;
  if (ofTool) {
    if (over() > 0) hint = "esc to stop";
    // That it still runs is what the moving glyph says too.
    if (over() > 0 && notice !== undefined) notice = notice.replace(/, still (?:running|waiting)$/u, "");
    if (over() > 0 && runs !== undefined) elapsed = undefined;
    // What no cut of the command makes room for: beside a silence its own time goes, beside a last line the key.
    const lacks = (): number => over() - Math.max(0, cells(phase) - LEAST_COMMAND);
    if (urgent && lacks() > 0) summary = undefined;
    if (urgent && lacks() > 0) runs = undefined;
    if (!urgent && summary !== undefined && lacks() > Math.max(0, cells(summary) - LEAST_SUMMARY)) hint = undefined;
    if (over() > 0) phase = clip(phase, Math.max(LEAST_COMMAND, cells(phase) - over()));
  }
  if (over() > 0 && summary !== undefined) {
    const keep = cells(summary) - over();
    summary = keep >= LEAST_SUMMARY ? clip(summary, keep) : undefined;
  }
  if (over() > 0 && hint !== undefined) hint = "esc to stop";
  if (over() > 0 && !urgent && view.hasOwnTime !== true) hint = undefined;
  if (over() > 0 && urgent) elapsed = undefined;
  if (over() > 0) phase = clip(phase, Math.max(4, cells(phase) - over()));
  if (over() > 0 && notice !== undefined)
    notice = clip(notice, Math.max(8, cells(notice) - over()));
  if (over() > 0 && hint !== undefined) hint = "esc";
  return build();
}

/** How a busy period ended. */
export interface TurnSettle {
  readonly outcome: "done" | "failed" | "interrupted";
  readonly elapsedMs: number;
  readonly tools: number;
  readonly outputChars: number;
  /** `3 not run, 1 failed`. */
  readonly leftOpen?: string;
  readonly reason?: string;
  /** The period was one `!` line that did not run, and how it ended. */
  readonly noResult?: QuickShellNoResult;
}

/**
 * The status-bar line a settled busy period leaves behind until the next one starts:
 * `✓ done in 12s · 3 tools · ~1.2k tokens` · `✗ failed after 4s — rate limited` · `■ interrupted after 9s`.
 * Without `counts` it says no number of tokens.
 */
export function formatTurnSettle(settle: TurnSettle, counts = true): string {
  const took = formatActivityElapsed(settle.elapsedMs);
  if (settle.outcome === "interrupted") return `■ interrupted after ${took}`;
  if (settle.noResult !== undefined)
    return `✗ ${settle.noResult}${settle.noResult === "command failed" ? "" : ": the command did not run"}`;
  if (settle.outcome === "failed")
    return `✗ failed after ${took}${settle.reason !== undefined ? ` — ${settle.reason}` : ""}`;
  const parts = [`✓ done in ${took}`];
  if (settle.tools > 0) parts.push(plural(settle.tools, "tool"));
  if (settle.leftOpen !== undefined) parts.push(settle.leftOpen);
  const tokens = counts ? formatTokenEstimate(settle.outputChars) : undefined;
  if (tokens !== undefined) parts.push(tokens);
  return parts.join(" · ");
}

/** Env override for the stall threshold, in milliseconds (the quiet note comes at half of it). */
export const STALL_NOTICE_ENV = "OMEGA_TUI_STALL_NOTICE_MS";

/**
 * The quiet / stall thresholds from `OMEGA_TUI_STALL_NOTICE_MS`: a positive whole number of
 * milliseconds sets the stall warning (the quiet note at half of it); anything else keeps the defaults.
 */
export function stallThresholdsFromEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): { readonly quietAfterMs: number; readonly stallAfterMs: number } {
  const raw = env?.[STALL_NOTICE_ENV]?.trim() ?? "";
  const ms = /^\d{1,9}$/u.test(raw) ? Number(raw) : Number.NaN;
  return Number.isFinite(ms) && ms > 0
    ? { quietAfterMs: Math.max(1, Math.floor(ms / 2)), stallAfterMs: ms }
    : { quietAfterMs: QUIET_NOTICE_MS, stallAfterMs: STALL_NOTICE_MS };
}
