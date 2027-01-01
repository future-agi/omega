/** What stays in the chat: one row with what was done, and one now and then in a long run. */
import {
  changeWords,
  elapsed,
  isPast,
  pieces,
  plainPath,
  ranParts,
  rowWidth,
  wholeMinutes,
  type DoneStep,
  type Run,
  type RunState,
} from "./run-state.js";
import {
  FROM_THE_MODEL,
  STEP_WORDS,
  capital,
  cells,
  clockTime,
  count,
  countsInWords,
  fit,
  fitSentences,
  isFileWork,
  longTime,
  plural,
  shortNames,
} from "./step-words.js";
import { leftOpenWords } from "./run-left-open.js";
import { listOf } from "./run-reached.js";
import { onlyStopped } from "./run-beside.js";
import {
  commandAtStart,
  failedTestsRow,
  testedWords,
  whyFailed,
  type Tested,
} from "./run-tested.js";
import { nameAsTyped, stepName, stepPhrase } from "./step-names.js";
import { HIDDEN_PATH } from "../sensitive-text-redaction.js";
import { wrapWords } from "./components/approval-card-text.js";
import type { WorkFacts } from "./work-flow.js";

/** `fault`: the work ended because of a failure. `stopped`: the person stopped it or wrote something else while it paused. */
export type RunEnd = "done" | "fault" | "stopped";

/** Up to this many changed files are named. */
export const NAMED_FILES = 3;
/** Less of a reason says nothing. */
const LEAST_OF_A_REASON = 16;
const HOUR_MS = 3_600_000;

/**
 * ✓ means only: it ended by itself, and the last tests, the last command and the last change did not fail. What the row
 * says of the tests comes from the steps, never from the words of the agent (run-tested.ts). What was done step by step
 * stands in the list of the steps. `beside`: what was stopped of the commands beside the chat, never cut.
 */
export function closingRows(
  state: RunState,
  run: Run,
  how: RunEnd,
  now: number,
  beside?: string,
  /** `as before "add tax to the total"`: said instead of "changed" when it is true of all these files. */
  leftAs?: (files: readonly string[]) => string | undefined,
  /** How many lines of its files are new or gone. */
  changes?: readonly { readonly added: number; readonly removed: number }[],
): string {
  const room = rowWidth(state.window) - 2;
  const fitted = (lines: readonly string[]): string =>
    lines.flatMap((line) => line.split("\n")).map((line) => fit(line, room)).join("\n");
  const gone = (beside === undefined ? [] : wrapWords(beside, Math.max(1, room - 2))).map(
    (line) => `  ${line}`,
  );
  if (how !== "done")
    return [
      fitted([
        ...(run.steps === run.ownSteps
          ? [`■ Stopped by you after ${longTime(elapsed(run, now))}`]
          : stoppedRows(run, room, now)),
        ...cutOffRows(run, "Cut off, it may have done a part of its work", room),
        ...replacedRows(run, room),
      ]),
      ...gone,
    ].join("\n");
  // Never cut: it names the folder and the command that helps.
  const why = (
    run.whyNotRun === undefined ? [] : wrapWords(run.whyNotRun, Math.max(1, room - 2))
  ).map((line) => `  ${line}`);
  if (run.notFinished !== undefined)
    return [
      ...unfinishedRow(run, run.notFinished, room),
      fitted([
        ...cutOffRows(run, "Cut off, it may have done a part of its work", room),
        ...replacedRows(run, room),
      ]),
      ...why,
    ]
      .filter((row) => row !== "")
      .join("\n");
  if (run.ownStop !== undefined)
    return [fitted(ownStopRows(run, run.ownStop, room, now)), ...gone, ...why].join("\n");
  const lines = notRunRow(state, run, room) ?? [
    withLeftOpen(state, run, doneRow(run, now, room, leftAs, changes), room, leftAs),
    // Beside other work the sentence below would not say what it is about.
    ...(run.lastRefused === undefined ? [] : [`  ${notRunWords(run.lastRefused, room - 2)}`]),
  ];
  const rows = [...lines, ...replacedRows(run, room)].filter((row) => row !== "");
  return [...(rows.length === 0 ? [] : [fitted(rows)]), ...gone, ...why].join("\n");
}

