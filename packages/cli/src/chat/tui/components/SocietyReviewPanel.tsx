/**
 * The review queue of a finished society run: failed results first, then unverified, then verified. `a` and `r` only
 * mark a result; Enter applies the marks, so one stray key never writes a file. `A` marks verified results alone.
 */
import { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { SocietyReview, SocietyReviewEntry, SocietyReviewOutcome } from "@omega/core";
import { verifiedSocietyReviewIds } from "@omega/core";
import { shownPath } from "../../../society/shown-path.js";
import { describeChange, describeOutcome } from "../../../society-review-command.js";
import type { WithTheme } from "../types.js";
import { windowAround } from "./SocietyWatchOverlay.js";

/** The changed paths shown for the selected result; the rest are counted. */
const PATH_ROWS = 6;

export interface SocietyReviewPanelProps extends WithTheme {
  readonly review: SocietyReview;
  /** Applies the marks. */
  readonly decide: (
    accept: readonly string[],
    reject: readonly string[],
  ) => Promise<SocietyReviewOutcome>;
  readonly viewportRows?: number;
  readonly onClose: () => void;
}

type Mark = "accept" | "reject";

export function SocietyReviewPanel({
  theme,
  review: first,
  decide,
  viewportRows = 16,
  onClose,
}: SocietyReviewPanelProps) {
  const [review, setReview] = useState(first);
  const [selected, setSelected] = useState(0);
  const [marks, setMarks] = useState<ReadonlyMap<string, Mark>>(new Map());
  const [notice, setNotice] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const rows = review.entries;
  const current = rows[selected];

  const mark = (ids: readonly string[], as: Mark | undefined): void =>
    setMarks((before) => {
      const next = new Map(before);
      for (const id of ids) {
        if (as === undefined) next.delete(id);
        else next.set(id, as);
      }
      return next;
    });
  const apply = (): void => {
    const marked = (as: Mark): string[] =>
      [...marks].flatMap(([id, value]) => (value === as ? [id] : []));
    if (marks.size === 0) {
      setNotice("mark a result first: a accepts, r rejects");
      return;
    }
    setBusy(true);
    decide(marked("accept"), marked("reject")).then(
      (outcome) => {
        setReview(outcome.review);
        setMarks(new Map());
        setNotice(describeOutcome(outcome));
        setBusy(false);
      },
      (error: unknown) => {
        setNotice(
          `the decision did not go through: ${error instanceof Error ? error.message : String(error)}`,
        );
        setBusy(false);
      },
    );
  };

  useInput((input, key) => {
    if (busy) return; // the marks on screen are being applied
    if (key.escape || input === "q" || (key.ctrl && input === "c")) onClose();
    else if (key.ctrl || key.meta) return;
    else if (key.upArrow || input === "k") setSelected((at) => Math.max(0, at - 1));
    else if (key.downArrow || input === "j") setSelected((at) => Math.min(rows.length - 1, at + 1));
    else if (key.return) apply();
    else if (input === "A")
      mark(
        verifiedSocietyReviewIds(review).filter((id) => marks.get(id) !== "reject"),
        "accept",
      );
    else if (current !== undefined && (input === "a" || input === "r" || input === "u")) {
      if (current.decision !== "pending")
        setNotice(`${shownPath(current.id)} is already ${current.decision}`);
      else mark([current.id], input === "a" ? "accept" : input === "r" ? "reject" : undefined);
    }
  });

  const pending = rows.filter((entry) => entry.decision === "pending").length;
  const shown = windowAround(
    rows.map((entry, index) => (index === selected ? 2 + pathLines(entry).length : 1)),
    selected,
    viewportRows,
  );
  return (
    <Box
      borderStyle="round"
      borderColor={theme.glow}
      backgroundColor={theme.panel}
      flexDirection="column"
      paddingX={1}
    >
      <Text color={theme.highlight} bold>{`Review queue · ${review.runId}`}</Text>
      <Text
        color={theme.muted}
      >{`${rows.length} result${rows.length === 1 ? "" : "s"} · ${pending} not decided · ${marks.size} marked`}</Text>
      {rows.slice(shown.start, shown.end).map((entry, index) => (
        <ReviewRow
          key={entry.id}
          theme={theme}
          entry={entry}
          mark={marks.get(entry.id)}
          selected={shown.start + index === selected}
        />
      ))}
      {shown.end - shown.start < rows.length ? (
        <Text color={theme.muted}>{`  ${shown.start + 1}–${shown.end} of ${rows.length}`}</Text>
      ) : null}
      {notice !== undefined ? (
        <Text color={theme.accent} wrap="wrap">
          {notice}
        </Text>
      ) : null}
      <Text color={theme.dim}>
        {busy
          ? "applying…"
          : "↑/↓ select · a accept · r reject · u unmark · A mark verified · enter apply marks · q close"}
      </Text>
    </Box>
  );
}

function ReviewRow({
  theme,
  entry,
  mark,
  selected,
}: WithTheme & {
  readonly entry: SocietyReviewEntry;
  readonly mark: Mark | undefined;
  readonly selected: boolean;
}) {
  const color =
    entry.verdict === "failed"
      ? theme.danger
      : entry.verdict === "unverified"
        ? theme.warn
        : theme.success;
  const state =
    entry.decision !== "pending" ? entry.decision : mark === undefined ? "" : `will ${mark}`;
  return (
    <Box flexDirection="column">
      <Text color={selected ? theme.accentBright : theme.text} bold={selected} wrap="truncate-end">
        {`${selected ? "▸" : " "} `}
        <Text color={color}>{entry.verdict}</Text>
        {` · ${shownPath(entry.memberId)} · ${shownPath(entry.id)} · ${entry.changes.length === 0 ? "no files" : `${entry.changes.length} file${entry.changes.length === 1 ? "" : "s"}`}${state === "" ? "" : ` · ${state}`}`}
      </Text>
      {selected ? (
        <Text color={theme.muted} wrap="truncate-end">{`    ${entry.rollup}`}</Text>
      ) : null}
      {selected
        ? pathLines(entry).map((line) => (
            <Text key={line} color={theme.dim} wrap="truncate-end">
              {line}
            </Text>
          ))
        : null}
    </Box>
  );
}

function pathLines(entry: SocietyReviewEntry): string[] {
  const more = entry.changes.length - PATH_ROWS;
  return [
    ...entry.changes
      .slice(0, PATH_ROWS)
      .map((change) => `    ${change.change} ${describeChange(change)}`),
    ...(more > 0 ? [`    and ${more} more`] : []),
  ];
}
