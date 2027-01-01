import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useStdout } from "ink";
import type { TuiThinking, TuiTool, TuiToolCard, WithTheme } from "../types.js";
import { MarkdownParts } from "./MarkdownParts.js";
import { isOrchestrationChipRow } from "../../orchestration-script-chip.js";
import { ActivityLane, pendingToolRowLabel } from "./ActivityLane.js";
import { Shimmer } from "./Shimmer.js";
import { fileFinder, type FindFile } from "../answer-files.js";
import { isMatchingFenceClose, parseFenceOpen, parseTableAt } from "../markdown-format.js";
import { parseBlockMathAt } from "../math-format.js";
import { splitFrozenMarkdownBlocks, splitStreamForRender } from "../stream-format.js";
import { classifyJsonDocumentPrefix } from "../json-document-prefix.js";
import { AdaptiveRevealPolicy } from "../stream-reveal.js";
import { DEFAULT_MOTION_LEVEL, type MotionLevel } from "../motion.js";
import { screenToolDetail, screenToolName, screenToolOutcome } from "../plain-screen.js";
import { salientToolDetail } from "../tool-format.js";
import { fitLiveBody, fullRows, planLiveBlock, tailWrappedRows, textRowCount } from "../live-viewport.js";
import { insideMargins, unmarkedTools, withoutMark, wordMargins } from "../page.js";
import { InWords } from "./surface/place.js";
import { codeAir } from "./Markdown.js";
import { ChatPictures } from "./Picture.js";

/**
 * A blinking block cursor for the thoughts that come. Isolated so its hook lives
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
   * Incremental reveal cadence in ms (ST1a). When set, the body reveals its committed prefix using
   * the two-gear {@link AdaptiveRevealPolicy} (Smooth 1 line/tick, CatchUp batch drain under load).
   * Undefined (the default) keeps the current behavior — every complete line renders as soon as it arrives.
   */
  readonly revealCadenceMs?: number;
  /** W2-12 — motion level, forwarded to the pre-answer {@link Shimmer}. Default: full. */
  readonly motion?: MotionLevel;
  /**
   * F16 — the most terminal rows this whole block may paint (margin, header, thinking, tool lane, body), in WRAPPED screen rows at `columns`. The block lives in Ink's repainting region, which must
   * stay shorter than the terminal; the App derives this from the rows everything else there takes.
   * The body shows its newest tail under a one-row "earlier lines" note; the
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
/** The blinking cursor glyph, counted where it shares a wrapped `<Text>` with the thoughts. */
const CURSOR_CELL = "▍";

function earlierNote(count: number, noun: string): string {
  return `${count} earlier ${noun}${count === 1 ? "" : "s"}`;
}

/** In a chat that works on another computer no file is looked up; web addresses are links there, too. */
const NO_FILES: FindFile = () => undefined;

/** The lines before a formula of its own rows that is still being written: its source would stand there and then be exchanged. */
function withoutOpenFormula(text: string): string {
  if (!text.includes("$$")) return text;
  const lines = text.split("\n");
  let fence: ReturnType<typeof parseFenceOpen> = null;
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]!;
    if (fence !== null) {
      if (isMatchingFenceClose(line, fence)) fence = null;
      continue;
    }
    fence = parseFenceOpen(line);
    if (fence !== null || !line.trimStart().startsWith("$$")) continue;
    const formula = parseBlockMathAt(lines, at);
    if (formula !== null) at = formula.next - 1;
    else if (!lines.slice(at).some((later, k) => later.trimEnd().endsWith("$$") && (k > 0 || later.trim().length > 2))) return lines.slice(0, at).join("\n");
  }
  return text;
}

/**
 * The part of the lines that have come which stands on the screen: all but a line that may begin a table. Code and a table are drawn from
 * their first line on as they are at the end. `isOpen`: the next line belongs to a block of its own, so it waits until it is whole.
 */
