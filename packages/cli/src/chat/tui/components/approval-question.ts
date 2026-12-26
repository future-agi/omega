/**
 * How a question stands on the screen: one sentence, what it is about, and the choices one under the other. No frame, no
 * clock, no second key line. Pure: `ApprovalOverlay.tsx` draws exactly these rows and counts them.
 */
import type { TuiApprovalDecision } from "../types.js";
import type { ApprovalPaintRow } from "./approval-card-layout.js";
import {
  type ApprovalDetailRow,
  type ApprovalDiffWindow,
  approvalCellWidth,
  fitApprovalDiff,
  wrapApprovalPaint,
  wrapWords,
} from "./approval-card-text.js";

/** The most rows a question takes whose text is longer than the window; of a change to a file the window shows what it can. */
export const QUESTION_ROWS = 9;
/** Text wider than this is hard to read, also in a window of 240 columns. */
export const QUESTION_COLUMNS = 100;
/** So many rows of a long text always stand on the question, or it would not say what it is about. */
const LEAST_BODY_ROWS = 2;

/** A line that can be marked: a choice, or one that only shows more of the text. While `rest` stands there, some of the text was never on the screen. */
export type QuestionLine = TuiApprovalDecision | "rest" | "whole";

export interface QuestionChoice {
  readonly line: QuestionLine;
  readonly text: string;
}

/** A long change that is allowed although only its beginning stands there (`CardYes.takesBack`): the first line says how much more there is. */
export interface QuestionBeginning {
  readonly headline: (shown: number) => string;
  /** The choice that shows all of it. */
  readonly whole: string;
  /** The change without a line that the headline says already. */
  readonly diff: string;
  /** How many lines it adds and takes out. */
  readonly changed: number;
  readonly takesOut: boolean;
}

/** One line that is longer than this can hold as much as a file. */
const LONGEST_LINE = 300;
/** With fewer lines on the screen the beginning says nothing about the change. */
const LEAST_BEGINNING = 3;

/** `file`: its name as it stands in the question. Undefined for a change that is read to its end in any case. */
export function beginningOf(
  detail: string,
  file: string,
  isWrite: boolean,
): QuestionBeginning | undefined {
  const lines = detail.split("\n");
  const count = /^@@ new file · ([\d,]+) lines? @@$/u.exec(lines[0]!)?.[1];
  const body = count === undefined ? lines : lines.slice(1);
  // `!` is a note of Omega's about the change, and these headers stand over one that is no comparison of two files.
  const isPlain = body.every(
    (line) => line.length <= LONGEST_LINE && !/^(?:!|@@ (?:edit|every|rewrites) )/u.test(line),
  );
  if (!isPlain) return undefined;
  // A last line without a line end goes and comes again when something is added behind it: nothing is lost by that.
  const same = body.filter(
    (line, at) =>
      line.startsWith("-") &&
      body[at + 1]?.startsWith("\\") === true &&
      body[at + 2] === `+${line.slice(1)}`,
  ).length;
  const added = body.filter((line) => line.startsWith("+")).length - same;
  const takenOut = body.filter((line) => line.startsWith("-")).length - same;
  const some = (number: number, what: string): string =>
    `${number.toLocaleString("en-US")} ${what}${number === 1 ? "" : "s"}`;
  if (count !== undefined && Number(count.replaceAll(",", "")) !== added) return undefined;
  const says =
    count !== undefined
      ? `write ${file}, ${some(added, "line")}`
      : `${isWrite && takenOut > 0 ? "write over" : "change"} ${file}: ${[
          ...(added === 0 ? [] : [some(added, "new line")]),
          ...(takenOut === 0
            ? []
            : [
                `${added === 0 ? some(takenOut, "line") : takenOut.toLocaleString("en-US")} taken out`,
              ]),
        ].join(", ")}`;
  return {
    headline: (shown) => `Omega wants to ${says}. The first ${shown}:`,
    whole: count !== undefined ? `Show all ${some(added, "line")}` : "Show the whole change",
    diff: body.join("\n"),
    changed: added + takenOut + 2 * same,
    takesOut: takenOut > 0,
  };
}

