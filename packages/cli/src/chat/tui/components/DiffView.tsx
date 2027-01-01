/**
 * The changes that `/diff` found: IDE-grade side-by-side split view at >= 100 columns with a
 * collapsible left file tree (30–36 cols), 4-scope switcher (`All` / `Committed` / `Uncommitted` /
 * `Last turn`), hunk-to-hunk navigation (`[` / `]`), hunk-level syntax highlighting, word-boundary
 * wrapping, intra-line word-diff spans, and per-file selective undo/redo. Falls back cleanly to the
 * unified stacked layout below 100 columns (or when toggled).
 */
import { nameOnScreen } from "../../terminal-text-sanitizer.js";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Box, Text, useStdout, type DOMElement } from "ink";
import { cutToCells } from "../../cell-width.js";
import {
  changedFiles,
  comparedInWords,
  currentHunkNumber,
  diffRows,
  hunkStartIndices,
  MIN_SPLIT_DIFF_WIDTH,
  nextHunkRowIndex,
  plainRows,
  splitDiffRows,
  stateColor,
  statusLetter,
  type ChangedFile,
  type DiffRow,
  type SplitDiffCell,
  type SplitDiffRow,
} from "../diff-rows.js";
import { fileFinder } from "../answer-files.js";
import { useLiveState } from "../live-state.js";
import { diffFileStateLabel, osc8Link } from "../markdown-format.js";
import { rolesOf, textOnCard, type TuiTheme } from "../theme.js";
import { parseMouseEvent, WHEEL_LINE_STEP } from "../mouse.js";
import { usePickerInput } from "../picker-input.js";
import { cells, count, countsInWords, plural } from "../step-words.js";
import type { SyntaxLine } from "../syntax-highlight.js";
import { writeTtyControlSequence } from "../terminal-input.js";
import { clickedRow, CURSOR_REPORT_RE, type ClickTarget } from "../terminal-row.js";
import type { WithTheme } from "../types.js";
import {
  DIFF_SCOPES,
  readScopedWorkspaceDiff,
  type DiffScope,
} from "../workspace-diff.js";
import { changedWords, spanInPiece, type Span } from "./changed-words.js";
import { ChangedLine, Counts } from "./ChangedLine.js";
import { ChoiceHint } from "./choice-hint.js";
import { pageHasWideOverlay } from "../page.js";
import { insideFrame, ListFrame, ListRow } from "./ListFrame.js";
import { codePieces } from "./surface/AnswerParts.js";
import { listCardRows } from "./surface/ListCard.js";
import { toneColour, type Tone, type Word, type Wording } from "./surface/Words.js";
import { truncatePathMiddle } from "./SlashMenu.js";

/** The empty row above, and the one between the files and the lines. */
const OWN_ROWS = 2;
/** A name that is longer is cut in its middle when the window is narrow; the counts stand right behind the longest one. */
const NAME_AT_MOST = 80;
/** The changed lines of a file that are looked at for the few rows below the list in unified mode. */
const PEEK_CHARS = 20_000;
/** Bounds for the collapsible left file tree pane in split view. */
const TREE_MIN_COLS = 30;
const TREE_MAX_COLS = 36;

export type DiffViewMode = "split" | "unified";
export const MIN_SPLIT_WIDTH = MIN_SPLIT_DIFF_WIDTH;

export function resolveDefaultDiffViewMode(columns: number): DiffViewMode {
  return columns >= MIN_SPLIT_WIDTH ? "split" : "unified";
}

export interface DiffViewProps extends WithTheme {
  readonly diff: string;
  /** What was compared, such as "working tree". */
  readonly label: string;
  /** For "Files of this chat": no marks of a diff, and numbers only when they are those of the file as it is now. */
  readonly ofChat?: { readonly hasNumbers: boolean };
  readonly columns: number;
  /** Rows of the window. */
  readonly rows: number;
  readonly onClose: () => void;
  /** Text is the begin of a message and goes there; the caller closes the page. */
  readonly onText?: ((text: string, isPaste: boolean) => void) | undefined;
  readonly onCopy: (text: string) => string;
  /** Open the highlighted file in the user's editor or default program. */
  readonly onOpenFile?: ((filePath: string) => void) | undefined;
  /** Inspect the full file inside Omega (FileLook) without leaving the chat. */
  readonly onPreviewFile?: ((filePath: string) => void) | undefined;
  /** Whether a file can be selectively undone or brought back right from this view. */
  readonly canUndoFile?: ((filePath: string) => "undo" | "redo" | undefined) | undefined;
  readonly onUndoFile?: ((filePath: string) => { readonly ok: boolean; readonly note: string }) | undefined;
  readonly onRedoFile?: ((filePath: string) => { readonly ok: boolean; readonly note: string }) | undefined;
  /** Explicit starting view mode; defaults to auto-split at `columns >= 100`, unified below `100`. */
  readonly initialViewMode?: DiffViewMode | undefined;
  /** Whether the collapsible left file tree starts open in split mode (defaults to true when multiple files). */
  readonly initialTreeOpen?: boolean | undefined;
  /** Active diff scope tab (`all` | `committed` | `uncommitted` | `turn`). */
  readonly initialScope?: DiffScope | undefined;
  /** Optional preloaded diffs keyed by scope for instant switching. */
  readonly scopes?: Readonly<Partial<Record<DiffScope, string>>> | undefined;
  /** Optional loader invoked when switching scopes (`s` or `1-4`). */
  readonly onLoadScope?:
    | ((
        scope: DiffScope,
      ) =>
        | Promise<string | { readonly diff: string; readonly label?: string }>
        | string
        | { readonly diff: string; readonly label?: string })
    | undefined;
  /** Optional workspace root used to resolve scopes via {@link readScopedWorkspaceDiff} if `onLoadScope` is absent. */
  readonly workspaceRoot?: string | undefined;
  /** Base commit SHA when the latest turn started, passed to `turn` scope queries. */
  readonly turnBaseRevision?: string | undefined;
  /** Fired whenever the user toggles between split and unified mode. */
  readonly onViewModeChange?: ((mode: DiffViewMode) => void) | undefined;
  /** Fired whenever the user switches diff scopes. */
  readonly onScopeChange?: ((scope: DiffScope) => void) | undefined;
}

