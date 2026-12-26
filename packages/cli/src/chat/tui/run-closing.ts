/** What stays in the chat: one or two rows with what was done, in front of the answer, and one row now and then in a long run. */
import {
  changeWords,
  elapsed,
  isPast,
  pieces,
  ranParts,
  rowWidth,
  stepName,
  stepsKeyAfter,
  type DoneStep,
  type Run,
  type RunState,
} from "./run-state.js";
import {
  cells,
  clockTime,
  count,
  endedWord,
  fit,
  fitSentences,
  isFileWork,
  longTime,
  movedWords,
  plural,
  shortNames,
  stepTime,
} from "./step-words.js";
import { HIDDEN_PATH } from "../sensitive-text-redaction.js";
import { wrapWords } from "./components/approval-card-text.js";

/** `fault`: the work ended because of a failure. `stopped`: the person stopped it or wrote something else while it paused. */
export type RunEnd = "done" | "fault" | "stopped";

const DID_NOT_RUN_AGAIN =
  "What was cut off did not run again. It may have done a part of its work.";
/** Up to this many steps are named, up to this many changed files too. */
const NAMED_STEPS = 3;
const NAMED_FILES = 6;
const HOUR_MS = 3_600_000;

/**
 * ✓ means only: it ended by itself, the last command and the last change did not fail, and none was cut off without running
 * again. Omega never says "passed": it knows how a command ended, not what that proves. A step that failed or was cut off
 * always has its word, also behind a ✓.
 */
export function closingRows(state: RunState, run: Run, how: RunEnd, now: number): string {
  const room = rowWidth(state.window) - 2;
  const fitted = (lines: readonly string[]): string =>
    lines.map((line) => fit(line, room)).join("\n");
  const notes = state.notes === 0 ? undefined : `and ${plural(state.notes, "note")}`;
  if (how !== "done")
    return fitted([
      ...stoppedRows(state, run, room, now, notes),
      ...cutOffRows(run, "Cut off, it may have done a part of its work", room),
      ...replacedRows(state, run, room),
    ]);
  // Never cut: it names the folder and the command that helps.
  const why = (
    run.whyNotRun === undefined ? [] : wrapWords(run.whyNotRun, Math.max(1, room - 2))
  ).map((line) => `  ${line}`);
  if (run.ownStop !== undefined)
    return [fitted(ownStopRows(state, run, run.ownStop, room, now, notes)), ...why].join("\n");
  const failed = failedLast(run);
  const few = run.named.length <= NAMED_STEPS && run.named.length === run.steps - run.ownSteps;
  const lines =
    (few ? namedSteps(state, run, failed, room, now, notes) : undefined) ??
    countedSteps(state, run, failed, room, now, notes);
  return [fitted([...lines, ...replacedRows(state, run, room)]), ...why].join("\n");
}

/**
 * `■ Stopped at 14:19 after 21m 05s · 148 steps, changed package.json · Ctrl+O all steps`. The person decides now whether
 * something has to be undone: the commands belong to it, because their files are not counted. When it does not fit into
 * one row, the files get rows of their own, by name or counted, and nothing is left out.
 */