export interface QuestionInput {
  readonly headline: string;
  /** Lines that belong to the question and are read before a yes. */
  readonly reasons: readonly string[];
  /** All rows of what is asked about, wrapped; none when the headline says it. */
  readonly body: readonly ApprovalPaintRow[];
  /** The change of a file, as text: its changed lines come first when it is longer than the room. */
  readonly diff?: string;
  /** There is more behind "Show the whole text" also when every row stands here. */
  readonly more: boolean;
  /** The choices, without the line that shows more. `short` for a narrow window. */
  readonly choices: readonly (QuestionChoice & { readonly short: string })[];
  /** What has no room here was not on the screen yet: no yes stands on the card before it was. */
  readonly unread: boolean;
  /** The same also when every row stands here: characters that cannot be seen, lines that Omega cannot show. */
  readonly opens?: boolean;
  /** When the change has no room here, its beginning is enough for the plain yes. */
  readonly beginning?: QuestionBeginning | undefined;
  /** The yes to all edits stands first on this card. Below a beginning it stands behind the plain one. */
  readonly editsFirst?: boolean;
  /** The line below: what was typed and what Enter does with it, or a notice. */
  readonly foot: string | undefined;
  /**
   * The text had no room without {@link foot}. It stays cut beside it: a card that grew behind a key would look as if the
   * key had opened it.
   */
  readonly staysCut?: boolean;
  /** The line there when nothing else has to be said. */
  readonly hint: string;
  readonly columns: number;
  /** The rows there are. */
  readonly rows: number;
}

export interface QuestionPlan {
  readonly width: number;
  readonly headline: readonly string[];
  readonly reasons: readonly string[];
  readonly body: readonly ApprovalPaintRow[];
  readonly choices: readonly QuestionChoice[];
  readonly foot: string | undefined;
  /** An empty row between the parts. */
  readonly gap: 0 | 1;
  /** Rows of what is asked about that have no room here. */
  readonly hiddenRows: number;
  readonly hiddenChanged: number;
  /** The rows that all of it takes. */
  readonly height: number;
  readonly fits: boolean;
  /** Only the beginning of the change stands here, the first line says so, and the plain yes counts at once. */
  readonly isBeginning: boolean;
}

/** The choices below the beginning of a change, and where the yes to all edits is one of them. */
const ONLY_THIS: readonly QuestionLine[] = ["once", "deny"];
const BELOW_BEGINNING: readonly QuestionLine[] = ["once", "session", "deny"];

/** An empty row above a question and one below it, and the two rows that a notice can need. */
const ROOM_AROUND = 4;
/** Whether the question can stand apart from the rows around it, also while it says something to a key. */
export const standsApart = (plan: QuestionPlan, rows: number): boolean =>
  plan.height + ROOM_AROUND <= rows;

/** The last choice, with the number of lines that do not stand here. */
export function wholeTextChoice(hidden: number): string {
  return hidden === 0
    ? "Show the whole text"
    : `Show the whole text, ${hidden} more line${hidden === 1 ? "" : "s"}`;
}

/** The first line of a card whose text was not read: it stands in the place of every yes. */
export function restChoice(hidden: number): string {
  return hidden === 0
    ? "Show the whole text first"
    : `Show the rest first, ${hidden} more line${hidden === 1 ? "" : "s"}`;
}

const heightOf = (texts: readonly string[], width: number): number =>
  texts.reduce((sum, text) => sum + wrapApprovalPaint(text || " ", width).length, 0);

