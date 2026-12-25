/** What stays in the chat: one or two rows with what was done, in front of the answer, and one row now and then in a long run. */
import {
  changeWords,
  elapsed,
  pieces,
  ranWords,
  rowWidth,
  stepsKeyWords,
  type DoneStep,
  type Run,
  type RunState,
} from "./run-state.js";
import {
  STEP_WORDS,
  cells,
  clockTime,
  count,
  fit,
  fitSentences,
  longTime,
  plural,
  shortNames,
  stepTime,
} from "./step-words.js";
import { wrapWords } from "./components/approval-card-text.js";

/** `fault`: the work ended because of a failure. `stopped`: the person stopped it or wrote something else while it paused. */
export type RunEnd = "done" | "fault" | "stopped";

/** Up to this many steps are named, up to this many changed files too. */
const NAMED_STEPS = 3;
const NAMED_FILES = 6;
const HOUR_MS = 3_600_000;

/**
 * ✓ means only: it ended by itself, and the last command and the last change did not fail. Omega never says "passed": it
 * knows how a command ended, not what that proves. A step that failed always has its word, also behind a ✓.
 */
export function closingRows(state: RunState, run: Run, how: RunEnd, now: number): string {
  const room = rowWidth(state.window) - 2;
  const notes = state.notes === 0 ? undefined : `and ${plural(state.notes, "note")}`;
  if (how !== "done") {
    const when = `Stopped at ${clockTime(run.restSince ?? now)} after ${longTime(elapsed(run, now))}`;
    // The person decides now whether something has to be undone: the commands belong to it, their files are not counted.
    const changed = changeWords(run, {
      some: [`changed ${fileNames(run, 3, 40) ?? run.changed.words("file")}`, ranWords(run)]
        .filter((part) => part !== undefined)
        .join(", "),
      none: "nothing changed",
    });
    const did = [plural(run.steps, "step"), changed].filter((part) => part !== undefined);
    return fit(`■ ${pieces([when, did.join(", "), notes, stepsKeyWords(state)], room - 2)}`, room);
  }
  const failed = failedLast(run);
  const few = run.named.length <= NAMED_STEPS && run.named.length === run.steps - run.ownSteps;
  const lines =
    (few ? namedSteps(state, run, failed, room, now, notes) : undefined) ??
    countedSteps(state, run, failed, room, now, notes);
  // Never cut: it names the folder and the command that helps.
  const why = run.whyNotRun === undefined ? [] : wrapWords(run.whyNotRun, Math.max(1, room - 2));
  return [...lines.map((line) => fit(line, room)), ...why.map((line) => `  ${line}`)].join("\n");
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
      ({ kind, about, end }) => end.state === "ok" && kind === step.kind && about === step.about,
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
    const what = run.named.every(({ kind }) => kind === "change") ? "change" : "step";
    return [
      `– Not run: ${plural(run.named.length, what)}${reasons.size === 1 ? ` (${[...reasons][0]!})` : ""}`,
    ];
  }
  if (only?.end.state === "notRun")
    return [
      `– Not run: ${fit(only.about, room - cells(only.end.result) - 14)} (${only.end.result})`,
    ];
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
  const facts = [result, took, run.changed.size > 0 ? "/diff" : undefined, notes].filter(
    (part) => part !== undefined && part !== "",
  );
  // The word "failed" of a single step stands behind the name that may be cut.
  const how =
    only === undefined || bad === undefined ? "" : bad.kind === "run" ? ", failed" : " failed";
  const end = `${how}${facts.map((part) => ` · ${part}`).join("")}`;
  const names = stepNames(run.named, how === "");
  if (only === undefined && cells(names) + cells(end) + 2 > room) return undefined;
  const open = run.named.some((step, index) => isOpenFailure(step, run.named.slice(index + 1)));
  const mark = bad !== undefined ? "✗" : open ? "!" : "✓";
  const first = `${mark} ${fit(names, room - 2 - cells(end))}${end}`;
  // The key that opens them, when it takes no room away from what was done.
  const keys =
    only === undefined
      ? stepsKeyWords(state)
      : state.window.key
        ? "Ctrl+O opens it"
        : "/steps opens it";
  const named = `${first} · ${keys}`;
  return [cells(named) <= room ? named : first, ...(bad === undefined ? [] : failedLines(bad))];
}

