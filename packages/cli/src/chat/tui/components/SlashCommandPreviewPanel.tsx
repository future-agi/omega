import { Box, Text } from "ink";
import type { SlashCommandPreview, SlashCommandPreviewRow } from "../slash-command-preview.js";
import type { WithTheme } from "../types.js";

export interface SlashCommandPreviewRowsProps extends WithTheme {
  readonly rows: readonly SlashCommandPreviewRow[];
  readonly paddingLeft: number;
  /** Terminal width — budgets each value so it cannot wrap under the label column. */
  readonly columns?: number;
}

export function SlashCommandPreviewRows({ theme, rows, paddingLeft, columns }: SlashCommandPreviewRowsProps) {
  if (rows.length === 0) {
    return null;
  }
  const valueWidth = previewRowValueWidth(columns, paddingLeft);
  return (
    <Box flexDirection="column" paddingLeft={paddingLeft}>
      {rows.map((row) => (
        <Box key={`${row.label}:${row.value}`}>
          <Text wrap="truncate" color={theme.dim}>{`${row.label.padEnd(ROW_LABEL_WIDTH)} `}</Text>
          <Text wrap="truncate" color={theme.dim}>{truncatePreviewText(row.value, valueWidth)}</Text>
        </Box>
      ))}
    </Box>
  );
}

/** The label column ("usage", "try", "next", "args") padded to one width so values line up. */
const ROW_LABEL_WIDTH = 5;

/**
 * What a row's VALUE may occupy. Ink wraps sibling `Text` nodes independently and interleaves the
 * wrapped lines by position, so an unbudgeted value does not reflow under its label — it produces a
 * second line indented to nowhere and, at narrow widths, collides with the label itself
 * ("usage/actions [--json] | /shortcuts" / "         [--json]"). Budgeting is the fix; `wrap="truncate"`
 * is the backstop for the pathological case where even the label overruns.
 */
function previewRowValueWidth(columns: number | undefined, paddingLeft: number): number {
  const inner = Math.max(20, (columns ?? 80) - 4);
  return Math.max(8, inner - paddingLeft - ROW_LABEL_WIDTH - 1);
}

export interface SlashCommandPreviewPanelProps extends WithTheme {
  readonly preview: SlashCommandPreview;
  readonly label: string;
  readonly suffix?: string;
  readonly columns?: number;
  /**
   * Repeat the command's summary in the card header. FALSE when the card sits directly under a list
   * whose highlighted row already shows that same summary — printing it twice, three lines apart and
   * truncated differently each time, is the redundancy this card is supposed to avoid.
   */
  readonly showSummary?: boolean;
  /**
   * X01 — rows the card may take (its header included). Rows past it give way least useful first: the
   * metadata line, then `next`, then `try`; the header and `usage` stay. Omitted ⇒ the whole card.
   */
  readonly maxRows?: number;
}

/**
 * Hard one-line truncation with an ellipsis — the same rule SlashMenu.tsx uses for its own rows
 * (QA #16), duplicated locally (not imported) to avoid a circular import: SlashMenu.tsx is the one
 * that imports THIS module.
 */
function truncatePreviewText(text: string, max: number): string {
  if (max <= 0) {
    return "";
  }
  if (text.length <= max) {
    return text;
  }
  return max <= 1 ? "…" : `${text.slice(0, max - 1)}…`;
}

/**
 * The compact command detail card (≤6 lines): what it does, how to type it, one example, one next step,
 * and a single dim metadata line. Deliberately small — the command LIST is the content; this card only
 * supports it.
 */
/** The card's labelled rows (`usage`, then `try` and `next` when they say something) and its metadata line. */
function previewPanelBody(preview: SlashCommandPreview): { readonly rows: ReadonlyArray<readonly [string, string]>; readonly meta: string | undefined } {
  const rows: Array<readonly [string, string]> = [["usage", preview.coach.usage]];
  if (preview.coach.example !== undefined && preview.coach.example !== preview.coach.usage) {
    rows.push(["try", preview.coach.example]);
  }
  if (preview.coach.next !== undefined) {
    rows.push(["next", preview.coach.next]);
  }
  return { rows, meta: slashCommandPreviewMetaLine(preview) };
}

