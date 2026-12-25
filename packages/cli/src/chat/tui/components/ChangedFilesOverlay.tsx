import { Box, Text } from "ink";
import { useEffect, useMemo } from "react";
import { formatResourceBytes } from "../../process-resource-usage.js";
import { printableLine } from "../../terminal-text-sanitizer.js";
import {
  findChangedFile,
  OPENED_FILE_BYTES,
  type ChangedFile,
  type ChangedFiles,
} from "../changed-files.js";
import { useLiveState } from "../live-state.js";
import { elideMiddle, terminalDisplayWidth } from "../markdown-format.js";
import { parseMouseEvent, WHEEL_LINE_STEP } from "../mouse.js";
import { usePickerInput } from "../picker-input.js";
import type { WithTheme } from "../types.js";
import { modelPickerWindow } from "./model-picker-window.js";

export interface ChangedFilesOverlayProps extends WithTheme {
  readonly changed: ChangedFiles;
  readonly columns: number;
  /** The rows of the terminal. */
  readonly rows: number;
  readonly onClose: () => void;
}

/** The file on the screen: its text by the place where each line starts, or what there is to say instead. */
type OpenedFile =
  | { readonly file: ChangedFile; readonly lineStarts: readonly number[] }
  | { readonly file: ChangedFile; readonly note: string };

const clamp = (value: number, max: number): number => Math.max(0, Math.min(value, max));

