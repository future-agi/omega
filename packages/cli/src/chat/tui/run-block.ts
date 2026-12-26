/**
 * The words of the rows above the input while Omega works: what it is doing, what it has reached, and what runs now.
 * Everything stands at the left, one thing after the other; nothing here is a word of the person or the code of a command.
 *
 *   ● Fixing the sign-in check · 24m 05s · Esc stops
 *     · Found the cause: the session cookie was set twice
 *     ✓ Changed login.ts and session.ts
 *     › Running npm test · 12s
 *       src/login.test.ts: 12 tests passed
 */
import { commandWords } from "./command-words.js";
import { actionWords, capital, doingWords, reachedRows, sortSentences } from "./run-reached.js";
import {
  LONG_TEXTS_IN_A_RUN,
  elapsed,
  isLongText,
  isPast,
  rowWidth,
  wholeMinutes,
  type DoneStep,
  type ModelActivity,
  type Run,
  type RunState,
  type RunningStep,
  type Sentence,
  type TeamInRun,
  type WrittenCall,
} from "./run-state.js";
import { freeSearchWaitsSince, WHY_SEARCH_WAITS } from "../free-search-notice.js";
import { withoutMark } from "./page.js"; import { quoted } from "../plain-tool-card.js"; import { commandAtStart, whyFailed } from "./run-tested.js";
import { stepName, stepPhrase } from "./step-names.js";
import {
  cells,
  count,
  fit,
  fitSentences,
  longTime,
  oneLine,
  plainSentences,
  A_COMMAND,
  NEXT_STEP,
  plural,
  runsAgents,
  stepTime,
} from "./step-words.js";

/** One of the running rows. `text` is fitted to the window. */
export interface BlockRow {
  readonly first: boolean;
  /** `●` what it is doing, `✓` `✗` what was reached, `›` what runs now; nothing in front of a word to the person. */
  readonly mark: "●" | "✓" | "✗" | "·" | "›" | "";
  readonly text: string;
  /** Omega needs the person, or it seems to be stuck. */
  readonly warn: boolean;
  /** It says how many helpers are at work. */
  readonly team?: boolean;
  /** What a command printed: weaker than Omega's own words. */
  readonly quoted?: true;
}

/** What it is doing stays this long, what runs now this long. */
const SENTENCE_MS = 5_000;
const SECOND_ROW_MS = 1_000;
/** The first searches of a row are answered within this time: then nothing has to be explained. */
const SEARCH_WAITS_MS = 3_000;
/** What the agent said is preferred to its thoughts for this long. */
const FRESH_MS = 30_000;
const CHECKING = "Checking the answer";
/** A command that failed this often without a success in between. */
const STUCK_AFTER = 3;
/** What was reached takes so many rows. */
const REACHED_ROWS = 2;
/** A row is read at a glance, also in a window of 240 columns. */
const MOST_CELLS = 100;
/** With less room than this for what it is doing, the way to stop it stands in the second row. */
const LEAST_WORDS = 24;
const STOPS = " · Esc stops";

export interface RunBlock {
  readonly rows: () => readonly BlockRow[];
  /** The answer that is being written is drawn above the rows. */
  readonly showsText: () => boolean;
  /** New work: nothing of the old rows is held on to. */
  readonly forget: () => void;
  /** The text that was being written was taken back: its beginning may not stay in the first row. */
  readonly takenBack: () => void;
}

