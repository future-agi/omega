/**
 * The steps of a message, opened in the chat itself. The closing row below an answer (run-closing.ts) says how many there were, `▸ 5 steps`.
 * A click or Ctrl+N opens them right there, one line for each; a click on a line opens what the step printed below it, and the same click
 * closes it again. One message and one step are open at a time, and both have a most of rows: a chat of a million steps is no higher for it.
 * Only the rows of the full screen can change after they were drawn. In the terminal's own scrollback the list on Ctrl+O shows the steps.
 */
import { osc8Link } from "./markdown-format.js";
import type { StepRow, StepSource } from "./step-source.js";
import { capital, cells, count, fit, longTime, plural, wrapped } from "./step-words.js";
import type { TuiMessage } from "./types.js";

/** What stands open: the steps of this message, and of these the output of one. */
export interface OpenSteps {
  readonly run: number;
  readonly seq?: number;
}

/** The most steps that one closing row shows, and the most rows of an output below its step. */
export const STEPS_IN_PLACE = 8;
export const OUTPUT_IN_PLACE = 10;

const ADDRESS = "omega://steps/run/";
/** An output is set in below its step. */
const OUTPUT_AT = 4;
const CLOSED = "▸";
const OPEN = "▾";

const runOf = (row: Pick<TuiMessage, "id">): number | undefined => {
  const id = /^run-closed-(\d+)$/u.exec(row.id)?.[1];
  return id === undefined ? undefined : Number(id);
};

/** The message whose steps an address opens; undefined for any other address. */
export function runAt(address: string): number | undefined {
  const id = address.startsWith(ADDRESS) ? address.slice(ADDRESS.length) : "";
  return /^\d+$/u.test(id) ? Number(id) : undefined;
}

/** The kept steps of each message, oldest first. Without those that the chat itself holds as rows (`/verbose`). */
function stepsOfRuns(source: StepSource): ReadonlyMap<number, readonly StepRow[]> {
  const runs = new Map<number, StepRow[]>();
  for (const row of source.page(0, Number.MAX_SAFE_INTEGER, false)) {
    if (row.n === undefined || row.drawn === true) continue;
    const own = runs.get(row.run);
    if (own === undefined) runs.set(row.run, [row]);
    else own.push(row);
  }
  return runs;
}

/** The one that somebody opens first: the last that failed, otherwise the last. */
const firstToOpen = (steps: readonly StepRow[]): StepRow | undefined =>
  steps.filter(({ state }) => state === "failed").at(-1) ?? steps.at(-1);

/** The newest message with steps, with the step that is worth the first look. */
export function newestSteps(
  messages: readonly TuiMessage[],
  source: StepSource,
): OpenSteps | undefined {
  const runs = stepsOfRuns(source);
  for (const message of [...messages].reverse()) {
    const run = runOf(message);
    const step = run === undefined ? undefined : firstToOpen(runs.get(run) ?? []);
    if (run !== undefined && step !== undefined) return { run, seq: step.seq };
  }
  return undefined;
}

/** The steps that are shown: the open one is always among them. */
function shownSteps(steps: readonly StepRow[], most: number, seq: number | undefined) {
  const at = steps.findIndex((step) => step.seq === seq);
  const last = Math.max(0, steps.length - most);
  const from = at < 0 ? last : Math.min(at, last);
  return { from, shown: steps.slice(from, from + most) };
}

/** So many cells of a command are always there: in a narrow window what stands behind it gives way. */
const LEAST_OF_A_STEP = 14;

function stepLine(step: StepRow, isOpen: boolean, width: number): string {
  const began = `${isOpen ? OPEN : CLOSED} ${count(step.n ?? 0)}  ${capital(step.word)} `;
  const what = wrapped(step.what.replaceAll("\n", " "), Number.MAX_SAFE_INTEGER).join(" ");
  const room = width - cells(began);
  const forms = step.state === "running" ? [longTime(Date.now() - step.at)] : step.right;
  const least = Math.min(LEAST_OF_A_STEP, cells(what));
  const right = forms.find((form) => cells(form) + 3 + least <= room);
  const end = right === undefined || right === "" ? "" : ` · ${right}`;
  return `${began}${fit(what, room - cells(end))}${end}`;
}

/** The end of what a step printed, because there it says how it went, and where the rest is. */
function outputLines(
  step: StepRow,
  source: StepSource,
  most: number,
  width: number,
): readonly string[] {
  // A long output is read from its file, and only the rows that are shown.
  const long = source.long(step, width);
  const output = long === undefined ? source.output(step) : undefined;
  if (long === undefined && output === undefined && step.outputLost === true)
    return ["Output not kept."];
  const lines = long === undefined ? wrapped((output ?? "").replace(/\n+$/u, ""), width) : [];
  const all = long?.count ?? lines.length;
  if (long === undefined && lines.every((line) => line.trim() === "")) return ["No output."];
  if (long === undefined && all <= most) return lines;
  const end = long?.page(Math.max(0, all - most + 1), most - 1) ?? lines.slice(1 - most);
  return [
    fit(`${plural(all - end.length, "more line")} above · /steps ${step.n} shows all`, width),
    ...end,
  ];
}