/** `/diff`: the changed files with their counts. Enter opens the diff of one, Esc goes back. */
export function ChangedFilesOverlay({
  theme,
  changed,
  columns,
  rows,
  onClose,
}: ChangedFilesOverlayProps) {
  const { files, path: asked } = changed;
  // The border and the padding on each side; the rows around the list, with the status lines below it.
  const width = Math.max(16, Math.floor(columns) - 4);
  const room = Math.max(3, Math.floor(rows) - 9);
  const page = Math.max(1, room - 1);
  const found = asked === undefined ? -1 : findChangedFile(files, asked);
  const [selected, setSelected, liveSelected] = useLiveState(Math.max(0, found));
  const [opened, setOpened, liveOpened] = useLiveState<OpenedFile | undefined>(undefined);
  const [top, setTop] = useLiveState(0);
  const [left, setLeft] = useLiveState(0);

  /** A long diff begins at its first change; the lines of git above it are one key away. */
  const showDiff = (file: ChangedFile): void => {
    const lineStarts = lineStartsOf(file.diff);
    const firstChange = lineStarts.indexOf(file.diff.indexOf("\n@@") + 1);
    setTop(clamp(firstChange, Math.max(0, lineStarts.length - room)));
    setOpened({ file, lineStarts });
  };
  const openFile = (file: ChangedFile | undefined): void => {
    if (file === undefined) return;
    setTop(0);
    setLeft(0);
    if (file.unreadBytes === undefined) {
      showDiff(file);
      return;
    }
    const reading: OpenedFile = { file, note: "reading the file…" };
    setOpened(reading);
    // The answer counts only while the person still waits for it.
    const waits = (): boolean => liveOpened() === reading;
    changed.open(file).then(
      (read) => {
        if (waits()) showDiff(read);
      },
      (error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        if (waits()) setOpened({ file, note: `could not read this file: ${reason}` });
      },
    );
  };
  useEffect(() => {
    openFile(files[found]);
  }, []);

  const lineStarts = opened !== undefined && "lineStarts" in opened ? opened.lineStarts : [];
  const shownLines =
    opened === undefined
      ? []
      : lineStarts.slice(top, top + room).map((start, index) => {
          const end = (lineStarts[top + index + 1] ?? opened.file.diff.length + 1) - 1;
          return { start, text: drawnLine(opened.file.diff.slice(start, end), left + 2 * width) };
        });
  const longest = shownLines.reduce((most, line) => Math.max(most, line.text.length), 0);

  usePickerInput((ch, key) => {
    const mouse = parseMouseEvent(ch);
    if (mouse !== undefined && mouse.kind !== "wheel-up" && mouse.kind !== "wheel-down") return;
    if (key.ctrl && ch !== "c") return;
    if (key.ctrl) {
      onClose();
      return "closed";
    }
    const file = liveOpened();
    if (key.escape || ch === "q") {
      if (file === undefined) {
        onClose();
        return "closed";
      }
      setOpened(undefined);
      return;
    }
    if (key.return) {
      if (file === undefined) openFile(files[liveSelected()]);
      return;
    }
    const wheel = mouse === undefined ? 0 : mouse.kind === "wheel-up" ? -1 : 1;
    const by =
      wheel !== 0
        ? wheel * WHEEL_LINE_STEP
        : key.upArrow || ch === "k"
          ? -1
          : key.downArrow || ch === "j"
            ? 1
            : key.pageUp || ch === "b"
              ? -page
              : key.pageDown || ch === " " || ch === "f"
                ? page
                : ch === "g"
                  ? -Infinity
                  : ch === "G"
                    ? Infinity
                    : 0;
    if (file === undefined) {
      if (by !== 0) setSelected((index) => clamp(index + by, files.length - 1));
      return;
    }
    const total = "lineStarts" in file ? file.lineStarts.length : 0;
    if (by !== 0) setTop((line) => clamp(line + by, Math.max(0, total - room)));
    const half = Math.floor(width / 2);
    if (key.leftArrow) setLeft((cells) => Math.max(0, cells - half));
    if (key.rightArrow) setLeft((cells) => (longest > cells + width ? cells + half : cells));
  });

  const countWidth = useMemo(
    () => files.reduce((most, file) => Math.max(most, countOf(file).length), 0),
    [files],
  );
  const { start, count } = modelPickerWindow(files.length, selected, room, 0);
  const firstHunk = opened === undefined ? -1 : opened.file.diff.indexOf("\n@@");
  const lineTone = (at: number, text: string): { color: string; bold?: boolean } => {
    if (firstHunk < 0 || at <= firstHunk) return { color: theme.dim };
    if (text.startsWith("+")) return { color: theme.success };
    if (text.startsWith("-")) return { color: theme.danger };
    return text.startsWith("@@")
      ? { color: theme.accentBright, bold: true }
      : { color: theme.text };
  };

  return (
    <Box
      width={Math.max(1, Math.floor(columns))}
      borderStyle="round"
      borderColor={theme.glow}
      backgroundColor={theme.panel}
      flexDirection="column"
      paddingX={1}
    >
      {opened === undefined ? (
        <>
          <Text
            bold
            color={theme.accent}
            wrap="truncate-end"
          >{`changed files · ${files.length}`}</Text>
          <Text color={theme.muted} wrap="truncate-end">
            {asked !== undefined && found < 0
              ? `none of them is ${printableLine(asked)}, so here is the whole list`
              : " "}
          </Text>
          {files.slice(start, start + count).map((file, offset) => {
            const active = start + offset === selected;
            const before = `${active ? "▸" : " "} ${countOf(file).padEnd(countWidth)}  `;
            const after = file.isNew ? " (new)" : "";
            const name = elideMiddle(
              printableLine(file.path),
              Math.max(8, width - terminalDisplayWidth(before) - after.length),
            );
            return (
              <Text
                key={`${start + offset}`}
                inverse={active}
                color={active ? theme.accentBright : theme.text}
                wrap="truncate-end"
              >
                {`${before}${name}${after}`}
              </Text>
            );
          })}
          <Text color={theme.dim} wrap="truncate-end">
            {`${start + 1}–${start + count} of ${files.length} · ↑/↓ choose · enter open · esc close`}
          </Text>
        </>
      ) : (
        <>
          <Text bold color={theme.accent} wrap="truncate-end">
            {elideMiddle(printableLine(opened.file.path), width)}
          </Text>
          <Text color={theme.muted} wrap="truncate-end">
            {`${countOf(opened.file)}${opened.file.isNew ? " · new file" : ""}${
              opened.file.cutFromBytes === undefined
                ? ""
                : ` · the first ${formatResourceBytes(OPENED_FILE_BYTES)} of ${formatResourceBytes(opened.file.cutFromBytes)}`
            }`}
          </Text>
          {"note" in opened ? <Text color={theme.text}>{printableLine(opened.note)}</Text> : null}
          {shownLines.map((line) => (
            <Text key={line.start} {...lineTone(line.start, line.text)} wrap="truncate-end">
              {line.text.slice(left) || " "}
            </Text>
          ))}
          <Text color={theme.dim} wrap="truncate-end">
            {`${
              lineStarts.length === 0
                ? ""
                : `lines ${top + 1}–${Math.min(lineStarts.length, top + room)} of ${lineStarts.length} · ↑/↓ PgUp/PgDn g/G${longest > width ? " ←/→" : ""} · `
            }esc back`}
          </Text>
        </>
      )}
    </Box>
  );
}

/** `+12 -3`, or the size of a file that is read only when it is opened. */
function countOf(file: ChangedFile): string {
  if (file.unreadBytes !== undefined) return formatResourceBytes(file.unreadBytes);
  return file.isBinary ? "binary" : `+${file.additions} -${file.deletions}`;
}

/** Where each line of a text starts. An opened file has millions of them, too many for a string each. */
function lineStartsOf(text: string): readonly number[] {
  const starts: number[] = [];
  for (let at = 0; at >= 0 && at <= text.length; ) {
    starts.push(at);
    const newline = text.indexOf("\n", at);
    if (newline < 0) break;
    at = newline + 1;
  }
  return starts;
}

/** The start of a line as the terminal can draw it: spaces for a tab, codes for what cannot be seen. */
function drawnLine(line: string, most: number): string {
  const text = line.endsWith("\r") ? line.slice(0, -1) : line;
  return printableLine(text.slice(0, most).replaceAll("\t", "    "));
}
