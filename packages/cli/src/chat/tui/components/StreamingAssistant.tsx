import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useStdout } from "ink";
import type { TuiThinking, TuiTool, TuiToolCard, WithTheme } from "../types.js";
import { MarkdownParts } from "./MarkdownParts.js";
import { isOrchestrationChipRow } from "../../orchestration-script-chip.js";
import { ActivityLane } from "./ActivityLane.js";
import { Shimmer } from "./Shimmer.js";
import { looksLikeTableRow, parseFenceOpen } from "../markdown-format.js";
import { isIncompleteJsonDocument, splitStreamForRender } from "../stream-format.js";
import { classifyJsonDocumentPrefix } from "../json-document-prefix.js";
import { advanceReveal } from "../stream-reveal.js";
import { DEFAULT_MOTION_LEVEL, type MotionLevel } from "../motion.js";
import { screenToolDetail, screenToolName, screenToolOutcome } from "../plain-screen.js";
import { salientToolDetail } from "../tool-format.js";
import { fitLiveBody, planLiveBlock, tailWrappedRows, textRowCount } from "../live-viewport.js";
import { pageColumns, unmarkedTools, withoutMark } from "../page.js";

/**
 * A blinking block cursor for in-flight streams. Isolated so its hook lives
 * outside any list and the first synchronous render is deterministic (visible).
 */
function BlinkingCursor({ color, motion = DEFAULT_MOTION_LEVEL }: { readonly color: string; readonly motion?: MotionLevel }) {
  const [on, setOn] = useState(true);
  useEffect(() => {
    if (motion === "off") return;
    const id = setInterval(() => setOn((v) => !v), 420);
    return () => clearInterval(id);
  }, [motion]);
  return <Text color={color}>{on ? "▍" : " "}</Text>;
}

export interface StreamingAssistantProps extends WithTheme {
  /** The assistant text streamed so far (markdown). */
  readonly streamingText: string;
  /** Reasoning/thinking stream, when the model exposes it. */
  readonly thinking?: TuiThinking;
  /** Tools running / completed this turn. */
  readonly tools: readonly TuiTool[];
  /** Settled tools waiting to coalesce at the next transcript boundary. */
  readonly settledRun?: readonly TuiToolCard[];
  /** Spinner frame set for the activity lane (ST7). */
  readonly frames?: readonly string[];
  /**
   * Incremental reveal cadence in ms (ST1a). When set, the body reveals its committed prefix a whole
   * line at a time on this tick instead of repainting the whole accumulated markdown every delta.
   * Undefined (the default) keeps the current behavior — every complete line renders as soon as it arrives.
   */
  readonly revealCadenceMs?: number;
  /** W2-12 — motion level, forwarded to the pre-answer {@link Shimmer}. Default: full. */
  readonly motion?: MotionLevel;
  /**
   * F16 — the most terminal rows this whole block may paint (margin, header, thinking, tool lane, body,
   * cursor), in WRAPPED screen rows at `columns`. The block lives in Ink's repainting region, which must
   * stay shorter than the terminal; the App derives this from the rows everything else there takes.
   * The body shows its newest tail (an open block included) under a one-row "earlier lines" note; the
   * settled transcript still receives the full answer. Undefined leaves the block unbounded.
   */
  readonly maxRows?: number;
  /** Actual terminal width for responsive in-flight markdown blocks. */
  readonly columns?: number;
  /** Fullscreen (alternate screen) has no scrollback: the earlier-lines note points at the transcript view instead. */
  readonly fullscreen?: boolean;
  /**
   * The App's live activity line is on screen below this block and owns "what is happening": the
   * block then drops its own pre-answer shimmer.
   */
  readonly activityLine?: boolean;
}

/** Cells a tool-lane row needs besides its label: the spinner/glyph, separators and the elapsed clock. */
const TOOL_ROW_CHROME_CELLS = 10;
/** The blinking cursor glyph, counted where it shares a wrapped `<Text>` with streamed text. */
const CURSOR_CELL = "▍";

function earlierNote(count: number, noun: string): string {
  return `${count} earlier ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * The rows of a block that is not closed yet. Of code that is its lines: the row with the marks and the language is not in the finished
 * answer either. An empty row stands there when there is text before it, as in the finished answer.
 */
export function openBlockRows(before: string, open: string): readonly string[] {
  if (open.length === 0) return [];
  const rows = open.split("\n");
  if (parseFenceOpen(rows[0]!) === null) return rows;
  return before.trim() === "" ? rows.slice(1) : ["", ...rows.slice(1)];
}

/** Open-table pending is pipe-paragraph flicker if painted; hold a cursor until the block closes. */
function isTablePending(pending: string): boolean {
  if (pending.length === 0) return false;
  if (/^\s*(```|~~~)/.test(pending)) return false;
  if (isIncompleteJsonDocument(pending)) return false;
  const first = pending.split("\n").find((line) => line.trim().length > 0) ?? "";
  return looksLikeTableRow(first);
}