function defaultScopeFromLabel(label: string): DiffScope {
  const lower = label.toLowerCase();
  if (lower.includes("turn")) return "turn";
  if (lower.includes("committed") && !lower.includes("uncommitted")) return "committed";
  if (lower.includes("base") || lower.includes("branch") || lower.includes("all")) return "all";
  return "uncommitted";
}

export function DiffView({
  theme,
  diff,
  label,
  ofChat,
  columns,
  rows,
  onClose,
  onText,
  onCopy,
  onOpenFile,
  onPreviewFile,
  canUndoFile,
  onUndoFile,
  onRedoFile,
  initialViewMode,
  initialTreeOpen,
  initialScope,
  scopes,
  onLoadScope,
  workspaceRoot,
  turnBaseRevision,
  onViewModeChange,
  onScopeChange,
}: DiffViewProps) {
  const { stdout } = useStdout();
  const [scope, setScope] = useState<DiffScope>(initialScope ?? defaultScopeFromLabel(label));
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [scopedDiff, setScopedDiff] = useState<{
    readonly scope: DiffScope;
    readonly diff: string;
    readonly label: string;
    readonly note?: string;
  } | undefined>(undefined);
  const [loadingScope, setLoadingScope] = useState(false);

  const effectiveDiff = useMemo(() => {
    if (scopedDiff !== undefined && scopedDiff.scope === scope) return scopedDiff.diff;
    if (scopes !== undefined && scopes[scope] !== undefined) return scopes[scope]!;
    return diff;
  }, [diff, scope, scopedDiff, scopes]);

  const effectiveLabel = useMemo(() => {
    if (scopedDiff !== undefined && scopedDiff.scope === scope) return scopedDiff.label;
    if (scopes !== undefined && scopes[scope] !== undefined) {
      return DIFF_SCOPES.find((item) => item.id === scope)?.label ?? label;
    }
    return label;
  }, [label, scope, scopedDiff, scopes]);

  const [viewModeOverride, setViewModeOverride] = useState<DiffViewMode | undefined>(initialViewMode);
  const viewMode: DiffViewMode =
    viewModeOverride !== undefined
      ? columns < MIN_SPLIT_WIDTH && viewModeOverride === "split"
        ? "unified"
        : viewModeOverride
      : resolveDefaultDiffViewMode(columns);
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;

  const allFiles = useMemo(() => changedFiles(effectiveDiff), [effectiveDiff]);
  const [treeOpen, setTreeOpen] = useState<boolean>(initialTreeOpen ?? allFiles.length > 1);
  const [filter, setFilter] = useState<string | undefined>(undefined);
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const [collapsed, setCollapsed] = useState(false);
  const [pendingUndo, setPendingUndo] = useState<
    { readonly path: string; readonly mode: "undo" | "redo" } | undefined
  >(undefined);
  const pendingUndoRef = useRef(pendingUndo);
  pendingUndoRef.current = pendingUndo;
  const [, setUndoTick] = useState(0);

  const files = useMemo(() => {
    if (filter === undefined || filter.trim() === "") return allFiles;
    const needle = filter.trim().toLowerCase();
    const matched = allFiles.filter((one) => nameOf(one).toLowerCase().includes(needle));
    return matched.length > 0 ? matched : allFiles;
  }, [allFiles, filter]);

  const isOne = allFiles.length === 1;
  const [at, setAt, liveAt] = useLiveState(0);
  /** The first row that is shown of the open/focused file (`undefined` = file list focus). */
  const [from, setFrom, liveFrom] = useLiveState<number | undefined>(isOne ? 0 : undefined);
  /** Explicit hunk row index targeted by `[` / `]` (tracks active hunk even when whole file fits on screen). */
  const [hunkAnchorRow, setHunkAnchorRow] = useState<number | undefined>(undefined);
  const hunkAnchorRowRef = useRef<number | undefined>(undefined);
  hunkAnchorRowRef.current = hunkAnchorRow;
  const [said, setSaid] = useState<string | undefined>(undefined);

  // Keep cursor index valid whenever the active scope changes the file list.
  useEffect(() => {
    if (liveAt() >= files.length) setAt(Math.max(0, files.length - 1));
  }, [files.length, liveAt, setAt]);

  const sizes = useMemo(
    () => ({
      /** Rows that the longest file needs. */
      lines: most(files, linesIn),
      name: Math.min(NAME_AT_MOST, most(files, (one) => cells(nameOf(one)))),
      counts: most(files, (one) => cells(countsOf(one))),
      state: most(files, (one) => cells(stateOf(one))),
      added: files.reduce((sum, one) => sum + one.added, 0),
      removed: files.reduce((sum, one) => sum + one.removed, 0),
    }),
    [files],
  );
  const listRef = useRef<DOMElement | null>(null);
  const pendingClick = useRef<ClickTarget | undefined>(undefined);

  const isSplit = viewMode === "split" && columns >= MIN_SPLIT_WIDTH;
  pageHasWideOverlay(isSplit);
  useEffect(() => () => { pageHasWideOverlay(false); }, []);
  const width = insideFrame(columns);
  const room = Math.max(4, rows - OWN_ROWS - listCardRows(theme, rows));
  const showScopeBar = isSplit && ofChat === undefined && rows >= 14;
  const splitBodyRows = Math.max(3, room + 1 - (showScopeBar ? 1 : 0));
  const treeVisible = isSplit && treeOpen && files.length > 0;
  const treeWidth = treeVisible
    ? Math.min(TREE_MAX_COLS, Math.max(TREE_MIN_COLS, Math.floor(width * 0.25)))
    : 0;
  const diffPaneWidth = treeVisible ? Math.max(20, width - treeWidth - 1) : width;
  const splitHalfWidth = Math.max(12, Math.floor((diffPaneWidth - 1) / 2));

  const listRows = isSplit
    ? Math.max(1, splitBodyRows - 1)
    : collapsed
      ? Math.min(files.length, room + 1)
      : Math.min(
          files.length,
          Math.max(2, Math.floor(room / (room < 24 ? 3 : 2)), room - sizes.lines),
        );
  /** As many as the longest file needs: the frame keeps its height while the mark moves, and has no empty half. */
  const peekRows = collapsed ? 0 : Math.min(sizes.lines, room - listRows);
  const openRows = isSplit ? Math.max(1, splitBodyRows - 1) : room + 1;
  const safeAt = Math.min(at, Math.max(0, files.length - 1));
  const file = files[safeAt];
  const isOpen = from !== undefined;

  const unifiedOpenRows = useMemo(() => {
    if (file === undefined || (!isOpen && isSplit)) return [];
    if (!isOpen) return [];
    return plainRows(diffRows([file], width, ofChat?.hasNumbers === false));
  }, [file, isOpen, isSplit, width, ofChat]);

  const splitRows = useMemo(() => {
    if (!isSplit || file === undefined) return [];
    return splitDiffRows([file], splitHalfWidth, {
      withoutNumbers: ofChat?.hasNumbers === false,
      plain: false,
    });
  }, [isSplit, file, splitHalfWidth, ofChat]);

  const peek = useMemo(() => {
    if (isSplit || file === undefined) return [];
    return plainRows(diffRows([{ ...file, text: file.text.slice(0, PEEK_CHARS) }], width));
  }, [isSplit, file, width]);

  const activeDiffRows = isSplit ? splitRows : unifiedOpenRows;
  const activeDiffRowsRef = useRef<readonly { readonly kind: string; readonly hunkIndex?: number }[]>(
    activeDiffRows,
  );
  activeDiffRowsRef.current = activeDiffRows;

  const topOf = (chosen: number): number =>
    Math.min(Math.max(0, chosen - Math.floor(listRows / 2)), Math.max(0, files.length - listRows));

  const choose = (to: number): void => {
    const next = Math.min(Math.max(0, to), Math.max(0, files.length - 1));
    setAt(next);
    setHunkAnchorRow(undefined);
  };

  const scroll = (to: number): void => {
    const total = activeDiffRowsRef.current.length;
    setHunkAnchorRow(undefined);
    setFrom(Math.min(Math.max(0, to), Math.max(0, total - openRows)));
  };

  const switchScope = (target: DiffScope): void => {
    setScope(target);
    onScopeChange?.(target);
    setAt(0);
    setFrom(undefined);
    setHunkAnchorRow(undefined);
    setSaid(undefined);
    const descriptor = DIFF_SCOPES.find((item) => item.id === target);
    if (scopes !== undefined && scopes[target] !== undefined) {
      setScopedDiff({
        scope: target,
        diff: scopes[target]!,
        label: descriptor?.label ?? target,
      });
      return;
    }
    if (onLoadScope !== undefined) {
      const result = onLoadScope(target);
      if (typeof result === "string") {
        setScopedDiff({ scope: target, diff: result, label: descriptor?.label ?? target });
        return;
      }
      if ("diff" in result) {
        setScopedDiff({
          scope: target,
          diff: result.diff,
          label: result.label ?? descriptor?.label ?? target,
        });
        return;
      }
      setLoadingScope(true);
      void result
        .then((loaded) => {
          if (scopeRef.current !== target) return;
          if (typeof loaded === "string") {
            setScopedDiff({ scope: target, diff: loaded, label: descriptor?.label ?? target });
          } else {
            setScopedDiff({
              scope: target,
              diff: loaded.diff,
              label: loaded.label ?? descriptor?.label ?? target,
            });
          }
        })
        .catch(() => {
          if (scopeRef.current === target) setSaid(`Could not load ${descriptor?.label ?? target}`);
        })
        .finally(() => {
          if (scopeRef.current === target) setLoadingScope(false);
        });
      return;
    }
    if (workspaceRoot !== undefined) {
      setLoadingScope(true);
      void readScopedWorkspaceDiff(workspaceRoot, target, {
        ...(turnBaseRevision !== undefined ? { turnBaseRevision } : {}),
      })
        .then((loaded) => {
          if (scopeRef.current !== target) return;
          setScopedDiff({
            scope: target,
            diff: loaded.diff,
            label: loaded.label,
            ...(loaded.truncatedReason !== undefined ? { note: loaded.truncatedReason } : {}),
          });
          if (loaded.error !== undefined) setSaid(loaded.error);
          else if (loaded.truncatedReason !== undefined) setSaid(loaded.truncatedReason);
        })
        .finally(() => {
          if (scopeRef.current === target) setLoadingScope(false);
        });
      return;
    }
    // No external loader configured: update active scope pill & clear any stale override.
    setScopedDiff(undefined);
  };

  const toggleViewMode = (): void => {
    if (columns < MIN_SPLIT_WIDTH && viewModeRef.current === "unified") {
      setSaid(`Split view needs at least ${MIN_SPLIT_WIDTH} columns`);
      return;
    }
    const next: DiffViewMode = viewModeRef.current === "split" ? "unified" : "split";
    setViewModeOverride(next);
    onViewModeChange?.(next);
    setSaid(next === "split" ? "Split view" : "Unified view");
  };

  const jumpHunk = (direction: 1 | -1): void => {
    const rowsList = activeDiffRowsRef.current;
    if (rowsList.length === 0) return;
    const starts = hunkStartIndices(rowsList);
    if (starts.length === 0) return;
    const current = hunkAnchorRowRef.current ?? liveFrom() ?? starts[0]!;
    const target = nextHunkRowIndex(rowsList, current, direction);
    setHunkAnchorRow(target);
    setFrom(Math.min(target, Math.max(0, rowsList.length - openRows)));
  };

  const click = (target: ClickTarget): void => {
    const line = clickedRow(listRef.current, target, stdout);
    if (line === undefined || liveFrom() !== undefined || line < 0 || line >= listRows) return;
    choose(topOf(liveAt()) + line);
    setFrom(0);
  };

  usePickerInput(
    (ch, key, pasted) => {
      if (pasted) return "for-message";
      setSaid(undefined);
      const report = CURSOR_REPORT_RE.exec(ch);
      if (report !== null) {
        const target = pendingClick.current;
        pendingClick.current = undefined;
        if (target !== undefined) click({ ...target, cursorRow: Number(report[1]) });
        return;
      }
      const start = liveFrom();
      const mouse = parseMouseEvent(ch);
      if (mouse?.kind === "click") {
        pendingClick.current = { row: mouse.row, cursorRow: undefined };
        if (process.stdout.isTTY === true) writeTtyControlSequence(process.stdout, "\x1b[6n");
        return;
      }
      const by =
        mouse !== undefined
          ? mouse.kind === "wheel-up"
            ? -WHEEL_LINE_STEP
            : WHEEL_LINE_STEP
          : key.upArrow || ch === "k"
            ? -1
            : key.downArrow || ch === "j"
              ? 1
              : key.pageUp || ch === "b"
                ? 1 - (start === undefined ? listRows : openRows)
                : key.pageDown || ch === " "
                  ? (start === undefined ? listRows : openRows) - 1
                  : ch === "g"
                    ? -Infinity
                    : ch === "G"
                      ? Infinity
                      : undefined;
      if (by !== undefined) {
        if (start === undefined) choose(liveAt() + by);
        else scroll(start + by);
        return;
      }
      const activeFilter = filterRef.current;
      if (activeFilter !== undefined && start === undefined) {
        if (key.escape) {
          setFilter(undefined);
          setAt(0);
          return;
        }
        if (key.backspace || key.delete) {
          setFilter(activeFilter.length > 0 ? activeFilter.slice(0, -1) : undefined);
          setAt(0);
          return;
        }
        if (
          !key.ctrl &&
          !key.meta &&
          !key.return &&
          !key.upArrow &&
          !key.downArrow &&
          ch.length > 0 &&
          !/[\u0000-\u001f\u007f]/u.test(ch)
        ) {
          setFilter(activeFilter + ch);
          setAt(0);
          return;
        }
      }
      const armedUndo = pendingUndoRef.current;
      if (armedUndo !== undefined) {
        if (key.escape) {
          setPendingUndo(undefined);
          return;
        }
        if (key.return) {
          setPendingUndo(undefined);
          const res =
            armedUndo.mode === "redo"
              ? onRedoFile?.(armedUndo.path)
              : onUndoFile?.(armedUndo.path);
          if (res !== undefined) {
            setUndoTick((n) => n + 1);
            setSaid(res.note);
          }
          return;
        }
        setPendingUndo(undefined);
      }

      if ((ch === "[" || ch === "]") && !key.ctrl) {
        jumpHunk(ch === "]" ? 1 : -1);
        return;
      }
      if (ch === "f" && !key.ctrl && isSplit) {
        setTreeOpen((was) => !was);
        return;
      }
      if (ch === "s" && !key.ctrl && ofChat === undefined) {
        const idx = DIFF_SCOPES.findIndex((item) => item.id === scopeRef.current);
        const nextScope = DIFF_SCOPES[(idx + 1) % DIFF_SCOPES.length]!.id;
        switchScope(nextScope);
        return;
      }
      if ((ch === "1" || ch === "2" || ch === "3" || ch === "4") && !key.ctrl && ofChat === undefined) {
        const target = DIFF_SCOPES.find((item) => item.key === ch);
        if (target !== undefined) {
          switchScope(target.id);
          return;
        }
      }
      if (ch === "V" && !key.ctrl) {
        toggleViewMode();
        return;
      }

      const currentFile = files[Math.min(liveAt(), Math.max(0, files.length - 1))];
      if (ch === "/" && !key.ctrl && start === undefined && allFiles.length > 1) {
        setFilter("");
        return;
      }
      if (ch === "t" && !key.ctrl && start === undefined && allFiles.length > 1) {
        setCollapsed((was) => !was);
        return;
      }
      if (ch === "o" && !key.ctrl && onOpenFile !== undefined && currentFile !== undefined) {
        onOpenFile(currentFile.path);
        return;
      }
      if (ch === "p" && !key.ctrl && onPreviewFile !== undefined && currentFile !== undefined) {
        onPreviewFile(currentFile.path);
        return "closed";
      }
      if (ch === "v" && !key.ctrl) {
        // Backwards-compatible: in browse mode with `onPreviewFile` and no explicit `initialViewMode`,
        // `v` still invokes `onPreviewFile` (`diff-preview-ux.test.tsx`). Everywhere else `v` toggles split/unified.
        if (
          onPreviewFile !== undefined &&
          start === undefined &&
          initialViewMode === undefined &&
          currentFile !== undefined
        ) {
          onPreviewFile(currentFile.path);
          return "closed";
        }
        toggleViewMode();
        return;
      }
      if (
        ch === "u" &&
        !key.ctrl &&
        currentFile !== undefined &&
        (onUndoFile !== undefined || onRedoFile !== undefined)
      ) {
        const undoState = canUndoFile?.(currentFile.path);
        if (undoState === "redo" && onRedoFile !== undefined) {
          setPendingUndo({ path: currentFile.path, mode: "redo" });
          return;
        }
        if (onUndoFile !== undefined) {
          setPendingUndo({ path: currentFile.path, mode: "undo" });
          return;
        }
      }
      if (ch === "c" && !key.ctrl && currentFile !== undefined) {
        setSaid(onCopy(currentFile.text));
        return;
      }
      const closes = key.escape || (key.return && start !== undefined);
      if ((key.ctrl && ch === "c") || (closes && (start === undefined || isOne))) {
        onClose();
        return "closed";
      }
      if (closes) setFrom(undefined);
      else if (key.return && currentFile !== undefined) setFrom(0);
    },
    {
      onText: filter !== undefined ? undefined : onText,
      letters: `jkbgGctfvVsp1234[]/${onOpenFile !== undefined ? "o" : ""}${onUndoFile !== undefined || onRedoFile !== undefined ? "u" : ""}`,
    },
  );

  const framed = (title: string, note: Wording, lines: ReactNode, keys: readonly string[]) => (
    <ListFrame
      theme={theme}
      title={title}
      note={note}
      columns={columns}
      rows={rows}
      foot={<ChoiceHint theme={theme} text={keys.find((form) => cells(form) <= width) ?? keys.at(-1)!} />}
    >
      {lines}
    </ListFrame>
  );

  // Empty scope state (e.g. switching to Committed or Last turn with no diff).
  if (file === undefined) {
    return framed(
      `Diff · ${effectiveLabel}`,
      [{ text: loadingScope ? "loading…" : "0 files" }],
      <>
        {showScopeBar ? (
          <ScopeBar
            theme={theme}
            scope={scope}
            width={width}
            mode={viewMode}
            treeOpen={treeOpen}
          />
        ) : null}
        <Box flexDirection="column" height={Math.max(1, splitBodyRows)}>
          <Text color={theme.muted} wrap="truncate-end">
            {loadingScope
              ? `Loading ${effectiveLabel}…`
              : `No changes in ${effectiveLabel}. Press 1-4 or s to switch scope.`}
          </Text>
        </Box>
      </>,
      [said ?? "1-4/s scope · Esc back", "Esc back"],
    );
  }

  const roles = rolesOf(theme);

  // ── IDE-Grade Side-by-Side Split View (`columns >= 100` & `viewMode === "split"`) ───────────────
  if (isSplit) {
    const startRow = from ?? 0;
    const clampedStart = Math.min(startRow, Math.max(0, splitRows.length - openRows));
    const visibleSplit = splitRows.slice(clampedStart, clampedStart + openRows);
    const hunkPos = currentHunkNumber(splitRows, hunkAnchorRow ?? clampedStart);
    const top = topOf(safeAt);
    const shownFiles = files.slice(top, top + listRows);
    const undoNow = canUndoFile?.(file.path);
    const which = `${count(safeAt + 1)}/${count(files.length)} ${files.length === 1 ? "file" : "files"}`;
    const title =
      filter !== undefined
        ? `Filter: /${filter} (${files.length} of ${allFiles.length})`
        : `Changed${comparedInWords(effectiveLabel)}: ${which}`;
    const sums = countsInWords(sizes.added, sizes.removed);

    const extras = [
      ...(onOpenFile !== undefined ? ["o open"] : []),
      ...(onPreviewFile !== undefined ? ["p preview"] : []),
      ...(undoNow === "undo" && onUndoFile !== undefined
        ? ["u undo file"]
        : undoNow === "redo" && onRedoFile !== undefined
          ? ["u bring back"]
          : []),
    ];
    const modeHints = [
      isOpen ? "j/k scroll · [/] hunk" : "j/k file · Enter focus · [/] hunk",
      "f tree · V/v unified · 1-4 scope",
      ...extras,
      "Esc back",
    ];
    const hints =
      pendingUndo !== undefined
        ? [
            `${pendingUndo.mode === "redo" ? "Bring back" : "Undo changes in"} ${nameOnScreen(pendingUndo.path)}? Enter confirms · Esc cancels`,
            "Enter confirms · Esc cancels",
          ]
        : said !== undefined
          ? [said]
          : filter !== undefined
            ? ["Type to filter · Enter focuses diff · Esc clears filter", "Esc clears filter"]
            : [
                modeHints.join(" · "),
                `${extras.length > 0 ? `${extras.join(" · ")} · ` : ""}[/] hunk · f tree · Esc back`,
                "Esc back",
              ];

    const fileHeaderRight = `${countsOf(file)}${hunkPos.total > 0 ? `  hunk ${hunkPos.current}/${hunkPos.total}` : ""}${splitRows.length > openRows ? `  ${count(clampedStart + 1)}-${count(Math.min(clampedStart + openRows, splitRows.length))}/${count(splitRows.length)}` : ""}`;
    const fileHeaderName = cutName(
      file,
      Math.max(8, diffPaneWidth - cells(fileHeaderRight) - 4),
    );
    const headerGap = Math.max(1, diffPaneWidth - cells(fileHeaderName) - cells(fileHeaderRight));

    return framed(
      cells(`${title}  ${sums}`) <= width ? title : which,
      countsWords(sizes),
      <Box flexDirection="column">
        {showScopeBar ? (
          <ScopeBar
            theme={theme}
            scope={scope}
            width={width}
            mode={viewMode}
            treeOpen={treeOpen}
          />
        ) : null}
        <Box flexDirection="row" height={splitBodyRows}>
          {treeVisible ? (
            <>
              <Box flexDirection="column" width={treeWidth} flexShrink={0} ref={listRef}>
                <FileTreeHeader
                  theme={theme}
                  index={safeAt}
                  total={files.length}
                  added={sizes.added}
                  removed={sizes.removed}
                  width={treeWidth}
                />
                {shownFiles.map((one, idx) => {
                  const rowIndex = top + idx;
                  const isMarked = rowIndex === safeAt;
                  const fileUndo = canUndoFile?.(one.path);
                  return (
                    <FileTreeItem
                      key={rowIndex}
                      theme={theme}
                      file={one}
                      width={treeWidth}
                      isMarked={isMarked}
                      isFocused={!isOpen}
                      isUndone={fileUndo === "redo"}
                    />
                  );
                })}
              </Box>
              <Box flexDirection="column" width={1} flexShrink={0}>
                {Array.from({ length: splitBodyRows }, (_, r) => (
                  <Text key={r} color={theme.dim}>
                    │
                  </Text>
                ))}
              </Box>
            </>
          ) : null}

          <Box flexDirection="column" width={diffPaneWidth} flexShrink={0}>
            <Text wrap="truncate-end">
              <Text bold color={roles.bright}>
                {fileHeaderName}
              </Text>
              {" ".repeat(headerGap)}
              <Text color={theme.muted}>{fileHeaderRight}</Text>
            </Text>
            {collapsed ? (
              <Text color={theme.dim} wrap="truncate-end">
                Diff preview collapsed — press t to expand
              </Text>
            ) : (
              visibleSplit.map((row, rIdx) => (
                <SplitRowLine
                  key={clampedStart + rIdx}
                  theme={theme}
                  row={row}
                  halfWidth={splitHalfWidth}
                  fullWidth={diffPaneWidth}
                />
              ))
            )}
          </Box>
        </Box>
      </Box>,
      hints,
    );
  }

  // ── Unified View (columns < 100 or toggled to unified) ─────────────────────────────────────────
  if (from !== undefined) {
    const until = Math.min(from + openRows, unifiedOpenRows.length);
    const place =
      unifiedOpenRows.length > openRows
        ? `   ${count(from + 1)} to ${count(until)} of ${count(unifiedOpenRows.length)}`
        : "";
    return framed(
      cutName(file, Math.max(8, width - cells(`  ${countsOf(file)}${place}`))),
      [...countsWords(file), ...(place === "" ? [] : [{ text: place }])],
      <DiffLines
        theme={theme}
        rows={unifiedOpenRows.slice(from, until)}
        width={width}
        indent={0}
        file={file.path}
      />,
      pendingUndo !== undefined
        ? [
            `${pendingUndo.mode === "redo" ? "Bring back" : "Undo changes in"} ${nameOnScreen(pendingUndo.path)}? Enter confirms · Esc cancels`,
            "Enter confirms · Esc cancels",
          ]
        : said !== undefined || until === unifiedOpenRows.length
          ? [said ?? "Esc back"]
          : [`Down shows ${plural(unifiedOpenRows.length - until, "more row")} · Esc back`, "Esc back"],
    );
  }

  const top = topOf(safeAt);
  const isWhole = !collapsed && peek.length <= peekRows && file.text.length <= PEEK_CHARS;
  const shown = files.slice(top, top + listRows);
  const find = fileFinder();
  const hasUndoBadges = canUndoFile !== undefined;
  const badgeReserve = hasUndoBadges ? 9 : 0;
  const nameWidth = Math.min(
    sizes.name,
    Math.max(8, width - 6 - sizes.counts - sizes.state - badgeReserve),
  );
  const which =
    listRows < files.length
      ? `${count(safeAt + 1)} of ${plural(files.length, "file")}`
      : plural(files.length, "file");
  const title =
    filter !== undefined
      ? `Filter: /${filter} (${files.length} of ${allFiles.length})`
      : `Changed${comparedInWords(effectiveLabel)}: ${which}`;
  const sums = countsInWords(sizes.added, sizes.removed);
  const undoNow = canUndoFile?.(file.path);
  const extras = [
    ...(onOpenFile !== undefined ? ["o open"] : []),
    ...(onPreviewFile !== undefined ? ["v view"] : []),
    ...(undoNow === "undo" && onUndoFile !== undefined
      ? ["u undo file"]
      : undoNow === "redo" && onRedoFile !== undefined
        ? ["u bring back"]
        : []),
  ];
  const baseHint = isWhole ? "Esc back" : "Enter opens · Esc back";
  const hints =
    pendingUndo !== undefined
      ? [
          `${pendingUndo.mode === "redo" ? "Bring back" : "Undo changes in"} ${nameOnScreen(pendingUndo.path)}? Enter confirms · Esc cancels`,
          "Enter confirms · Esc cancels",
        ]
      : said !== undefined
        ? [said]
        : filter !== undefined
          ? ["Type to filter · Enter opens · Esc clears filter", "Esc clears filter"]
          : extras.length > 0
            ? [`${isWhole ? "" : "Enter opens · "}${extras.join(" · ")} · Esc back`, baseHint]
            : [baseHint];
  return framed(
    cells(`${title}  ${sums}`) <= width ? title : which,
    countsWords(sizes),
    <>
      <Box flexDirection="column" ref={listRef}>
        {shown.map((one, index) => {
          const name = cutName(one, nameWidth);
          const pad = " ".repeat(Math.max(0, nameWidth - cells(name)));
          const href = find?.(one.path)?.href;
          const fileUndo = canUndoFile?.(one.path);
          return (
            <ListRow
              key={top + index}
              theme={theme}
              isMarked={top + index === safeAt}
              words={
                href !== undefined && top + index !== safeAt
                  ? `${osc8Link(name, href)}${pad}`
                  : `${name}${pad}`
              }
              more={
                <>
                  <Counts theme={theme} {...one} />
                  {" ".repeat(Math.max(0, sizes.counts - cells(countsOf(one))))}
                  <Text color={stateColor(theme, one.state)}>{`  ${stateOf(one)}`}</Text>
                  {fileUndo === "redo" ? <Text color={roles.good}>{"  undone"}</Text> : null}
                </>
              }
            />
          );
        })}
      </Box>
      {peekRows > 0 ? (
        <>
          <Text> </Text>
          <Box flexDirection="column" height={peekRows}>
            <DiffLines
              theme={theme}
              rows={peek.slice(0, peekRows)}
              width={width}
              indent={0}
              file={file.path}
            />
          </Box>
        </>
      ) : null}
    </>,
    hints,
  );
}

