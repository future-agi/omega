/** What stays in the chat: one row with what was done, and one now and then in a long run. */
import {
  changeWords,
  elapsed,
  isPast,
  pieces,
  plainPath,
  ranParts,
  rowWidth,
  type DoneStep,
  type Run,
  type RunState,
} from "./run-state.js";
import {
  FROM_THE_MODEL,
  cells,
  clockTime,
  count,
  fit,
  fitSentences,
  isFileWork,
  longTime,
  plural,
} from "./step-words.js";
import { onlyStopped } from "./run-beside.js";
import { capital } from "./run-reached.js";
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

/** `fault`: the work ended because of a failure. `stopped`: the person stopped it or wrote something else while it paused. */
export type RunEnd = "done" | "fault" | "stopped";

/** Up to this many changed files are named. */
const NAMED_FILES = 3;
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
): string {
  const room = rowWidth(state.window) - 2;
  const fitted = (lines: readonly string[]): string =>
    lines.map((line) => fit(line, room)).join("\n");
  const gone = (beside === undefined ? [] : wrapWords(beside, Math.max(1, room - 2))).map(
    (line) => `  ${line}`,
  );
  if (how !== "done")
    return [
      fitted([
        ...stoppedRows(run, room, now),
        ...cutOffRows(run, "Cut off, it may have done a part of its work", room),
        ...replacedRows(run, room),
      ]),
      ...gone,
    ].join("\n");
  // Never cut: it names the folder and the command that helps.
  const why = (
    run.whyNotRun === undefined ? [] : wrapWords(run.whyNotRun, Math.max(1, room - 2))
  ).map((line) => `  ${line}`);
  if (run.ownStop !== undefined)
    return [fitted(ownStopRows(run, run.ownStop, room, now)), ...gone, ...why].join("\n");
  const lines = notRunRow(run, room) ?? [doneRow(run, now, room, leftAs)];
  const rows = [...lines, ...replacedRows(run, room)].filter((row) => row !== "");
  return [...(rows.length === 0 ? [] : [fitted(rows)]), ...gone, ...why].join("\n");
}

/**
 * `■ Stopped at 14:19 after 21m 05s · 148 steps, changed package.json`. The person decides now whether
 * something has to be undone: the commands belong to it, because their files are not counted. When it does not fit into
 * one row, the files get rows of their own, by name or counted, and nothing is left out.
 */
function stoppedRows(run: Run, room: number, now: number): readonly string[] {
  const when = `Stopped at ${clockTime(run.restSince ?? now)} after ${longTime(elapsed(run, now))}${run.answerUnchecked ? ", answer not checked" : ""}`;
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
    (step) => step?.end.state === "failed" && !isSettled(step, asBefore),
  );
  return failed.find((step) => step === run.lastWork) ?? failed[0];
}

/** `– Not run: 2 changes (you said no)`, when nothing else happened. */
function notRunRow(run: Run, room: number): readonly string[] | undefined {
  const { named } = run;
  if (named.length === 0 || named.length < run.steps - run.ownSteps) return undefined;
  if (!named.every(({ end }) => end.state === "notRun")) return undefined;
  const only = named.length === 1 ? named[0] : undefined;
  if (only !== undefined) {
    // The sentence below the row names a file whose path is hidden here.
    const about =
      only.about === HIDDEN_PATH && isFileWork(only.kind) ? "a change" : nameAsTyped(only);
    return [`– Not run: ${fit(about, room - cells(only.end.result) - 14)} (${only.end.result})`];
  }
  const reasons = new Set(named.map(({ end }) => end.result));
  const what = named.every(({ kind }) => isFileWork(kind)) ? "change" : "step";
  return [
    `– Not run: ${plural(named.length, what)}${reasons.size === 1 ? ` (${[...reasons][0]!})` : ""}`,
  ];
}

/**
 * `✓ 2m 10s · changed login.ts, session.ts · tests pass`. When nothing was changed: what was looked at or run, or only
 * what failed, `✗ npm test failed · 2 of 14 tests`. Empty when there is nothing to say.
 */