/**
 * The same end in numbers, for the card above the answer (work-flow.ts). `text` is what {@link closingRows} says: where the work did not simply
 * end, or nothing ran at all, that is the better sentence, and the card begins with it.
 */
export function workFacts(
  state: RunState,
  run: Run,
  now: number,
  end?: {
    readonly how: RunEnd;
    readonly text: string;
    readonly beside?: string | undefined;
    readonly leftAs?: ((files: readonly string[]) => string | undefined) | undefined;
    readonly changes?: readonly { readonly added: number; readonly removed: number }[] | undefined;
  },
  agents = 0,
): WorkFacts {
  const { times } = run;
  const base = { run: run.id, since: run.startedAt, ms: elapsed(run, now) };
  const some = (name: keyof WorkFacts, n: number): Partial<WorkFacts> => (n > 0 ? { [name]: n } : {});
  const counts: Partial<WorkFacts> = {
    ...some("reads", times.read),
    ...some("commands", times.run),
    ...some("searches", times.search),
    ...some("pages", times.open),
    ...some("lists", times.list),
    ...some("tools", times.use),
    ...some("agents", agents),
    ...some("failed", run.failedInWork),
    ...some("unsolved", run.leftOpen.counts().failed),
  };
  if (end === undefined) return { ...base, ...counts };
  const { how, text, beside, leftAs, changes = [] } = end;
  const ended = { ...base, until: now, ...counts };
  const [first = "", ...below] = text.split("\n");
  const isSimple = how === "done" && run.ownStop === undefined && run.notFinished === undefined;
  if (!isSimple || notRunRow(state, run, Infinity) !== undefined)
    return {
      ...ended,
      lead: first.replace(/^[✓✗■–] /u, ""),
      ...(below.length === 0 ? {} : { notes: joinedRows(below) }),
    };

  const tested = testedWords(run);
  const before = asBefore(run, leftAs);
  const still = openFailure(run, tested, before?.paths);
  const cut = leftCutOff(run, LONG_ROW);
  const failures = [still?.isUnclear === true ? undefined : still?.text, cut].filter((part) => part !== undefined);
  const testsFail = tested?.failed === true ? (failedTestsRow(run) ?? tested.text) : undefined;
  const why = cut !== undefined ? undefined : still === undefined ? tested?.why : still.why;
  const open = [testsFail, ...failures].filter((part) => part !== undefined).join(" · ");
  // What is as it was before needs no test: only one that ran is told.
  const isProof = tested?.failed !== true && failures.length === 0 && (run.proof.tests !== undefined || before === undefined);
  const files = before?.whole ?? inWords(fileNames(run, NAMED_FILES, LONG_ROW) ?? (run.files.size > 0 ? run.files.counts() : undefined));
  const [only] = run.named;
  const isOnly = run.steps - run.ownSteps === 1 && only?.end.state === "ok" && files === undefined && agents === 0;
  const sum = (which: "added" | "removed"): number =>
    before === undefined ? changes.reduce((all, one) => all + one[which], 0) : 0;
  const held = run.leftOpen.counts().notRun;
  const refused = run.lastRefused ?? run.lastNotRun;
  const notes = [
    ...(held > 0 && refused !== undefined ? [`${notRunWords(refused, LONG_ROW)}${held > 1 ? ` and ${plural(held - 1, "other step")}` : ""}`] : []),
    ...(still?.isUnclear === true ? [capital(still.text)] : []),
    ...(times.answer === 0 ? [] : [`Answered ${FROM_THE_MODEL}`]),
    ...replacedRows(run, LONG_ROW).map((row) => row.trim()),
    ...[beside, run.whyNotRun].filter((part) => part !== undefined),
  ];
  return {
    ...ended,
    ...(isOnly ? { only: stepPhrase(only, "ok").join(" ") } : {}),
    ...(files === undefined ? {} : { files }),
    ...some("added", sum("added")),
    ...some("removed", sum("removed")),
    ...(isProof && tested !== undefined ? { proof: tested.text } : {}),
    ...(open === "" ? {} : { open: why === undefined ? open : `${open}: ${why}` }),
    ...(notes.length === 0 ? {} : { notes }),
  };
}

/** For words that the card fits to its own width. */
const LONG_ROW = 400;

