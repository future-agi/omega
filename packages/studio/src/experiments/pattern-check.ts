// Reads and runs the pattern of an `output.regex` test in a process of its own, for at most PATTERN_LIMIT_MS. One process
// serves the whole server and takes one answer after the other. It starts with the first pattern, does not keep the server
// open, and ends after IDLE_MS without a question.
import type { ChildProcess } from "node:child_process";
import { startInlineProcess } from "../module-scope.js";

/** The longest a pattern may work on one answer. */
export const PATTERN_LIMIT_MS = 1_000;
/** The process stops a pattern by itself; when no answer has come this long after the limit, it is ended. */
const GRACE_MS = 1_000;
/** The longest the process may take to start. */
const START_MS = 30_000;
const IDLE_MS = 60_000;

const SOURCE = `
  const { createContext, Script } = require("node:vm");
  const context = createContext(Object.create(null));
  const script = new Script("pattern.test(text)");
  process.on("message", ({ id, pattern, flags, text, limit }) => {
    const answer = { id };
    try {
      context.pattern = new RegExp(pattern, flags);
      context.text = text;
      answer.found = script.runInContext(context, { timeout: limit });
    } catch (error) {
      if (error?.code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") answer.problem = String(error?.message ?? error);
    }
    context.text = undefined;
    process.send(answer);
  });
  process.on("disconnect", () => process.exit());
  process.send({ id: 0 });
`;

interface Question {
  readonly id: number;
  readonly pattern: string;
  readonly flags: string | undefined;
  readonly text: string;
  readonly limit: number;
}
/** What the process says of one question: no `found` and no `problem` when the pattern was stopped at the limit; `id` 0 once it runs. */
interface Answer {
  readonly id: number;
  readonly found?: boolean;
  readonly problem?: string;
}
interface Asked {
  readonly question: Question;
  readonly answer: (found: boolean | undefined) => void;
  readonly fail: (error: Error) => void;
}
interface Runner {
  readonly child: ChildProcess;
  ready: boolean;
}

let runner: Runner | undefined;
let lastId = 0;
/** The questions without an answer, in the order the process takes them. */
const asked = new Map<number, Asked>();
let watch: NodeJS.Timeout | undefined;

function startRunner(): Runner {
  const started: Runner = { child: startInlineProcess(SOURCE), ready: false };
  started.child.on("message", (answer: Answer) => {
    if (runner !== started) return;
    const one = asked.get(answer.id);
    asked.delete(answer.id);
    if (answer.id === 0) started.ready = true;
    watchFirst(started);
    if (answer.problem === undefined) one?.answer(answer.found);
    else one?.fail(new Error(answer.problem));
  });
  const ended = (error: Error): void => replaceRunner(started, (one) => one.fail(error));
  started.child.on("error", ended);
  started.child.on("exit", () => ended(new Error("The process that runs test patterns ended.")));
  return started;
}

/** A question whose process is gone is settled by its `exit`, so an error of the channel says nothing new. */
const ask = (to: Runner, question: Question): void => {
  to.child.send(question, () => undefined);
};

/** Ends `old`, settles the question it was at, and gives the others to a new process. */
function replaceRunner(old: Runner, settle: (one: Asked) => void): void {
  if (runner !== old) return;
  runner = undefined;
  clearTimeout(watch);
  old.child.kill("SIGKILL");
  const [first, ...others] = asked.values();
  if (first === undefined) return;
  asked.delete(first.question.id);
  if (others.length > 0) {
    try {
      runner = startRunner();
      for (const { question } of others) ask(runner, question);
      watchFirst(runner);
    } catch (error) {
      asked.clear();
      for (const one of others) one.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }
  settle(first);
}

/** Watches the question the process is at; with none, the process no longer holds the server open and ends after a while. */
function watchFirst(current: Runner): void {
  clearTimeout(watch);
  const [first] = asked.values();
  if (first === undefined) {
    current.child.unref();
    current.child.channel?.unref();
    watch = setTimeout(() => replaceRunner(current, () => undefined), IDLE_MS);
    watch.unref();
    return;
  }
  const { ready } = current;
  watch = setTimeout(
    () => {
      // An answer that came while this process was busy is read first.
      setImmediate(() => {
        if (!asked.has(first.question.id) || current.ready !== ready) return;
        replaceRunner(
          current,
          ready
            ? (one) => one.answer(undefined)
            : (one) => one.fail(new Error("The process that runs test patterns did not start.")),
        );
      });
    },
    ready ? PATTERN_LIMIT_MS + GRACE_MS : START_MS,
  );
}

/**
 * Whether `pattern` matches `text`, as `new RegExp(pattern, flags).test(text)` says it; undefined when it did not finish
 * within {@link PATTERN_LIMIT_MS}. A pattern that does not compile throws an error with the words `new RegExp` has for it.
 */
export async function matchesPattern(
  pattern: string,
  flags: string | undefined,
  text: string,
): Promise<boolean | undefined> {
  const current = (runner ??= startRunner());
  return new Promise((answer, fail) => {
    const question: Question = { id: (lastId += 1), pattern, flags, text, limit: PATTERN_LIMIT_MS };
    asked.set(question.id, { question, answer, fail });
    current.child.ref();
    current.child.channel?.ref();
    ask(current, question);
    if (asked.size === 1) watchFirst(current);
  });
}
