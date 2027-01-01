import { withoutRepeats } from "../tool-format.js";
import { omegaDebugEnabled } from "../../debug-receipt-lines.js";
import { NOT_SAVED_NOW } from "../../session-saves.js";
import { cellWidth, frameSigns } from "../../cell-width.js";
import { memo, useContext, useMemo } from "react";
import { readInEveryWindow, rolesOf, textOnCard } from "../theme.js";
import { EndRow } from "./EndRow.js";
import { Box, Text } from "ink";
import { summarizeToolProgressGroup } from "../tool-progress.js";
import type { TuiMessage, WithTheme } from "../types.js";
import { Markdown } from "./Markdown.js";
import { MessageMedia } from "./Picture.js";
import { extractToolImagePaths, extractUserImagePaths } from "../inline-media.js";
import {
  osc8Link,
  looksLikeDiff,
  summarizeDiff,
  diffFileStateLabel,
  prepareToolDiff,
  type DiffSummary,
  type DiffAnnotatedLine,
  type DiffFileState,
  type DiffFileSummary,
} from "../markdown-format.js";
import { DiffLines } from "./DiffView.js";
import { ToolCallActivityCard } from "./ToolCallActivityCard.js";
import { ToolCallDiffCard } from "./ToolCallDiffCard.js";
import {
  CARD_SIDES,
  changedFiles,
  comparedInWords,
  diffRows,
  isWholeFile,
  plainRows,
  stateColor,
  type DiffRow,
} from "../diff-rows.js";
import { BETWEEN_PLACES, ChangedLine, Counts } from "./ChangedLine.js";
import { changedWords, type Span } from "./changed-words.js";
import { plural } from "../step-words.js";
import {
  drawsNothing,
  oldFailure,
  screenFailure,
  screenToolDetail,
  screenToolLine,
  screenToolName,
  screenToolOutcome,
  type ScreenToolLine,
} from "../plain-screen.js";
import { isLongRun } from "../long-run.js";
import { deriveTuiToolState, isRefusedLookup } from "../tool-result-status.js";
import { cardState } from "../step-words.js";
import { statusToolCardDetail } from "../../status-tool-card-summary.js";
import { toolCardBody, isOmegaWireEnvelope, formatToolOutput } from "../tool-card-body.js";
import { commandDiffTints, isFileChangeDiffTool } from "../tool-diff-evidence.js";
import { noticeHasSurface, SystemNotice } from "./SystemNotice.js";
import { TroubleBlock } from "./surface/TroubleBlock.js";
import { troubleOf } from "../notice-words.js";
import {
  heardAsAnswer,
  inRows,
  insideMargins,
  pageColumns,
  unmarked,
  withoutMark,
  wordMargins,
} from "../page.js";
import { InWords } from "./surface/place.js";
import { OmegaPart } from "./surface/OmegaRow.js";
import { runOfRow, WorkFlow } from "../work-flow-state.js";
import { WorkFlowCard } from "./WorkFlowCard.js";
import { YouBlock } from "./surface/YouBlock.js";
import { timeSaid } from "../who-speaks.js";
import { sanitizeExternalTerminalText } from "../../terminal-text-sanitizer.js";
import { expandTabs } from "../tab-expand.js";
import type { JsonObject } from "@omega/core";
import {
  ORCHESTRATION_NETWORK_DISABLED_MESSAGE,
  ORCHESTRATION_OUTCOME_TOOL_NAME,
} from "../../orchestration-script-outcome.js";
import { bidiVisualText } from "../bidi.js";
import { fileFinder, linkNow, withFiles, type FindFile } from "../answer-files.js";
import { missingOnlyAtTheEnd, useTurnsOver } from "../turns-over.js";

/** What a step printed stands under its line. */
const OUTPUT_INDENT = 2;

/** Compact-only character fold; verbose and pager keep the bounded full source. */
function compactToolBody(text: string): string {
  return text.length > 4000 ? `${text.slice(0, 4000)}\n…(truncated)` : text;
}

/** Count hidden source lines before the compact character cap discards them. */
function compactToolBlock(text: string, max: number): ReturnType<typeof truncateBlock> {
  const preview = truncateBlock(compactToolBody(text), max);
  if (text.length <= 4000) return preview;
  const prefix = text.slice(0, 4000);
  // The artificial truncation marker (and an empty line at a cut newline) is not a source row.
  const prefixLines = prefix.split("\n").length - (prefix.endsWith("\n") ? 1 : 0);
  const shown = Math.min(preview.lines.length, prefixLines);
  return { lines: preview.lines, omitted: text.split("\n").length - shown };
}

/** Human duration for a settled tool card (UI-G6): "(0.8s)" under 10s, "(12s)" above. */
function fmtElapsed(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  return sec < 10 ? `(${sec.toFixed(1)}s)` : `(${Math.round(sec)}s)`;
}

/** Truncation footer with a correct plural (UXC-3): "… +1 more line" / "… +4 more lines". */
function moreLines(n: number, fullscreen = false): string {
  return `… +${n} more line${n === 1 ? "" : "s"}${fullscreen ? " · Ctrl-T opens pager" : ""}`;
}

function cleanToolDetail(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined;
  const trimmed = detail.trim();
  return trimmed.length === 0 || trimmed === "." || trimmed === "./" || trimmed === "*"
    ? undefined
    : trimmed;
}

/** Recovery and next-step rows carry commands the operator must be able to copy in full. */
function isActionableToolRow(line: string): boolean {
  return /^\s*(?:recovery|next(?:[- ]step)?|run|fix):/iu.test(line);
}

function displayToolDetail(name: string, detail: string | undefined): string | undefined {
  return screenToolDetail(name, cleanToolDetail(detail));
}

function pluralizeLabel(label: string, count: number): string {
  if (count === 1) return label;
  return /(?:ch|sh|s|x|z)$/u.test(label) ? `${label}es` : `${label}s`;
}