/** Rows that were broken to the width of a window, as sentences again: a new one begins with a capital letter. */
function joinedRows(rows: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (const row of rows.map((one) => one.trim()).filter((one) => one !== "")) {
    if (out.length > 0 && !/^[\p{Lu}⚠]/u.test(row)) out[out.length - 1] = `${out.at(-1)!} ${row}`;
    else out.push(row);
  }
  return out;
}

/**
 * `✗ Not finished: the same step came 34 times, reading 1 file.`, and what was changed behind it, when something was: `Changed login.ts.` One row,
 * and in a narrow window as many as it needs: it is never cut.
 */
function unfinishedRow(run: Run, says: string, room: number): readonly string[] {
  const names = fileNames(run, NAMED_FILES, room) ?? run.files.counts();
  const changed = names.length === 0 ? "" : ` ${capital(names.join(", "))}.`;
  return wrapWords(`${says}${changed}`, Math.max(1, room - 2)).map(
    (line, at) => `${at === 0 ? "✗" : " "} ${line}`,
  );
}

/**
 * `■ Stopped by you after 21m 05s · 148 steps, changed package.json`. The person decides now whether
 * something has to be undone: the commands belong to it, because their files are not counted. When it does not fit into
 * one row, the files get rows of their own, by name or counted, and nothing is left out.
 */
function stoppedRows(run: Run, room: number, now: number): readonly string[] {
  const spent = elapsed(run, now);
  const who = run.phase === "stopped" || run.phase === "stopping" ? "Stopped by you" : "Stopped";
  // The time of day matters only when nobody sat beside it.
  const at = spent >= HOUR_MS ? `, at ${clockTime(run.restSince ?? now)}` : "";
  const when = `${who} after ${longTime(spent)}${at}${run.answerUnchecked ? ", answer not checked" : ""}`;
  const steps = plural(run.steps, "step");
  const inOneRow = changeWords(run, {
    some: [...(fileNames(run, NAMED_FILES, room) ?? run.files.counts()), ...ranParts(run)].join(
      ", ",
    ),
    none: "nothing changed",
  });
  const one = `${when} · ${[steps, inOneRow].filter((part) => part !== undefined).join(", ")}`;
  if (cells(one) <= room - 2) return [`■ ${one}`];

  // What was cut off has a row of its own below when it did not run again.
  const ran = ranParts(run).filter(
    (part) => run.leftCutOff.size < run.cutOff || !part.endsWith("cut off"),
  );
  const files =
    run.files.size === 0
      ? run.unseen === 0
        ? ["nothing changed"]
        : []
      : (fileNames(run, NAMED_FILES, room - 2) ?? run.files.counts());
  const beside = [steps, ...ran];
  const below: string[] = [];
  while (beside.length > 0 && cells(`${when} · ${beside.join(", ")}`) > room - 2)
    below.unshift(beside.pop()!);
  return [
    `■ ${pieces([when, beside.join(", ")], room - 2)}`,
    ...inRows([...files, ...below], room - 2).map((row) => `  ${row}`),
  ];
}

/** `changed 12 files, deleted 3,` and `ran 24 commands` below it: what does not fit goes on in the next row. */
function inRows(parts: readonly string[], room: number): readonly string[] {
  const rows: string[] = [];
  for (const [index, part] of parts.entries()) {
    const longer = `${rows.at(-1)}, ${part}${index < parts.length - 1 ? "," : ""}`;
    if (rows.length > 0 && cells(longer) <= room) rows[rows.length - 1] = `${rows.at(-1)}, ${part}`;
    else rows.push(part);
  }
  return rows.map((row, index) => (index < rows.length - 1 ? `${row},` : row));
}

/** Omega gave up by itself: that is no end of the work, and the person has to say how it goes on. */
function ownStopRows(run: Run, why: string, room: number, now: number): readonly string[] {
  const all = [
    ...doneParts(run, run.files.counts()),
    ...(run.notRun > 0 ? [`${count(run.notRun)} not run`] : []),
    ...(run.cutOff > 0 ? [`${count(run.cutOff)} cut off`] : []),
    ...(run.failed > 0
      ? [`${plural(run.failed, run.failed === run.failedCommands ? "command" : "step")} failed`]
      : []),
  ];
  const did = inRows(all, room - 2).map((row) => `  ${row}`);
  return [
    ...ownStopFirst(
      ` after ${plural(run.steps, "step")} in ${longTime(elapsed(run, now))}`,
      why,
      room,
    ),
    ...did,
    ...cutOffRows(run, "Cut off and not run again", room),
    ...replacedRows(run, room),
    ownStopNext(room),
  ];
}

