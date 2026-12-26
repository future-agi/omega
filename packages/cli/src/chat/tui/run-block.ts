/**
 * The words of the rows above the input while Omega works. Every row is one row: it is fitted to the window here, the
 * right edge (a time) stays, the left side is cut, and from the third row on whole pieces are left out.
 *
 *   ▌ The test only fails when the clock is behind.                 1m 12s
 *     running   npm test -- login                                       6s
 *     so far    12 steps · ran 1 command
 *     Nothing needs you · Esc stops · Ctrl+O all steps
 */
import {
  LONG_TEXTS_IN_A_RUN,
  changeWords,
  elapsed,
  isLongText,
  isPast,
  pieces,
  rowWidth,
  stepsKeyWords,
  wholeMinutes,
  type DoneStep,
  type ModelActivity,
  type Run,
  type RunState,
  type RunningStep,
  type Sentence,
  type WrittenCall,
} from "./run-state.js";
import {
  cells,
  clockTime,
  count,
  endedWord,
  fit,
  fitSentences,
  longTime,
  oneLine,
  plainSentences,
  plural,
  runsAgents,
  spread,
  stepTime,
} from "./step-words.js";

/** One of the running rows. `label` is the word at the left, `text` fills the row up to the window's edge. */
export interface BlockRow {
  readonly first: boolean;
  readonly label: string;
  readonly text: string;
  readonly warn: boolean;
}

