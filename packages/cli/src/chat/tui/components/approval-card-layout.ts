import type { K1SemanticIdentity, K1DisplayEnvelope, K1PaintFragment } from "../../decision-surface-envelope.js";
import { isUnreviewableApprovalPreview } from "../../approval-edit-preview.js";
import type { TuiApprovalRequest } from "../types.js";
import {
  approvalCardKind,
  approvalBodyLabel,
  approvalDetailLabel,
  approvalCellWidth,
  wrapApprovalPaint as wrapApprovalText,
  approvalDiffHiddenLine,
  fitApprovalDiff,
  layoutDetailRows,
  wrapWords,
  type ApprovalDetailRow
} from "./approval-card-text.js";

/**
 * The approval card's height budget and layout (X01, X06), kept pure like approval-card-text.ts so the
 * rules are testable without mounting Ink. `ApprovalOverlay` renders from {@link planApprovalCard}.
 */

/**
 * X01 (LOOP-01) — rows the card leaves free: the status bar under it and the one row Ink needs below every
 * frame. A card as tall as the terminal made Ink clear the screen AND the scrollback on every repaint (the
 * wait clock repaints it each second): measured at 80x24, 60 lines of earlier shell output gone in 3 s.
 */
export const APPROVAL_CARD_RESERVED_ROWS = 2;

/** X06 (PAR-04) — the fewest diff rows an edit card gives its diff, however short the terminal. */
export const APPROVAL_MIN_DIFF_ROWS = 6;

/** The most rows the whole card may take at this terminal height. */
export function approvalCardRowBudget(rows: number): number {
  return Math.max(1, Math.floor(rows) - APPROVAL_CARD_RESERVED_ROWS);
}

/** Rows `text` takes when Ink word-wraps it at `width` (the card's own wrap rule, approval-card-text.ts). */
export function wrappedRows(text: string, width: number): number {
  return wrapApprovalText(text, width).length;
}

/** Shown over the whole command and diff when `v` opens them inside the card. */
export const APPROVAL_FULL_VIEW_HINT = "↑/↓ scroll · space/b page · v, q or esc back to the choice · ctrl-c deny + stop the turn";

export { APPROVAL_REVIEW_REQUIRED_HINT } from "./approval-card-small.js";

/** Shown on the choice screen when parts of the change cannot be reviewed at the current terminal size / preview cap (M10K-003). */
export const APPROVAL_UNREVIEWABLE_HINT = "cannot approve while parts of the change cannot be reviewed here — resize terminal or press esc to deny";

export { APPROVAL_WINDOW_TOO_SMALL } from "./approval-card-small.js";

/**
 * What stands on the card: nothing (false), text (true), or an answer that the card asks for once more ("asks"). Then the row
 * above says what Enter does, and the key line names only the other keys.
 */
export type ApprovalTyped = boolean | "asks";

/** The card's key line: what Enter picks right now, or, while text stands on the card, what the keys do with it. */
export function approvalFooterHint(label: string, typed: ApprovalTyped, no = "deny"): string {
  if (typed === "asks") return `⌫ takes it back · esc ${no} · ctrl-c ${no} + stop the turn`;
  return typed
    ? `⏎ answers with what you typed · ⌫ deletes · esc ${no} · ctrl-c ${no} + stop the turn`
    : `↑/↓ or tab select · ⏎ ${label} · esc ${no} · or type what to do instead · ctrl-c ${no} + stop the turn`;
}

/** The key line of a card in the `tight` tier (a short terminal): the same keys in fewer words. */
export function approvalTightFooterHint(label: string, typed: ApprovalTyped, no = "deny"): string {
  if (typed === "asks") return `⌫ takes it back · esc ${no} · ctrl-c ${no} + stop`;
  return typed
    ? `⏎ answers with it · ⌫ deletes · esc ${no} · ctrl-c ${no} + stop`
    : `↑/↓ select · ⏎ ${label} · esc ${no} · ctrl-c ${no} + stop`;
}

/**
 * How much chrome the card keeps: `full` (headline, tip), `compact` (short headline, no tip), `tight` (no margins, no
 * gloss), `small` (approval-card-small.ts: no frame, and only what the window has rows for).
 */
export type ApprovalCardTier = "full" | "compact" | "tight" | "small";