/** The same when the closing row stands in the chat already. */
export function lateOwnStop(state: RunState, why: string): string {
  const room = rowWidth(state.window) - 2;
  return [...ownStopFirst("", why, room), ownStopNext(room)]
    .map((line) => fit(line, room))
    .join("\n");
}

function ownStopFirst(when: string, why: string, room: number): readonly string[] {
  const first = `■ Omega stopped by itself${when}`;
  const whole = `${first}: ${why}`;
  return cells(whole) <= room ? [whole] : [first, `  Why: ${why}`];
}

function ownStopNext(room: number): string {
  return `  ${OWN_STOP_NEXT.find((form) => cells(form) <= room - 2) ?? OWN_STOP_NEXT.at(-1)!}`;
}

const OWN_STOP_NEXT = [
  "Write what it should do instead · /checkpoint-fresh goes on from a short summary · /new starts over",
  "Write what to do instead · /checkpoint-fresh · /new",
  "Write what it should do instead",
];

/** What the closing row says beside the names of the first ones, which stand above it in the chat. */
function replacedRows(run: Run, room: number): readonly string[] {
  if (run.replaced.size <= run.replacedSaid) return [];
  return [
    `  ${fit(`${run.replaced.words("file")} had changed meanwhile and were written over`, room - 2)}`,
  ];
}

/** What was cut off and did not run again: the newest one by name. */
function cutOffRows(run: Run, words: string, room: number): readonly string[] {
  const last = [...run.leftCutOff.values()].at(-1);
  if (last === undefined) return [];
  const more = run.leftCutOff.size - 1;
  const end = more > 0 ? ` and ${count(more)} more` : "";
  // The words matter more than the end of a long command, as long as one still sees which it is.
  const left = room - 2 - cells(`${words}: ${end}`);
  const name = stepName(last);
  const lead = left >= Math.min(cells(name), 24) ? `${words}: ` : "Cut off: ";
  return [`  ${lead}${fit(name, room - 2 - cells(lead) - cells(end))}${end}`];
}

/** The last command or the last change when it failed; of both the later one. */
function failedLast(run: Run, asBefore: readonly string[] = []): DoneStep | undefined {
  const failed = [run.lastCommand, run.lastChange].filter(
    (step) =>
      (step?.end.state === "failed" || step?.end.state === "unclear") && !isSettled(step, asBefore),
  );
  return failed.find((step) => step === run.lastWork) ?? failed[0];
}

/** Less than this of a name says nothing. */
const LEAST_OF_A_NAME = 12;

const NOT_DONE: Partial<Record<DoneStep["kind"], string>> = {
  change: "Not changed",
  delete: "Not deleted",
  move: "Not moved",
  open: "Not opened",
};

/** `Not run: git push (type it yourself)`, `Not changed: cart.ts (you said no)`: one step. */
function notRunWords(step: DoneStep, room: number): string {
  // The sentence below the row names a file whose path is hidden here.
  const isHidden = step.about === HIDDEN_PATH && isFileWork(step.kind);
  const about = isHidden ? "a change" : nameAsTyped(step);
  const lead = `${(isHidden ? undefined : NOT_DONE[step.kind]) ?? "Not run"}: `;
  return `${lead}${fit(about, room - cells(lead) - cells(step.end.result) - 3)} (${step.end.result})`;
}

/** The same in as many rows as it needs: the reason is never cut. */
function notRunRows(step: DoneStep, room: number): readonly string[] {
  const row = `– ${notRunWords(step, room - 2)}`;
  // A name that is cut to nothing says less than one more row.
  const least = Math.min(LEAST_OF_A_NAME, cells(nameAsTyped(step)));
  if (cells(row) <= room && room - cells(`– Not deleted:  (${step.end.result})`) >= least) return [row];
  return wrapWords(notRunWords(step, 2 * room), room - 2).map((line, at) => `${at === 0 ? "–" : " "} ${line}`);
}