export function createRunBlock(
  s: RunState,
  now: () => number,
  model: () => ModelActivity | undefined,
): RunBlock {
  /** The newest short line of its thoughts. */
  let thought: Sentence | undefined;
  let headline:
    | {
        readonly text: string;
        readonly shownAt: number;
        /** The beginning of a text that was still being written. */
        readonly live?: true;
      }
    | undefined;
  /** When the model last did something that has a word of its own: "Thinking" is counted from there. */
  let otherwiseAt = 0;
  let secondRow:
    | { readonly key: string; readonly shownAt: number; readonly draw: () => string }
    | undefined;

  const width = (): number => Math.min(rowWidth(s.window), MOST_CELLS + 2) - 2;
  const isSmall = (): boolean => s.window.columns < 60 || s.window.rows < 16;
  const stops = (): string => (s.window.escIsTaken === true ? "" : STOPS);
  const time = (ms: number): string =>
    !s.window.calm ? longTime(ms) : ms < 60_000 ? "less than a minute" : wholeMinutes(ms);
  /** ` · 12s`; nothing when the rows change only every ten seconds. */
  const since = (at: number): string =>
    s.window.calm && now() - at < 60_000 ? "" : ` · ${time(now() - at)}`;

  /** `end` stays, the words in front of it give way. */
  const row = (mark: BlockRow["mark"], text: string, end = "", warn = false): BlockRow => {
    const room = width() - (mark === "●" || mark === "" ? 0 : 2);
    return {
      first: mark === "●",
      mark,
      text: withoutStop(fitSentences(text, Math.max(8, room - cells(end))), end) + end,
      warn,
    };
  };
  const wordsRow = (forms: readonly string[]): BlockRow =>
    row("", forms.find((form) => cells(form) <= width()) ?? forms.at(-1)!);

  const rows = (): readonly BlockRow[] => {
    const { run } = s;
    if (s.approvals.size > 0) return waitingRows();
    if (run === undefined || (s.side !== undefined && s.busy)) {
      if (!s.busy || (s.answered && s.side === undefined)) return [];
      return [row("●", sideWords(), since(s.side?.since ?? s.quietSince) + stops())];
    }
    const spent = ` · ${time(elapsed(run, now()))}`;
    if (run.phase === "paused") return restRows(run, pausedWords(run), spent, PAUSED_NEXT);
    if (run.phase === "stopped") {
      const words = `Stopped by you${run.answerUnchecked ? ", the answer is not checked" : ""}`;
      return restRows(run, words, spent, STOPPED_NEXT);
    }
    if (run.phase === "stopping") {
      const last = [...s.running.values()].find((step) => !step.own);
      const waits = last === undefined ? "" : `, waiting for ${nameOf(last)} to end`;
      return [row("●", `Stopping${waits}`, spent)];
    }
    // Before the first step one row says all of it.
    if (run.steps === 0 && s.facts.team === undefined && run.said === undefined) {
      const call = callBeingWritten();
      const words =
        call === undefined || silentFor() !== undefined
          ? (modelWords(run) ?? "Thinking")
          : callWords(call, spent + stops()).slice(0, -(spent + stops()).length);
      return [row("●", words, spent + stops())];
    }
    const { asksFirst, asked } = s.facts.team ?? {};
    const below = workRow(run);
    // The question of the first Esc stands whole: behind it is what the keys do.
    if (asked !== undefined) return [row("●", asked(width()), "", true), ...doneRows(run), below];
    const printed = printedRow();
    const need = needWords(run);
    const words = need ?? headWords(run);
    const stop = asksFirst === true && stops() !== "" ? " · Esc asks, then stops" : stops();
    if (width() - cells(spent + stop) >= LEAST_WORDS)
      return [
        row("●", words, spent + stop, need !== undefined),
        ...doneRows(run, REACHED_ROWS - printed.length),
        below,
        ...printed,
      ];
    // The way to stop it matters more there than how long the step runs.
    const withStop = [
      below.text,
      below.text.replace(/ · [\d dhms]+$/u, ""),
      below.text.replace(/, [\d,]+ characters?\b.*$/su, ""),
    ]
      .map((text) => text + stop)
      .find((text) => cells(text) <= width() - 2);
    return [
      row("●", words, spent, need !== undefined),
      withStop === undefined ? below : { ...below, text: withStop },
      ...printed,
    ];
  };

  const doneRows = (run: Run, most = REACHED_ROWS): readonly BlockRow[] =>
    isSmall()
      ? []
      : reachedRows(
          run,
          s.facts.plan?.finished ?? [],
          // Its helpers are done, and the last row says what Omega does itself.
          agentsWork() ? undefined : s.facts.team?.ended,
          most,
          width() - 2,
        ).map(({ mark, text }) => row(mark, text));

  /**
   * The newest line of the command that the row above names. It stands from its first line to its end, in the place of a row
   * that says what was reached, so that the rows do not jump. A low window has no room for it, and one that is read aloud
   * would never be quiet.
   */
  const printedRow = (): readonly BlockRow[] => {
    const live = [...s.running.values()].find((step) => !step.own);
    if (live?.printed === undefined || isSmall() || s.window.calm) return [];
    if (secondRow?.key.startsWith(`now ${live.row.seq} `) !== true) return [];
    const text = `  ${fit(withoutMark(live.printed).trim(), width() - 2)}`;
    return [{ first: false, mark: "", text, warn: false, quoted: true }];
  };

  /** The card with the question stands below. In a low window it needs the row itself, and says itself that it waits. */
  const waitingRows = (): readonly BlockRow[] => {
    if (s.window.rows < 24) return [];
    const all = [...s.approvals.values()];
    const agents = all.filter((question) => question.byAgent).length;
    const who =
      agents === 0
        ? "Waiting for your answer"
        : agents === 1
          ? `${s.facts.team?.asker ?? "1 helper"} waits for your answer`
          : `${plural(agents, "helper")} wait for your answer`;
    const others = agents > 0 && s.facts.team?.othersWork !== false ? ", the others go on" : "";
    const failed = agents === 0 && !isSmall() ? failedJustNow(s.run, width() - 2) : undefined;
    return [
      row("●", who + others, since(Math.min(...all.map((question) => question.at))), true),
      ...(failed === undefined ? [] : [row("✗", failed)]),
    ];
  };
  /** At rest: what it said last when the chat does not show it, what was cut off, and how it goes on. */
  const restRows = (
    run: Run,
    words: string,
    spent: string,
    next: readonly string[],
  ): readonly BlockRow[] => {
    const said = plainSentences(run.unprinted?.slice(0, 2_000) ?? "");
    const first = row("●", words, spent);
    if (isSmall()) return [first, wordsRow(next)];
    return [
      first,
      ...(said === "" ? [] : [row("›", said)]),
      ...(run.cut === undefined ? [] : [row("›", cutWords(run.cut, width() - 2))]),
      wordsRow(next),
    ];
  };

  /** Busy without a message: the command that runs, the start, folding the chat. */
  const sideWords = (): string => {
    const text = oneLine(s.side?.label ?? s.label);
    const own = /^running (\/\S+)/u.exec(text)?.[1];
    if (own !== undefined) return `Running ${own}`;
    const command = /^shell: (.+)$/u.exec(text)?.[1];
    if (command !== undefined) return `Running ${commandWords(command).name}`;
    if (/^compacting/iu.test(text)) return "Shortening the chat so far";
    return text === "" || text === "finalizing" ? "Thinking" : capital(text);
  };

  /** It needs the person or it seems to be stuck: that comes before everything else, and says what to do. */
  const needWords = (run: Run): string | undefined => {
    const { money, team } = s.facts;
    if ((team?.needYou ?? 0) > 0) {
      const many = team!.needYou;
      return `${plural(many, "helper")} ${many === 1 ? "needs" : "need"} you`;
    }
    const last = run.lastWork;
    const times = last?.end.state === "failed" ? timesInARow(run, last) : 0;
    if (last !== undefined && times >= STUCK_AFTER)
      return `It may be stuck, ${nameOf(last)} failed ${count(times)} times in a row. Write what it should do instead`;
    if (money !== undefined && money.spent >= money.limit * 0.9)
      return `${dollars(money.spent)} of ${dollars(money.limit)} used, it stops at ${dollars(money.limit)}`;
    return run.accountExtra;
  };

  /**
   * Before the first step a text is drawn from its first letter: it may be the whole answer. After it, only once it is
   * long, and no longer after the third long one.
   */
  const showsText = (): boolean => {
    if (s.open || s.run === undefined || (s.run.steps === 0 && !s.run.goal)) return true;
    // It is finished: the person can read it while a second look judges it.
    if (isChecked() && s.written.chars > 0) return true;
    return isLongText(s.written.chars, s.written.lines) && s.run.longTexts < LONG_TEXTS_IN_A_RUN;
  };

  /** What it is doing, in its own newest words. They stay for five seconds at least. */
  const headWords = (run: Run): string => {
    // A text that stands on the screen above these rows is not said here a second time.
    const isAbove = showsText();
    if (isAbove && headline?.live === true) headline = undefined;
    const live = isAbove ? "" : doingIn(wholeSentences(plainSentences(s.written.head)));
    thought = thoughtOfNow(run) ?? thought;
    const { said } = run;
    const fresh = said !== undefined && now() - said.at < FRESH_MS;
    const { plan } = s.facts;
    // The engine keeps sentences about unchecked work to itself, so in a long run the thoughts are often the newest words.
    const known = fresh || (said?.at ?? 0) >= (thought?.at ?? 0) ? said : thought;
    const own =
      known === undefined || isPast(run, known, now()) || testedSince(run, known)
        ? ""
        : doingIn(known.text);
    const newest =
      plan?.now !== undefined
        ? { text: capital(oneLine(plan.now)) }
        : live !== ""
          ? { text: live, live: true as const }
          : {
              text:
                own === ""
                  ? actionWords(
                      run,
                      [...s.running.values()].filter((step) => !step.own),
                    )
                  : own,
            };
    const grows = headline !== undefined && newest.text.startsWith(headline.text);
    if (headline === undefined || grows || now() - headline.shownAt >= SENTENCE_MS)
      headline = { ...newest, shownAt: headline !== undefined && grows ? headline.shownAt : now() };
    return headline.text;
  };
  /** Another step ended after the sentence, and then the tests ran: it checks by now what it was at. */
  const testedSince = (run: Run, sentence: Sentence): boolean =>
    run.testsAtStep > sentence.steps + 1 ||
    ([...s.running.values()].some(({ command }) => command?.tests === true) &&
      run.steps - s.running.size > sentence.steps);
  const thoughtOfNow = (run: Run): Sentence | undefined => {
    const activity = model();
    const text = activity?.tone === "working" ? oneLine(activity.summary ?? "") : "";
    return text === "" ? undefined : { text, at: now(), steps: run.steps };
  };

  /** The helpers work, or the call that waits for them runs: the second row is theirs. After that Omega works alone. */
  const agentsWork = (): boolean =>
    s.facts.team !== undefined &&
    (s.facts.team.atWork ||
      [...s.running.values()].some((step) => step.own || runsAgents(step.row.tool ?? "")));
  /** The team, however large it is, in the words of its board: one row. */
  const teamRow = (team: TeamInRun): BlockRow => {
    const [name, words] = team.words(width() - 2 - "Helper: ".length);
    return { ...row("›", `${capital(name)}: ${words}`), team: true };
  };

  /** The call that is written, once that takes longer than a moment. */
  const callBeingWritten = (): WrittenCall | undefined =>
    s.call !== undefined && s.call.what !== NEXT_STEP && now() - s.call.since >= SECOND_ROW_MS
      ? s.call
      : undefined;
  /** `Writing index.html, 12,000 characters`: a long path gives way, the number does not. A command is short. */
  const callWords = ({ what, chars }: WrittenCall, end: string): string => {
    const much = chars === 0 || what === A_COMMAND ? "" : `, ${plural(chars, "character")}`;
    const room = width() - 2 - cells(`Writing ${much}${end}`);
    return `Writing ${fit(what, Math.max(4, room))}${much}${end}`;
  };

  /** Why a free web search waits for its turn, when nothing but searches runs. */
  const searchWaitWords = (running: readonly RunningStep[]): string | undefined => {
    const from = freeSearchWaitsSince();
    if (from === undefined || now() - from < SEARCH_WAITS_MS) return undefined;
    if (running.some((step) => step.row.tool !== "web_search")) return undefined;
    const end = since(from);
    const room = width() - 2 - cells(end);
    const words = WHY_SEARCH_WAITS.find((form) => cells(form) <= room);
    return (words ?? WHY_SEARCH_WAITS.at(-1)!) + end;
  };

  /** What runs now; for a team what its board says of it. A quick step stays for a second. */
  const workRow = (run: Run): BlockRow => {
    if (s.facts.team !== undefined && agentsWork()) return teamRow(s.facts.team);
    const running = [...s.running.values()].filter((step) => !step.own);
    const call = callBeingWritten();
    const [live] = running;
    const next =
      live !== undefined
        ? {
            key: `now ${live.row.seq} ${running.length}`,
            draw: () =>
              searchWaitWords(running) ?? runningWords(running, width() - 12) + since(live.row.at),
          }
        : call !== undefined
          ? {
              key: `call ${call.id}`,
              draw: () => {
                const silent = silentFor();
                const end =
                  silent === undefined
                    ? since(call.since)
                    : ` · no word from the model for ${silent}`;
                return callWords(call, end);
              },
            }
          : {
              key: "thinking",
              draw: () => {
                const words = modelWords(run);
                if (words !== undefined) otherwiseAt = now();
                if (words === CHECKING && isChecked())
                  return CHECKING + since(s.written.checkedSince ?? now());
                return (
                  words ?? `Thinking${since(Math.max(s.quietSince, run.startedAt, otherwiseAt))}`
                );
              },
            };
    if (
      secondRow === undefined ||
      secondRow.key === next.key ||
      now() - secondRow.shownAt >= SECOND_ROW_MS
    )
      secondRow = { ...next, shownAt: secondRow?.key === next.key ? secondRow.shownAt : now() };
    return row("›", secondRow.draw());
  };
  /** Behind an answer of the person the old notice stands for a moment: that was no silence of the model. */
  const silentFor = (): string | undefined =>
    s.running.size > 0 || now() - s.repliedAt < AFTER_A_REPLY_MS
      ? undefined
      : /^no data for (.+)$/u.exec(model()?.notice ?? "")?.[1];
  /** The answer is finished, and a second look judges it. */
  const isChecked = (): boolean => s.written.checkedSince !== undefined;
  /** What the model does while no step runs; undefined when it only thinks. */
  const modelWords = (run: Run): string | undefined => {
    const activity = model();
    if (activity?.waitingFor !== undefined && activity.phase === activity.waitingFor)
      return capital(activity.waitingFor);
    const again = /^(?:retrying|reconnecting) (?:in (\d+s)|now)/u.exec(activity?.phase ?? "");
    if (again !== null)
      return again[1] === undefined ? "Trying again now" : `Trying again in ${again[1]}`;
    if (activity?.tone === "retry") return "Trying again";
    if (isChecked()) return CHECKING;
    const silent = silentFor();
    if (silent !== undefined) return `No word from the model for ${silent}`;
    if (s.written.chars === 0) return undefined;
    const closed =
      isLongText(s.written.chars, s.written.lines) && run.longTexts >= LONG_TEXTS_IN_A_RUN;
    return closed ? `Writing, ${count(s.written.chars)} characters` : "Writing";
  };

  return {
    rows,
    showsText,
    forget: () => {
      otherwiseAt = 0;
      headline = undefined;
      thought = undefined;
      secondRow = undefined;
    },
    takenBack: () => {
      if (headline?.live === true) headline = undefined;
    },
  };
}

