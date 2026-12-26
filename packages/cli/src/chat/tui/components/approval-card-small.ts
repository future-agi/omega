import type {
  ApprovalCardChrome,
  ApprovalCardPlan,
  ApprovalCardPlanInput,
  ApprovalPaintRow,
} from "./approval-card-layout.js";
import {
  type ApprovalDetailRow,
  type ApprovalDiffWindow,
  approvalCellWidth,
  diffLineTone,
  fitApprovalDiff,
  splitApprovalPreviewCap,
  wrapApprovalPaint,
} from "./approval-card-text.js";

/**
 * The approval card of a window with few rows, as inside an editor. The other layouts need about 17 rows for a change
 * of one line. Here the frame, the clock, the key line, the labels and at last the headline give way, in this order.
 * The choices and the first line of what is asked always stand on the card. What has no row is counted on it, and `v`
 * shows it. Nothing else changes: a yes still waits until everything that needs reading was on the screen.
 */

/** What is said near the top when not even this card has room for what must stand on it. */
export const APPROVAL_WINDOW_TOO_SMALL =
  "window too small to approve · make it larger, or esc to deny";

/** Shown on the choice screen when the user tries to approve while hidden lines have not been reviewed yet (M10K-003). */
export const APPROVAL_REVIEW_REQUIRED_HINT =
  "review hidden lines first: press v (or ctrl-o) and page through with Space before approving · esc deny";

/** The same on a small card, in words that are read first. */
function reviewFirst(rows: number, key: string): string {
  return `Press ${key} first, ${rows === 1 ? "1 line is" : `${rows} lines are`} not on the screen`;
}

/** The key line of the full view in such a window. */
export function smallViewHint(atTheEnd: boolean): string {
  return atTheEnd ? "that is all, q back" : "space goes on, q back";
}

/** From this many rows on the card keeps the row that says how long it has waited, also before there is something to say. */
const CLOCK_ROWS = 16;

/** The most rows a notice takes from the rest of the card. */
const NOTICE_ROWS = 3;

/** What `planApprovalCard` has worked out before. */
export interface SmallCardParts {
  readonly inner: number;
  readonly bodyWidth: number;
  readonly budget: number;
  readonly isEdit: boolean;
  /** The command or the files, wrapped. */
  readonly commandRows: readonly string[];
  /** The other rows of the request, wrapped; a script card gives its first ones. */
  readonly detailRows: readonly ApprovalDetailRow[];
  /** Rows of the request that are in neither of the two. */
  readonly leftOut: number;
  readonly commandLabel: string;
  readonly detailLabel: string;
  readonly reviewable: boolean;
}

/** The line of a small card that counts what has no row on it. */
export function smallCardHiddenLine(rows: number, key: string): string {
  return rows === 1 ? `+1 line, ${key} shows it` : `+${rows} lines, ${key} shows them`;
}

function hiddenRowsOf(line: string): number {
  return Number(/^\+(\d+)/u.exec(line)?.[1] ?? 0);
}

/** `text` in at most `most` rows; an ellipsis says that it goes on. */
export function inRows(text: string, width: number, most: number): string {
  const rows = wrapApprovalPaint(text, width);
  if (rows.length <= most) return text;
  let last = rows[most - 1] ?? "";
  while (last.length > 0 && approvalCellWidth(`${last}…`) > width) last = last.slice(0, -1);
  return [...rows.slice(0, most - 1), `${last}…`].join("\n");
}

interface Body {
  readonly rows: readonly ApprovalPaintRow[];
  readonly height: number;
  readonly shown: readonly string[];
  readonly detail: readonly ApprovalDetailRow[];
  readonly hidden: number;
  readonly hiddenChanged: number;
  readonly notPreviewed: number;
}

/**
 * The small card, with its notice where there is room. A notice never makes a card that fits too small: it comes with a
 * key, such as "1: once, counts in a moment", and that key would then be refused.
 */
export function planSmallCard(
  input: ApprovalCardPlanInput,
  parts: SmallCardParts,
): ApprovalCardPlan {
  const plan = layOut(input, parts);
  if (plan.paintFits || !input.gloss.notice) return plan;
  const without = layOut({ ...input, gloss: { text: "", notice: false } }, parts);
  if (!without.paintFits) return plan;
  if (without.detailHiddenLine === undefined) return without;
  // The line that counts the hidden rows says it instead.
  const rows = without.anythingHidden ? hiddenRowsOf(without.detailHiddenLine) : 0;
  const text =
    input.gloss.text === APPROVAL_REVIEW_REQUIRED_HINT
      ? reviewFirst(rows, input.viewKey ? "v" : "ctrl-o")
      : input.gloss.text;
  return {
    ...without,
    body: without.body.map((row) =>
      row.text === without.detailHiddenLine
        ? { ...row, text: inRows(text, parts.bodyWidth, 1) }
        : row,
    ),
  };
}