export interface ApprovalCardPlanInput {
  readonly decisionIdentity?: K1SemanticIdentity;
  readonly decisionDisplay?: K1DisplayEnvelope;
  readonly request: Pick<TuiApprovalRequest, "command" | "detail" | "kind" | "allowedDecisions" | "yes">;
  readonly columns: number;
  readonly rows: number;
  /** Takeovers paint these exact instruction/destination Text nodes, not a row estimate. */
  readonly takeover?: boolean;
  readonly takeoverBody?: readonly ApprovalPaintRow[];
  /** Headline text per tier (the full one, and the short one compact and tight use). */
  readonly headline: { readonly full: string; readonly short: string };
  /** Legacy call-site compatibility only; measurement uses the actual meta Text nodes. */
  readonly metaLines: number;
  readonly meta?: readonly string[];
  /** The lines of `meta` that stand on every card, also the smallest: where the request comes from and where it runs. */
  readonly keptMeta?: readonly string[];
  /** The lines of `meta` that have to be read before a yes: a `small` card without room for them leaves them to `v`. */
  readonly readMeta?: readonly string[];
  /** Actual wait row; room for its later appearance is still reserved when absent. */
  readonly waitLine?: string;
  /** The option pills as painted (`" esc deny "`, …), to count the rows they wrap onto. */
  readonly pills: readonly string[];
  /** The same options in fewer words, for the `tight` tier. */
  readonly tightPills?: readonly string[];
  /** And for the `small` one: as they are drawn now, and with the keys they have once the keys work. */
  readonly smallPills?: readonly { readonly now: string; readonly keyed: string }[];
  /** The line under the pills: the highlighted option's gloss, or a notice (kept in every tier). */
  readonly gloss: { readonly text: string; readonly notice: boolean };
  readonly footer: { readonly full: string; readonly tight: string };
  readonly tip?: string;
  /** Persistent display disclosure, counted in every tier. */
  readonly warning?: string;
  /** `v` opens the whole command and diff right now (the hidden-line copy names it only then). */
  readonly viewKey: boolean;
  /** Preview slots, including one for a collapsed-tail notice (the overlay's `PREVIEW_LINES`). */
  readonly previewLines: number;
  /** A command's byte disclosure is part of the bounded body, including every wrapped row. */
  readonly commandHiddenLine?: (shown: readonly string[], overflow: number) => string;
}

/** Each entry is an actual body Text node, shared by measurement and painting. */
export interface ApprovalPaintRow {
  readonly sourceFragments?: readonly K1PaintFragment[];
  readonly text: string;
  readonly tone: ApprovalDetailRow["tone"] | "main" | "label" | "muted" | "warning";
  readonly number?: number;
  readonly digits?: number;
  readonly goesOn?: true;
  readonly changed?: Span;
  readonly counts?: { readonly added: number; readonly removed: number };
}

export interface ApprovalCardChrome {
  readonly headline: string | undefined;
  readonly warning: string | undefined;
  readonly wait: string | undefined;
  readonly meta: readonly string[];
  /** Explicit groups: the renderer paints one Text per group, with nested styled pills. */
  readonly pillGroups: readonly (readonly number[])[];
  /** The texts of the pills, by index. */
  readonly pills: readonly string[];
  readonly gloss: string | undefined;
  readonly footer: string | undefined;
  readonly tip: string | undefined;
  readonly margin: 0 | 1;
  readonly border: boolean;
}

export interface ApprovalCardPlan {
  /** The question as it is drawn; absent on a card that keeps its frame, and where the window has no room for it. */
  readonly question?: QuestionPlan;
  readonly requiredCoverageComplete?: boolean;
  readonly chrome: ApprovalCardChrome;
  readonly body: readonly ApprovalPaintRow[];
  /** Every actual Text and border/margin fits; this applies even without a warning. */
  readonly paintFits: boolean;
  readonly tier: ApprovalCardTier;
  readonly inner: number;
  readonly bodyWidth: number;
  /** Command / file lines on the card, and how many more the request carries. */
  readonly shown: readonly string[];
  readonly overflow: number;
  /** The fitted diff (edit cards) or detail (other cards), and the line that says what it hid. */
  readonly detail: readonly ApprovalDetailRow[];
  readonly detailHiddenLine: string | undefined;
  /** Changed lines of an edit's diff (as the approval previews it) that are not on the card. */
  readonly hiddenChanged: number;
  /** Diff lines past the approval's own preview (its `… +N more diff lines`, kept on the card): `v` cannot show them either. */
  readonly notPreviewed: number;
  /**
   * Not every changed line can be seen on this card: some are left off it, the preview itself was cut, or even
   * the smallest layout is taller than the terminal can paint (a very short terminal). A yes then waits for `v`.
   */
  readonly hidesChanges: boolean;
  /** The entire disclosure lies within the painted terminal viewport, not scrollback. */
  readonly warningVisible: boolean;
  /** A budget-fallback hunk is not the changed content. */
  readonly reviewable: boolean;
  /** Something the request carries is not on the card, so `v` has something to show. */
  readonly anythingHidden: boolean;
  /** The lines of `readMeta` are not on the card, so `v` shows them first. */
  readonly metaHidden: boolean;
  /** Rows the body may take: what the full view (`v`) scrolls in. */
  readonly bodyRows: number;
}