/**
 * `Changed greet.js, ran npm test`: steps of one kind behind each other share their word. What failed was not done, so it
 * reads `changing greet.js failed`; a command ran all the same: `ran npm test (failed)`.
 */
function stepNames(steps: readonly DoneStep[], saysFailed: boolean): string {
  const groups: { readonly word: string; readonly about: string[]; readonly end: string }[] = [];
  for (const { kind, about, end } of steps) {
    const failed = end.state === "failed";
    const undone = failed && kind !== "run";
    const word = end.state === "notRun" ? "did not run" : STEP_WORDS[kind][undone ? "now" : "past"];
    const last = undone && saysFailed ? " failed" : "";
    const files =
      kind === "change" ? shortNames(end.files.length > 0 ? end.files : [about]) : [about];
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

/** `✓ 22 steps in 4m 02s · read 14 files, ran 6 commands, changed 3 files`, and below it the names of those files. */
function countedSteps(
  state: RunState,
  run: Run,
  failed: DoneStep | undefined,
  room: number,
  now: number,
  notes: string | undefined,
): readonly string[] {
  const spent = elapsed(run, now);
  const head = `${failed === undefined ? "✓" : "!"} ${plural(run.steps, "step")} in ${longTime(spent)}${spent >= HOUR_MS ? `, done at ${clockTime(now)}` : ""}`;
  const names = fileNames(run, NAMED_FILES, room - 12);
  let did = [
    run.read.size > 0 ? `read ${run.read.words("file")}` : undefined,
    run.times.run > 0 ? `ran ${plural(run.times.run, "command")}` : undefined,
    names === undefined ? undefined : `changed ${run.changed.words("file")}`,
    run.notRun > 0 ? `${count(run.notRun)} not run` : undefined,
  ].filter((part) => part !== undefined);
  if (did.length === 0 && run.changed.size === 0) did = [...onlyLooked(run)];
  if (run.failed > 0) did.push(`${count(run.failed)} failed`);
  // What failed and what was changed matters most, then what ran, then what was read: that goes first when there is no room.
  while (did.length > 1 && cells(`${head} · ${did.join(", ")}`) > room) did.shift();
  const first = did.length === 0 ? head : `${head} · ${did.join(", ")}`;
  const keys = stepsKeyWords(state);
  const rows =
    run.changed.size === 0
      ? [pieces([first, notes, keys], room)]
      : [
          first,
          `  ${pieces([names ?? `changed ${run.changed.words("file")}`, "/diff", notes, keys], room - 2)}`,
        ];
  if (failed !== undefined) {
    const what = failed.kind === "run" ? "command" : "change";
    rows.push(`  The last ${what} failed: ${failed.about}`, ...failedLines(failed));
  }
  return rows;
}

function onlyLooked(run: Run): readonly string[] {
  const { search, open, list } = run.times;
  if (search > 0) return [`searched ${search === 1 ? "once" : `${count(search)} times`}`];
  if (open > 0) return [`opened ${plural(open, "page")}`];
  return list > 0 ? [`listed ${plural(list, "folder")}`] : [];
}

/** `refund.ts, total.ts`; undefined when there is none, when there are more than `most`, or when they do not fit. */
function fileNames(run: Run, most: number, room: number): string | undefined {
  if (run.changed.size === 0 || run.changed.size > most) return undefined;
  const names = shortNames([...run.changed.all]).join(", ");
  return cells(names) <= room ? names : undefined;
}

function failedLines(failed: DoneStep): readonly string[] {
  return (failed.end.tail.length > 0 ? failed.end.tail : [failed.end.result])
    .filter((line) => line !== "")
    .map((line) => `    ${line}`);
}

/** `12:03  1,020 steps, 6 files changed. "The first 6 pages are moved and their tests pass."` */
export function timeRow(state: RunState, run: Run, now: number): string {
  const files = changeWords(run, {
    some: `${run.changed.words("file")} changed`,
    none: "nothing changed yet",
  });
  const did = [plural(run.steps, "step"), files].filter((part) => part !== undefined);
  const done = `${clockTime(now)}  ${did.join(", ")}.`;
  const room = rowWidth(state.window) - 2 - cells(done) - 3;
  // A sentence stands in one of these rows only: said again after 20 minutes it would look like news.
  return run.said === undefined || run.said.at < run.timeRowSaidAt || room < 16
    ? done
    : `${done} "${fitSentences(run.said.text, room)}"`;
}