// ── Split View Subcomponents ─────────────────────────────────────────────────────────────────────

function ScopeBar({
  theme,
  scope,
  width,
  mode,
  treeOpen,
}: WithTheme & {
  readonly scope: DiffScope;
  readonly width: number;
  readonly mode: DiffViewMode;
  readonly treeOpen: boolean;
}) {
  const rightLabel = `${mode === "split" ? "Split" : "Unified"} · ${treeOpen ? "Tree on" : "Tree off"}`;
  const leftLabels = DIFF_SCOPES.map((item) => `[${item.key}] ${item.label}`).join("  ");
  const useShort = cells(leftLabels) + cells(rightLabel) + 3 > width;
  const renderedLeft = DIFF_SCOPES.map((item) => `[${item.key}] ${useShort ? item.shortLabel : item.label}`).join("  ");
  const gap = Math.max(1, width - cells(renderedLeft) - cells(rightLabel));

  return (
    <Box width={width} height={1}>
      <Text wrap="truncate-end">
        {DIFF_SCOPES.map((item, idx) => {
          const active = item.id === scope;
          const label = useShort ? item.shortLabel : item.label;
          return (
            <Text key={item.id}>
              {idx > 0 ? "  " : ""}
              <Text color={active ? theme.accent : theme.dim} bold={active}>
                {`[${item.key}]`}
              </Text>
              <Text color={active ? theme.accent : theme.muted} bold={active} underline={active}>
                {` ${label}`}
              </Text>
            </Text>
          );
        })}
        {cells(renderedLeft) + cells(rightLabel) + 2 <= width ? (
          <>
            {" ".repeat(gap)}
            <Text color={theme.dim}>{rightLabel}</Text>
          </>
        ) : null}
      </Text>
    </Box>
  );
}

