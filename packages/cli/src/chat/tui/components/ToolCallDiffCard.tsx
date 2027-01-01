/**
 * ToolCallDiffCard — crisp inline diff card with word-boundary line wrapping, hunk-level syntax
 * highlighting (multi-line comments & template literals preserved), aligned line-number gutters,
 * ANSI-16-safe subtle `+`/`-` tinting, clean `+N -M · filename` header badges, and `▸`/`▾` accordion collapse.
 *
 * Uses ONLY existing `TuiTheme` keys, `page.ts` helpers, and Menlo-safe BMP glyphs (`▎`, `─`, `▸`, `▾`, `•`, `→`).
 */
import { memo } from "react";
import { Box, Text } from "ink";
import { insideMargins } from "../page.js";
import type { DiffFileState, DiffSummary } from "../markdown-format.js";
import type { SyntaxKind } from "../syntax-highlight.js";
import {
  diffLineTintBackground,
  formatDiffCardPreview,
  type DiffCardFilePreview,
  type DiffCardRow,
} from "../tool-diff-evidence.js";
import type { TuiTheme } from "../theme.js";
import type { WithTheme } from "../types.js";

export interface ToolCallDiffCardProps extends WithTheme {
  /** Unified diff payload (`diff --git ...` or `--- / +++`). */
  readonly diff: string;
  /** Terminal width in columns. Default 100. */
  readonly columns?: number;
  /** Optional authoritative file/line summary (useful when diff text is truncated). */
  readonly diffSummary?: DiffSummary;
  /** Max visual diff rows shown per file before folding. Default 16. */
  readonly maxLines?: number;
  /** Omit line-number gutter when line numbers do not correspond to current file. */
  readonly withoutNumbers?: boolean;
  /** Collapsed-by-default accordion state (`▸` compact 1-line summary vs `▾` expanded word-wrapped diff). */
  readonly collapsed?: boolean;
  /** Terminal color depth (defaults to truecolor; `< 256` disables background tint for ANSI-16 safety). */
  readonly colorDepth?: number;
  /** Hint shown on overflow or collapsed summary. Default `Ctrl+O full diff`. */
  readonly expandHint?: string;
}

function stateVerb(state: DiffFileState): string {
  switch (state) {
    case "added":
      return "Added";
    case "deleted":
      return "Deleted";
    case "renamed":
      return "Renamed";
    default:
      return "Edited";
  }
}

function stateTone(state: DiffFileState, theme: TuiTheme): string {
  switch (state) {
    case "added":
      return theme.success;
    case "deleted":
      return theme.danger;
    case "renamed":
      return theme.highlight;
    default:
      return theme.accent;
  }
}

function syntaxColor(kind: SyntaxKind, fallback: string, theme: TuiTheme): string {
  switch (kind) {
    case "keyword":
      return theme.highlight;
    case "string":
      return theme.success;
    case "number":
      return theme.warn;
    case "comment":
      return theme.dim;
    case "function":
    case "type":
    case "builtin":
      return theme.accent;
    default:
      return fallback;
  }
}

function DiffRowLine({
  theme,
  row,
  railColor,
  colorDepth,
}: WithTheme & {
  readonly row: DiffCardRow;
  readonly railColor: string;
  readonly colorDepth: number;
}) {
  if (row.kind === "hunk") {
    const pad = row.lineNo.length > 0 ? `${row.lineNo}   ` : "  ";
    return (
      <Text wrap="truncate-end">
        <Text color={railColor}>{"▎ "}</Text>
        <Text color={theme.dim}>{`${pad}${row.text}`}</Text>
      </Text>
    );
  }
  const isAdd = row.kind === "add";
  const isDel = row.kind === "del";
  const bg = isAdd || isDel ? diffLineTintBackground(row.kind, theme, { colorDepth }) : undefined;
  const signColor = isAdd ? theme.success : isDel ? theme.danger : theme.dim;
  const baseTextColor =
    bg !== undefined ? theme.text : isAdd ? theme.success : isDel ? theme.danger : theme.muted;
  const gutter = row.lineNo.length > 0 ? `${row.lineNo} ` : "";
  const bgProp = bg !== undefined ? { backgroundColor: bg } : {};

  return (
    <Text wrap="truncate-end">
      <Text color={railColor}>{"▎ "}</Text>
      {gutter.length > 0 ? (
        <Text color={theme.dim} {...bgProp}>
          {gutter}
        </Text>
      ) : null}
      <Text color={signColor} bold={!row.continuation && (isAdd || isDel)} {...bgProp}>
        {row.sign}
      </Text>
      {row.syntaxTokens !== undefined && row.syntaxTokens.length > 0 ? (
        row.syntaxTokens.map((tok, i) => (
          <Text key={i} color={syntaxColor(tok.kind, baseTextColor, theme)} {...bgProp}>
            {tok.text}
          </Text>
        ))
      ) : (
        <Text color={baseTextColor} {...bgProp}>
          {row.text}
        </Text>
      )}
    </Text>
  );
}