export interface StepsInChat {
  readonly source: StepSource;
  readonly open: OpenSteps | undefined;
  /** For the words of a row, and the rows of the window. */
  readonly width: number;
  readonly rows: number;
}

/** The rows of the chat, where each closing row names its steps and the open one shows them. A row that stays the same is the same object. */
export function createStepsInChat(): (
  messages: readonly TuiMessage[],
  given: StepsInChat,
) => readonly TuiMessage[] {
  let known = new Map<string, { readonly from: TuiMessage; readonly made: TuiMessage }>();
  return (messages, { source, open, width, rows }) => {
    if (!messages.some((message) => runOf(message) !== undefined)) return messages;
    const runs = stepsOfRuns(source);
    const next: typeof known = new Map();
    const made = messages.map((message) => {
      const run = runOf(message);
      const steps = run === undefined ? undefined : runs.get(run);
      if (run === undefined || steps === undefined) return message;
      const text = closingText(message.text, run, steps, {
        source,
        open: open?.run === run ? open : undefined,
        width,
        rows,
      });
      const before = known.get(message.id);
      const same =
        before?.from === message && before.made.text === text
          ? before.made
          : text === message.text
            ? message
            : { ...message, text };
      next.set(message.id, { from: message, made: same });
      return same;
    });
    known = next;
    return made;
  };
}

function closingText(
  text: string,
  run: number,
  steps: readonly StepRow[],
  { source, open, width, rows }: StepsInChat,
): string {
  const label = `${open === undefined ? CLOSED : OPEN} ${plural(steps.length, "step")}`;
  const lines = text.split("\n");
  const link = osc8Link(label, `${ADDRESS}${run}`);
  // Beside the last line where there is room, otherwise in a line of its own.
  const last = lines.at(-1) ?? "";
  if (cells(last) + cells(label) + 3 <= width) lines[lines.length - 1] = `${last} · ${link}`;
  else lines.push(`  ${link}`);
  if (open === undefined) return lines.join("\n");
  // A low window keeps at least half of its rows for the chat.
  const room = Math.max(4, Math.floor(rows / 2) - 1);
  const isOneOpen = steps.some((step) => step.seq === open.seq);
  const forOutput = isOneOpen ? Math.max(2, Math.min(OUTPUT_IN_PLACE, Math.ceil(room / 2))) : 0;
  const { from, shown } = shownSteps(
    steps,
    Math.max(1, Math.min(STEPS_IN_PLACE, room - forOutput - 1)),
    open.seq,
  );
  if (shown.length < steps.length)
    lines.push(
      `  ${fit(`${count(from + 1)} to ${count(from + shown.length)} of ${plural(steps.length, "step")} · Ctrl+O shows all`, width - 2)}`,
    );
  for (const step of shown) {
    const isOpen = step.seq === open.seq;
    lines.push(`  ${stepLine(step, isOpen, width - 2)}`);
    if (isOpen)
      lines.push(
        ...outputLines(step, source, forOutput, width - OUTPUT_AT - 2).map(
          (line) => `${" ".repeat(OUTPUT_AT + 2)}${line}`,
        ),
      );
  }
  return lines.join("\n");
}

const plain = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(/\u001b\]8;[^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, "").trim();

/**
 * What a click on this line of the chat opens or closes; undefined for a line that is not one of these. `messages` are the rows as they are
 * drawn. "list": it is a closing row, but two look the same, so nobody can say which.
 */
export function clickedSteps(
  line: string | undefined,
  messages: readonly TuiMessage[],
  source: StepSource,
  open: OpenSteps | undefined,
): { readonly next: OpenSteps | undefined } | "list" | undefined {
  const drawn = plain(line ?? "");
  if (drawn === "") return undefined;
  const n = new RegExp(`^[${CLOSED}${OPEN}] ([\\d,]+) {2}`, "u").exec(drawn)?.[1];
  if (n !== undefined && open !== undefined) {
    const step = (stepsOfRuns(source).get(open.run) ?? []).find((one) => count(one.n ?? 0) === n);
    if (step !== undefined)
      return { next: step.seq === open.seq ? { run: open.run } : { run: open.run, seq: step.seq } };
  }
  const hit = messages.filter((message) => {
    const [first = ""] = message.text.replace(/^[✓✗■–] /u, "").split("\n");
    return runOf(message) !== undefined && plain(first) !== "" && drawn.startsWith(plain(first));
  });
  const run = hit.length === 1 ? runOf(hit[0]!) : undefined;
  if (run === undefined) return hit.length === 0 ? undefined : "list";
  return { next: toggled(run, source, open) };
}

/** The steps of this message open, with the output of the only one; or closed, when they were open. */
export function toggled(
  run: number,
  source: StepSource,
  open: OpenSteps | undefined,
): OpenSteps | undefined {
  if (open?.run === run) return undefined;
  const steps = stepsOfRuns(source).get(run) ?? [];
  return steps.length === 1 ? { run, seq: steps[0]!.seq } : { run };
}