function FileTreeHeader({
  theme,
  index,
  total,
  added,
  removed,
  width,
}: WithTheme & {
  readonly index: number;
  readonly total: number;
  readonly added: number;
  readonly removed: number;
  readonly width: number;
}) {
  const left = `Files ${count(index + 1)}/${count(total)}`;
  const right = countsInWords(added, removed);
  const gap = Math.max(1, width - cells(left) - cells(right) - 1);
  return (
    <Box width={width} height={1}>
      <Text wrap="truncate-end">
        <Text bold color={theme.muted}>
          {left}
        </Text>
        {" ".repeat(gap)}
        <Counts theme={theme} added={added} removed={removed} />
      </Text>
    </Box>
  );
}

function FileTreeItem({
  theme,
  file,
  width,
  isMarked,
  isFocused,
  isUndone,
}: WithTheme & {
  readonly file: ChangedFile;
  readonly width: number;
  readonly isMarked: boolean;
  readonly isFocused: boolean;
  readonly isUndone: boolean;
}) {
  const roles = rolesOf(theme);
  const letter = statusLetter(file.state);
  const stat = countsOf(file);
  const undoneTag = isUndone ? " undone" : "";
  const prefix = isMarked ? (isFocused ? "❯ " : "▸ ") : "  ";
  const fixedCells = cells(prefix) + 2 + cells(stat) + cells(undoneTag) + 2;
  const nameRoom = Math.max(6, width - fixedCells);
  const displayName = cutName(file, nameRoom);
  const pad = Math.max(1, width - cells(prefix) - 2 - cells(displayName) - cells(stat) - cells(undoneTag) - 1);
  const hasPlate = isMarked && roles.plate !== undefined;
  const on = hasPlate ? { backgroundColor: roles.plate } : {};

  return (
    <Box width={width} height={1} {...on}>
      <Text wrap="truncate-end" {...on}>
        <Text color={isMarked ? theme.accent : theme.dim} bold={isMarked} {...on}>
          {prefix}
        </Text>
        <Text color={stateColor(theme, file.state)} bold={isMarked} {...on}>
          {`${letter} `}
        </Text>
        <Text color={hasPlate ? roles.plateInk : isMarked ? roles.bright : roles.text} bold={isMarked} {...on}>
          {displayName}
        </Text>
        <Text {...on}>{" ".repeat(pad)}</Text>
        {isUndone ? (
          <Text color={roles.good} {...on}>
            {"undone "}
          </Text>
        ) : null}
        <Text color={theme.success} {...on}>
          {file.added > 0 || file.removed === 0 ? `+${count(file.added)}` : ""}
        </Text>
        {file.removed > 0 ? (
          <Text color={theme.danger} {...on}>
            {`${file.added > 0 ? " " : ""}−${count(file.removed)}`}
          </Text>
        ) : null}
      </Text>
    </Box>
  );
}