function layOut(input: ApprovalCardPlanInput, parts: SmallCardParts): ApprovalCardPlan {
  const { inner, bodyWidth, budget, isEdit, commandRows, detailRows } = parts;
  const heightOf = (texts: readonly (string | undefined)[], width: number): number =>
    texts.reduce<number>(
      (sum, text) => sum + (text === undefined ? 0 : wrapApprovalPaint(text || " ", width).length),
      0,
    );
  // The keys of the choices come a moment after the card. They have their room from the start: a line that gave way to
  // them would have been on the screen for that moment only, and would still count as read.
  const choices = (input.smallPills ?? input.pills.map((pill) => ({ now: pill, keyed: pill }))).map(
    ({ now, keyed }) => ({ now: now.trim(), keyed: keyed.trim() }),
  );
  const widths = choices.map(({ keyed }) => approvalCellWidth(keyed));
  const grouped = (order: readonly number[]): number[][] => {
    const groups: number[][] = [];
    let used = 0;
    for (const index of order) {
      const cells = widths[index]!;
      if (groups.length === 0 || used + 2 + cells > inner) groups.push([index]);
      else groups.at(-1)!.push(index);
      used = groups.at(-1)!.length === 1 ? cells : used + 2 + cells;
    }
    return groups;
  };
  const inOrder = grouped(widths.map((_, index) => index));
  // A row is worth more here than the order: the short ones share one when that saves a row.
  const shortFirst = grouped(widths.map((_, index) => index).sort((a, b) => widths[a]! - widths[b]!));
  const pillGroups = shortFirst.length < inOrder.length ? shortFirst : inOrder;
  const spaced = (text: string, index: number): string =>
    pillGroups.some(([first]) => first === index) ? text : `  ${text}`;
  const pills = choices.map(({ now }, index) => spaced(now, index));
  const meta = input.meta ?? [];
  const kept = input.keptMeta ?? meta;
  const toRead = input.readMeta ?? [];
  const key = input.viewKey ? "v" : "ctrl-o";
  const wantsReview = input.gloss.notice && input.gloss.text === APPROVAL_REVIEW_REQUIRED_HINT;
  // It names the lines without a row, and they are counted last: the longest count has its room until then.
  const notice = wantsReview
    ? reviewFirst(9_999, key)
    : input.gloss.notice
      ? input.gloss.text
      : undefined;
  const fixed =
    heightOf([input.warning, ...kept], inner) +
    heightOf(
      pillGroups.map((group) =>
        group.map((index) => spaced(choices[index]!.keyed, index)).join(""),
      ),
      inner,
    );
  const labels = (
    detail: number,
    on: boolean,
  ): readonly [ApprovalPaintRow[], ApprovalPaintRow[]] =>
    on && input.takeover !== true
      ? [
          [{ text: parts.commandLabel, tone: "label" }],
          detail > 0 ? [{ text: parts.detailLabel, tone: "label" }] : [],
        ]
      : [[], []];
  const bodyOf = (
    shown: readonly string[],
    detail: readonly ApprovalDetailRow[],
    hidden: number,
    labelled: boolean,
    window?: ApprovalDiffWindow,
  ): Body => {
    const [first, second] = labels(detail.length, labelled);
    const rows: ApprovalPaintRow[] = [
      ...first,
      ...shown.map((text) => ({ text, tone: "main" as const })),
      ...second,
      ...detail,
      ...(hidden > 0 ? [{ text: smallCardHiddenLine(hidden, key), tone: "warning" as const }] : []),
    ];
    return {
      rows,
      height: heightOf(
        rows.map(({ text }) => text),
        bodyWidth,
      ),
      shown,
      detail,
      hidden,
      hiddenChanged: window?.hiddenChanged ?? 0,
      notPreviewed: window?.notPreviewed ?? 0,
    };
  };

  const diff = input.request.detail ?? "";
  // The `@@` lines only place a change in its file, so they go before a changed line does.
  const changes = diff
    .split("\n")
    .filter((line) => diffLineTone(line) !== "hunk")
    .join("\n");
  const diffs = changes === diff || changes === "" ? [diff] : [diff, changes];
  const takeoverRows: readonly ApprovalPaintRow[] = (input.takeoverBody ?? []).flatMap((row) =>
    wrapApprovalPaint(row.text, bodyWidth).map((text) => ({ ...row, text })),
  );

  /** The browser sign-in: its address is never cut, so this body is whole or the card does not fit. */
  const takeoverBody = (): Body => ({
    ...bodyOf([], [], 0, false),
    rows: takeoverRows,
    height: takeoverRows.length,
  });

  /** Everything that has to be read stands on the card, or `undefined`. */
  const whole = (room: number, hiddenMeta: number, labelled: boolean): Body | undefined => {
    if (hiddenMeta > 0 || parts.leftOut > 0) return undefined;
    if (input.takeover === true) return takeoverRows.length <= room ? takeoverBody() : undefined;
    if (!isEdit || detailRows.length === 0) {
      if (commandRows.length + detailRows.length > room) return undefined; // before a long script is measured
      const body = bodyOf(commandRows, detailRows, 0, labelled);
      return body.height <= room ? body : undefined;
    }
    const left = room - bodyOf(commandRows, detailRows.slice(0, 1), 0, labelled).height + 1;
    if (left < 1) return undefined;
    for (const text of diffs) {
      const window = fitApprovalDiff(text, bodyWidth, left, input.viewKey, ({ hiddenRows }) =>
        hiddenRows > 0 ? smallCardHiddenLine(hiddenRows, key) : undefined,
      );
      const body = bodyOf(commandRows, window.rows, window.hiddenRows, labelled, window);
      if (window.hiddenChanged === 0 && body.height <= room) return body;
    }
    return undefined;
  };

  /** The first rows, and the count of the others. */
  const cut = (room: number, hiddenMeta: number): Body => {
    if (input.takeover === true) return takeoverBody();
    const all = commandRows.length + detailRows.length + parts.leftOut + hiddenMeta;
    const free = Math.max(1, room - 1);
    if (!isEdit || detailRows.length === 0) {
      const shown = commandRows.slice(0, free);
      const detail = detailRows.slice(0, free - shown.length);
      return bodyOf(shown, detail, all - shown.length - detail.length, false);
    }
    const files = commandRows.slice(
      0,
      free > commandRows.length ? commandRows.length : Math.min(1, free - 1),
    );
    const left = Math.max(1, free - files.length);
    const { body, notPreviewed } = splitApprovalPreviewCap(diffs.at(-1)!);
    const window = fitApprovalDiff(body, bodyWidth, left, input.viewKey, () => undefined);
    // A first line that is longer than the room shows its beginning. It still counts as not read.
    const begins = window.rows.some(({ tone }) => isChange(tone))
      ? window.rows
      : [detailRows.filter(({ tone }) => isChange(tone)), detailRows]
          .find((rows) => rows.length > 0)!
          .slice(0, left);
    return bodyOf(files, begins, Math.max(1, all - files.length - begins.length), false, {
      ...window,
      notPreviewed,
    });
  };

  interface Frame {
    readonly headline?: string | undefined;
    readonly gloss?: string | undefined;
    readonly glossRows?: number;
    readonly footer?: string | undefined;
    readonly clock?: string | undefined;
    readonly meta: readonly string[];
    readonly labels?: boolean;
  }
  const clock =
    input.takeover === true || input.rows < CLOCK_ROWS
      ? undefined
      : inRows(input.waitLine ?? " ", inner, 1);
  const readable = meta.filter((line) => kept.includes(line) || toRead.includes(line));
  const top: readonly Frame[] =
    notice === undefined
      ? [
          { headline: input.headline.short, meta: [] },
          { headline: inRows(input.headline.short, inner, 1), meta: [] },
          { meta: [] },
        ]
      : [
          { gloss: inRows(notice, inner, NOTICE_ROWS), glossRows: NOTICE_ROWS, meta: [] },
          { gloss: inRows(notice, inner, 1), glossRows: 1, meta: [] },
        ];
  const roomy: readonly Frame[] = [
    { ...top[0]!, footer: input.footer.tight, meta, labels: true },
    { ...top[0]!, meta, labels: true },
    { ...top[0]!, meta: readable, labels: true },
    { ...top[0]!, meta: readable },
  ];
  const withClock = (some: readonly Frame[]): readonly Frame[] =>
    clock === undefined ? [] : some.map((frame) => ({ ...frame, clock }));
  const frames: readonly Frame[] = [
    ...withClock(roomy),
    ...roomy,
    ...top.slice(1).map((frame) => ({ ...frame, meta: readable })),
  ];
  const leanest: readonly Frame[] = top.map((frame) => ({ ...frame, meta: kept }));
  const lean = [...withClock(leanest.slice(0, 2)), ...leanest];
  const roomIn = (frame: Frame): number =>
    budget -
    fixed -
    heightOf(
      [
        frame.headline,
        frame.gloss,
        frame.footer,
        frame.clock,
        ...frame.meta.filter((line) => !kept.includes(line)),
      ],
      inner,
    );
  const unread = (frame: Frame): readonly string[] =>
    toRead.filter((line) => !frame.meta.includes(line));
  const make = (drawn: Frame, body: Body): ApprovalCardPlan => {
    const frame: Frame = !wantsReview
      ? drawn
      : body.hidden === 0
        ? { ...drawn, gloss: undefined }
        : { ...drawn, gloss: inRows(reviewFirst(body.hidden, key), inner, drawn.glossRows ?? 1) };
    const texts = [
      input.warning,
      frame.headline,
      frame.gloss,
      frame.footer,
      ...frame.meta,
      ...pills,
    ];
    const fits =
      Math.floor(input.columns || 1) >= 7 &&
      (input.takeover !== true || input.takeoverBody !== undefined) &&
      body.height <= roomIn(frame) &&
      texts.every((text) => text === undefined || widthFits(text, inner)) &&
      body.rows.every(({ text }) => widthFits(text, bodyWidth));
    const overflow = commandRows.length - body.shown.length;
    return {
      tier: "small",
      inner,
      bodyWidth,
      chrome: fits
        ? chromeOf(frame, input.warning, frame.meta, frame.clock)
        : tooSmall(frame, body),
      body: fits || input.takeover === true ? body.rows : body.rows.slice(0, 1),
      paintFits: fits,
      shown: body.shown,
      overflow: input.takeover === true ? 0 : overflow,
      detail: body.detail,
      detailHiddenLine: body.hidden > 0 ? smallCardHiddenLine(body.hidden, key) : undefined,
      hiddenChanged: body.hiddenChanged,
      notPreviewed: body.notPreviewed,
      hidesChanges:
        isEdit && (body.hiddenChanged > 0 || body.notPreviewed > 0 || !fits || !parts.reviewable),
      warningVisible: input.warning === undefined || fits,
      reviewable: parts.reviewable,
      anythingHidden: body.hidden > 0 || !fits,
      metaHidden: unread(frame).length > 0,
      bodyRows: Math.max(0, roomIn(frame)),
    };
  };
  const chromeOf = (
    frame: Frame,
    warning: string | undefined,
    lines: readonly string[],
    wait: string | undefined,
  ): ApprovalCardChrome => ({
    headline: frame.headline,
    warning,
    wait,
    meta: lines,
    pillGroups,
    pills,
    gloss: frame.gloss,
    footer: frame.footer,
    tip: undefined,
    margin: 0,
    border: false,
  });
  /**
   * The choices, one row of the request and a warning stay, the reason stands on top, and what says where the request
   * comes from gets the rows that are left.
   */
  const tooSmall = (frame: Frame, body: Body): ApprovalCardChrome => {
    const gloss =
      notice === undefined || wantsReview || notice === APPROVAL_WINDOW_TOO_SMALL
        ? undefined
        : inRows(notice, inner, 1);
    const wait = inRows(APPROVAL_WINDOW_TOO_SMALL, inner, 1);
    const left =
      budget -
      (fixed - heightOf(kept, inner)) -
      1 -
      (gloss === undefined ? 0 : 1) -
      heightOf([body.rows[0]?.text], bodyWidth);
    const lines = kept.join("\n");
    return chromeOf(
      { ...frame, headline: undefined, footer: undefined, gloss },
      input.warning,
      left > 0 && lines !== "" ? [inRows(lines, inner, left)] : [],
      wait,
    );
  };

  for (const frame of frames) {
    const body = whole(roomIn(frame), heightOf(unread(frame), bodyWidth), frame.labels === true);
    if (body !== undefined) return make(frame, body);
  }
  const enough = isEdit && detailRows.length > 0 ? 3 : 2;
  const frame = lean.find((candidate) => roomIn(candidate) >= enough) ?? lean.at(-1)!;
  return make(frame, cut(roomIn(frame), heightOf(unread(frame), bodyWidth)));
}

function isChange(tone: ApprovalDetailRow["tone"]): boolean {
  return tone === "add" || tone === "del" || tone === "note";
}

function widthFits(text: string, width: number): boolean {
  return wrapApprovalPaint(text || " ", width).every((row) => approvalCellWidth(row) <= width);
}