function doneRow(
  run: Run,
  now: number,
  room: number,
  leftAs?: (files: readonly string[]) => string | undefined,
): string {
  const inRow = room - 2;
  const tested = testedWords(run);
  const before = asBefore(run, leftAs);
  const open = openFailure(run, tested, before?.paths);
  const cut = leftCutOff(run, inRow);
  const failures = [open?.text, cut].filter((part) => part !== undefined);
  // It stands at the end of the row, so it belongs to what stands last there.
  const why = cut !== undefined ? undefined : open === undefined ? tested?.why : open.why;
  const mark = failures.length > 0 || tested?.failed === true ? "✗" : "✓";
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
  const names = before?.whole ?? fileNames(run, NAMED_FILES, inRow)?.join(", ");
  const counted =
    before?.short ??
    (run.files.size > 0 ? run.files.counts().join(", ") : inRoom(didWords(run, tested), inRow));
  if (proof.every((part) => part === undefined) && counted === undefined) return "";
  // The proof matters most, then what was changed, then the time: that goes first when there is no room.
  const forms = [[time, names ?? counted], [time, counted], [names ?? counted], [counted], []].map(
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
  const row = form ?? forms.filter((text) => text !== "").at(-1)!;
  const words = fit(/^\d/u.test(row) ? row : commandAtStart(capitalOfChange(row)), inRow);
  return `${mark} ${withWhy(words, why, inRow)}`;
}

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
  return /^(?:add|chang|delet|mov|copi?|read|ran|search|look|open|answer|from memory|us|stopp|tests)(?:ing|ed|e)?\b/u.test(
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
): { readonly text: string; readonly why?: string | undefined } | undefined {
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
  const what = step.kind === "run" || step.kind === "use" ? name : `${word} ${name}`;
  const isPassed =
    step === open?.step
      ? open.changedSince
      : isFileWork(run.lastWork?.kind ?? "read") && step !== run.lastWork;
  if (isPassed) return { text: `${what} failed before the last change` };
  return { text: `${what} failed`, why: whyFailed(step) };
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
  return did.length > 0 ? did.join(", ") : plural(run.steps - run.ownSteps, "step");
}

/** `read 14 files`, `ran 6 commands`; in the row of an own stop also what was changed, cut off or failed. */
function doneParts(run: Run, files: readonly string[] = []): string[] {
  const did = [
    run.read.size > 0 ? `read ${run.read.words("file")}` : undefined,
    run.times.run > 0 ? `ran ${plural(run.times.run, "command")}` : undefined,
    ...files,
  ].filter((part) => part !== undefined);
  const all = did.length === 0 && run.files.size === 0 ? [...onlyLooked(run)] : did;
  if (run.times.answer === 0) return all;
  return [
    ...all,
    `answered ${all.length === 0 ? FROM_THE_MODEL : "in part from what the model knows"}`,
  ];
}

function onlyLooked(run: Run): readonly string[] {
  const { search, open, list } = run.times;
  if (search > 0) return [`searched ${search === 1 ? "once" : `${count(search)} times`}`];
  if (open > 0) return [`opened ${plural(open, "page")}`];
  return list > 0 ? [`listed ${plural(list, "folder")}`] : [];
}

/** `changed refund.ts, total.ts`, `deleted old.ts`; undefined when there is none, more than `most`, or no room. */
function fileNames(run: Run, most: number, room: number): readonly string[] | undefined {
  if (run.files.size === 0 || run.files.size > most) return undefined;
  const names = run.files.names();
  return cells(names.join(", ")) <= room ? names : undefined;
}

/** `12:03  1,020 steps, 6 files changed. "The first 6 pages are moved and their tests pass."` */
export function timeRow(state: RunState, run: Run, now: number): string {
  const files = changeWords(run, {
    some: run.files.counts(false).join(", "),
    none: "nothing changed yet",
  });
  const did = [plural(run.steps, "step"), files].filter((part) => part !== undefined);
  const done = `${clockTime(now)}  ${did.join(", ")}.`;
  const room = rowWidth(state.window) - 2 - cells(done) - 3;
  // A sentence stands in one of these rows only: said again after 20 minutes, or long after it was true, it would look like news.
  return run.said === undefined ||
    run.said.at < run.timeRowSaidAt ||
    isPast(run, run.said, now) ||
    room < 16
    ? done
    : `${done} "${fitSentences(run.said.text, room)}"`;
}