function stoppedRows(
  state: RunState,
  run: Run,
  room: number,
  now: number,
  notes: string | undefined,
): readonly string[] {
  const when = `Stopped at ${clockTime(run.restSince ?? now)} after ${longTime(elapsed(run, now))}`;
  const steps = plural(run.steps, "step");
  const keys = stepsKeyAfter(state);
  const inOneRow = changeWords(run, {
    some: [...(fileNames(run, NAMED_STEPS, room) ?? run.files.counts()), ...ranParts(run)].join(
      ", ",
    ),
    none: "nothing changed",
  });
  const one = `${when} · ${[steps, inOneRow].filter((part) => part !== undefined).join(", ")}`;
  if (cells(one) <= room - 2) return [`■ ${pieces([one, notes, keys], room - 2)}`];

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
  const rows = [
    `■ ${pieces([when, beside.join(", ")], room - 2)}`,
    ...inRows([...files, ...below], room - 2).map((row) => `  ${row}`),
  ];
  const diff = run.files.inDiff ? "/diff" : undefined;
  return [...rows.slice(0, -1), pieces([rows.at(-1), diff, notes, keys], room)];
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
function ownStopRows(
  state: RunState,
  run: Run,
  why: string,
  room: number,
  now: number,
  notes: string | undefined,
): readonly string[] {
  const did = inRows(doneParts(run, run.files.counts()), room - 2).map((row) => `  ${row}`);
  const diff = run.files.inDiff ? "/diff" : undefined;
  return [
    ...ownStopFirst(
      ` after ${plural(run.steps, "step")} in ${longTime(elapsed(run, now))}`,
      why,
      room,
    ),
    ...did.slice(0, -1),
    pieces([did.at(-1), diff, notes, stepsKeyAfter(state)], room),
    ...cutOffRows(run, "Cut off and not run again", room),
    ...replacedRows(state, run, room),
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
function replacedRows(state: RunState, run: Run, room: number): readonly string[] {
  if (run.replaced.size <= run.replacedSaid) return [];
  const what = `${run.replaced.words("file")} had changed meanwhile and were written over`;
  const where = state.window.key ? "Ctrl+O names them" : "/steps names them";
  return [`  ${pieces([what, where], room - 2)}`];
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
function failedLast(run: Run): DoneStep | undefined {
  const failed = [run.lastCommand, run.lastChange].filter((step) => step?.end.state === "failed");
  return failed.find((step) => step === run.lastWork) ?? failed[0];
}

/** A step that failed and was not made good by a later one of these. */
function isOpenFailure(step: DoneStep, later: readonly DoneStep[]): boolean {
  return (
    step.end.state === "failed" &&
    !later.some(
      ({ kind, about, call, end }) =>
        end.state === "ok" &&
        kind === step.kind &&
        // Another change of the same file makes it good too; for everything else only the very same call does.
        (isFileWork(kind) ? about === step.about : (call ?? about) === (step.call ?? step.about)),
    )
  );
}

/**
 * `✓ Changed greet.js, ran npm test · 14s · /diff · Ctrl+O all steps`, and the last lines of a step that failed last.
 * Undefined when the names of two or three steps do not fit: half a command says less than the numbers.
 */
function namedSteps(
  state: RunState,
  run: Run,
  failed: DoneStep | undefined,
  room: number,
  now: number,
  notes: string | undefined,
): readonly string[] | undefined {
  const only = run.named.length === 1 ? run.named[0] : undefined;
  // Several, and none of them ran: no check mark, and the reason when it is one for all.
  if (run.named.length > 1 && run.named.every(({ end }) => end.state === "notRun")) {
    const reasons = new Set(run.named.map(({ end }) => end.result));
    const what = run.named.every(({ kind }) => isFileWork(kind)) ? "change" : "step";
    return [
      `– Not run: ${plural(run.named.length, what)}${reasons.size === 1 ? ` (${[...reasons][0]!})` : ""}`,
    ];
  }
  if (only?.end.state === "notRun") {
    // The sentence below the row names a file whose path is hidden here.
    const about = only.about === HIDDEN_PATH && isFileWork(only.kind) ? "a change" : stepName(only);
    return [`– Not run: ${fit(about, room - cells(only.end.result) - 14)} (${only.end.result})`];
  }
  const bad = failed ?? (only?.end.state === "failed" ? only : undefined);
  const result =
    only === undefined || bad !== undefined
      ? undefined
      : (only.end.lines ?? 0) > 0
        ? plural(only.end.lines ?? 0, "line")
        : only.end.result;
  const took =
    only === undefined
      ? longTime(elapsed(run, now))
      : only.elapsedMs === undefined
        ? undefined
        : stepTime(only.elapsedMs);
  const facts = [result, took, run.files.inDiff ? "/diff" : undefined, notes].filter(
    (part) => part !== undefined && part !== "",
  );
  // The word "failed" of a single step stands behind the name that may be cut.
  const how =
    only === undefined || bad === undefined ? "" : bad.kind === "run" ? ", failed" : " failed";
  const end = `${how}${facts.map((part) => ` · ${part}`).join("")}`;
  const names = stepNames(run.named, how === "");
  // Of a long command only its kind is named: several of those say less than the numbers.
  const isVague = run.named.some(({ command }) => command?.typed === false);
  if (only === undefined && (isVague || cells(names) + cells(end) + 2 > room)) return undefined;
  const open = run.named.some((step, index) => isOpenFailure(step, run.named.slice(index + 1)));
  const cut = run.leftCutOff.size > 0;
  const mark = bad !== undefined ? "✗" : open || cut || only?.end.state === "cut" ? "!" : "✓";
  const first = `${mark} ${fit(names, room - 2 - cells(end))}${end}`;
  // The key that opens them, when it takes no room away from what was done.
  const keys =
    only === undefined || state.facts.team !== undefined
      ? stepsKeyAfter(state)
      : state.window.key
        ? "Ctrl+O opens it"
        : "/steps opens it";
  const named = `${first} · ${keys}`;
  return [
    cells(named) <= room ? named : first,
    ...(cut ? [`  ${fitSentences(DID_NOT_RUN_AGAIN, room - 2)}`] : []),
    ...(bad === undefined ? [] : failedLines(bad)),
  ];
}

/**
 * `Changed greet.js, ran npm test`: steps of one kind behind each other share their word. What failed was not done, so it
 * reads `changing greet.js failed`; a command ran all the same: `ran npm test (failed)`.
 */
function stepNames(steps: readonly DoneStep[], saysFailed: boolean): string {
  const groups: { readonly word: string; readonly about: string[]; readonly end: string }[] = [];
  for (const step of steps) {
    const { kind, end } = step;
    const about = stepName(step);
    const failed = end.state === "failed";
    const undone = failed && kind !== "run";
    const word = end.state === "notRun" ? "did not run" : endedWord(kind, end.state);
    const last = undone && saysFailed ? " failed" : "";
    const files =
      end.moved !== undefined
        ? [movedWords(...end.moved)]
        : (kind === "change" || kind === "delete") && end.state !== "notRun"
          ? end.outside === true
            ? [about]
            : shortNames(end.files.length > 0 ? end.files : [about])
          : [about];
    const names = failed && !undone && saysFailed ? files.map((name) => `${name} (failed)`) : files;
    const same = groups.at(-1);
    if (same?.word === word && same.end === last)
      same.about.push(...names.filter((name) => !same.about.includes(name)));
    else groups.push({ word, about: [...names], end: last });
  }
  const text = groups
    .map((group) => `${group.word} ${group.about.join(", ")}${group.end}`)
    .join(", ");
  return `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;
}

/**
 * `✓ 22 steps in 4m 02s · read 14 files, ran 6 commands, changed 3 files`, and below it the names of those files. Deleted
 * and moved files have their own words in both rows.
 */
function countedSteps(
  state: RunState,
  run: Run,
  failed: DoneStep | undefined,
  room: number,
  now: number,
  notes: string | undefined,
): readonly string[] {
  const spent = elapsed(run, now);
  const mark = failed === undefined && run.leftCutOff.size === 0 ? "✓" : "!";
  const head = `${mark} ${plural(run.steps, "step")} in ${longTime(spent)}${spent >= HOUR_MS ? `, done at ${clockTime(now)}` : ""}`;
  // One kind of work is said once: "changed 3 files" above, the bare names below.
  const names = fileNames(run, NAMED_FILES, room - 12)?.map((part, _, all) =>
    all.length === 1 ? part.replace(/^\w+ /u, "") : part,
  );
  const did = doneParts(run, names === undefined ? [] : run.files.counts());
  // What failed and what was changed matters most, then what ran, then what was read: that goes first when there is no room.
  while (did.length > 1 && cells(`${head} · ${did.join(", ")}`) > room) did.shift();
  const first = did.length === 0 ? head : `${head} · ${did.join(", ")}`;
  const keys = stepsKeyAfter(state);
  const rows =
    run.files.size === 0
      ? [pieces([first, notes, keys], room)]
      : [
          first,
          `  ${pieces([(names ?? run.files.counts()).join(", "), run.files.inDiff ? "/diff" : undefined, notes, keys], room - 2)}`,
        ];
  rows.push(...cutOffRows(run, "Cut off and not run again", room));
  if (failed !== undefined) {
    const what = isFileWork(failed.kind) ? "change" : "command";
    rows.push(`  The last ${what} failed: ${stepName(failed)}`, ...failedLines(failed));
  }
  return rows;
}

/** `read 14 files`, `ran 6 commands`, `changed 3 files`, `1 cut off`, `2 failed`. */
function doneParts(run: Run, files: readonly string[]): string[] {
  const did = [
    run.read.size > 0 ? `read ${run.read.words("file")}` : undefined,
    run.times.run > 0 ? `ran ${plural(run.times.run, "command")}` : undefined,
    ...files,
    run.notRun > 0 ? `${count(run.notRun)} not run` : undefined,
  ].filter((part) => part !== undefined);
  return [
    ...(did.length === 0 && run.files.size === 0 ? onlyLooked(run) : did),
    ...(run.cutOff > 0 ? [`${count(run.cutOff)} cut off`] : []),
    ...(run.failed > 0 ? [`${count(run.failed)} failed`] : []),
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

function failedLines(failed: DoneStep): readonly string[] {
  return (failed.end.tail.length > 0 ? failed.end.tail : [failed.end.result])
    .filter((line) => line !== "")
    .map((line) => `    ${line}`);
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