/** Rows the whole card takes: its header, its labelled rows and its metadata line. */
export function slashCommandPreviewPanelRows(preview: SlashCommandPreview): number {
  const body = previewPanelBody(preview);
  return 1 + body.rows.length + (body.meta !== undefined ? 1 : 0);
}

export function SlashCommandPreviewPanel({ theme, preview, label, suffix, columns, showSummary = true, maxRows }: SlashCommandPreviewPanelProps) {
  const body = previewPanelBody(preview);
  const bodyRoom = maxRows !== undefined ? Math.max(0, Math.floor(maxRows) - 1) : Number.POSITIVE_INFINITY;
  const rows = body.rows.slice(0, Math.min(body.rows.length, bodyRoom));
  const meta = body.rows.length < bodyRoom ? body.meta : undefined;
  // BLOCKER 2 (RELEASE-READINESS-200.md §3) — this header used to pack label + name + suffix +
  // summary into ONE flex row of sibling Text nodes with no width budget. Ink wraps each sibling
  // independently and interleaves the wrapped lines by position rather than reflowing the row as
  // one paragraph, so a header that overran the box shredded mid-token:
  // "args /memory — keep typing values; Enter sends" rendered as "args/memo" / "y" / "sends".
  // `label`/`name`/`suffix` are short, known strings; `summary` is the one unbounded field, so it
  // is the one budgeted and truncated — same one-line-with-ellipsis rule SlashMenu.tsx already
  // applies to its own rows. `wrap="truncate"` on every node here is defense in depth: even if the
  // fixed prefix alone overruns an extreme-narrow terminal, Ink truncates it instead of wrapping
  // it into the same garbled interleave.
  const innerWidth = Math.max(20, (columns ?? 80) - 4);
  const used = label.length + 1 + preview.name.length + (suffix !== undefined ? suffix.length + 1 : 0) + 2;
  const summary = showSummary ? truncatePreviewText(preview.summary, innerWidth - used) : "";
  const rowValueWidth = previewRowValueWidth(columns, 2);
  return (
    <Box flexDirection="column">
      <Box>
        <Text wrap="truncate" color={theme.accentBright}>{`${label} `}</Text>
        <Text wrap="truncate" bold color={theme.text}>{preview.name}</Text>
        {suffix !== undefined ? <Text wrap="truncate" color={theme.muted}>{` ${suffix}`}</Text> : null}
        {summary.length > 0 ? <Text wrap="truncate" color={theme.muted}>{`  ${summary}`}</Text> : null}
      </Box>
      <Box flexDirection="column" paddingLeft={2}>
        {rows.map(([rowLabel, value]) => (
          <Box key={`${rowLabel}:${value}`}>
            <Text wrap="truncate" color={theme.dim}>{`${rowLabel.padEnd(ROW_LABEL_WIDTH)} `}</Text>
            <Text wrap="truncate" color={theme.dim}>{truncatePreviewText(value, rowValueWidth)}</Text>
          </Box>
        ))}
        {meta !== undefined ? <Text wrap="truncate" color={theme.dim}>{truncatePreviewText(meta, rowValueWidth + ROW_LABEL_WIDTH + 1)}</Text> : null}
      </Box>
    </Box>
  );
}

/**
 * One dim metadata line in plain words: does the command run instantly, or does it ask the AI?
 * The source labels (CHAT_COMMAND_TURN_EFFECT_LABELS, command-discovery-metadata.ts) are already
 * plain words — this just surfaces the effect badge verbatim, no translation layer.
 */
const TURN_EFFECT_META_LABELS = [
  "instant — nothing sent to the AI",
  "asks the AI",
  "runs an AI workflow",
] as const;

function slashCommandPreviewMetaLine(preview: SlashCommandPreview): string | undefined {
  const labels = new Set(preview.badges.map((badge) => badge.label));
  return TURN_EFFECT_META_LABELS.find((label) => labels.has(label));
}