const MemoSettledToolRow = memo(function MemoSettledToolRow({
  theme,
  tool,
}: WithTheme & { readonly tool: TuiToolCard }) {
  const detail = screenToolDetail(tool.name, salientToolDetail(tool.detail ?? ""));
  const outcome = screenToolOutcome(tool.name, tool.summary);
  return (
    <Text wrap="truncate-end">
      <Text color={theme.success}>{"✓ "}</Text>
      <Text color={theme.accent}>{screenToolName(tool.name)}</Text>
      {detail !== undefined ? <Text color={theme.muted}>{` ${detail}`}</Text> : null}
      {outcome !== undefined ? <Text color={theme.dim}>{` · ${outcome}`}</Text> : null}
      {tool.executionTarget !== undefined ? <Text color={theme.dim}>{` · on remote workspace ${tool.executionTarget}`}</Text> : null}
    </Text>
  );
});

/**
 * The live in-flight assistant block: optional muted thinking (with a "thinking…"
 * header and a blinking cursor while streaming), the tool activity lane, then the
 * live streaming markdown body. Drawn as the settled answer is, so it lands in place when the turn settles.
 */
export const StreamingAssistant = memo(function StreamingAssistant({ theme, streamingText: givenText, thinking: givenThinking, tools: givenTools, settledRun: givenRun, frames, revealCadenceMs, motion = DEFAULT_MOTION_LEVEL, maxRows, columns, fullscreen = false, activityLine = false }: StreamingAssistantProps) {
  // Drawn without the mark of the person's words, as the settled answer is (page.ts).
  const streamingText = useMemo(() => withoutMark(givenText), [givenText]);
  const thinking = useMemo(() => (givenThinking === undefined ? undefined : { ...givenThinking, text: withoutMark(givenThinking.text) }), [givenThinking]);
  const tools = useMemo(() => unmarkedTools(givenTools), [givenTools]);
  const settledRun = useMemo(() => (givenRun === undefined ? undefined : unmarkedTools(givenRun)), [givenRun]);
  const { stdout } = useStdout();
  const cadenceOn = revealCadenceMs !== undefined && revealCadenceMs > 0;
  // ST1a — paced reveal: `committedLength` trails `streamingText`, advanced one whole line per tick so the
  // markdown body isn't re-parsed+repainted on every delta. The clamp on render (revealed-slice below) keeps
  // it whole-line even when the cadence steps into a partial tail. On settle the whole component unmounts and
  // the Transcript renders the full message, so there's no lag-on-end to flush here (no streamEnded needed).
  const [committedLength, setCommittedLength] = useState(0);
  const lastTickAtRef = useRef(0);
  const streamingTextRef = useRef(streamingText);
  streamingTextRef.current = streamingText;
  useEffect(() => {
    if (!cadenceOn) {
      return;
    }
    const id = setInterval(() => {
      setCommittedLength((prev) => {
        const now = Date.now();
        const next = advanceReveal({ fullText: streamingTextRef.current, committedLength: prev, now, lastTickAt: lastTickAtRef.current, tickMs: revealCadenceMs });
        if (next !== prev) {
          lastTickAtRef.current = now;
        }
        return next;
      });
    }, revealCadenceMs);
    return () => clearInterval(id);
  }, [cadenceOn, revealCadenceMs]);
  // Mid-turn a tool-call flush settles the pending narration into a message and resets `streamingText` to
  // "" (state.ts) — restart the reveal from 0 so the next segment paces from the top instead of dumping.
  useEffect(() => {
    if (streamingText.length === 0 && committedLength !== 0) {
      setCommittedLength(0);
      lastTickAtRef.current = 0;
    }
  }, [streamingText, committedLength]);

  // The text the body reveals: the paced committed prefix under cadence, else the whole stream (unchanged).
  const sourceText = cadenceOn ? streamingText.slice(0, Math.min(committedLength, streamingText.length)) : streamingText;
  const moreToReveal = cadenceOn && Math.min(committedLength, streamingText.length) < streamingText.length;

  const showThinking = thinking !== undefined && (thinking.text.length > 0 || thinking.streaming);
  const thinkingShown = thinking?.text ?? "";
  // Fence-safe split: render the settled prefix as markdown; hold an open code fence as raw/dim so it
  // never renders broken mid-stream (ST1b). When the fence closes, `pending` is empty and it all renders.
  // LINE-BY-LINE reveal (owner ask): hold back the in-flight PARTIAL line — the text after the last newline — so
  // the answer appears a whole line at a time rather than character-by-character. The held line shows once its
  // newline arrives (or at settle, where the transcript renders the full message). A cursor marks the line in
  // progress so it never looks frozen.
  // Whole-message JSON skips line-by-line: incomplete documents stay unpainted (no dim dump), and a
  // parseable document snaps to the json card even before a trailing newline arrives.
  // One recognizer pass per distinct buffer (not two JSON.parse calls per render).
  const jsonState = useMemo(() => classifyJsonDocumentPrefix(sourceText), [sourceText]);
  const jsonIncomplete = jsonState === "incomplete";
  const jsonComplete = jsonState === "complete";
  const lastNewline = sourceText.lastIndexOf("\n");
  const revealed = jsonComplete || jsonIncomplete
    ? sourceText
    : (lastNewline >= 0 ? sourceText.slice(0, lastNewline + 1) : "");
  const writingLine = !jsonComplete && !jsonIncomplete && sourceText.length > revealed.length;
  const { stable, pending } = splitStreamForRender(revealed);
  const hidePendingBody = jsonIncomplete || isTablePending(pending);
  const stableBody = stable.replace(/\n$/, "");
  // A response without a newline must still appear while it streams. Plain text avoids reparsing
  // incomplete markdown on every character; normal markdown rendering takes over at the first newline.
  // Incomplete JSON is never first-line writing — that was the single-line dump.
  const firstLineStreaming = !jsonIncomplete && pending.length === 0 && stableBody.length === 0 && streamingText.length > 0 && !streamingText.includes("\n");
  const writing = firstLineStreaming ? streamingText : "";
  const showWritingLine = writing.length > 0;
  // ST1c — before the first answer token lands, show a subtle shimmer where the body will be. The FIRST
  // delta (even a partial line held back) flips `streamingText.length > 0`, so the shimmer gives way to the
  // real body + writing cursor. StreamingAssistant only mounts once a turn is active (App gates it), so an
  // empty `streamingText` here means "turn running, answer not started yet".
  const awaitingFirstToken = streamingText.length === 0 && !activityLine;
  const trailingCursor = !showWritingLine && (writingLine || pending.length > 0 || moreToReveal);

  // F16 — the row budget. Every row this block paints is counted at the real width: thinking, tool lane and
  // cursor first, then the body gets the rest. Rows that
  // do not fit are held back behind one-row notes — never painted past the budget, because Ink cannot
  // erase a repainting region taller than the terminal and then eats the transcript's last line.
  const terminalColumns = Math.max(1, columns ?? stdout?.columns ?? 80);
  // Also code and tables stay within the page while they are written: rows as wide as the window would stand twice when it gets narrower.
  const bodyWidth = pageColumns(terminalColumns);
  const budgeted = maxRows !== undefined && maxRows > 0;
  const settled = settledRun ?? [];
  const thinkingCursor = thinking?.streaming === true ? CURSOR_CELL : "";
  // Thinking is re-wrapped only when its text or the width changes, not on every tick.
  const thinkingTextRowCount = useMemo(
    () => (showThinking ? textRowCount(thinkingShown + thinkingCursor, bodyWidth) : 0),
    [showThinking, thinkingShown, thinkingCursor, bodyWidth]
  );
  const plan = budgeted
    ? planLiveBlock({
        maxRows,
        settledCount: settled.length,
        toolRows: tools.map((tool) => isOrchestrationChipRow(tool) ? 1 : textRowCount(`${screenToolName(tool.name)} · queued${tool.detail !== undefined && tool.detail.length > 0 ? ` · ${tool.detail}` : ""}`, bodyWidth - TOOL_ROW_CHROME_CELLS)),
        thinking: showThinking,
        thinkingTextRows: thinkingTextRowCount,
        hasAnswer: streamingText.length > 0,
        extraRows: (awaitingFirstToken ? 1 : 0) + (trailingCursor ? 1 : 0)
      })
    : undefined;
  const settledShown = plan !== undefined ? settled.slice(settled.length - plan.settledShown) : settled;
  const toolsShown = plan !== undefined ? tools.slice(tools.length - plan.toolsShown) : tools;
  const thinkingTailRows = plan !== undefined && plan.thinkingShown ? plan.thinkingTextRows : undefined;
  const thinkingTail = useMemo(
    () => (thinkingTailRows !== undefined
      ? tailWrappedRows(thinkingShown, bodyWidth, thinkingTailRows, thinkingCursor)
      : { text: thinkingShown, hiddenRows: 0 }),
    [thinkingTailRows, thinkingShown, bodyWidth, thinkingCursor]
  );
  // A budget too small for the thinking section drops it rather than overrun (the lane's note row too).
  const thinkingVisible = showThinking && (plan === undefined || plan.thinkingShown);
  const shownPending = hidePendingBody ? "" : pending;
  const writingFits = plan === undefined || textRowCount(writing + CURSOR_CELL, bodyWidth) <= plan.bodyRows;
  const writingTail = showWritingLine && !writingFits
    ? tailWrappedRows(writing, bodyWidth, plan!.bodyRows - 1, CURSOR_CELL)
    : { text: writing, hiddenRows: 0 };
  // One fit per distinct body/geometry: status ticks and tool updates re-render this block without it.
  const bodyRowBudget = plan !== undefined && !showWritingLine ? plan.bodyRows : undefined;
  const body = useMemo(() => {
    const pendingLines = openBlockRows(stableBody, shownPending);
    return bodyRowBudget !== undefined
      ? fitLiveBody({ stable: stableBody, pending: pendingLines, width: bodyWidth, columns: bodyWidth, maxRows: bodyRowBudget })
      : { stable: stableBody, pending: pendingLines, tailRows: [] as readonly string[], hiddenLines: 0, rows: 0 };
  }, [stableBody, shownPending, bodyWidth, terminalColumns, bodyRowBudget]);
  const bodyHidden = showWritingLine ? writingTail.hiddenRows : body.hiddenLines;
  // A clamped body is also HARD-clipped to the rows it was fitted into: the estimate mirrors Markdown's
  // layout, and the clip (newest rows pinned to the bottom) holds the budget even where it would not.
  const bodyClip = plan !== undefined && bodyHidden > 0 && !showWritingLine ? Math.max(0, Math.min(body.rows, plan.bodyRows - 1)) : undefined;

  const bodyContent = (
    <>
      {body.tailRows.map((row, i) => (
        <Text key={`tail-${i}`} color={theme.text} wrap="truncate-end">
          {row.length > 0 ? row : " "}
        </Text>
      ))}

      {body.stable.length > 0 ? (
        <MarkdownParts theme={theme} text={body.stable} columns={bodyWidth} />
      ) : null}

      {body.pending.length > 0 ? (
        <Box flexDirection="column" width={bodyWidth}>
          {body.pending.map((line, i) => (
            <Text key={i} color={theme.dim} wrap="truncate-end">
              {line.length > 0 ? line : " "}
            </Text>
          ))}
        </Box>
      ) : showWritingLine ? (
        <Box width={bodyWidth}>
          <Text wrap="wrap">
            <Text color={theme.text}>{writingTail.text}</Text>
            <BlinkingCursor color={theme.dim} motion={activityLine ? "off" : DEFAULT_MOTION_LEVEL} />
          </Text>
        </Box>
      ) : null}
    </>
  );

  // The same place and width as the finished answer (MessageLine), so nothing moves when the turn ends.
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box flexDirection="column">
        {thinkingVisible ? (
          <Box flexDirection="column" marginBottom={1} width={bodyWidth}>
            <Text color={theme.muted} wrap="truncate-end">
              {thinkingTail.hiddenRows > 0 ? `thinking… ${earlierNote(thinkingTail.hiddenRows, "line")}` : "thinking…"}
            </Text>
            <Text color={theme.muted} wrap="wrap">
              {thinkingTail.text}
              {thinking!.streaming ? <BlinkingCursor color={theme.muted} motion={motion} /> : null}
            </Text>
          </Box>
        ) : null}

        {plan !== undefined && plan.laneNote ? (
          <Text color={theme.dim} wrap="truncate-end">{earlierNote(plan.laneHidden, "tool call")}</Text>
        ) : null}

        {settledShown.map((tool, index) => (
          <MemoSettledToolRow key={`run-${index}-${tool.name}`} theme={theme} tool={tool} />
        ))}

        <ActivityLane theme={theme} tools={toolsShown} columns={bodyWidth} motion={motion} still={activityLine} {...(frames !== undefined ? { frames } : {})} />

        {/* ST1c — the answer hasn't started: a subtle shimmer marks where it will materialize, replaced by the
            body below the moment the first delta arrives. */}
        {awaitingFirstToken ? (
          <Shimmer
            theme={theme}
            motion={motion}
            {...(!thinkingVisible && toolsShown.length === 0 ? { label: settledShown.length > 0 ? "synthesizing…" : "thinking…" } : {})}
          />
        ) : null}

        {bodyHidden > 0 ? (
          <Text color={theme.dim} wrap="truncate-end">{`${earlierNote(bodyHidden, "line")} · the whole answer stands here at the end`}</Text>
        ) : null}

        {bodyClip !== undefined ? (
          <Box flexDirection="column" height={bodyClip} overflow="hidden" justifyContent="flex-end">
            <Box flexDirection="column" flexShrink={0}>
              {bodyContent}
            </Box>
          </Box>
        ) : bodyContent}

        {trailingCursor ? <BlinkingCursor color={theme.dim} motion={activityLine ? "off" : motion} /> : null}
      </Box>
    </Box>
  );
});