/** What Omega says itself of a command that did not end by itself (step-words.ts). */
const OWN_REASON = /^it (?:took too long and was ended|was ended from outside|crashed)$/u;

/**
 * `npm test failed: “Cannot find package 'left-pad'”`, when that was the last step: often it is why Omega asks again, with almost
 * the same command. The reason stands there only when it is known and there is room for all of it. It stands in marks, because the
 * command has written it: beside a question nothing may look like advice of Omega. A search that found nothing is no failure.
 */
function failedJustNow(run: Run | undefined, room: number): string | undefined {
  const last = run?.lastStep;
  if (last?.kind !== "run" || last.end.state !== "failed" || last.command?.effect === "looks")
    return undefined;
  const why = whyFailed(last);
  const failed = `${commandAtStart(nameOf(last))} failed`;
  if (why === undefined) return failed;
  const whole = `${failed}: ${OWN_REASON.test(why) ? why : quoted(why)}`;
  return cells(whole) <= room ? whole : failed;
}

/** How often this command failed without a success in between. */
function timesInARow(run: Run, done: DoneStep): number {
  return run.failedInARow.get(done.call ?? done.about) ?? 0;
}

export function pausedWords(run: Run): string {
  if (run.stepsWithoutNews !== undefined)
    return `Paused: the last ${plural(run.stepsWithoutNews, "step")} brought nothing new`;
  return `Paused after ${plural(run.stepLimit ?? run.steps, "step")}, the limit for one go`;
}