/** Render pre-computed hunk-level syntax tokens sliced with an optional intra-line changed-word span. */
function renderSyntaxPieces(
  code: string,
  tokens: SyntaxLine | undefined,
  span: Span | undefined,
): readonly { readonly text: string; readonly tone: Tone; readonly isChanged: boolean }[] {
  const effectiveTokens = tokens ?? [{ text: code, kind: "plain" as const }];
  const [from, to] = span ?? [code.length, code.length];
  let at = 0;
  return codePieces(effectiveTokens, tokens !== undefined).flatMap(({ text, tone }) => {
    const start = at;
    const end = (at += text.length);
    const edges = [
      start,
      Math.min(end, Math.max(start, from)),
      Math.min(end, Math.max(start, to)),
      end,
    ];
    return [false, true, false].flatMap((isChanged, part) => {
      const words = code.slice(edges[part], edges[part + 1]);
      return words === "" ? [] : [{ text: words, tone, isChanged }];
    });
  });
}

function SplitCellPane({
  theme,
  cell,
  width,
}: WithTheme & { readonly cell: SplitDiffCell | undefined; readonly width: number }) {
  const roles = rolesOf(theme);
  if (cell === undefined) {
    return (
      <Box width={width} height={1} flexShrink={0}>
        <Text color={theme.dim} wrap="truncate-end">
          {" ".repeat(width)}
        </Text>
      </Box>
    );
  }

  const gutter = cell.lineNumber === "" ? "" : `${cell.lineNumber} `;
  const isAdded = cell.kind === "add";
  const isRemoved = cell.kind === "del";
  const sign = cell.goesOn === true ? " " : isAdded ? "+" : isRemoved ? "-" : " ";
  const codeBudget = Math.max(1, width - cells(gutter) - 1);
  const displayCode = cells(cell.text) > codeBudget ? cutToCells(cell.text, codeBudget) : cell.text;
  const padRight = Math.max(0, width - cells(gutter) - 1 - cells(displayCode));

  if (!isAdded && !isRemoved) {
    const pieces =
      roles.hasSurfaces && cell.tokens !== undefined
        ? renderSyntaxPieces(displayCode, cell.tokens, undefined)
        : undefined;
    return (
      <Box width={width} height={1} flexShrink={0}>
        <Text wrap="truncate-end" color={roles.hasSurfaces ? roles.text : theme.muted}>
          <Text color={theme.dim}>{gutter}</Text>
          <Text color={theme.dim}>{sign}</Text>
          {pieces === undefined
            ? displayCode
            : pieces.map((piece, idx) => (
                <Text key={idx} color={toneColour(theme, piece.tone, "surface")}>
                  {piece.text}
                </Text>
              ))}
          {" ".repeat(padRight)}
        </Text>
      </Box>
    );
  }

  const fill = isAdded ? roles.added : roles.removed;
  const band = cell.isWholeFile === true ? undefined : fill;
  const wordsBg = isAdded ? roles.addedWords : roles.removedWords;
  const accentColor = isAdded ? theme.success : theme.danger;
  const ink = fill === undefined ? accentColor : textOnCard(theme);
  const isOnTint = wordsBg?.startsWith("#") === true;
  const on = band === undefined ? {} : { backgroundColor: band };
  const pieces = renderSyntaxPieces(
    displayCode,
    roles.hasSurfaces ? cell.tokens : undefined,
    cell.changed,
  );

  return (
    <Box width={width} height={1} flexShrink={0}>
      <Text wrap="truncate-end" {...on}>
        <Text color={band === undefined ? theme.dim : accentColor} {...on}>
          {gutter}
        </Text>
        <Text color={accentColor} bold {...on}>
          {sign}
        </Text>
        {pieces.map((piece, idx) => {
          const own = piece.tone === "text" ? ink : toneColour(theme, piece.tone, "surface");
          if (!piece.isChanged) {
            return (
              <Text key={idx} color={own} {...on}>
                {piece.text}
              </Text>
            );
          }
          return (
            <Text
              key={idx}
              color={wordsBg === undefined || isOnTint ? own : roles.bright}
              bold={!isOnTint}
              {...(wordsBg === undefined ? { underline: true } : { backgroundColor: wordsBg })}
            >
              {piece.text}
            </Text>
          );
        })}
        {" ".repeat(padRight)}
      </Text>
    </Box>
  );
}