function FileDiffBlock({
  theme,
  file,
  collapsed,
  expandHint,
  ruleWidth,
  colorDepth,
}: WithTheme & {
  readonly file: DiffCardFilePreview;
  readonly collapsed: boolean;
  readonly expandHint: string;
  readonly ruleWidth: number;
  readonly colorDepth: number;
}) {
  const railColor = stateTone(file.state, theme);
  const label =
    file.oldPath !== undefined && file.oldPath !== file.path
      ? `${file.oldPath} → ${file.path}`
      : file.path;
  const chevron = collapsed ? "▸" : "▾";
  const rule = "─".repeat(Math.max(8, Math.min(ruleWidth, 72)));

  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
        <Text color={railColor} bold>
          {"▎ "}
        </Text>
        <Text color={theme.dim}>{`${chevron} `}</Text>
        <Text color={railColor} bold>
          {stateVerb(file.state)}
        </Text>
        <Text color={theme.dim}>{" · "}</Text>
        <Text color={theme.success} bold>{`+${file.added}`}</Text>
        <Text> </Text>
        <Text color={file.removed > 0 ? theme.danger : theme.dim} bold={file.removed > 0}>
          {`-${file.removed}`}
        </Text>
        <Text color={theme.dim}>{" · "}</Text>
        <Text color={theme.text} bold>
          {label}
        </Text>
        {collapsed ? <Text color={theme.dim}>{` · ${expandHint}`}</Text> : null}
      </Text>
      {collapsed ? null : (
        <>
          <Text wrap="truncate-end">
            <Text color={theme.border}>{"▎ "}</Text>
            <Text color={theme.border}>{rule}</Text>
          </Text>
          {file.rows.map((row, idx) => (
            <DiffRowLine
              key={idx}
              theme={theme}
              row={row}
              railColor={theme.border}
              colorDepth={colorDepth}
            />
          ))}
          {file.hiddenRows > 0 ? (
            <Text wrap="truncate-end">
              <Text color={theme.border}>{"▎ "}</Text>
              <Text color={theme.dim}>
                {`${" ".repeat(file.digits > 0 ? file.digits + 3 : 2)}• +${file.hiddenRows} more line${file.hiddenRows === 1 ? "" : "s"} · ${expandHint}`}
              </Text>
            </Text>
          ) : null}
        </>
      )}
    </Box>
  );
}

export const ToolCallDiffCard = memo(function ToolCallDiffCard({
  theme,
  diff,
  columns = 100,
  diffSummary,
  maxLines = 16,
  withoutNumbers = false,
  collapsed = false,
  colorDepth = 16_777_216,
  expandHint = "Ctrl+O full diff",
}: ToolCallDiffCardProps) {
  const usable = Math.max(32, insideMargins(columns) - 2);
  const preview = formatDiffCardPreview(diff, {
    width: usable,
    maxLines,
    withoutNumbers,
    ...(diffSummary !== undefined ? { diffSummary } : {}),
  });
  if (preview.files.length === 0) return null;

  return (
    <Box flexDirection="column">
      {preview.files.map((file, idx) => (
        <Box key={`${file.path}-${idx}`} flexDirection="column" marginTop={idx === 0 ? 0 : 1}>
          <FileDiffBlock
            theme={theme}
            file={file}
            collapsed={collapsed}
            expandHint={expandHint}
            ruleWidth={usable}
            colorDepth={colorDepth}
          />
        </Box>
      ))}
    </Box>
  );
});