export function planQuestion(input: QuestionInput): QuestionPlan {
  const width = Math.max(1, Math.min(QUESTION_COLUMNS, Math.floor(input.columns) - 2));
  const isDiff = input.diff !== undefined;
  const total = heightOf(
    input.body.map(({ text }) => text),
    width - 2,
  );
  const layOut = (
    gap: 0 | 1,
    hint: boolean,
    short: boolean,
    beginning?: QuestionBeginning,
  ): QuestionPlan => {
    let headline = wrapWords(
      beginning === undefined ? input.headline : beginning.headline(beginning.changed),
      width,
    );
    const foot = input.foot ?? (hint ? input.hint : undefined);
    const allChoices: readonly QuestionChoice[] = input.choices.map((choice) => ({
      line: choice.line,
      text: short ? choice.short : choice.text,
    }));
    const heightAround = (names: readonly string[]): number =>
      headline.length +
      heightOf(input.reasons, width) +
      gap +
      heightOf(names, width - 2) +
      (foot === undefined ? 0 : gap + heightOf([foot], width));
    /**
     * Everything but what is asked about. A choice has two cells of mark in front of it. The room is always the one beside all
     * choices, so the same rows of the text stand there before and after it was read.
     */
    const around = (hasMore: boolean): number =>
      heightAround([
        ...allChoices.map(({ text }) => text),
        ...(hasMore ? [wholeTextChoice(1)] : []),
      ]);
    const free = (hasMore: boolean): number => input.rows - around(hasMore) - gap;
    const isWhole = total === 0 || total <= free(input.more);
    let body = input.body;
    let hiddenRows = 0;
    let hiddenChanged = 0;
    if (!isWhole) {
      const wanted = isDiff
        ? free(true)
        : Math.max(LEAST_BODY_ROWS, QUESTION_ROWS - around(true) - gap);
      const room = Math.max(0, Math.min(free(true), wanted));
      if (input.diff !== undefined) {
        const noLine = (): undefined => undefined; // the last choice counts what is left out
        const fitted: ApprovalDiffWindow = fitApprovalDiff(
          beginning?.diff ?? input.diff,
          width - 2,
          Math.max(1, room),
          false,
          noLine,
        );
        body = fitted.rows.map((row: ApprovalDetailRow) => ({ text: row.text, tone: row.tone }));
        ({ hiddenRows, hiddenChanged } = fitted);
      } else {
        let used = 0;
        const kept: ApprovalPaintRow[] = [];
        for (const row of input.body) {
          used += wrapApprovalPaint(row.text || " ", width - 2).length;
          if (used > room) break;
          kept.push(row);
        }
        body = kept;
        hiddenRows = input.body.length - kept.length;
      }
    }
    const shown = beginning === undefined ? 0 : beginning.changed - hiddenChanged;
    if (beginning !== undefined) headline = wrapWords(beginning.headline(shown), width);
    const isUnread =
      beginning === undefined &&
      input.unread &&
      allChoices.some(({ line }) => line !== "deny") &&
      (input.opens === true || (isDiff ? hiddenChanged > 0 : hiddenRows > 0));
    const choices: readonly QuestionChoice[] = isUnread
      ? [
          { line: "rest", text: restChoice(hiddenRows) },
          ...allChoices.filter(({ line }) => line === "deny"),
        ]
      : beginning !== undefined
        ? [
            // Any other yes for more than this one change waits for all of its text.
            ...(input.editsFirst === true ? BELOW_BEGINNING : ONLY_THIS).flatMap((wanted) =>
              allChoices.filter(({ line }) => line === wanted),
            ),
            { line: "whole", text: beginning.whole },
          ]
        : hiddenRows > 0 || input.more
          ? [...allChoices, { line: "whole", text: wholeTextChoice(hiddenRows) }]
          : allChoices;
    const height =
      heightAround(choices.map(({ text }) => text)) +
      (body.length === 0
        ? 0
        : gap +
          heightOf(
            body.map(({ text }) => text),
            width - 2,
          ));
    const isNarrow = [...headline, ...input.reasons, ...(foot === undefined ? [] : [foot])].every(
      (text) => wrapApprovalPaint(text, width).every((row) => approvalCellWidth(row) <= width),
    );
    return {
      width,
      headline,
      reasons: input.reasons,
      body,
      choices,
      foot,
      gap,
      hiddenRows,
      hiddenChanged,
      height,
      isBeginning: beginning !== undefined,
      fits:
        width >= 12 &&
        isNarrow &&
        // Who sees only what is added does not learn that something goes.
        (beginning === undefined ||
          (hiddenChanged > 0 &&
            shown >= LEAST_BEGINNING &&
            (!beginning.takesOut || body.some(({ tone }) => tone === "del")))) &&
        height <= input.rows &&
        // For the moment that a line of Omega's own stands there it can take the row of a changed one.
        (isWhole ||
          input.foot !== undefined ||
          body.some(({ tone }) => !isDiff || tone === "add" || tone === "del")),
    };
  };
  const tries: readonly (readonly [0 | 1, boolean, boolean])[] = [
    [1, true, false],
    [1, true, true],
    [1, false, true],
    [0, false, true],
  ];
  let loosest: QuestionPlan | undefined;
  let plan = layOut(1, true, false);
  for (const [gap, hint, short] of tries) {
    plan = layOut(gap, hint, short);
    if (!plan.fits) continue;
    // What fits the window stands there whole, before the hint: a yes then needs no key more. The empty rows stay, because
    // what the card says to a key takes their place, and the text must not go away for it.
    const isAllThere = (isDiff ? plan.hiddenChanged : plan.hiddenRows) === 0;
    if (isAllThere && (gap === 1 || (input.foot !== undefined && input.staysCut !== true)))
      return plan;
    loosest ??= plan;
  }
  plan = loosest ?? plan;
  const { beginning } = input;
  if (beginning === undefined || !input.unread || input.opens === true) return plan;
  if (!plan.fits || plan.hiddenChanged === 0) return plan;
  for (const [gap, hint, short] of tries) {
    const start = layOut(gap, hint, short, beginning);
    if (start.fits) return start;
  }
  return plan;
}