export function writtenLines(revealed: string): { readonly text: string; readonly isOpen: boolean } {
  const { stable, pending } = splitStreamForRender(revealed);
  if (pending === "") return { text: withoutOpenFormula(stable), isOpen: false };
  const lines = pending.split("\n");
  const isCode = parseFenceOpen(lines[0]!) !== null;
  // Neither a surface without a line on it, nor the first row of what may be a table.
  if (isCode ? lines.length < 3 && (lines[1] ?? "") === "" : parseTableAt(lines, 0) === null) return { text: stable, isOpen: true };
  // The line after the last break has not begun: it would be an empty row that goes when the block ends.
  const block = isCode ? pending.replace(/\n$/u, "") : pending;
  return { text: stable === "" ? block : `${stable}\n${block}`, isOpen: isCode };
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
 * Memoized finalized Markdown block sibling: once a top-level block is separated by a blank line
 * from the mutable tail, its `text` never changes across subsequent streaming deltas, so React
 * skips re-rendering it (O(tail) streaming work).
 */
const MemoFrozenMarkdownBlock = memo(function MemoFrozenMarkdownBlock({
  theme,
  text,
  columns,
  files,
  marginTop,
}: WithTheme & {
  readonly text: string;
  readonly columns: number;
  readonly files: FindFile;
  readonly marginTop: number;
}) {
  return (
    <Box flexDirection="column" marginTop={marginTop}>
      <MarkdownParts theme={theme} text={text} columns={columns} files={files} />
    </Box>
  );
});

/**
 * The live in-flight assistant block: optional muted thinking (with a "thinking…"
 * header and a blinking cursor while streaming), the tool activity lane, then the
 * live streaming markdown body. It is drawn by the same hand as the finished answer, and only what stays as it is stands there: whole
 * lines, and of the line that is being written its full rows. So nothing moves and nothing is exchanged when the turn ends.
 */
export const StreamingAssistant = memo(function StreamingAssistant({ theme, streamingText: givenText, thinking: givenThinking, tools: givenTools, settledRun: givenRun, frames, revealCadenceMs, motion = DEFAULT_MOTION_LEVEL, maxRows, columns, fullscreen = false, activityLine = false }: StreamingAssistantProps) {
  // Drawn without the mark of the person's words, as the settled answer is (page.ts).
  const streamingText = useMemo(() => withoutMark(givenText), [givenText]);
  const thinking = useMemo(() => (givenThinking === undefined ? undefined : { ...givenThinking, text: withoutMark(givenThinking.text) }), [givenThinking]);
  const tools = useMemo(() => unmarkedTools(givenTools), [givenTools]);
  const settledRun = useMemo(() => (givenRun === undefined ? undefined : unmarkedTools(givenRun)), [givenRun]);
  const { stdout, paintPending } = useStdout();
  const cadenceOn = revealCadenceMs !== undefined && revealCadenceMs > 0;
  // ST1a — adaptive paced reveal: `committedLength` trails `streamingText`, driven by the two-gear
  // `AdaptiveRevealPolicy` (Smooth 1 line/tick normally, CatchUp batch drain under high throughput).
  const [committedLength, setCommittedLength] = useState(0);
  const lastTickAtRef = useRef(0);
  const policyRef = useRef<AdaptiveRevealPolicy | null>(null);
  if (policyRef.current === null) policyRef.current = new AdaptiveRevealPolicy();
  const streamingTextRef = useRef(streamingText);
  streamingTextRef.current = streamingText;
  useEffect(() => {
    if (!cadenceOn) {
      return;
    }
    const id = setInterval(() => {
      setCommittedLength((prev) => {
        const now = Date.now();
        const decision = policyRef.current!.step({
          fullText: streamingTextRef.current,
          committedLength: prev,
          now,
          lastTickAt: lastTickAtRef.current,
          tickMs: revealCadenceMs,
        });
        if (decision.nextCommittedLength !== prev) {
          lastTickAtRef.current = now;
        }
        return decision.nextCommittedLength;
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
      policyRef.current?.reset();
    }
  }, [streamingText, committedLength]);

  // The text the body reveals: the paced committed prefix under cadence, else the whole stream (unchanged).
  const sourceText = cadenceOn ? streamingText.slice(0, Math.min(committedLength, streamingText.length)) : streamingText;

  const showThinking = thinking !== undefined && (thinking.text.length > 0 || thinking.streaming);
  const thinkingShown = thinking?.text ?? "";
  // Whole-message JSON stays unpainted until it parses (no dim dump), and then snaps to the json card even before a trailing newline arrives.
  // One recognizer pass per distinct buffer (not two JSON.parse calls per render).
  const jsonState = useMemo(() => classifyJsonDocumentPrefix(sourceText), [sourceText]);
  const revealed = jsonState === "complete" ? sourceText : jsonState === "incomplete" ? "" : sourceText.slice(0, sourceText.lastIndexOf("\n") + 1);
  const written = useMemo(() => writtenLines(revealed), [revealed]);

  const terminalColumns = Math.max(1, columns ?? stdout?.columns ?? 80);
  const bodyWidth = insideMargins(terminalColumns);
  // The line that is being written, by its full rows. The very first row of an answer stands there by whole words: nobody waits for a full one.
  const partial = jsonState === "incomplete" || written.isOpen ? "" : sourceText.slice(revealed.length);
  const isFirstLine = written.text.trim() === "";
  const open = useMemo(() => fullRows(partial, bodyWidth, bodyWidth, isFirstLine), [partial, bodyWidth, isFirstLine]);
  const answer = open === "" ? written.text : written.text === "" ? open : `${written.text}${written.text.endsWith("\n") ? "" : "\n"}${open}`;
  const hasAnswer = answer.trim() !== "";
  // A person waits for the first words: they do not wait for the pace of the frames. Behind this commit and those that it asks for,
  // because the full screen puts the new row into its window with a second one.
  useLayoutEffect(() => {
    if (hasAnswer) queueMicrotask(() => paintPending());
  }, [hasAnswer, paintPending]);
  // ST1c — before the first words stand there, a subtle shimmer marks where the body will be; not beside the App's own live row.
  const awaitingFirstToken = !hasAnswer && !activityLine;
  // Looked up while it is written, so that no name changes its colour at the end. Each name is looked up once (answer-files.ts).
  const hasText = streamingText.length > 0;
  const files = useMemo(() => fileFinder() ?? NO_FILES, [hasText]);

  // F16 — the row budget. Every row this block paints is counted at the real width: thinking and tool lane
  // first, then the body gets the rest. Rows that
  // do not fit are held back behind one-row notes — never painted past the budget, because Ink cannot
  // erase a repainting region taller than the terminal and then eats the transcript's last line.
  const budgeted = maxRows !== undefined && maxRows > 0;
  const settled = settledRun ?? [];
  const visibleSettled = fullscreen
    ? settled.filter((tool) => tool.name !== "tool_search" && tool.name !== "load_skill")
    : settled;
  const showShimmer = awaitingFirstToken && !fullscreen;
  const thinkingCursor = thinking?.streaming === true ? CURSOR_CELL : "";
  // Thinking is re-wrapped only when its text or the width changes, not on every tick.
  const thinkingTextRowCount = useMemo(
    () => (showThinking ? textRowCount(thinkingShown + thinkingCursor, bodyWidth) : 0),
    [showThinking, thinkingShown, thinkingCursor, bodyWidth]
  );
  const plan = budgeted
    ? planLiveBlock({
        maxRows,
        settledCount: visibleSettled.length,
        toolRows: tools.map((tool) => isOrchestrationChipRow(tool) ? 1 : textRowCount(`${screenToolName(tool.name)} · ${pendingToolRowLabel(tool)}${tool.detail !== undefined && tool.detail.length > 0 ? ` · ${tool.detail}` : ""}`, bodyWidth - TOOL_ROW_CHROME_CELLS)),
        thinking: showThinking,
        thinkingTextRows: thinkingTextRowCount,
        hasAnswer: streamingText.length > 0,
        extraRows: showShimmer ? 1 : 0
      })
    : undefined;
  const settledShown = plan !== undefined ? visibleSettled.slice(visibleSettled.length - plan.settledShown) : visibleSettled;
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
  // One fit per distinct body/geometry: status ticks and tool updates re-render this block without it.
  const bodyRowBudget = plan?.bodyRows;
  const air = codeAir(theme, stdout?.rows);
  const body = useMemo(() => bodyRowBudget !== undefined
    ? fitLiveBody({ stable: answer, air, width: bodyWidth, columns: bodyWidth, maxRows: bodyRowBudget })
    : { stable: answer, tailRows: [] as readonly string[], hiddenLines: 0, rows: 0 }, [answer, air, bodyWidth, bodyRowBudget]);
  // Partition completed blocks from the mutable trailing block for O(tail) memoized rendering.
  const partitioned = useMemo(() => splitFrozenMarkdownBlocks(body.stable), [body.stable]);
  // A clamped body is also HARD-clipped to the rows it was fitted into: the estimate mirrors Markdown's
  // layout, and the clip (newest rows pinned to the bottom) holds the budget even where it would not.
  const bodyClip = plan !== undefined && body.hiddenLines > 0 ? Math.max(0, Math.min(body.rows, plan.bodyRows - 1)) : undefined;

  const bodyContent = (
    <>
      {body.tailRows.map((row, i) => (
        <Text key={`tail-${i}`} color={theme.text} wrap="truncate-end">
          {row.length > 0 ? row : " "}
        </Text>
      ))}
      {body.stable.trim().length > 0 ? (
        <ChatPictures.Provider value={undefined}>
          {partitioned.frozen.map((block, index) => (
            <MemoFrozenMarkdownBlock
              key={`frozen-${index}`}
              theme={theme}
              text={block.text}
              columns={bodyWidth}
              files={files}
              marginTop={index > 0 && partitioned.frozen[index - 1]?.hasGapAfter === true ? 1 : 0}
            />
          ))}
          {partitioned.tail.trim().length > 0 ? (
            <Box
              flexDirection="column"
              marginTop={
                partitioned.frozen.length > 0 &&
                partitioned.frozen[partitioned.frozen.length - 1]?.hasGapAfter === true
                  ? 1
                  : 0
              }
            >
              <MarkdownParts theme={theme} text={partitioned.tail} columns={bodyWidth} files={files} />
            </Box>
          ) : null}
        </ChatPictures.Provider>
      ) : null}
    </>
  );

  // The same place and width as the finished answer (MessageLine), so nothing moves when the turn ends. The star of Omega is beside the live
  // row meanwhile, and comes to rest beside the answer when it is finished.
  return (
    <Box flexDirection="column" marginTop={1} {...wordMargins(terminalColumns)}>
      <InWords columns={terminalColumns}>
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
            body below with its first words. */}
        {showShimmer ? (
          <Shimmer
            theme={theme}
            motion={motion}
            {...(!thinkingVisible && toolsShown.length === 0
              ? { label: tools.some((tool) => tool.state === "awaiting-approval") ? "awaiting approval…" : settledShown.length > 0 ? "synthesizing…" : "thinking…" }
              : {})}
          />
        ) : null}

        {body.hiddenLines > 0 ? (
          <Text color={theme.dim} wrap="truncate-end">{`${earlierNote(body.hiddenLines, "line")} · the whole answer stands here at the end`}</Text>
        ) : null}

        {bodyClip !== undefined ? (
          <Box flexDirection="column" height={bodyClip} overflowY="hidden" justifyContent="flex-end">
            <Box flexDirection="column" flexShrink={0}>
              {bodyContent}
            </Box>
          </Box>
        ) : bodyContent}
      </Box>
      </InWords>
    </Box>
  );
});
