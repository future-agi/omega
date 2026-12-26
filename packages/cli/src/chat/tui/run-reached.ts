/**
 * What a run has reached, and what it is at: the agent's own sentences sorted into the two, and the words for both when it
 * says nothing. A row that says that something is done stands only behind a step that ended well.
 */
import path from "node:path";
import type { DoneStep, RecentStep, ReachedMark, Run, RunningStep } from "./run-state.js";
import { cells, fit, isFileWork, runsAgents, shortNames } from "./step-words.js";

export interface Reached {
  readonly mark: ReachedMark["mark"];
  readonly text: string;
}

/** Of the agent's own sentences so many are kept. */
const SAID_KEPT = 2;
/** So many of the last steps say what is being done now. */
export const RECENT_STEPS = 6;

/** `I found the cause: …`, `The problem is that …`. What it says it has done is not taken: the steps say that. */
const FOUND = [
  /^(?:(?:so|now|ok(?:ay)?|good|great|and|then|nice)[,:.!]?\s+)*(?:(?:i|we)(?:['’]ve| have)?\s+)?(?:(?:just|now|already|also)\s+)?(?:found|reproduced)\s+(?:it\b|the\b|a\b|an\b|out\b|where\b|why\b)/iu,
  /^(?:(?:so|now)[,:]?\s+)?the\s+(?:(?:root|real|actual)\s+)?(?:cause|culprit)\s+(?:is|was)\b/iu,
];
/** With one of these it is a doubt, a plan or a wish. */
const NOT_SURE =
  /\b(?:not|no|none|nothing|never|yet|but|if|unless|once|should|would|could|might|may|will|must|let me|let['’]s|going to|need(?:s)? to|try|before|until|probably|likely|seems?|maybe|perhaps|possibl[ey]|unclear|unknown|unsure|think|believe|guess|hope|hopefully|suspect|assume|still|only)\b|n['’]t\b|['’]ll\b|\?/iu;

export interface Sentences {
  /** The newest one that says a result. */
  readonly result: string | undefined;
  /** The newest one that says what it is at. */
  readonly doing: string | undefined;
}

/** The sentences of a remark between two steps, sorted into what was reached and what comes now. */
export function sortSentences(text: string): Sentences {
  let result: string | undefined;
  let doing: string | undefined;
  for (const { 0: found } of text.matchAll(/.*?(?:[.!?。！？](?=\s|$)|[。！？]|$)\s*/gu)) {
    const sentence = found.trim();
    if (sentence === "") continue;
    if (!NOT_SURE.test(sentence) && FOUND.some((shape) => shape.test(sentence))) result = sentence;
    else doing = sentence;
  }
  return { result, doing };
}

/** A newer mark of the same kind takes the place of the old one; of its own sentences two are kept. */
export function addReached(run: Run, next: ReachedMark): void {
  const others = run.reached.filter(
    ({ kind, text }) => kind !== next.kind || (kind === "said" && text !== next.text),
  );
  const said = others.filter(({ kind }) => kind === "said");
  const old = next.kind === "said" ? said.slice(0, Math.max(0, said.length + 1 - SAID_KEPT)) : [];
  run.reached = [...others.filter((mark) => !old.includes(mark)), next];
}

/** What a test program says when it ran some: `12 passed`, `2 failed`, `tests 3`. */
const RAN_SOME =
  /\b[1-9][\d,]*\s+(?:tests?\s+)?(?:failed|failing|failures?|passed|passing)\b|\b(?:tests|pass|fail)\s+[1-9]/iu;

const SOME_FAILED =
  /\b[1-9][\d,]*\s+(?:tests?\s+)?(?:failed|failing|failures?|errors?)\b|\bfail(?:ed|ures?)?:?\s+[1-9]/iu;

/**
 * What a step has reached. Tests that failed stand there until the same command has another result; `output` is what it printed.
 */
export function noteReached(run: Run, done: DoneStep, output: string): void {
  const { kind, end, command } = done;
  if (end.state === "ok") run.endedWell += 1;
  if (isFileWork(kind) && end.state === "ok")
    addReached(run, { kind: "files", mark: "✓", text: "" });
  if (kind !== "run" || command?.tests !== true) return;
  const said = `${output}\n${end.tail.join("\n")}`;
  // Without a number nobody knows that they ran at all: `Missing script: "test"`.
  if (!RAN_SOME.test(said)) return;
  // A script can end without an error although tests failed: then neither is said.
  const passed = end.state === "ok" && command.endsAsTests && !SOME_FAILED.test(said);
  if (!passed && end.state !== "failed") return;
  const failed = run.reached.find(({ kind: it, mark }) => it === "tests" && mark === "✗");
  const call = done.call ?? done.about;
  // Another command can be about other tests or another folder: what failed there is not good again.
  if (passed && failed !== undefined && failed.call !== call) {
    addReached(run, { kind: "otherTests", mark: "✓", text: "Some of the tests passed" });
    return;
  }
  run.reached = run.reached.filter((mark) => mark.kind !== "otherTests");
  const counts = RAN_SOME.test(end.result) ? `: ${end.result}` : "";
  addReached(run, {
    kind: "tests",
    call,
    mark: passed ? "✓" : "✗",
    text: passed
      ? command.allTests
        ? "The tests passed"
        : "Some of the tests passed"
      : `The tests failed${counts}`,
  });
}

/** The newest sentence that says what it found is kept, when a step since the last one ended well. */
export function noteSaid(run: Run, text: string): void {
  const { result } = sortSentences(text);
  if (result === undefined || run.endedWell === run.endedAtResult) return;
  run.endedAtResult = run.endedWell;
  addReached(run, { kind: "said", mark: "✓", text: resultWords(result) });
}

const BEFORE_THE_CHANGE = " before the last change";

/** The newest results, newest last, `most` at most: parts of a plan that are done, else what the steps have shown. */
export function reachedRows(
  run: Run,
  plan: readonly string[],
  ended: string | undefined,
  most: number,
  room: number,
): readonly Reached[] {
  if (plan.length > 0)
    return plan.slice(-most).map((title) => ({ mark: "✓", text: fit(title, room) }));
  // Tests that passed say nothing about what was changed after them.
  const filesAt = run.reached.findIndex(({ kind }) => kind === "files");
  const isOlder = (at: number): boolean => {
    const { kind, mark } = run.reached[at]!;
    return kind !== "files" && kind !== "said" && mark === "✓" && at < filesAt;
  };
  const all: Reached[] = run.reached
    .filter(({ kind }) => kind !== "files" || run.files.size > 0)
    .map(({ kind, mark, text }, at) => ({
      mark,
      text:
        kind === "files"
          ? fileWords(run, room)
          : fit(text + (isOlder(at) ? BEFORE_THE_CHANGE : ""), room),
    }));
  if (ended !== undefined)
    all.push({ mark: /failed|stopped|not begun/u.test(ended) ? "✗" : "✓", text: fit(ended, room) });
  const looked = lookedWords(run, room);
  return [...(looked === undefined ? [] : [{ mark: "✓" as const, text: looked }]), ...all].slice(
    -most,
  );
}

/** `Changed login.ts and session.ts`, `Changed 12 files, deleted 3`. */
function fileWords(run: Run, room: number): string {
  const { changed, deleted, moved } = run.files;
  if (deleted.size + moved.size === 0 && changed.size > 0 && changed.size <= 3) {
    const names = `Changed ${listOf(
      run.files
        .names()[0]!
        .replace(/^changed /u, "")
        .split(", "),
    )}`;
    if (cells(names) <= room) return names;
  }
  const names = capital(run.files.names().join(", "));
  if (run.files.size <= 3 && cells(names) <= room) return names;
  return fit(capital(run.files.counts().join(", ")), room);
}

/** What it has looked at: the least of the results. */
function lookedWords(run: Run, room: number): string | undefined {
  const { read } = run;
  if (read.size === 0) return undefined;
  const names = shortNames([...read.all].slice(0, 3));
  const some = read.size <= 3 ? `Read ${listOf(names)}` : `Read ${read.words("file")}`;
  return cells(some) <= room ? some : fit(`Read ${read.words("file")}`, room);
}

/** `login.ts`, `login.ts and session.ts`, `a.ts, b.ts and c.ts`. */
function listOf(names: readonly string[]): string {
  return names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
}

/** What it is at, in the words of the action, when it says nothing itself. */
export function actionWords(run: Run, running: readonly RunningStep[]): string {
  const recent: readonly RecentStep[] = [
    ...run.recent,
    ...running.map((step) => ({
      kind: step.kind,
      about: step.row.what,
      tests: step.command?.tests === true,
      tool: step.row.tool,
    })),
  ].slice(-RECENT_STEPS);
  if (recent.length === 0) return "Working";
  if (recent.slice(-3).some(({ tests }) => tests))
    return run.files.size > 0 ? "Checking the changes" : "Running the tests";
  const changed = [
    ...new Set(recent.filter(({ kind }) => kind === "change").map(({ about }) => about)),
  ];
  if (changed.length > 0) return `Working on ${listOf(shortNames(changed.slice(-2)))}`;
  if (recent.some(({ kind }) => isFileWork(kind))) return "Putting files in order";
  const last = recent.at(-1)!;
  if (last.kind === "open" || /^the web\b/u.test(last.about)) return "Looking on the web";
  const looks = recent.filter(
    ({ kind }) => kind === "read" || kind === "search" || kind === "list",
  );
  if (looks.length * 2 >= recent.length) return lookingIn(looks);
  if (last.kind === "run") return "Trying it with commands";
  if (last.kind === "use") return runsAgents(last.tool ?? "") ? "Working with helpers" : "Working";
  return lookingIn(looks);
}

function lookingIn(looks: readonly RecentStep[]): string {
  const folders = new Set(
    looks.filter(({ kind }) => kind === "read").map(({ about }) => path.dirname(about)),
  );
  const [only] = folders;
  return folders.size === 1 && only !== undefined && only !== "." && !path.isAbsolute(only)
    ? `Looking through ${fit(only, 40)}`
    : "Looking through the files";
}

const VERBS =
  /^(?:look|read|check|run|fix|change|add|update|write|create|make|remove|find|search|test|start|open|inspect|examine|verify|implement|refactor|move|install|build|use|compare|review|trace|prepare|rename|replace|delete|clean|finish|continue)$/iu;
const DOUBLED = /^(?:run|begin|cut|stop|plan|split|scan|swap|get|put|set)$/iu;

/** `I'll run the tests now.` is `Running the tests now`; other sentences stay as they are, without the last stop. */
export function doingWords(sentence: string): string {
  const plain = sentence.replace(/[.:。]+$/u, "").trim();
  const will =
    /^(?:(?:so|now|next|first|then|ok(?:ay)?)[,:]?\s+)*(?:i(?:['’]ll| will|['’]m going to| am going to| need to)|let me|let['’]s)\s+(?:(?:now|first|also|next|just|quickly)\s+)*([a-z]+)\b(.*)$/isu.exec(
      plain,
    );
  if (will !== null && VERBS.test(will[1]!)) return `${capital(gerund(will[1]!))}${will[2]!}`;
  const does =
    /^(?:(?:so|now|next|first|then|also)[,:]?\s+)*i\s+(?:(?:now|first|also|just)\s+)*([a-z]+)\b(.*)$/isu.exec(
      plain,
    );
  if (does !== null && VERBS.test(does[1]!)) return `${capital(gerund(does[1]!))}${does[2]!}`;
  const being =
    /^(?:(?:now|next|first)[,:]?\s+)*i(?:['’]m| am)\s+(?:now\s+)?([a-z]+ing\b.*)$/isu.exec(plain);
  return capital(being?.[1] ?? plain);
}

/** `I found the cause: …` is `Found the cause: …`. */
export function resultWords(sentence: string): string {
  return capital(
    sentence
      .replace(/[.。]+$/u, "")
      .replace(/^(?:(?:so|now|ok(?:ay)?|good|great|and|also|then|nice)[,:.!]?\s+)+/iu, "")
      .replace(/^(?:i|we)(?:['’]ve| have)?\s+(?:(?:just|now|already|also)\s+)?/iu, "")
      .trim(),
  );
}

function gerund(verb: string): string {
  const word = verb.toLowerCase();
  if (DOUBLED.test(word)) return `${word}${word.at(-1)!}ing`;
  return `${word.replace(/(?<![e])e$/u, "")}ing`;
}

export function capital(text: string): string {
  return `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;
}