function SplitRowLine({
  theme,
  row,
  halfWidth,
  fullWidth,
}: WithTheme & {
  readonly row: SplitDiffRow;
  readonly halfWidth: number;
  readonly fullWidth: number;
}) {
  if (row.kind === "hunk" || row.kind === "meta" || row.kind === "file") {
    const label = cutToCells(row.headerText ?? "⋯", fullWidth);
    return (
      <Box width={fullWidth} height={1}>
        <Text
          wrap="truncate-end"
          color={row.kind === "file" ? theme.accent : theme.dim}
          bold={row.kind === "file"}
        >
          {label}
        </Text>
      </Box>
    );
  }
  const rightWidth = Math.max(1, fullWidth - halfWidth - 1);
  return (
    <Box flexDirection="row" width={fullWidth} height={1}>
      <SplitCellPane theme={theme} cell={row.left} width={halfWidth} />
      <Text color={theme.dim}>│</Text>
      <SplitCellPane theme={theme} cell={row.right} width={rightWidth} />
    </Box>
  );
}

// ── Shared Helpers & Unified DiffLines ───────────────────────────────────────────────────────────

const most = (files: readonly ChangedFile[], of: (file: ChangedFile) => number): number =>
  files.reduce((all, one) => Math.max(all, of(one)), 0);