function summarizeToolRun(tools: readonly { readonly name: string }[]): string {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const label = screenToolName(tool.name).toLowerCase();
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const parts = [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .map(([label, count]) => `${count} ${pluralizeLabel(label, count)}`);
  return parts.length > 2
    ? `${parts.slice(0, 2).join(" · ")} · +${parts.length - 2} more`
    : parts.join(" · ");
}

function sharedExecutionTarget(
  tools: readonly { readonly executionTarget?: string }[],
): string | undefined {
  const targets = [
    ...new Set(
      tools
        .map((tool) => tool.executionTarget)
        .filter((target): target is string => target !== undefined),
    ),
  ];
  return targets.length === 1 ? targets[0] : undefined;
}

/** Color for an already-classified diff row (ST12 clean card body — headers/meta are dropped upstream). */
function diffKindColor(theme: WithTheme["theme"], kind: DiffAnnotatedLine["kind"]): string {
  switch (kind) {
    case "add":
      return theme.success;
    case "del":
      return theme.danger;
    case "hunk":
      return theme.accent;
    case "file":
      return theme.muted;
    default:
      return theme.muted;
  }
}

/**
 * One clean diff row for a tool card (ST12): a dim old/new line-number gutter + the ±/context line in its
 * kind color. Hunk rows span the gutter (a quiet location separator); content rows show their numbers. This
 * is the Codex-style body — no `--- a/`, `+++ b/`, `index …` noise (dropped by `prepareToolDiff`).
 */
function ToolDiffRow({
  theme,
  row,
  gutterWidth,
  width,
  file,
  state,
  changed,
}: WithTheme & {
  readonly row: DiffAnnotatedLine;
  readonly gutterWidth: number;
  readonly width: number;
  readonly file: string | undefined;
  readonly state: DiffFileState | undefined;
  readonly changed?: Span | undefined;
}) {
  // S5 — a multi-file boundary: a compact `── path` separator (bold muted), no line-number gutter.
  if (row.kind === "file") {
    return (
      <Box paddingLeft={OUTPUT_INDENT}>
        <Text color={theme.muted} bold wrap="truncate-end">{`── ${row.text}`}</Text>
      </Box>
    );
  }
  return (
    <Box paddingLeft={OUTPUT_INDENT}>
      <ChangedLine
        theme={theme}
        kind={row.kind}
        number={String(row.newNo ?? row.oldNo ?? "").padStart(gutterWidth)}
        text={row.kind === "hunk" ? BETWEEN_PLACES : row.text.replaceAll("\t", "  ")}
        width={width}
        isWholeFile={isWholeFile(state)}
        changed={changed}
        file={file}
      />
    </Box>
  );
}

/** The file that the next row belongs to: the one named last above it. */
function fileOfRow(
  above: readonly DiffAnnotatedLine[],
  files: readonly DiffFileSummary[],
): { readonly file: string | undefined; readonly state: DiffFileState | undefined } {
  const named = above.filter(({ kind }) => kind === "file").at(-1)?.text;
  const file = named === undefined ? files[0] : files.find(({ path }) => path === named);
  return { file: named ?? file?.path, state: file?.state };
}

export interface MessageLineProps extends WithTheme {
  readonly message: TuiMessage;
  /** Max tool-output lines before truncation (verbose mode raises this). Defaults to `TOOL_OUTPUT_MAX`. */
  readonly outputMax?: number;
  /** Actual terminal width, used by nested markdown blocks instead of Ink's ambient stdout fallback. */
  readonly columns?: number;
  /** Render assistant replies as raw plain text without styled Markdown or table borders (`--plain`). */
  readonly plain?: boolean;
  /** Inside --fullscreen (overflow="hidden"), wrap tool JSON/receipts instead of single-line clipping. */
  readonly fullscreen?: boolean;
  /** Group consecutive read/search/edit/command tool calls cleanly (Ctrl+O / /verbose expands). */
  readonly progressGrouping?: boolean;
  /** `/access on`: who speaks is said in words, for a screen reader, which reads out neither a mark nor a strength. */
  readonly saysWho?: boolean;
  /** The first row of the chat, right behind the header that names Omega and the folder. */
  readonly underHeader?: boolean;
  /** Omega begins to speak with it: its name stands above. */
  readonly beginsOmega?: boolean;
  /** The window has few rows: no empty ones inside what the person said. */
  readonly isLow?: boolean;
  /** The row before it is an answer: how the turn ended stands directly under that. */
  readonly underAnswer?: boolean;
  /** The row before it is a quiet sentence, as this one is ({@link isPlainNotice}). */
  readonly underNotice?: boolean;
}

/**
 * a failed card whose body Omega wrote is prose the operator acts on, so it wraps inside the
 * card; cutting it at the edge hid the one step that helps ("Type /trust …"). Two producers write such a body:
 *  - the tool-error path (turn-error-copy.ts `formatTuiToolNotRun`, error-safety.ts `safeTuiError`), whose cards
 *    carry their stable `[TUI-<AREA>-<NNN>]` code on the first line;
 *  - the live controller's settle notes for a call that never returned ("Tool was not executed because the provider
 *    failed before execution; retrying the turn."), a failed card with neither a receipt (`raw`) nor a summary.
 * Tool OUTPUT keeps the single-row cut: aligned listings, logs and diffs read row by row.
 */
const TUI_CARD_CODE_RE = /\[TUI-[A-Z]+-\d{3}\]/u;
function isProseFailureCard(
  failed: boolean,
  tool: {
    readonly name?: string | undefined;
    readonly raw?: string | undefined;
    readonly summary?: string | undefined;
  },
  text: string,
): boolean {
  if (!failed) return false;
  const firstLine = text.split("\n", 1)[0] ?? "";
  return (
    TUI_CARD_CODE_RE.test(firstLine) ||
    isRefusalOrOrchestrationProseCard(tool, firstLine) ||
    (tool.raw === undefined && tool.summary === undefined)
  );
}

/** Max tool-output lines shown inline on the card; the rest collapse into a "+N more lines" hint (ST2c). */
export const TOOL_OUTPUT_MAX = 8;

/** Show the first `max` lines of a block; report how many were omitted. Pure + testable. */
export function truncateBlock(
  text: string,
  max: number,
): { readonly lines: readonly string[]; readonly omitted: number } {
  if (text.length === 0) {
    return { lines: [], omitted: 0 };
  }
  const all = text.split("\n");
  if (all.length <= max) {
    return { lines: all, omitted: 0 };
  }
  return { lines: all.slice(0, max), omitted: all.length - max };
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A refused lookup's envelope fields as plain one-line text (terminal sequences removed), when the receipt carries them. */
function refusalCardFields(
  receipt: unknown,
): { readonly cause: string; readonly next: string; readonly code: string } | undefined {
  if (!isJsonObject(receipt) || !isJsonObject(receipt.refusal)) return undefined;
  const { cause, next, code } = receipt.refusal;
  if (typeof cause !== "string" || typeof next !== "string" || typeof code !== "string")
    return undefined;
  const plain = (text: string): string =>
    sanitizeExternalTerminalText(text).replace(/\s+/gu, " ").trim();
  return { cause: plain(cause), next: plain(next), code: plain(code) };
}

/** The card's raw receipt as a parsed object, or undefined for prose / malformed JSON. */
function parseReceiptObject(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function statusToolBoardLines(name: string, output: string): readonly string[] {
  if (output.trim().length === 0) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return [];
  }
  if (!isJsonObject(parsed)) {
    return [];
  }
  const detail = statusToolCardDetail(name, parsed);
  return detail === undefined ? [] : detail.split("\n").filter((line) => line.trim().length > 0);
}

function statusToolBoardTitle(name: string): string {
  // Just the humanized name — "System status", not "Organism Status board" (internal names never
  // headline a transcript card, and "board" is chrome the reader doesn't need).
  return screenToolName(name);
}

/** One call as one line without a box: what it does, how it ended, how long it took. */
/** Internal OSC-8 target handled in fullscreen clicks to expand collapsed steps (same view as Ctrl+O). */
export const OMEGA_STEPS_HREF = "omega://steps";

function ToolLine({
  theme,
  tool,
  line,
  columns,
  fullscreen = false,
}: WithTheme & {
  readonly tool: NonNullable<TuiMessage["tool"]>;
  readonly line: ScreenToolLine;
  readonly columns?: number;
  readonly fullscreen?: boolean;
}) {
  const canExpand = fullscreen && ((tool.output?.length ?? 0) > 0 || (tool.raw?.length ?? 0) > 0);
  const label = screenToolName(tool.name);
  const state = cardState(tool),
    failed = state === "failed";
  const media = useMemo(() => extractToolImagePaths(tool), [tool]);
  const files = media.length > 0 ? fileFinder() : undefined;
  return (
    <Box flexDirection="column">
      <Text wrap="wrap">
        <Text color={failed ? theme.danger : state === "unclear" ? theme.warn : theme.success} bold>
          {failed ? "✗ " : state === "unclear" ? "· " : "✓ "}
        </Text>
        <Text color={theme.accent} bold>
          {canExpand ? osc8Link(label, OMEGA_STEPS_HREF) : label}
        </Text>
        {line.detail !== undefined ? (
          <Text color={readInEveryWindow(theme.muted)}>{` · ${line.detail}`}</Text>
        ) : null}
        {line.outcome !== undefined ? (
          <Text color={failed ? theme.danger : theme.muted}>{` · ${line.outcome}`}</Text>
        ) : null}
        {tool.elapsedMs !== undefined ? (
          <Text color={theme.dim}>{`  ${fmtElapsed(tool.elapsedMs)}`}</Text>
        ) : null}
        {tool.executionTarget !== undefined ? (
          <Text color={theme.dim}>{` · on remote workspace ${tool.executionTarget}`}</Text>
        ) : null}
      </Text>
      {media.length > 0 ? (
        <MessageMedia
          theme={theme}
          refs={media}
          files={files}
          columns={columns ?? 80}
          indent={OUTPUT_INDENT}
        />
      ) : null}
    </Box>
  );
}

/** What stays of a run (run-status.ts): one or two rows with what was done, fitted to the window when they were printed. */
/** In a chat that works on another computer no file is looked up; web addresses are links there, too. */
const NO_FILES: FindFile = () => undefined;

/** A finished answer: the files that it names are looked up once, and again when it is drawn anew; for one with a picture also when a turn ends. */
function Answer({
  theme,
  text,
  columns,
  wholeCode,
}: WithTheme & {
  readonly text: string;
  readonly columns: number | undefined;
  readonly wholeCode: boolean;
}) {
  const over = useTurnsOver(text.includes("!["));
  const files = useMemo(() => missingOnlyAtTheEnd(fileFinder() ?? NO_FILES), [text, over]);
  return (
    <Markdown
      theme={theme}
      text={text}
      files={files}
      wholeCode={wholeCode}
      {...(columns !== undefined ? { columns } : {})}
    />
  );
}

/** A row that closes a turn names a file shortly; `files` has the whole name of each. */
function finderOfRow(files: TuiMessage["files"]): FindFile | undefined {
  const find = files === undefined ? undefined : fileFinder();
  return find === undefined
    ? undefined
    : (name) => {
        const file = files!.find((one) => one.name === name);
        return file === undefined ? undefined : find(file.path);
      };
}

/** Its words, each file that is there as a link. */
function rowWords(line: string, find: FindFile | undefined) {
  return withFiles(line, find)
    .map(({ text, href }) => (href === undefined ? text : osc8Link(text, href)))
    .join("");
}

/** The changed lines without those around them; a quiet row where others lie between two. */
function onlyChanged(rows: readonly DiffRow[]): readonly DiffRow[] {
  const kept: DiffRow[] = [];
  let isApart = false;
  for (const row of rows) {
    if (row.kind !== "add" && row.kind !== "del") isApart = kept.length > 0;
    else {
      if (isApart) kept.push({ kind: "hunk", numbers: "", text: BETWEEN_PLACES });
      isApart = false;
      kept.push(row);
    }
  }
  return kept;
}

/** What a message changed, under the row that closes it: the lines of a few files, or the names of many, and never more rows than `most`. */
function ChangesInChat({
  theme,
  changes,
  columns,
}: WithTheme & { readonly changes: NonNullable<TuiMessage["changes"]>; readonly columns: number }) {
  const { most } = changes;
  const width = Math.max(20, columns);
  const files = changes.files.filter(({ added, removed }) => added + removed > 0);
  const withLines = files.length > 0 && files.every(({ diff }) => diff !== undefined);
  const nameWidth = Math.max(0, ...files.map(({ name }) => name.length));
  const rows = files.flatMap((file) => {
    const head =
      files.length === 1
        ? []
        : [
            <Text key={file.name} wrap="truncate-end" color={readInEveryWindow(theme.muted)}>
              {withLines ? file.name : file.name.padEnd(nameWidth)}
              {"  "}
              <Counts theme={theme} {...file} />
            </Text>,
          ];
    const lines = withLines
      ? onlyChanged(diffRows(changedFiles(file.diff!), width, file.hasNumbers === false))
      : [];
    return [
      ...head,
      ...lines.map((row, index) => (
        <DiffLines
          key={`${file.name} ${index}`}
          theme={theme}
          rows={[row]}
          width={width}
          indent={0}
          file={file.name}
        />
      )),
    ];
  });
  // What does not fit is begun only: a long change must not push the answer away.
  const shown = rows.length > most ? rows.slice(0, Math.floor(most / 2)) : rows;
  const more = rows.length - shown.length;
  return (
    <Box flexDirection="column">
      {shown}
      {more === 0 ? null : (
        <Text
          wrap="truncate-end"
          color={readInEveryWindow(theme.muted)}
        >{`${plural(more, withLines ? "more row" : "more file")} · Down, then "Files of this chat"`}</Text>
      )}
    </Box>
  );
}

const UNDO_TAIL = " · /undo takes it back";
function RunRow({
  theme,
  message,
  columns,
  isFirst,
  isLow,
  fullscreen = false,
}: WithTheme & {
  readonly message: TuiMessage;
  readonly columns: number /** The name of Omega or the answer stands right above. */;
  readonly isFirst: boolean /** A window of few rows has none for the changed lines: they would push the answer out at the top. */;
  readonly isLow: boolean;
  readonly fullscreen?: boolean;
}) {
  const find = useMemo(() => finderOfRow(message.files), [message]);
  const withUndo =
    fullscreen &&
    message.id.startsWith("run-closed-") &&
    (message.files?.length ?? 0) > 0 &&
    !message.text.includes("/undo") &&
    !message.text.includes("\n") &&
    cellWidth(message.text) + cellWidth(UNDO_TAIL) <= columns
      ? `${message.text}${UNDO_TAIL}`
      : message.text;
  const showChanges =
    message.changes !== undefined && !isLow && !(fullscreen && message.changes.files.length > 4);
  return (
    <Box flexDirection="column" marginTop={isFirst || message.id.startsWith("run-time-") ? 0 : 1}>
      <EndRow theme={theme} text={withUndo} draw={(words) => rowWords(words, find)}>
        {showChanges ? (
          <ChangesInChat theme={theme} changes={message.changes!} columns={columns} />
        ) : null}
      </EndRow>
    </Box>
  );
}

/** What `/diff` found, whole: each file with its counts over its lines. */
function WholeDiff({
  theme,
  diff,
  label,
  columns,
  isFirst,
}: WithTheme & {
  readonly diff: string;
  readonly label: string;
  readonly columns: number /** The name of Omega stands above it, or beside its first row. */;
  readonly isFirst: boolean;
}) {
  const files = changedFiles(diff);
  const find = fileFinder();
  const width = Math.max(20, columns);
  return (
    <Box flexDirection="column" marginTop={isFirst ? 0 : 1}>
      <Text
        bold
        wrap="truncate-end"
        color={textOnCard(theme)}
      >{`Changed${comparedInWords(label)}: ${plural(files.length, "file")}`}</Text>
      {files.map((file, index) => {
        const labelText = file.oldPath === undefined ? file.path : `${file.oldPath} → ${file.path}`;
        const href = find?.(file.path)?.href;
        return (
          <Box key={index} flexDirection="column" marginTop={1}>
            <Text wrap="truncate-end">
              <Text
                color={theme.accent}
                bold
                underline={href !== undefined && !rolesOf(theme).hasColour}
              >
                {href !== undefined ? osc8Link(labelText, href) : labelText}
              </Text>
              {"  "}
              <Counts theme={theme} {...file} />
              {file.state === "edited" ? null : (
                <Text
                  color={stateColor(theme, file.state)}
                >{`  ${diffFileStateLabel(file.state).verb.toLowerCase()}`}</Text>
              )}
            </Text>
            <DiffLines
              theme={theme}
              rows={plainRows(diffRows([file], width))}
              width={width}
              indent={0}
              file={file.path}
            />
          </Box>
        );
      })}
    </Box>
  );
}

/** Per-file diff summary (ST10/ST11): each file's STATE + clickable path (+ rename arrow) + non-zero line counts. */
function DiffSummaryHeader({ theme, summary }: WithTheme & { readonly summary: DiffSummary }) {
  if (summary.files.length === 0) {
    return null;
  }
  const find = fileFinder();
  const hasTotals = summary.totalAdded > 0 || summary.totalRemoved > 0;
  return (
    <Box flexDirection="column" paddingLeft={OUTPUT_INDENT}>
      {summary.files.length > 1 ? (
        <Box>
          <Text color={theme.muted} bold>{`${summary.files.length} files changed`}</Text>
          {hasTotals ? (
            <>
              <Text>{"  "}</Text>
              <Counts theme={theme} added={summary.totalAdded} removed={summary.totalRemoved} />
            </>
          ) : null}
        </Box>
      ) : null}
      {summary.files.map((f, i) => {
        const { glyph, verb } = diffFileStateLabel(f.state);
        const label = f.oldPath !== undefined ? `${f.oldPath} → ${f.path}` : f.path;
        const href = find?.(f.path)?.href;
        const hasCounts = f.added > 0 || f.removed > 0;
        return (
          <Box key={i}>
            <Text color={stateColor(theme, f.state)} bold>{`${glyph} ${verb} `}</Text>
            <Text
              color={href !== undefined ? theme.accent : theme.text}
              underline={href !== undefined && !rolesOf(theme).hasColour}
            >
              {href !== undefined ? osc8Link(label, href) : label}
            </Text>
            {hasCounts ? (
              <>
                <Text>{"  "}</Text>
                <Counts theme={theme} added={f.added} removed={f.removed} />
              </>
            ) : null}
          </Box>
        );
      })}
    </Box>
  );
}

function thoughtDurationLabel(durationMs: number | undefined): string {
  if (durationMs === undefined) return "0s";
  const seconds = Math.max(0, durationMs) / 1000;
  return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}

function ThoughtRow({
  theme,
  text,
  durationMs,
  expanded,
}: WithTheme & {
  readonly text: string;
  readonly durationMs?: number;
  readonly expanded: boolean;
}) {
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text color={theme.muted} wrap="truncate-end">
        {`Thought for ${thoughtDurationLabel(durationMs)}${expanded ? "" : " · Ctrl-T to inspect"}`}
      </Text>
      {expanded ? (
        <Text color={theme.muted} wrap="wrap">
          {text}
        </Text>
      ) : null}
    </Box>
  );
}

/** Whether a reply names a web address or a file, so `/verbose` adds the `/links` hint. */
export function messageHasReference(text: string): boolean {
  if (/https?:\/\/|\w-*\.(?:md|tsx?|jsx?|py|json)\b/iu.test(text)) return true;
  // A folder, a slash, and later in the same path a dot with an ending. The first slash decides.
  for (const [run] of text.matchAll(/[\w./-]+/giu)) {
    const folderEnd = run.search(/[\w.-]\//iu);
    if (folderEnd !== -1 && /\.\w/iu.test(run.slice(folderEnd + 3))) return true;
  }
  return false;
}

/** One quiet sentence of Omega beside the work: several of them after each other stand without an empty row between them. */
export const isPlainNotice = (message: TuiMessage): boolean =>
  message.role === "system" &&
  message.answerLinks === undefined &&
  !/^(?:run|cmd|sh|sys-noboot|chat-start|start-safety)(?:-|$)/u.test(message.id) &&
  !noticeHasSurface(message, false);

/**
 * One transcript entry. What the person said is a band of its own that begins with `❯`; the first thing of Omega after it has the star
 * beside its first row. Omega's words are plain text between the margins, with no sign in front of any other line, so that they can be
 * copied; everything beside them is quiet.
 */
export const MessageLine = memo(function MessageLine({
  message: given,
  columns,
  beginsOmega = false,
  isLow = false,
  ...rest
}: MessageLineProps) {
  const message = useMemo(() => unmarked(given), [given]);
  const saysWho = rest.saysWho === true;
  if (message.role === "user") {
    const media = extractUserImagePaths(message.text);
    const files = media.length > 0 && !saysWho ? fileFinder() : undefined;
    return (
      <Box marginTop={1} flexDirection="column">
        <YouBlock
          theme={rest.theme}
          columns={columns}
          text={sanitizeExternalTerminalText(message.text)}
          time={timeSaid(message.at)}
          saysWho={saysWho}
          note={deliveryLabel(message.delivery)}
        />
        {media.length > 0 && files !== undefined ? (
          <Box
            flexDirection="column"
            {...(columns === undefined ? {} : { width: columns })}
            {...wordMargins(columns)}
          >
            <MessageMedia
              theme={rest.theme}
              refs={media}
              files={files}
              columns={insideMargins(columns ?? 80)}
            />
          </Box>
        ) : null}
      </Box>
    );
  }
  // A chat that is read aloud says the name in words before every answer.
  const hasStar = beginsOmega && !saysWho;
  const width = columns === undefined ? {} : { columns: insideMargins(columns) };
  const body = (
    <MessageBody {...rest} message={message} {...width} underName={hasStar} isLow={isLow} />
  );
  if (columns === undefined && !hasStar) return body;
  return (
    <Box
      flexDirection="column"
      {...(columns === undefined ? {} : { width: columns })}
      {...wordMargins(columns)}
    >
      <InWords columns={columns ?? 80}>
        {hasStar ? (
          <Box marginTop={1} flexDirection="column">
            <OmegaPart theme={rest.theme}>{body}</OmegaPart>
          </Box>
        ) : (
          body
        )}
      </InWords>
    </Box>
  );
});

/** Everything but the person's words, in the `columns` between the margins. */
function MessageBody({
  theme,
  message,
  outputMax = TOOL_OUTPUT_MAX,
  columns,
  plain = false,
  fullscreen = false,
  progressGrouping = true,
  saysWho = false,
  underHeader = false,
  underAnswer = false,
  underNotice = false,
  underName = false,
  isLow = false,
}: MessageLineProps & { readonly underName?: boolean }) {
  const workFlow = useContext(WorkFlow);
  if (message.role === "assistant") {
    const old = outputMax > TOOL_OUTPUT_MAX || plain ? undefined : oldFailure(message);
    if (old !== undefined)
      return (
        <Box flexDirection="column">
          <Box marginTop={underName ? 0 : 1} flexDirection="column">
            <TroubleBlock theme={theme} {...troubleOf(message, old.failure)} />
          </Box>
          {old.rest === "" ? null : (
            <Box flexDirection="column" marginTop={1}>
              <Answer theme={theme} text={old.rest} columns={columns} wholeCode={!fullscreen} />
            </Box>
          )}
        </Box>
      );
    return (
      <Box flexDirection="column" marginTop={underName ? 0 : 1}>
        {saysWho ? <Text color={theme.text}>Omega:</Text> : null}
        {message.reasoning !== undefined &&
        message.reasoning.length > 0 &&
        (!fullscreen || omegaDebugEnabled(process.env)) ? (
          <ThoughtRow
            theme={theme}
            text={message.reasoning}
            {...(message.reasoningDurationMs !== undefined
              ? { durationMs: message.reasoningDurationMs }
              : {})}
            expanded={false}
          />
        ) : null}
        {outputMax > TOOL_OUTPUT_MAX && !fullscreen && messageHasReference(message.text) ? (
          <Text color={theme.muted}>/links · open or copy references</Text>
        ) : null}
        {plain ? (
          <Box {...(columns !== undefined ? { width: pageColumns(columns) } : {})}>
            <Text wrap="wrap">
              {bidiVisualText(withoutMark(saysWho ? heardAsAnswer(message.text) : message.text))}
            </Text>
          </Box>
        ) : (
          <Answer
            theme={theme}
            text={saysWho ? heardAsAnswer(message.text) : message.text}
            columns={columns}
            wholeCode={!fullscreen}
          />
        )}
      </Box>
    );
  }

  if (message.role === "tool" && message.toolGroup !== undefined && message.toolGroup.length > 0) {
    const rawGroup = message.toolGroup.map((tool) => {
      const state = deriveTuiToolState(tool);
      return state === tool.state ? tool : { ...tool, state };
    });
    const group =
      fullscreen && outputMax <= TOOL_OUTPUT_MAX
        ? rawGroup.filter(
            (tool) =>
              tool.state === "failed" ||
              (tool.name !== "load_skill" && tool.name !== "tool_search"),
          )
        : rawGroup;
    if (group.length === 0) return null;
    // In the full screen a long run that is closed renders a structured ToolCallActivityCard (breakdown + auto-expanded failures).
    const isOneLine =
      fullscreen && progressGrouping && outputMax <= TOOL_OUTPUT_MAX && isLongRun(message);
    if (isOneLine) {
      return (
        <ToolCallActivityCard
          theme={theme}
          tools={group}
          mode="settled"
          collapsed={!group.some((tool) => tool.state === "failed")}
          {...(columns !== undefined ? { columns } : {})}
        />
      );
    }
    if (
      !isOneLine &&
      (!progressGrouping ||
        outputMax > TOOL_OUTPUT_MAX ||
        group.some((tool) => tool.state !== "ok"))
    ) {
      return (
        <Box flexDirection="column">
          {group.map((tool, index) => (
            <MessageBody
              key={`${message.id}-${index}`}
              theme={theme}
              outputMax={outputMax}
              {...(columns !== undefined ? { columns } : {})}
              {...(fullscreen ? { fullscreen: true } : {})}
              {...(underName && index === 0 ? { underName: true } : {})}
              message={{
                id: `${message.id}-${index}`,
                role: "tool",
                text: tool.detail ?? "",
                tool:
                  outputMax > TOOL_OUTPUT_MAX &&
                  tool.output === undefined &&
                  tool.summary !== undefined
                    ? { ...tool, output: tool.summary }
                    : tool,
              }}
            />
          ))}
        </Box>
      );
    }

    const grp = summarizeToolProgressGroup(group);
    const totalMs = grp.totalMs;
    const elapsed = totalMs > 0 ? fmtElapsed(totalMs) : undefined;
    const summary = grp.summary;
    const executionTarget = sharedExecutionTarget(group);
    const failed = group.filter((tool) => tool.state === "failed").length;
    // Always name the members (path + one-line summary). Hiding them behind a bare
    // "Explored 3 reads" made a basic "what's in these files" turn look empty.
    // Full output bodies still live on standalone cards / `/verbose`.
    const hasDetails =
      isOneLine ||
      group.some(
        (t) =>
          (t.output !== undefined && t.output.length > 0) ||
          (t.raw !== undefined && t.raw.length > 0),
      );
    return (
      <Box flexDirection="column">
        <Text wrap="truncate-end">
          <Text color={theme.success} bold>
            {"✓ "}
          </Text>
          <Text color={theme.accent}>{grp.title}</Text>
          <Text color={readInEveryWindow(theme.muted)}>{` ${summary}`}</Text>
          {failed > 0 ? <Text color={theme.danger}>{` · ${failed} failed`}</Text> : null}
          {elapsed !== undefined ? <Text color={theme.dim}>{` · ${elapsed}`}</Text> : null}
          {hasDetails ? (
            <Text color={theme.dim}>
              {fullscreen && !plain
                ? ` · ${osc8Link("Ctrl+O details", OMEGA_STEPS_HREF)}`
                : " · Ctrl+O details"}
            </Text>
          ) : null}
          {executionTarget !== undefined ? (
            <Text color={theme.dim}>{` · on remote workspace ${executionTarget}`}</Text>
          ) : null}
        </Text>
        {isOneLine
          ? null
          : group.map((tool, index) => {
              const detail = displayToolDetail(tool.name, tool.detail);
              const outcome = screenToolOutcome(tool.name, tool.summary);
              return (
                <Box key={index} paddingLeft={2}>
                  <Text wrap="truncate-end">
                    <Text color={theme.accent}>{screenToolName(tool.name)}</Text>
                    {detail !== undefined ? (
                      <Text color={readInEveryWindow(theme.muted)}>{` ${detail}`}</Text>
                    ) : null}
                    {outcome !== undefined ? (
                      <Text color={theme.dim}>{` · ${outcome}`}</Text>
                    ) : null}
                    {tool.executionTarget !== undefined ? (
                      <Text
                        color={theme.dim}
                      >{` · on remote workspace ${tool.executionTarget}`}</Text>
                    ) : null}
                  </Text>
                </Box>
              );
            })}
      </Box>
    );
  }

  if (message.role === "tool" && message.tool !== undefined) {
    // A step that has something to read: its line (how it ended, what it was, for how long), and what it printed under it.
    const state = cardState(message.tool),
      failed = state === "failed";
    if (
      fullscreen &&
      !failed &&
      outputMax <= TOOL_OUTPUT_MAX &&
      (message.tool.name === "load_skill" || message.tool.name === "tool_search")
    )
      return null;
    // A refused lookup (session_search / recall: query too broad or empty) is a settled call, not an error:
    // it takes a neutral glyph and colour, neither the red failure state nor the green success tick.
    const receiptObject =
      !failed && message.tool.raw !== undefined ? parseReceiptObject(message.tool.raw) : undefined;
    const refused =
      receiptObject !== undefined && isRefusedLookup(message.tool.name, receiptObject);
    // A refusal card: the cause and the next step as plain text that wraps at the view width, the code small.
    const refusal = refused ? refusalCardFields(receiptObject) : undefined;
    const statusColor = failed
      ? theme.danger
      : refused || state === "unclear"
        ? theme.warn
        : theme.success;
    const verboseCard = outputMax > TOOL_OUTPUT_MAX;
    const line = verboseCard || refused ? undefined : screenToolLine(message.tool);
    if (line !== undefined)
      return (
        <ToolLine
          theme={theme}
          tool={message.tool}
          line={line}
          fullscreen={fullscreen}
          {...(columns !== undefined ? { columns } : {})}
        />
      );
    // Tabs are expanded before anything is painted: Ink counts a tab as 0 cells, the terminal draws up to 8,
    // so tab-indented output (Makefiles, Go, `ps`/`ls` columns, diffs) would push the card border out.
    const rawOutput = expandTabs(message.tool.output ?? "");
    // D — the FULL receipt when the controller condensed the body; the body itself otherwise (and for
    // every transcript written before `raw` existed, so resumed sessions render exactly as before).
    const rawReceipt = message.tool.raw !== undefined ? expandTabs(message.tool.raw) : rawOutput;
    const statusBoard = failed ? [] : statusToolBoardLines(message.tool.name, rawReceipt);
    // F28 — the edit card ("N files changed · • Edited <file>") is for a writer's own diff evidence and the
    // `/diff` view only. A shell that PRINTS a diff (`npm test && printf '--- final diff ---' && git diff`)
    // edited nothing: its card stays command output, with any real diff in it tinted below.
    const asDiff =
      statusBoard.length === 0 &&
      !failed &&
      isFileChangeDiffTool(message.tool.name) &&
      looksLikeDiff(rawOutput);
    // Compute diff summary and row budget over the full diff so file lists, +/- totals, and omitted
    // line counts stay accurate on multi-file or >4,000-char diffs; prepareToolDiff bounds displayed rows.
    const fullDiffOutput = asDiff
      ? looksLikeDiff(rawReceipt) && rawReceipt.length > rawOutput.length
        ? rawReceipt
        : rawOutput
      : "";
    const diffSummary = asDiff
      ? (message.tool.diffSummary ?? summarizeDiff(fullDiffOutput))
      : undefined;
    const diff = asDiff ? prepareToolDiff(fullDiffOutput, outputMax) : undefined;
    const diffWidth = Math.max(20, (columns ?? 80) - CARD_SIDES);
    if (asDiff && message.tool.shownWhole === true)
      return (
        <WholeDiff
          theme={theme}
          diff={fullDiffOutput}
          label={message.tool.detail ?? ""}
          columns={columns ?? 80}
          isFirst={underName}
        />
      );
    // WOW-1 — the card body is the RESULT, never Omega's own wire envelope. A JSON-shaped output is
    // reduced to the thing the reader asked for (file text · stdout · a listing · the short summary);
    // plain text, diffs, and status boards are untouched. `/verbose` (outputMax raised) keeps the raw
    // receipt, so this hides noise without destroying evidence.
    //
    // The reduction runs ONLY when the controller hasn't already presented the result: a card carrying
    // `raw` came through `previewToolResult`, which reduced the structured envelope UPSTREAM — its
    // `output` IS the body (often the file text or stdout itself). Re-parsing that text as an envelope
    // here ate the bytes whenever the printed document happened to BE JSON (`cat package.json` → the
    // "N lines" summary instead of the file). The card-level rescue stays for `raw`-less outputs:
    // legacy transcripts, the managed lane, and bare-string tool content.
    const controllerPresented = message.tool.raw !== undefined;
    // Live PTY dumped the shell JSON envelope on the card: (1) preview set `raw` and MessageLine
    // trusted `output` byte-for-byte, and (2) `/verbose` (outputMax raised) swapped the body for the
    // wire receipt. Verbose means "don't truncate the listing", not "paint {\"exitCode\":…}".
    // Re-reduce ONLY Omega wire receipts. A catted JSON document has neither marker.
    const dumpedWireEnvelope = isOmegaWireEnvelope(rawOutput);
    const body =
      asDiff || statusBoard.length > 0
        ? { text: verboseCard ? rawReceipt : rawOutput, condensed: false }
        : // What Omega's own tools are for is written for the model.
          message.tool.name === "tool_search" && !failed && (fullscreen || !verboseCard)
          ? { text: message.tool.summary ?? "", condensed: false }
          : dumpedWireEnvelope
            ? toolCardBody(rawOutput, message.tool.summary)
            : controllerPresented
              ? { text: rawOutput, condensed: false }
              : toolCardBody(rawOutput, message.tool.summary);
    // Structured tool output is formatted only at this render boundary. The message and pager still retain
    // `tool.output`, so `/raw` and copy preserve the exact bytes returned by the tool.
    const proseFailure = !asDiff && isProseFailureCard(failed, message.tool, body.text);
    const displayBody =
      asDiff || statusBoard.length > 0
        ? body.text
        : proseFailure && !verboseCard
          ? screenFailure(body.text)
          : formatToolOutput(body.text);
    const firstBodyLine = body.text.split("\n", 1)[0] ?? "";
    const isStructuredFailure =
      TUI_CARD_CODE_RE.test(firstBodyLine) ||
      isRefusalOrOrchestrationProseCard(message.tool, firstBodyLine);
    const isQuietFailure =
      fullscreen && failed && !isStructuredFailure && !omegaDebugEnabled(process.env);
    const effectiveBody = isQuietFailure ? withoutRepeats(displayBody) : displayBody;
    const out =
      asDiff || statusBoard.length > 0
        ? undefined
        : isQuietFailure
          ? compactToolBlock(effectiveBody, 3)
          : verboseCard
            ? truncateBlock(effectiveBody, outputMax)
            : compactToolBlock(effectiveBody, outputMax);
    // Tints are computed over the WHOLE body so a hunk that starts above the fold is still followed correctly.
    const tints =
      out !== undefined && !failed && looksLikeDiff(displayBody)
        ? commandDiffTints(displayBody.split("\n"))
        : [];
    const sandboxUnavailable =
      failed &&
      message.tool.name === "run_orchestration_script" &&
      (message.tool.detail === "sandbox_unavailable" ||
        body.text.startsWith("refused · sandbox_unavailable"));
    const bodyWrap = fullscreen || proseFailure ? "wrap" : "truncate-end";
    return (
      <Box
        flexDirection="column"
        marginTop={underName ? 0 : 1}
        {...(columns !== undefined ? { width: columns } : {})}
      >
        <Box flexDirection="column">
          {/* One text layout wraps the header as prose. Sibling flex items independently measured
              the long nested-member objective and expanded Static cards beyond the terminal. */}
          <Text wrap="wrap">
            <Text color={statusColor} bold>
              {failed ? "✗ " : refused || state === "unclear" ? "· " : "✓ "}
            </Text>
            <Text color={theme.accent} bold>
              {screenToolName(message.tool.name)}
            </Text>
            {message.tool.detail !== undefined && message.tool.detail.length > 0 ? (
              <Text color={readInEveryWindow(theme.muted)}>{` · ${expandTabs(message.tool.detail)}`}</Text>
            ) : null}
            {message.tool.elapsedMs !== undefined ? (
              <Text color={theme.dim}>{`  ${fmtElapsed(message.tool.elapsedMs)}`}</Text>
            ) : null}
            {message.tool.executionTarget !== undefined ? (
              <Text
                color={theme.dim}
              >{` · on remote workspace ${message.tool.executionTarget}`}</Text>
            ) : null}
            {message.tool.outputPath !== undefined ? (
              <Text color={theme.dim}>{` · full output ${message.tool.outputPath}`}</Text>
            ) : null}
          </Text>
          {refusal !== undefined ? (
            <Box paddingLeft={OUTPUT_INDENT} flexDirection="column">
              <Text color={theme.muted} wrap="wrap">
                {refusal.cause}
              </Text>
              <Text color={theme.muted} wrap="wrap">{`Next: ${refusal.next}`}</Text>
              {verboseCard ? <Text color={theme.dim}>{refusal.code}</Text> : null}
            </Box>
          ) : diff !== undefined && diffSummary !== undefined ? (
            <>
              {diffSummary.files.length > 1 ? <DiffSummaryHeader theme={theme} summary={diffSummary} /> : null}
              <ToolCallDiffCard
                theme={theme}
                diff={fullDiffOutput}
                diffSummary={diffSummary}
                maxLines={outputMax}
                {...(columns !== undefined ? { columns } : {})}
                expandHint={
                  fullscreen && !plain
                    ? osc8Link("Ctrl+O full diff", OMEGA_STEPS_HREF)
                    : "Ctrl+O full diff"
                }
              />
              {message.tool.diffTruncated === true ? (
                <Box paddingLeft={OUTPUT_INDENT}>
                  <Text color={theme.dim}>
                    {`showing first ${diff.rows.length} of ${message.tool.diffTotalLines ?? diff.rows.length + diff.omitted} lines (preview truncated; totals reflect full diff)`}
                  </Text>
                </Box>
              ) : null}
            </>
          ) : statusBoard.length > 0 ? (
            <>
              <Box paddingLeft={OUTPUT_INDENT}>
                <Text color={theme.highlight} bold>
                  {statusToolBoardTitle(message.tool.name)}
                </Text>
              </Box>
              {statusBoard.map((line, j) => (
                <Box key={j} paddingLeft={OUTPUT_INDENT}>
                  <Text
                    color={line.startsWith("action") ? theme.warn : theme.muted}
                    wrap={
                      fullscreen ||
                      line.startsWith("action") ||
                      isActionableToolRow(line) ||
                      isNetworkOffAdvice(line) ||
                      isOrchestrationOutcomeTool(message.tool?.name)
                        ? "wrap"
                        : "truncate-end"
                    }
                  >
                    {line}
                  </Text>
                </Box>
              ))}
            </>
          ) : (
            <>
              {out!.lines.map((l, j) => {
                const tint = tints[j];
                const tinted = tint === "add" || tint === "del" || tint === "hunk";
                const wrapRow =
                  isActionableToolRow(l) ||
                  (failed &&
                    (/^(?:no_interactive_channel: |Rerun |Type \/tools to see )/u.test(l) ||
                      l.endsWith("[TUI-TOOL-008]") ||
                      (sandboxUnavailable && /\bdocker pull\b/u.test(l))));
                return (
                  <Box key={j} paddingLeft={OUTPUT_INDENT}>
                    <Text
                      color={
                        failed && !isQuietFailure
                          ? theme.danger
                          : tinted
                            ? diffKindColor(theme, tint)
                            : theme.muted
                      }
                      wrap={bodyWrap === "wrap" || wrapRow ? "wrap" : "truncate-end"}
                    >
                      {l.length > 0 ? l : " "}
                    </Text>
                  </Box>
                );
              })}
              {out!.omitted > 0 ? (
                <Box paddingLeft={OUTPUT_INDENT}>
                  <Text color={theme.dim}>
                    {fullscreen && !plain
                      ? osc8Link(moreLines(out!.omitted, fullscreen), OMEGA_STEPS_HREF)
                      : moreLines(out!.omitted, fullscreen)}
                  </Text>
                </Box>
              ) : null}
            </>
          )}
          {(() => {
            const media = extractToolImagePaths(message.tool);
            const files = media.length > 0 ? fileFinder() : undefined;
            return media.length > 0 && files !== undefined ? (
              <MessageMedia
                theme={theme}
                refs={media}
                files={files}
                columns={columns ?? 80}
                indent={OUTPUT_INDENT}
              />
            ) : null;
          })()}
        </Box>
      </Box>
    );
  }

  if (message.answerLinks) {
    return (
      <Box flexDirection="column">
        {message.answerLinks.map((link, i) => {
          const { text, href } = linkNow(link);
          return (
            <Text key={link.label}>
              {i + 1}. {link.label} ·{" "}
              {href === undefined ? (
                text
              ) : (
                <Text underline color={theme.accent}>
                  {osc8Link(text, href)}
                </Text>
              )}{" "}
              · /links copy {i + 1}
            </Text>
          );
        })}
      </Box>
    );
  }

  if (workFlow !== undefined && fullscreen && runOfRow(message.id) !== undefined)
    return (
      <Box marginTop={underName ? 0 : 1} flexDirection="column">
        <WorkFlowCard theme={theme} message={message} source={workFlow} files={finderOfRow(message.files)} />
      </Box>
    );
  // Its numbers are for the card alone.
  if (message.work !== undefined && message.text === "") return null;
  if (message.id.startsWith("run-"))
    return (
      <RunRow
        theme={theme}
        message={message}
        columns={columns ?? 80}
        isFirst={underName || underAnswer}
        isLow={isLow}
        fullscreen={fullscreen}
      />
    );

  // Sentences that the start has said already are drawn as sentences: `--a-flag is not in force: it takes ...` is no table.
  if (message.id.startsWith("before-chat-") && outputMax <= TOOL_OUTPUT_MAX)
    return (
      <Box marginTop={underName ? 0 : 1} {...(columns !== undefined ? { width: pageColumns(columns) } : {})}>
        <Text color={readInEveryWindow(theme.dim)} wrap="wrap">
          {startLine(message.text)}
        </Text>
      </Box>
    );

  // What Omega does without asking: the second line of the header, right under the folder. Between a question and its answer it would be in
  // the way, and the rows at the bottom say it at every moment; only what they do not say stands there.
  if (message.id.startsWith("start-safety-") && outputMax <= TOOL_OUTPUT_MAX) {
    const text = underHeader ? message.text : unsaidSafety(message.text);
    return text === "" ? null : (
      <Box
        marginTop={underHeader || underName ? 0 : 1}
        {...(columns !== undefined ? { width: pageColumns(columns) } : {})}
      >
        <Text color={readInEveryWindow(theme.muted)} wrap="wrap">
          {columns === undefined ? text : inRows(text, pageColumns(columns))}
        </Text>
      </Box>
    );
  }

  // The one notice of the engine that has a colour: what is said from now on is in no file.
  if (
    message.id.startsWith("sys-chat-saves-") &&
    message.text.startsWith(NOT_SAVED_NOW) &&
    outputMax <= TOOL_OUTPUT_MAX
  )
    return (
      <Box marginTop={underName ? 0 : 1} {...(columns !== undefined ? { width: pageColumns(columns) } : {})}>
        <Text color={readInEveryWindow(theme.warn)} wrap="wrap">
          {message.text}
        </Text>
      </Box>
    );

  // system: a quiet aside — a slash-command receipt, a notice, an error — indented to sit under the
  // conversation column. Muted but READABLE (no `dimColor`: the ANSI dim attribute on top of a muted
  // color washed out system notices/errors on dark themes). Layout belongs to ReceiptBlock: one
  // `<Text wrap="wrap">` here let Ink re-wrap already-aligned receipts to column 2 and cut JSON
  // mid-key (OMEGA-QA-001 / OMEGA-QA-009 / OMEGA-QA-010).
  if (fullscreen && !omegaDebugEnabled(process.env) && message.id.startsWith("worked-"))
    return null;
  if (outputMax <= TOOL_OUTPUT_MAX && drawsNothing(message)) return null;
  return (
    <SystemNotice
      theme={theme}
      message={message}
      columns={columns}
      isVerbose={outputMax > TOOL_OUTPUT_MAX && (!fullscreen || omegaDebugEnabled(process.env))}
      fullscreen={fullscreen}
      underName={underName || underNotice}
      isLow={isLow}
      saysWho={saysWho}
    />
  );
}

/** `--trust-directory trusted: chats use the memory that is in this folder: .omega/chat-memory.json`, said to a person: what holds now, and which file. */
const startLine = (line: string): string =>
  line.replace(
    /^--trust-directory trusted: chats use the memory that is in this folder: (\S+)$/u,
    "This folder is trusted · chats use its memory, $1",
  );

/** Whether the ordinary view shows no row at all for a message, so that the star of Omega waits for the next one. */
export const hasNoRow = (message: TuiMessage): boolean =>
  drawsNothing(message) ||
  (message.work !== undefined && message.text === "") ||
  (message.id.startsWith("start-safety-") && unsaidSafety(message.text) === "");

/** The sentences of the safety line (start-safety-line.ts) that the rows at the bottom do not say. */
const unsaidSafety = (line: string): string =>
  line
    .split(/(?<=[a-z]\.) (?=\S)/u)
    .filter((sentence) =>
      / outside this folder\.$| not used until you trust this folder: /u.test(sentence),
    )
    .join(" ");

// sbqc2: the advice under "Ran and was stopped: network is off" is the next step, so it wraps between words.
const isNetworkOffAdvice = (line: string): boolean =>
  line === ORCHESTRATION_NETWORK_DISABLED_MESSAGE;
const isOrchestrationOutcomeTool = (name: string | undefined): boolean =>
  name === ORCHESTRATION_OUTCOME_TOOL_NAME;
const GATE_REFUSAL_HEADLINE_RE =
  /^(?:Tool \S+|Run a script with agents) was refused and did not run\. \[[a-z][a-z0-9]*(?:_[a-z0-9]+)+\]$/u;
const ORCHESTRATION_OUTCOME_HEAD_RE = /^(?:refused|failed|paused|cancelled)(?: · |$)/u;
function deliveryLabel(delivery: TuiMessage["delivery"]): string | undefined {
  switch (delivery) {
    case "waiting":
      return "waits";
    case "steering":
      return "Omega has it";
    case "restored":
      return "back in the box";
    case "refused":
      return "not sent";
    default:
      return undefined;
  }
}

function isRefusalOrOrchestrationProseCard(
  tool: { readonly name?: string | undefined },
  firstLine: string,
): boolean {
  return (
    GATE_REFUSAL_HEADLINE_RE.test(firstLine) ||
    (tool.name === ORCHESTRATION_OUTCOME_TOOL_NAME && ORCHESTRATION_OUTCOME_HEAD_RE.test(firstLine))
  );
}