/** A sentence stays this long, the second row this long. */
const SENTENCE_MS = 5_000;
const SECOND_ROW_MS = 1_000;
/** What the agent said is preferred to its thoughts for this long. */
const FRESH_MS = 30_000;
/** From then on a sentence says how old it is, and the last row that the window has to stay open. */
const LONG_WHILE_MS = 10 * 60_000;
const LABEL_CELLS = 10;
/** A command that failed this often without a success in between. */
const STUCK_AFTER = 3;
/** Up to here the running rows say nothing of tokens or money. */
const STEPS_OF_A_SHORT_RUN = 32;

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
    | (Sentence & {
        readonly shownAt: number;
        /** The beginning of a text that was still being written. */
        readonly live?: true;
      })
    | undefined;
  let secondRow:
    | { readonly key: string; readonly shownAt: number; readonly draw: () => BlockRow }
    | undefined;

  const width = (): number => rowWidth(s.window);
  const labelledRoom = (): number => width() - 2 - LABEL_CELLS;
  const time = (ms: number): string =>
    !s.window.calm ? longTime(ms) : ms < 60_000 ? "less than a minute" : wholeMinutes(ms);
  /** Nothing in place of seconds when the rows change only every ten of them. */
  const shortTime = (ms: number): string => (s.window.calm && ms < 60_000 ? "" : time(ms));

  const firstRow = (text: string, right: string): BlockRow => ({
    first: true,
    label: "",
    text: spread(text, right, width() - 2),
    warn: false,
  });
  const row = (name: string, text: string, right = ""): BlockRow => ({
    first: false,
    label: name.padEnd(LABEL_CELLS),
    text: spread(text, right, labelledRoom()),
    warn: false,
  });
  /** The longest form that fits. */
  const lastRow = (forms: readonly string[], warn = false): BlockRow => {
    const room = width() - 2;
    return {
      first: false,
      label: "",
      text: forms.find((form) => cells(form) <= room) ?? fit(forms.at(-1)!, room),
      warn,
    };
  };

  const rows = (): readonly BlockRow[] => {
    const all = allRows();
    const small = s.window.columns < 60 || s.window.rows < 16;
    return small && all.length > 2 ? [all[0]!, all.at(-1)!] : all;
  };
  const allRows = (): readonly BlockRow[] => {
    const { run } = s;
    if (s.approvals.size > 0) return waitingRows(run);
    if (run === undefined || (s.side !== undefined && s.busy)) {
      if (!s.busy || (s.answered && s.side === undefined)) return [];
      return [
        firstRow(`${sideWords()} · Esc stops`, time(now() - (s.side?.since ?? s.quietSince))),
      ];
    }
    if (run.phase === "paused") return pausedRows(run);
    if (run.phase === "stopped") return stoppedRows(run);
    if (run.phase === "stopping") {
      const last = [...s.running.values()].find((step) => !step.own);
      return [
        firstRow(
          last === undefined ? "Stopping" : `Stopping, waiting for ${last.row.what} to end`,
          time(elapsed(run, now())),
        ),
      ];
    }
    if (run.steps > 0 || s.facts.team !== undefined)
      return [sentenceRow(run), workRow(run), soFarRow(run), needsRow(run)];
    // Before the first step one row. A remark in front of a step that waits for its turn is not taken off the screen.
    const call = callBeingWritten();
    if (run.said !== undefined)
      return [sentenceRow(run), ...(call === undefined ? [] : [writingRow(call)])];
    const end = " · Esc stops";
    const right = time(elapsed(run, now()));
    const words =
      silentWords() ??
      (call === undefined
        ? modelWords(run)
        : `writing ${callWords(call, width() - 2 - cells(`writing ${end}  ${right}`))}`);
    return [firstRow(`${capital(words ?? "thinking")}${end}`, right)];
  };

  /** The card with the question stands below. In a low window it needs the rows itself, and says itself that it waits. */
  const waitingRows = (run: Run | undefined): readonly BlockRow[] => {
    if (s.window.rows < 24) return [];
    const all = [...s.approvals.values()];
    const since = Math.min(...all.map((question) => question.at));
    const ago = now() - since < 60_000 ? "" : ` (${wholeMinutes(now() - since)})`;
    const agents = all.filter((question) => question.byAgent).length;
    const who =
      agents === 0
        ? "Waits for your answer"
        : `${plural(agents, "agent")} ${agents === 1 ? "waits" : "wait"} for your answer`;
    const first = firstRow(
      `${who} since ${clockTime(since)}${ago}${agents > 0 ? ", the others go on" : ""}`,
      run === undefined ? "" : time(elapsed(run, now())),
    );
    if (run === undefined || s.window.rows < 30) return [first];
    const said =
      run.said === undefined ? [] : [row("it says", fitSentences(run.said.text, labelledRoom()))];
    return run.steps === 0 ? [first, ...said] : [first, ...said, soFarRow(run)];
  };
  /** What it said last, as long as the chat itself does not show it. */
  const lastWordsRow = (run: Run, name: string): readonly BlockRow[] => {
    const text = plainSentences(run.unprinted?.slice(0, 2_000) ?? "");
    return text === "" ? [] : [row(name, fitSentences(text, labelledRoom()))];
  };
  const pausedRows = (run: Run): readonly BlockRow[] => [
    firstRow(pausedWords(run), time(elapsed(run, now()))),
    ...lastWordsRow(run, "it says"),
    ...lastWorkRow(run),
    soFarRow(run),
    lastRow([
      `/continue goes on where it was · or write something else · ${stepsKeyWords(s)}`,
      `/continue goes on · or write something else · ${stepsKeyWords(s, true)}`,
      "/continue goes on · or write something else",
      "/continue goes on",
    ]),
  ];
  const stoppedRows = (run: Run): readonly BlockRow[] => {
    const first = firstRow("Stopped by you", time(elapsed(run, now())));
    const next = ["/continue goes on · or write what to do instead", "/continue goes on"];
    const said = lastWordsRow(run, "it said");
    if (run.steps === 0) return [first, ...said, lastRow(next)];
    const work =
      run.cut === undefined
        ? lastWorkRow(run)
        : [row("cut off", cutWords(run.cut, labelledRoom()))];
    return [
      first,
      ...said,
      ...work,
      soFarRow(run),
      lastRow([
        `/continue goes on · or write what it should do instead · ${stepsKeyWords(s)}`,
        ...next,
      ]),
    ];
  };

  /** Busy without a message: the command that runs, the start, folding the chat. */
  const sideWords = (): string => {
    const text = oneLine(s.side?.label ?? s.label);
    const command = /^running (\/\S+)/u.exec(text)?.[1] ?? /^shell: (.+)$/u.exec(text)?.[1];
    if (command !== undefined) return `Running ${command}`;
    if (/^compacting/iu.test(text)) return "Shortening the chat so far";
    return text === "" || text === "finalizing" ? "Thinking" : capital(text);
  };

  /** Row 1: the agent's own newest sentence. It stays for five seconds at least. */
  const sentenceRow = (run: Run): BlockRow => {
    const live = plainSentences(s.written.head);
    thought = thoughtOfNow(run) ?? thought;
    const { said } = run;
    const fresh = said !== undefined && now() - said.at < FRESH_MS;
    // The engine keeps sentences about unchecked work to itself, so in a long run the thoughts are often the newest words.
    const known = fresh || (said?.at ?? 0) >= (thought?.at ?? 0) ? said : thought;
    const at = { at: now(), steps: run.steps };
    const newest =
      live !== ""
        ? { text: live, live: true as const, ...at }
        : known === undefined || isPast(run, known, now())
          ? { text: taskWords(run), ...at }
          : known;
    const grows = headline !== undefined && newest.text.startsWith(headline.text);
    if (headline === undefined || grows || now() - headline.shownAt >= SENTENCE_MS) {
      headline = { ...newest, shownAt: headline !== undefined && grows ? headline.shownAt : now() };
    }
    const age = now() - headline.at;
    const verb = headline.text === thought?.text ? "" : "said ";
    const old = age < LONG_WHILE_MS ? "" : ` (${verb}${wholeMinutes(age)} ago)`;
    const right = time(elapsed(run, now()));
    return firstRow(
      fitSentences(headline.text, width() - 4 - cells(right) - cells(old)) + old,
      right,
    );
  };
  const thoughtOfNow = (run: Run): Sentence | undefined => {
    const activity = model();
    const text = activity?.tone === "working" ? oneLine(activity.summary ?? "") : "";
    return text === "" ? undefined : { text, at: now(), steps: run.steps };
  };
  const taskWords = (run: Run): string =>
    run.text === "" ? "Working" : `Working on "${fit(oneLine(run.text), 200)}"`;

  /** The agents work, or the call that waits for them runs: the second row is theirs. After that Omega works alone. */
  const agentsWork = (): boolean =>
    s.facts.team !== undefined &&
    (s.facts.team.working > 0 ||
      s.facts.team.again !== undefined ||
      [...s.running.values()].some((step) => step.own || runsAgents(step.row.tool ?? "")));

  /** The call that is written, once that takes longer than a moment. */
  const callBeingWritten = (): WrittenCall | undefined =>
    s.call !== undefined && now() - s.call.since >= SECOND_ROW_MS ? s.call : undefined;
  /** `index.html, 12,000 characters`: a long path gives way, the number does not. */
  const callWords = ({ what, chars }: WrittenCall, room: number): string => {
    const much = chars === 0 ? "" : `, ${plural(chars, "character")}`;
    return fit(what, Math.max(8, room - cells(much))) + much;
  };
  const writingRow = (call: WrittenCall): BlockRow => {
    const right = silentWords() ?? shortTime(now() - call.since);
    return row("writing", callWords(call, labelledRoom() - cells(right) - 2), right);
  };

  /** Row 2: what runs now, or what ran last and how it ended; for a team its numbers. */
  const workRow = (run: Run): BlockRow => {
    if (s.facts.team !== undefined && agentsWork()) {
      const { working, done, failed, again: refused } = s.facts.team;
      const seconds = Math.max(1, Math.ceil(((refused?.at ?? 0) - now()) / 1000));
      const again =
        refused === undefined
          ? ""
          : `${plural(refused.calls, "call")} refused, next try in ${seconds}s`;
      return row(
        "agents",
        pieces(
          [
            `${count(working)} working`,
            `${count(done)} done`,
            failed > 0 ? `${count(failed)} failed` : undefined,
          ],
          width(),
        ),
        again,
      );
    }
    const live = [...s.running.values()].find((step) => !step.own);
    const last = run.lastWork ?? run.lastStep;
    const call = callBeingWritten();
    const next =
      live !== undefined
        ? {
            key: `now ${live.row.seq}`,
            draw: () => row(...runningWords(run, live), shortTime(now() - live.row.at)),
          }
        : call !== undefined
          ? { key: `call ${call.id}`, draw: () => writingRow(call) }
          : last !== undefined
            ? {
                key: `done ${run.steps}`,
                draw: () => row(...doneWords(run, last), modelWords(run) ?? thinkingWords(run)),
              }
            : { key: "none", draw: () => lastRow([modelWords(run) ?? thinkingWords(run)]) };
    if (
      secondRow === undefined ||
      secondRow.key === next.key ||
      now() - secondRow.shownAt >= SECOND_ROW_MS
    ) {
      secondRow = { ...next, shownAt: secondRow?.key === next.key ? secondRow.shownAt : now() };
    }
    return secondRow.draw();
  };
  /** `running`, `npm test`. Before the first agent works they are chosen and the work is split up, which can take minutes. */
  const runningWords = (run: Run, { row: step }: RunningStep): readonly [string, string] =>
    runsAgents(step.tool ?? "") && s.facts.team === undefined && !run.agentsAtWork
      ? ["preparing", step.what.replace(/^Run agents/u, "agents")]
      : [step.word, step.what];
  const lastWorkRow = (run: Run): readonly BlockRow[] => {
    const last = run.lastWork ?? run.lastStep;
    return last === undefined ? [] : [row(...doneWords(run, last))];
  };
  /** `ran`, `npm test · failed: 2 failed, 12 passed · 6s`. */
  const doneWords = (run: Run, done: DoneStep): readonly [string, string] => {
    const { kind, about, end } = done;
    const took = done.elapsedMs === undefined ? undefined : stepTime(done.elapsedMs);
    const word = endedWord(kind, end.state);
    if (end.state === "notRun") return [word, withResult(about, end.result)];
    if (end.state === "failed") {
      const times = timesInARow(run, done);
      const how = times >= STUCK_AFTER ? `failed ${count(times)} times in a row` : "failed";
      const why =
        end.result === "without output"
          ? `${how} without output`
          : end.result === ""
            ? how
            : `${how}: ${end.result}`;
      return [word, withResult(about, why, times >= STUCK_AFTER ? undefined : took)];
    }
    if (kind !== "run") return [word, withResult(about, end.result)];
    const lines = (end.lines ?? 0) > 0 ? plural(end.lines ?? 0, "line") : "";
    return [word, withResult(about, lines, took)];
  };
  /** A long command gives way, how it ended does not. Room for the right edge stays free. */
  const withResult = (about: string, how: string, took?: string): string => {
    const room = labelledRoom() - 16;
    const forms = [[how, took], [how]]
      .map((parts) => parts.filter((part) => part !== undefined && part !== "").join(" · "))
      .filter((form) => form !== "");
    if (forms.length === 0) return about;
    const allowed = Math.max(16, Math.floor(room * 0.6), room - cells(about) - 3);
    const end = forms.find((form) => cells(form) <= allowed) ?? fit(forms.at(-1)!, allowed);
    return `${fit(about, Math.max(12, room - cells(end) - 3))} · ${end}`;
  };
  const silentWords = (): string | undefined => {
    const silent = /^no data for (.+)$/u.exec(model()?.notice ?? "")?.[1];
    return silent !== undefined && s.running.size === 0
      ? `no word from the model for ${silent}`
      : undefined;
  };
  /** What the model does while no step runs; undefined when it only thinks. */
  const modelWords = (run: Run): string | undefined => {
    const activity = model();
    if (activity?.waitingFor !== undefined && activity.phase === activity.waitingFor)
      return activity.waitingFor;
    const again = /^(?:retrying|reconnecting) (?:in (\d+s)|now)/u.exec(activity?.phase ?? "");
    if (again !== null)
      return again[1] === undefined ? "trying again now" : `trying again in ${again[1]}`;
    if (activity?.tone === "retry") return "trying again";
    const silent = silentWords();
    if (silent !== undefined) return silent;
    if (s.written.chars === 0) return undefined;
    const closed =
      isLongText(s.written.chars, s.written.lines) && run.longTexts >= LONG_TEXTS_IN_A_RUN;
    return closed ? `writing, ${count(s.written.chars)} characters` : "writing";
  };
  const thinkingWords = (run: Run): string =>
    `thinking ${shortTime(now() - Math.max(s.quietSince, run.startedAt))}`.trimEnd();

  /** Row 3: how many steps, what changed, and what else is known about how far it is. */
  const soFarRow = (run: Run): BlockRow => {
    const { plan, money, helpers = 0 } = s.facts;
    return row(
      "so far",
      pieces(
        [
          plural(run.steps, "step"),
          changedSoFar(run),
          agentsWork() ? undefined : agentsDone(),
          plan === undefined
            ? undefined
            : `part ${Math.min(plan.done + 1, plan.total)} of ${plan.total}`,
          money === undefined ? usedWords(run) : `${dollars(money.spent)} of ${dollars(money.limit)}`,
          helpers > 0 ? `${plural(helpers, "helper")} working` : undefined,
        ],
        labelledRoom(),
      ),
    );
  };
  /** A run has no number of steps, so a long one says what it uses. */
  const usedWords = (run: Run): string | undefined => {
    const { used } = s.facts;
    if (used === undefined || run.steps <= STEPS_OF_A_SHORT_RUN) return undefined;
    const paid = (used.dollars ?? 0) - (run.usedBefore?.dollars ?? 0);
    if (used.dollars !== undefined && paid >= 0.01) return `${dollars(paid)} so far`;
    const tokens = used.tokens - (run.usedBefore?.tokens ?? 0);
    return tokens < 1000 ? undefined : `${manyWords(tokens)} tokens`;
  };
  /** `6 agents done, 1 failed`, while the second row says what Omega does itself. */
  const agentsDone = (): string | undefined => {
    const { done = 0, failed = 0 } = s.facts.team ?? {};
    const parts = [
      ...(done > 0 ? [`${plural(done, "agent")} done`] : []),
      ...(failed > 0
        ? [done > 0 ? `${count(failed)} failed` : `${plural(failed, "agent")} failed`]
        : []),
    ];
    return parts.join(", ") || undefined;
  };
  const changedSoFar = (run: Run): string | undefined => {
    const names = run.files.size <= 3 ? run.files.names().join(", ") : undefined;
    const some =
      names !== undefined && cells(names) + 16 <= labelledRoom()
        ? names
        : run.files.counts(false).join(", ");
    return changeWords(run, { some, none: "nothing changed yet" });
  };

  /** Row 4: whether it needs the person, how to stop it, where all steps are. */
  const needsRow = (run: Run): BlockRow => {
    const { money } = s.facts;
    const keys = stepsKeyWords(s);
    const shortKeys = stepsKeyWords(s, true);
    const stop = s.facts.team === undefined ? "Esc stops" : "Esc stops all";
    const agents = s.facts.team?.needYou ?? 0;
    if (money !== undefined && money.spent >= money.limit * 0.9) {
      const spent = `${dollars(money.spent)} of ${dollars(money.limit)} used, it stops at ${dollars(money.limit)}`;
      return lastRow([`${spent} · ${stop} · ${keys}`, `${spent} · ${stop}`, spent], true);
    }
    if (agents > 0) {
      const need = `${plural(agents, "agent")} ${agents === 1 ? "needs" : "need"} you`;
      return lastRow(
        [`${need} · ${stop} · ${keys}`, `${need} · ${stop} · ${shortKeys}`, need],
        true,
      );
    }
    const last = run.lastWork;
    if (last?.end.state === "failed" && timesInARow(run, last) >= STUCK_AFTER) {
      return lastRow(
        [
          `It may be stuck · Esc stops it, or write what it should do instead · ${keys}`,
          `It may be stuck · ${stop}, or write what to do instead`,
          `It may be stuck · ${stop}`,
        ],
        true,
      );
    }
    if (run.accountExtra !== undefined) {
      const end = ` · ${stop} · ${shortKeys}`;
      return lastRow([fit(run.accountExtra, width() - 2 - cells(end)) + end], true);
    }
    const hint =
      elapsed(run, now()) >= LONG_WHILE_MS
        ? [`Nothing needs you · it works only while this window is open · ${stop} · ${keys}`]
        : [];
    return lastRow([
      ...hint,
      `Nothing needs you · ${stop} · ${keys}`,
      `Nothing needs you · ${stop} · ${shortKeys}`,
      `Nothing needs you · ${stop}`,
      stop,
    ]);
  };

  return {
    rows,
    /**
     * Before the first step a text is drawn from its first letter: it may be the whole answer. After it, only once it is
     * long, and no longer after the third long one.
     */
    showsText: () => {
      if (s.open || s.run === undefined || (s.run.steps === 0 && !s.run.goal)) return true;
      return isLongText(s.written.chars, s.written.lines) && s.run.longTexts < LONG_TEXTS_IN_A_RUN;
    },
    forget: () => {
      headline = undefined;
      thought = undefined;
      secondRow = undefined;
    },
    takenBack: () => {
      if (headline?.live === true) headline = undefined;
    },
  };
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

function cutWords(cut: { readonly about: string; readonly afterMs: number }, room: number): string {
  const after = `, after ${stepTime(cut.afterMs)}`;
  const whole = `${after}. It may have done a part of its work.`;
  const end = room >= cells(whole) + 16 ? whole : after;
  return fit(cut.about, room - cells(end)) + end;
}

function capital(text: string): string {
  return `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;
}

/** `48,000`, `1.2 million`. */
function manyWords(amount: number): string {
  if (amount < 999_500) return count(Math.round(amount / 1000) * 1000);
  const millions = amount / 1_000_000;
  return `${millions < 10 ? millions.toFixed(1) : count(Math.round(millions))} million`;
}

function dollars(amount: number): string {
  return `$${amount.toFixed(2)}`;
}