/** `– Not run: rm -rf build (you said no)`, `– Not opened: 2 pages (you said no)`, when nothing else happened. The same command asked for again is one. */
function notRunRow(state: RunState, run: Run, room: number): readonly string[] | undefined {
  const { named } = run;
  // `named` holds the first ones, and all of them ended in the same way when the number says so.
  if (named.length === 0 || run.notRun < run.steps - run.ownSteps) return undefined;
  if (!named.every(({ end }) => end.state === "notRun")) return undefined;
  // One address is one page, whatever tried it, also where the row has no room for all of it.
  const arePages = run.notOpenedCalls === run.notRun;
  if (arePages && run.notOpened.size === 1) return notRunRows(named[0]!, room);
  // The sentence below the row names a file whose path is hidden here.
  const names = new Set(
    named.map((step) =>
      step.about === HIDDEN_PATH && isFileWork(step.kind) ? "a change" : nameAsTyped(step),
    ),
  );
  // Of more than are kept by name, only their number is known.
  const hasOthers = run.notRun > named.length;
  if (!arePages && !hasOthers && names.size === 1 && named.every(({ end, kind }) => end.result === named[0]!.end.result && kind === named[0]!.kind))
    return notRunRows(named[0]!, room);
  const reasons = run.whyNotRunAll;
  const why = reasons.size === 1 ? ` (${[...reasons][0]!})` : "";
  if (arePages) return [`– Not opened: ${run.notOpened.words("page")}${why}`];
  // As many as the list has rows for.
  const others = run.notRun - 1;
  const more = others < 1 ? "" : ` and ${count(others)} more`;
  const [name = ""] = names;
  // The reason belongs to the first one only, and the others did not run because of it or for reasons of their own.
  if (reasons.size > 1) {
    const first = notRunRows(named[0]!, room);
    const rest = `${plural(others, "other step")} not run`;
    const see = seeSteps(state, run, others);
    const row = `${first.join("")} · ${rest}`;
    const form = first.length > 1 ? undefined : [`${row}${see}`, row].find((text) => cells(text) <= room);
    return form !== undefined ? [form] : [...first, `  ${rest}${cells(rest + see) <= room - 2 ? see : ""}`];
  }
  const left = room - cells(why + more) - cells("– Not run: ");
  if (left < Math.min(LEAST_OF_A_NAME, cells(name)))
    return wrapWords(`Not run: ${fit(name, room - 11)}${more}${why}`, room - 2).map((line, at) => `${at === 0 ? "–" : " "} ${line}`);
  return [`– Not run: ${fit(name, left)}${more}${why}`];
}

/**
 * `✓ Changed login.ts and session.ts in 2m 10s · 14 tests pass`. When nothing was changed: what was looked at or run, or only
 * what failed, `✗ npm test failed · 2 of 14 tests`. Empty when there is nothing to say. The sign in front is for the program: the chat
 * says it in words and does not draw it (EndRow.tsx).
 */