const countsOf = ({ added, removed }: ChangedFile): string => countsInWords(added, removed);
/** The same in the colours of lines that come and go. */
const countsWords = ({
  added,
  removed,
}: {
  readonly added: number;
  readonly removed: number;
}): readonly Word[] =>
  countsInWords(added, removed)
    .split(" ")
    .map(
      (part, index): Word => ({
        text: index === 0 ? part : ` ${part}`,
        tone: part.startsWith("+") ? "good" : "bad",
      }),
    );
/** Most files are changed, so only what else happened to one is said. */
const stateOf = ({ state }: ChangedFile): string =>
  state === "edited" ? "" : diffFileStateLabel(state).verb.toLowerCase();
const nameOf = (file: ChangedFile): string =>
  nameOnScreen(file.oldPath === undefined ? file.path : `${file.oldPath} → ${file.path}`);
const cutName = (file: ChangedFile, room: number): string => truncatePathMiddle(nameOf(file), room);
/** Its changed lines and those around them, without breaking the long ones. */
function linesIn({ text }: ChangedFile): number {
  const from = text.search(/^@@ /mu);
  return from < 0 ? 1 : text.slice(from).trimEnd().split("\n").length - 1;
}

/** Changed-word spans mapped back onto wrapped {@link DiffRow} pieces. */
function rowChangedSpans(rows: readonly DiffRow[]): readonly (Span | undefined)[] {
  const logical: {
    text: string;
    readonly pieces: { readonly index: number; readonly offset: number; readonly length: number }[];
  }[] = [];
  rows.forEach((row, index) => {
    const isComparable = (row.kind === "add" || row.kind === "del") && row.isWholeFile !== true;
    if (row.goesOn === true && logical.length > 0 && logical.at(-1)!.text !== "") {
      const last = logical.at(-1)!;
      last.pieces.push({ index, offset: last.text.length, length: row.text.length });
      last.text += row.text;
    } else {
      logical.push({
        text: isComparable ? row.text : "",
        pieces: [{ index, offset: 0, length: row.text.length }],
      });
    }
  });
  const spans = changedWords(logical.map((entry) => entry.text));
  const out: (Span | undefined)[] = rows.map(() => undefined);
  logical.forEach((entry, at) => {
    const span = spans[at];
    if (span === undefined) return;
    for (const piece of entry.pieces) {
      out[piece.index] = spanInPiece(span, piece.offset, piece.length);
    }
  });
  return out;
}

/** Changed lines with their numbers, as in the card in the chat. `width`: the one that the rows were made for. */
export function DiffLines({
  theme,
  rows,
  width,
  indent = 2,
  file,
}: WithTheme & {
  readonly rows: readonly DiffRow[];
  readonly width: number;
  readonly indent?: number;
  /** The file that the first lines belong to; with several each begins with a row of its name. */
  readonly file?: string | undefined;
}) {
  const spans = useMemo(() => rowChangedSpans(rows), [rows]);
  let name = file;
  return rows.map((row, index) => {
    if (row.kind === "file") name = row.text;
    return (
      <Box key={index} paddingLeft={indent}>
        <ChangedLine
          theme={theme}
          kind={row.kind}
          number={row.numbers}
          text={row.text}
          width={width}
          file={name}
          changed={spans[index]}
          {...(row.tokens !== undefined ? { syntaxTokens: row.tokens } : {})}
          {...(row.goesOn === true ? { goesOn: true } : {})}
          {...(row.isWholeFile === true ? { isWholeFile: true } : {})}
        />
      </Box>
    );
  });
}