/** In a window of at most this many rows the card is a `small` one as soon as `tight` leaves out what has to be read. */
const SMALL_CARD_ROWS = 20;

/** The rows an orchestration-script card needs on screen for its header (orchestration-script-card.ts). */
const SCRIPT_CARD_HEAD_ROWS = 9;

/**
 * X01 + X06 — lay the card out inside {@link approvalCardRowBudget}. The chrome is counted row by row (the
 * headline, the wait line that appears after a second, the meta lines, the labels, the pills, the gloss,
 * the footer and the tip, each word-wrapped at the card's width), then the loosest tier whose body still
 * fits whole is used, else (an edit) the loosest that still shows every changed line, else the `tight`
 * tier, which gives the body all it can. An edit's diff gets at least {@link APPROVAL_MIN_DIFF_ROWS} rows
 * and is fitted CHANGED LINES FIRST ({@link fitApprovalDiff}). Where `tight` does not fit either, the card is a
 * `small` one ({@link planSmallCard}). The marked choice does not depend on any of this.
 * Pure: the overlay renders from it.
 */
export function planApprovalCard(input: ApprovalCardPlanInput): ApprovalCardPlan {
  const panelWidth = Math.max(1, Math.floor(input.columns || 1));
  const inner = cardWordsWidth(panelWidth);
  const bodyWidth = inner;
  const budget = approvalCardRowBudget(input.rows);
  const cardKind = approvalCardKind(input.takeover === true ? undefined : input.request.kind, input.request.allowedDecisions);
  const isEdit = cardKind === "file_edit";
  const scriptCompact = cardKind === "orchestration-script" && input.request.detail !== undefined ? compactScriptDetail(input.request.detail) : undefined;
  const compactOn = scriptCompact?.hidden === true;
  const allLines = compactOn ? [] : input.request.command.split("\n").flatMap((line) => wrapWords(line, bodyWidth));
  const detailText = input.request.detail;
  const detailRows = detailText !== undefined ? layoutDetailRows(compactOn ? scriptCompact.text : detailText, bodyWidth, isEdit, cardKind === "orchestration-script") : [];
  const reviewable = !isEdit || !isUnreviewableApprovalPreview(detailText);
  const viewSuffix = input.viewKey ? " — v to view" : "";
  const commandNotice = (shown: readonly string[]): string | undefined => {
    const overflow = allLines.length - shown.length;
    if (overflow <= 0) return undefined;
    return !isEdit && input.commandHiddenLine !== undefined ? input.commandHiddenLine(shown, overflow)
      : `… +${overflow} more line${overflow === 1 ? "" : "s"}${viewSuffix}`;
  };
  const body = (shown: readonly string[], detail: readonly ApprovalDetailRow[], hidden: string | undefined): ApprovalPaintRow[] => {
    if (input.takeover === true) return [...(input.takeoverBody ?? [])];
    const notice = commandNotice(shown);
    return [
      ...(compactOn ? [] : [{ text: input.request.yes?.about ?? approvalBodyLabel(cardKind), tone: "label" as const }]),
      ...shown.map((text) => ({ text, tone: "main" as const })),
      ...(notice !== undefined ? [{ text: notice, tone: "muted" as const }] : []),
      ...(detail.length > 0 && !compactOn ? [{ text: approvalDetailLabel(cardKind), tone: "label" as const }] : []),
      ...detail,
      ...(hidden !== undefined ? [{ text: hidden, tone: "warning" as const }] : [])
    ];
  };
  // Packing is not a Yoga estimate: these very groups are rendered as separate Text nodes.
  const grouped = (pills: readonly string[]): number[][] => {
    const pillGroups: number[][] = [];
    for (const [index, pill] of pills.entries()) {
      const last = pillGroups.at(-1);
      if (last === undefined || approvalCellWidth(last.map((i) => pills[i]!).join("") + pill) > inner) {
        pillGroups.push([index]);
      } else last.push(index);
    }
    return pillGroups;
  };
  const wholePills = { pills: input.pills, pillGroups: grouped(input.pills) };
  const tightPills = input.tightPills === undefined ? wholePills : { pills: input.tightPills, pillGroups: grouped(input.tightPills) };
  const chrome = (tier: ApprovalCardTier): ApprovalCardChrome => ({
    headline: tier === "full" ? input.headline.full : input.headline.short,
    warning: input.warning,
    // The clock's reserved row is really painted, including before its first tick.
    wait: input.waitLine ?? " ",
    meta: input.meta ?? [],
    ...(tier === "tight" ? tightPills : wholePills),
    gloss: tier === "tight" && !input.gloss.notice ? undefined : input.gloss.text,
    footer: tier === "tight" ? input.footer.tight : input.footer.full,
    tip: tier === "full" ? input.tip : undefined,
    margin: tier === "tight" ? 0 : 1,
    border: true
  });
  const chromeTexts = (value: ApprovalCardChrome): string[] => [
    value.headline, value.warning, value.wait, ...value.meta,
    ...value.pillGroups.map((group) => group.map((i) => value.pills[i]!).join("")),
    value.gloss, value.footer, value.tip
  ].filter((text) => text !== undefined);
  const chromeHeight = (value: ApprovalCardChrome): number => airOfQuestion(true, input.rows) + 3 * value.margin
    + chromeTexts(value).reduce((sum, text) => sum + wrappedRows(text, inner), 0);
  const bodyHeight = (value: readonly ApprovalPaintRow[]): number => value.reduce(
    (sum, row) => sum + wrappedRows(row.text || " ", bodyWidth), 0);
  const fitsWidth = (text: string, width: number): boolean => wrapApprovalText(text || " ", width)
    .every((row) => approvalCellWidth(row) <= width);
  // Each painted row takes at least one terminal row, so a body longer than the budget is refused before wrapping it.
  const paintFits = (frame: ApprovalCardChrome, painted: readonly ApprovalPaintRow[]): boolean => panelWidth >= 7
    && painted.length <= budget // every row takes at least one, so a long text needs no measuring
    && (input.takeover !== true || input.takeoverBody !== undefined)
    && chromeHeight(frame) + bodyHeight(painted) <= budget
    && chromeTexts(frame).every((text) => fitsWidth(text, inner))
    && painted.every((row) => fitsWidth(row.text, bodyWidth));
  const small = (): ApprovalCardPlan => {
    // The compact script card leaves the command and most of the script out before.
    const all = !compactOn ? 0 : input.request.command.split("\n").flatMap((line) => wrapWords(line, bodyWidth)).length
      + layoutDetailRows(detailText ?? "", bodyWidth, false, true).length;
    return planSmallCard(input, {
      inner, bodyWidth, budget, isEdit, reviewable, commandRows: allLines, detailRows,
      leftOut: compactOn ? all - detailRows.length : 0,
      commandLabel: input.request.yes?.about ?? approvalBodyLabel(cardKind), detailLabel: approvalDetailLabel(cardKind)
    });
  };
  const few = input.rows <= SMALL_CARD_ROWS;
  const narrow = panelWidth <= 52 || few;
  const tiers: readonly ApprovalCardTier[] = narrow ? ["compact", "tight"] : ["full", "compact", "tight"];
  const editShown = allLines.slice(0, allLines.length > 2 ? 1 : 2);
  const editFit = (tier: ApprovalCardTier) => {
    const frame = chrome(tier);
    // Remove the actual painted file/labels, not a per-variant line allowance.
    const firstDetail = detailRows.slice(0, 1);
    const labelHeight = bodyHeight(body(editShown, firstDetail, undefined)) - bodyHeight(firstDetail);
    const room = Math.max(APPROVAL_MIN_DIFF_ROWS, budget - chromeHeight(frame) - labelHeight);
    const window = detailRows.length > 0 ? fitApprovalDiff(detailText ?? "", bodyWidth, room, input.viewKey)
      : { rows: [], hiddenRows: 0, hiddenChanged: 0, notPreviewed: 0 };
    return { room, window };
  };
  // A collapsed tail occupies one preview slot; its full wrapped notice height
  // is still measured by paintFits against the whole-card budget below.
  const previewCount = allLines.length > input.previewLines ? Math.max(1, input.previewLines - 1) : allLines.length;
  const initialShown = isEdit ? editShown : allLines.slice(0, previewCount);
  // an orchestration-script card's detail is the whole script, rarely short enough to fit. The tier is
  // chosen for the card's header rows (size, sha256, agents, phases, caps, lanes, run), and the rest of the room is
  // filled with script rows below; `v` scrolls through every row, and approving waits for each to have been on screen.
  const isScript = cardKind === "orchestration-script";
  const detailHidden = (count: number): string | undefined => {
    if (compactOn) return scriptCardToggleRow(scriptCompact.scriptLines, detailRows.slice(0, count), input.viewKey ? "v" : "ctrl-o");
    const overflow = detailRows.length - count;
    return overflow > 0 ? `… +${overflow} more detail line${overflow === 1 ? "" : "s"}${viewSuffix}` : undefined;
  };
  const scriptHead = Math.min(detailRows.length, SCRIPT_CARD_HEAD_ROWS);
  const complete = isScript
    ? body(initialShown, detailRows.slice(0, scriptHead), detailHidden(scriptHead))
    : body(initialShown, detailRows, undefined);
  const tier = tiers.find((candidate) => paintFits(chrome(candidate), complete))
    ?? (isEdit ? tiers.find((candidate) => {
      const fitted = editFit(candidate).window;
      return fitted.hiddenChanged === 0 && paintFits(chrome(candidate), body(editShown, fitted.rows, approvalDiffHiddenLine(fitted, input.viewKey)));
    }) : undefined)
    ?? "tight";
  const frame = chrome(tier);
  const room = Math.max(0, budget - chromeHeight(frame));
  if (isEdit) {
    const { room: diffRoom, window: fitted } = editFit(tier);
    const detailHiddenLine = approvalDiffHiddenLine(fitted, input.viewKey);
    const painted = body(editShown, fitted.rows, detailHiddenLine);
    if (!paintFits(frame, painted) || (few && (fitted.hiddenChanged > 0 || allLines.length > editShown.length))) return small();
    const overflow = allLines.length - editShown.length;
    return {
      tier, inner, bodyWidth, chrome: frame, body: painted, paintFits: true, metaHidden: false,
      shown: editShown, overflow, detail: fitted.rows, detailHiddenLine,
      hiddenChanged: fitted.hiddenChanged, notPreviewed: fitted.notPreviewed,
      hidesChanges: fitted.hiddenChanged > 0 || fitted.notPreviewed > 0 || !reviewable,
      warningVisible: true, reviewable,
      anythingHidden: overflow > 0 || fitted.hiddenRows > 0,
      bodyRows: Math.max(room, diffRoom)
    };
  }
  const detailCap = tier === "full" ? 4 : 2;
  let detailCount = Math.min(detailRows.length, detailRows.length > detailCap ? Math.max(1, detailCap - 1) : detailCap);
  if (isScript) {
    // The most script rows that fit (at least one), found by bisection: a script can run to thousands of rows.
    let low = Math.min(1, detailRows.length);
    let high = detailRows.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (paintFits(frame, body(initialShown, detailRows.slice(0, mid), detailHidden(mid)))) low = mid;
      else high = mid - 1;
    }
    detailCount = low;
  }
  const detail = detailRows.slice(0, detailCount);
  const detailOverflow = detailRows.length - detail.length;
  const detailHiddenLine = detailHidden(detail.length);
  // Start with the same capped preview used for tier selection, then shrink only
  // when the complete Text list cannot fit the physical viewport.
  let shownCount = initialShown.length;
  while (shownCount > 1 && !paintFits(frame, body(allLines.slice(0, shownCount), detail, detailHiddenLine))) shownCount -= 1;
  const shown = allLines.slice(0, shownCount);
  const painted = body(shown, detail, detailHiddenLine);
  if (!paintFits(frame, painted) || (few && input.takeover !== true && (allLines.length > shown.length || detailOverflow > 0))) return small();
  const overflow = input.takeover === true ? 0 : allLines.length - shown.length;
  return {
    tier, inner, bodyWidth, chrome: frame, body: painted, paintFits: true, metaHidden: false,
    shown, overflow, detail, detailHiddenLine, hiddenChanged: 0, notPreviewed: 0,
    hidesChanges: false, reviewable, warningVisible: true,
    anythingHidden: overflow > 0 || detailOverflow > 0 || compactOn, bodyRows: room
  };
}

import type { QuestionPlan } from "./approval-question.js";
import type { Span } from "./changed-words.js";
import { airOfQuestion } from "./surface/QuestionCard.js";
import { cardWordsWidth } from "./surface/card-words.js";
import { compactScriptDetail, scriptCardToggleRow } from "./approval-script-compact.js";
import { planSmallCard } from "./approval-card-small.js";