function doneRow(
  run: Run,
  now: number,
  room: number,
  leftAs?: (files: readonly string[]) => string | undefined,
  changes: readonly { readonly added: number; readonly removed: number }[] = [],
): string {
  const inRow = room - 2;
  const tested = testedWords(run);
  const before = asBefore(run, leftAs);
  const open = openFailure(run, tested, before?.paths);
  const cut = leftCutOff(run, inRow);
  const failures = [open?.text, cut].filter((part) => part !== undefined);
  // It stands at the end of the row, so it belongs to what stands last there.
  const why = cut !== undefined ? undefined : open === undefined ? tested?.why : open.why;
  const isOnlyUnclear = open?.isUnclear === true && cut === undefined && tested?.failed !== true;
  const mark = isOnlyUnclear ? "–" : failures.length > 0 || tested?.failed === true ? "✗" : "✓";
  if (run.files.size === 0 && mark === "✗") {
    const tests =
      tested?.failed === true ? (failedTestsRow(run) ?? commandAtStart(tested.text)) : undefined;
    const row = [tests, ...failures].filter((part) => part !== undefined).join(" · ");
    return `✗ ${withWhy(fit(commandAtStart(capitalOfChange(row)), inRow), why, inRow)}`;
  }
  const spent = elapsed(run, now);
  const time =
    spent < 1_000
      ? undefined
      : `${longTime(spent)}${spent >= HOUR_MS ? `, done at ${clockTime(now)}` : ""}`;
  // That something failed says already that it is not done.
  // What is as it was before needs no test: only one that ran is told.
  const isProof =
    run.proof.tests === undefined
      ? failures.length === 0 && before === undefined
      : failures.length === 0 || tested !== undefined;
  const proof = [...(isProof ? [tested?.text] : []), ...failures];
  const names = before?.whole ?? inWords(fileNames(run, NAMED_FILES, inRow));
  const counted =
    before?.short ??
    (run.files.size > 0 ? inWords(run.files.counts()) : inRoom(didWords(run, tested), inRow));
  if (proof.every((part) => part === undefined) && counted === undefined) return "";
  // The proof matters most, then what was changed, then the time: that goes first when there is no room.
  const timed = (what: string | undefined): string | undefined =>
    time === undefined
      ? what
      : what === undefined
        ? `took ${time}`
        : before !== undefined || what.endsWith("looked up")
          ? `${what} · ${time}`
          : `${what} in ${time}`;
  const sum = (which: "added" | "removed"): number =>
    changes.reduce((all, one) => all + one[which], 0);
  const lines =
    before === undefined && sum("added") + sum("removed") > 0
      ? `${timed(names ?? counted)}, ${countsInWords(sum("added"), sum("removed"))}`
      : undefined;
  const forms = [...(lines === undefined ? [] : [[lines]]), [timed(names ?? counted)], [timed(counted)], [names ?? counted], [counted], []].map(
    (parts) => [...parts, ...proof].filter((part) => part !== undefined).join(" · "),
  );
  // What else ran is worth less than what was changed.
  if (tested !== undefined && !tested.failed && run.proof.tests === undefined && run.files.size > 0)
    forms.splice(
      -1,
      1,
      ...[names ?? counted, counted].map((part) => [part, ...failures].join(" · ")),
    );
  const form = forms.find((text) => text !== "" && cells(text) <= inRow);
  // A narrow window has it in two rows, with its time: what was done is not cut.
  if (form === undefined && why === undefined) {
    const whole = forms.find((text) => text !== "")!;
    return `${mark} ${wrapWords(/^\d/u.test(whole) ? whole : commandAtStart(capitalOfChange(whole)), inRow).slice(0, 3).join("\n  ")}`;
  }
  const row = form ?? forms.filter((text) => text !== "").at(-1)!;
  const words = fit(/^\d/u.test(row) ? row : commandAtStart(capitalOfChange(row)), inRow);
  return `${mark} ${withWhy(words, why, inRow)}`;
}

/**
 * When a step did not run: `✓ Took 3s · tests pass · 3 steps not run, 1 failed · Ctrl+O shows them`. The counts stand below the row where it has no room
 * for them, and the way to the list goes first.
 */
function withLeftOpen(
  state: RunState,
  run: Run,
  row: string,
  room: number,
  leftAs?: (files: readonly string[]) => string | undefined,
): string {
  // Where every step ran, a look that found nothing or a command that another one replaced is no matter for the row.
  if (run.leftOpen.counts().notRun === 0) return row;
  const tested = testedWords(run);
  const named = openFailure(run, tested, asBefore(run, leftAs)?.paths)?.step;
  const arePagesSaid = / pages? not opened\b/u.test(row);
  const { words, many } = leftOpenWords(run, {
    failed: named,
    isFailureSaid: named !== undefined || tested?.failed === true,
    notRun: run.lastRefused,
    arePagesSaid,
  });
  if (many === 0) return row;
  const see = seeSteps(state, run, many);
  if (row === "") return `– ${words}${cells(words + see) <= room - 2 ? see : ""}`;
  const beside = [`${row} · ${words}${see}`, `${row} · ${words}`].find(
    (text) => !row.includes("\n") && cells(text) <= room,
  );
  return beside ?? `${row}\n  ${words}${cells(words + see) <= room - 2 ? see : ""}`;
}

/** The way to the list of the steps. Beside helpers the key opens the board of the team. */
const seeSteps = (state: RunState, run: Run, many: number): string =>
  ` · ${state.window.key && !run.agentsAtWork ? "Ctrl+O" : "/steps"} shows ${many === 1 ? "it" : "them"}`;

/**
 * `cart.js is as before "add tax to the total"`, `4 files are as before this message`; `cart.js is as before` when there is less room.
 * A file that is gone keeps "deleted".
 */