/** `Cut off: npm run migrate, after 9s. It may have done a part of its work.` */
function cutWords(cut: { readonly about: string; readonly afterMs: number }, room: number): string {
  const after = `, after ${stepTime(cut.afterMs)}`;
  const whole = `${after}. It may have done a part of its work.`;
  const left = room - cells("Cut off: ");
  const end = left >= cells(whole) + 16 ? whole : after;
  return `Cut off: ${fit(cut.about, left - cells(end))}${end}`;
}

const AFTER_A_REPLY_MS = 5_000;

const PAUSED_NEXT = [
  "/continue goes on where it was, or write something else",
  "/continue goes on, or write something else",
  "/continue goes on",
];
const STOPPED_NEXT = ["/continue goes on, or write what it should do instead", "/continue goes on"];

/** What runs now: `Running npm test`, `Reading 3 files`, `Running a Python script`. */
function runningWords(running: readonly RunningStep[], room: number): string {
  const first = running[0]!;
  const same = running.every(({ kind }) => kind === first.kind);
  if (running.length > 1 && same) {
    if (first.kind === "read") return `Reading ${plural(running.length, "file")}`;
    if (first.kind === "run") return `Running ${plural(running.length, "command")}`;
  }
  const more = running.length > 1 ? ` and ${count(running.length - 1)} more` : "";
  const words = runsAgents(first.row.tool ?? "")
    ? "Getting the helpers ready"
    : capital(
        stepPhrase(
          { kind: first.kind, about: first.row.what, command: first.command },
          "running",
        ).join(" "),
      );
  return fit(words, room - cells(more)) + more;
}

function nameOf(step: RunningStep | DoneStep): string {
  return stepName("about" in step ? step : { ...step, about: step.row.what });
}

/** A sentence that is still being written is not shown yet. */
function wholeSentences(text: string): string {
  return /^.*[.!?\u3002\uff01\uff1f](?=\s|$)/su.exec(text)?.[0] ?? "";
}

/** `The loader reads three files · 7s`: no full stop in front of what follows. */
function withoutStop(text: string, end: string): string {
  return end === "" ? text : text.replace(/[.:\u3002]+$/u, "");
}

/** Of a remark the sentence that says what it is at; empty when it only says what is done. */
function doingIn(text: string): string {
  const { doing } = sortSentences(text);
  return doing === undefined ? "" : doingWords(doing);
}

function dollars(amount: number): string {
  return `$${amount.toFixed(2)}`;
}