function asBefore(
  run: Run,
  leftAs: ((files: readonly string[]) => string | undefined) | undefined,
):
  | { readonly whole: string; readonly short: string; readonly paths: readonly string[] }
  | undefined {
  const shown = run.files.shown();
  if (shown.length === 0 || shown.length !== run.files.size) return undefined;
  const paths = shown.map((file) => file.path);
  const how = leftAs?.(paths);
  if (how === undefined) return undefined;
  const names = shown.map((file) => file.name);
  const which =
    shown.length > NAMED_FILES
      ? plural(shown.length, "file")
      : names.length === 1
        ? names[0]!
        : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
  const are = shown.length === 1 ? "is" : "are";
  return { whole: `${which} ${are} ${how}`, short: `${which} ${are} as before`, paths };
}

/** `npm run build failed: src/a.ts: ; expected`: as much of the reason as there is room for, or none of it. */
function withWhy(words: string, why: string | undefined, room: number): string {
  const left = room - cells(words) - 2;
  return why === undefined || left < Math.min(LEAST_OF_A_REASON, cells(why))
    ? words
    : `${words}: ${fit(why, left)}`;
}

/** The word in front, not the name of a command: `Changed 2 files`, `npm run build failed`. */
function capitalOfChange(text: string): string {
  return /^(?:add|chang|delet|mov|copi?|read|ran|search|look|open|answer|from memory|us|stopp|took|tests)(?:ing|ed|e)?\b/u.test(
    text,
  )
    ? capital(text)
    : text;
}

/** A change of a file that failed on the way is no matter when that very file is as it was. */
const isSettled = (step: DoneStep, asBefore: readonly string[]): boolean =>
  isFileWork(step.kind) && asBefore.includes(plainPath(step.about));

/** What still fails at the end, without the tests that the row speaks of anyway. `asBefore`: files that are as they were before. */
function openFailure(
  run: Run,
  tested: Tested | undefined,
  asBefore: readonly string[] = [],
):
  | {
      readonly step: DoneStep;
      readonly text: string;
      readonly why?: string | undefined;
      readonly isUnclear?: true;
    }
  | undefined {
  const last = failedLast(run, asBefore);
  // A look that found nothing is no failure of the work.
  const isLook = last?.command?.effect === "looks";
  const open = [...run.proof.notDone.values()]
    .filter(({ step }) => !isSettled(step, asBefore))
    .at(-1);
  const step = (isLook ? undefined : last) ?? open?.step;
  if (step === undefined) return undefined;
  if (tested?.failed === true && tested.call === (step.call ?? step.about)) return undefined;
  const [word, name] = stepPhrase(step, "failed");
  const what = step.kind === "run" || word === STEP_WORDS.use.now ? name : `${word} ${name}`;
  const isPassed =
    step === open?.step
      ? open.changedSince
      : isFileWork(run.lastWork?.kind ?? "read") && step !== run.lastWork;
  // Which command of the line has the code is not known, so none is named that may have done its work.
  if (step.end.state === "unclear")
    return {
      step,
      text: `${step === run.lastCommand && !isPassed ? "the last command" : what} ${step.end.result}${isPassed ? " before the last change" : ""}`,
      isUnclear: true,
    };
  if (isPassed) return { step, text: `${what} failed before the last change` };
  return { step, text: `${what} failed`, why: whyFailed(step) };
}

/** `npm run migrate was cut off and did not run again`: nobody knows how much of its work it has done. */
function leftCutOff(run: Run, room: number): string | undefined {
  const last = [...run.leftCutOff.values()].at(-1);
  if (last === undefined) return undefined;
  const more = run.leftCutOff.size - 1;
  const end =
    more > 0
      ? ` and ${count(more)} more were cut off and did not run again`
      : " was cut off and did not run again";
  const name = stepName(last);
  const isNarrow = cells(end) + 10 > room;
  return `${fit(name, isNarrow ? 12 : Math.min(40, room - cells(end)))}${isNarrow ? " was cut off" : end}`;
}

/** That nothing was looked up is what the person has to know: in a narrow window it is said in fewer words, not cut off. */
function inRoom(words: string | undefined, room: number): string | undefined {
  if (words === undefined || cells(words) <= room || !words.endsWith(FROM_THE_MODEL)) return words;
  const shorter = ["answered from memory, nothing looked up", "from memory, nothing looked up"];
  return shorter.find((form) => cells(form) <= room) ?? shorter.at(-1);
}

/** Without a changed file: `read 14 files, ran 6 commands`, or the only step by name. */
function didWords(run: Run, tested: Tested | undefined): string | undefined {
  // The tests have their own words.
  if (tested !== undefined && run.times.run <= run.proof.times) return undefined;
  // Looks that found nothing: the answer says it, and the list has them.
  if (run.endedWell === 0) return undefined;
  const [only] = run.named;
  const [stopped] = run.stoppedBeside.keys();
  if (onlyStopped(run)) return `stopped ${stopped!}`;
  if (run.steps - run.ownSteps === 1 && only?.end.state === "ok")
    return stepPhrase(only, "ok").join(" ");
  const did = doneParts(run);
  return did.length > 0 ? inWords(did) : plural(run.steps - run.ownSteps, "step");
}

/** `added a.ts`, `changed b.ts, c.ts` as people say it: `added a.ts, changed b.ts and c.ts`. */
function inWords(parts: readonly string[] | undefined): string | undefined {
  if (parts === undefined || parts.length === 0) return undefined;
  const last = parts.at(-1)!;
  const end = last.lastIndexOf(", ");
  // A last part that is a list of its own has its "and" inside.
  const isList = end > 0 && !/^answered /u.test(last);
  const said = isList ? `${last.slice(0, end)} and ${last.slice(end + 2)}` : last;
  if (parts.length === 1) return said;
  return `${parts.slice(0, -1).join(", ")}${isList || last.endsWith(" not opened") ? ", " : " and "}${said}`;
}

/** `read 14 files`, `ran 6 commands`; in the row of an own stop also what was changed, cut off or failed. */
function doneParts(run: Run, files: readonly string[] = []): string[] {
  const did = [
    run.read.size > 0 ? `read ${readNames(run) ?? run.read.words("file")}` : undefined,
    run.times.run > 0 ? `ran ${plural(run.times.run, "command")}` : undefined,
    ...files,
  ].filter((part) => part !== undefined);
  const looked = did.length === 0 && run.files.size === 0 ? [...onlyLooked(run)] : did;
  const all =
    run.notOpened.size === 0
      ? looked
      : [...looked, `${run.notOpened.words("page")} not opened`];
  if (run.times.answer === 0) return all;
  return [
    ...all,
    `answered ${all.length === 0 ? FROM_THE_MODEL : "in part from what the model knows"}`,
  ];
}

/** Up to three files by name. */
function readNames(run: Run): string | undefined {
  const { read } = run;
  if (read.size === 0 || read.size > NAMED_FILES || run.files.size > 0) return undefined;
  const names = shortNames([...read.all]);
  return cells(names.join(", ")) > 60 ? undefined : listOf(names);
}

function onlyLooked(run: Run): readonly string[] {
  const { search, open, list } = run.times;
  const looked = [
    ...(search > 0 ? [`searched ${search === 1 ? "once" : `${count(search)} times`}`] : []),
    ...(open > 0 ? [`opened ${plural(open, "page")}`] : []),
  ];
  return looked.length > 0 || list === 0 ? looked : [`listed ${plural(list, "folder")}`];
}

/** `changed refund.ts, total.ts`, `deleted old.ts`; undefined when there is none, more than `most`, or no room. */
function fileNames(run: Run, most: number, room: number): readonly string[] | undefined {
  if (run.files.size === 0 || run.files.size > most) return undefined;
  const names = run.files.names();
  return cells(names.join(", ")) <= room ? names : undefined;
}

/** `After 20m: 1,020 steps, 6 files changed. "The first 6 pages are moved and their tests pass."` */
export function timeRow(state: RunState, run: Run, now: number): string {
  const files = changeWords(run, {
    some: run.files.counts(false).join(", "),
    none: "nothing changed yet",
  });
  const did = [plural(run.steps, "step"), files].filter((part) => part !== undefined);
  const done = `After ${wholeMinutes(elapsed(run, now))}: ${did.join(", ")}.`;
  const room = rowWidth(state.window) - 2 - cells(done) - 3;
  // A sentence stands in one of these rows only: said again after 20 minutes, or long after it was true, it would look like news.
  return run.said === undefined ||
    run.said.at < run.timeRowSaidAt ||
    isPast(run, run.said, now) ||
    room < 16
    ? done
    : `${done} "${fitSentences(run.said.text, room)}"`;
}
