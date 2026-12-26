/**
 * The changes that `/diff` found, when they do not fit the window: the files, below them the first changed lines of the
 * chosen one. Enter or a click opens the whole file.
 */
import { nameOnScreen } from "../../terminal-text-sanitizer.js";
import { useMemo, useRef, useState } from "react";
import { Box, Text, useStdout, type DOMElement } from "ink";
import {
  changedFiles,
  diffRows,
  plainRows,
  stateColor,
  type ChangedFile,
  type DiffRow,
} from "../diff-rows.js";
import { useLiveState } from "../live-state.js";
import { diffFileStateLabel } from "../markdown-format.js";
import { parseMouseEvent, WHEEL_LINE_STEP } from "../mouse.js";
import { usePickerInput } from "../picker-input.js";
import { cells, count, plural } from "../step-words.js";
import { writeTtyControlSequence } from "../terminal-input.js";
import { clickedRow, CURSOR_REPORT_RE, type ClickTarget } from "../terminal-row.js";
import type { WithTheme } from "../types.js";
import { truncatePathMiddle } from "./SlashMenu.js";

/** What is compared when nothing else was asked for: the head does not name it. */
const USUAL = "working tree";
/** Rows of the view that are neither files nor changed lines. */
const OWN_ROWS = 6;
/** The changed lines of a file that are looked at for the few rows below the list. */
const PEEK_CHARS = 20_000;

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
  readonly onCopy: (text: string) => string;
}

export function DiffView({
  theme,
  diff,
  label,
  ofChat,
  columns,
  rows,
  onClose,
  onCopy,
}: DiffViewProps) {
  const { stdout } = useStdout();
  const files = useMemo(() => changedFiles(diff), [diff]);
  const isOne = files.length === 1;
  const [at, setAt, liveAt] = useLiveState(0);
  /** The first row that is shown of the open file. */
  const [from, setFrom, liveFrom] = useLiveState<number | undefined>(isOne ? 0 : undefined);
  const [said, setSaid] = useState<string | undefined>(undefined);
  const listRef = useRef<DOMElement | null>(null);
  const pendingClick = useRef<ClickTarget | undefined>(undefined);

  const width = Math.max(20, columns - 1);
  const room = Math.max(4, rows - OWN_ROWS);
  const listRows = Math.min(files.length, Math.max(2, Math.floor(room / 3)));
  const openRows = room + 1;
  const file = files[at]!;
  const isOpen = from !== undefined;
  const all = useMemo(() => {
    if (!isOpen) return [];
    const rows = diffRows([file], width - 2, ofChat?.hasNumbers === false);
    return ofChat === undefined ? rows : plainRows(rows);
  }, [file, isOpen, width, ofChat]);
  const peek = useMemo(
    () => diffRows([{ ...file, text: file.text.slice(0, PEEK_CHARS) }], width - 2),
    [file, width],
  );
  const topOf = (chosen: number): number =>
    Math.min(Math.max(0, chosen - Math.floor(listRows / 2)), files.length - listRows);

  const choose = (to: number): void => setAt(Math.min(Math.max(0, to), files.length - 1));
  const scroll = (to: number): void =>
    setFrom(Math.min(Math.max(0, to), Math.max(0, all.length - openRows)));
  const click = (target: ClickTarget): void => {
    const line = clickedRow(listRef.current, target, stdout);
    if (line === undefined || liveFrom() !== undefined || line < 0 || line >= listRows) return;
    choose(topOf(liveAt()) + line);
    setFrom(0);
  };

  usePickerInput((ch, key, pasted) => {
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
      // The terminal says where the cursor stands, and so where these rows are.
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
    if (ch === "c" && !key.ctrl) {
      setSaid(onCopy(files[liveAt()]!.text));
      return;
    }
    const closes = key.escape || ch === "q" || (key.return && start !== undefined);
    if ((key.ctrl && ch === "c") || (closes && (start === undefined || isOne))) {
      onClose();
      return "closed";
    }
    if (closes) setFrom(undefined);
    else if (key.return) setFrom(0);
  });

  if (from !== undefined) {
    const until = Math.min(from + openRows, all.length);
    const place =
      all.length > openRows
        ? `${count(from + 1)} to ${count(until)} of ${count(all.length)}`
        : undefined;
    return (
      <Box flexDirection="column" marginTop={1}>
        <FileRow
          theme={theme}
          file={file}
          lead=""
          width={width}
          {...(place === undefined ? {} : { end: place })}
        />
        <Text> </Text>
        <DiffLines theme={theme} rows={all.slice(from, until)} />
        <Text> </Text>
        <Keys
          theme={theme}
          width={width}
          forms={
            said !== undefined || until === all.length
              ? [said ?? "Esc back"]
              : [`Down shows ${plural(all.length - until, "more row")} · Esc back`, "Esc back"]
          }
        />
      </Box>
    );
  }
  const top = topOf(at);
  const peekRows = room - listRows;
  const added = files.reduce((sum, one) => sum + one.added, 0);
  const removed = files.reduce((sum, one) => sum + one.removed, 0);
  const isWhole = peek.length <= peekRows && file.text.length <= PEEK_CHARS;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text wrap="truncate-end" color={theme.text}>
        {`Changes · ${count(at + 1)} of ${plural(files.length, "file")} · +${count(added)} −${count(removed)}${label === USUAL ? "" : ` · ${label}`}`}
      </Text>
      <Text> </Text>
      <Box flexDirection="column" ref={listRef}>
        {files.slice(top, top + listRows).map((one, index) => (
          <FileRow
            key={top + index}
            theme={theme}
            file={one}
            lead={top + index === at ? "❯ " : "  "}
            width={width}
            isMuted={top + index !== at}
          />
        ))}
      </Box>
      <Text> </Text>
      <Box flexDirection="column" height={peekRows}>
        <DiffLines theme={theme} rows={peek.slice(0, peekRows)} />
      </Box>
      <Text> </Text>
      <Keys
        theme={theme}
        width={width}
        forms={said !== undefined ? [said] : [isWhole ? "Esc back" : "Enter opens · Esc back"]}
      />
    </Box>
  );
}

function FileRow({
  theme,
  file,
  lead,
  width,
  end,
  isMuted = false,
}: WithTheme & {
  readonly file: ChangedFile;
  readonly lead: string;
  readonly width: number;
  readonly end?: string;
  readonly isMuted?: boolean;
}) {
  const word = diffFileStateLabel(file.state).verb.toLowerCase().padEnd(9);
  const [added, removed] = [` +${count(file.added)}`, ` −${count(file.removed)}`];
  const right = end === undefined ? "" : `   ${end}`;
  const nameRoom = Math.max(8, width - cells(`${lead}${word}${added}${removed}${right}`) - 1);
  const name = truncatePathMiddle(
    nameOnScreen(file.oldPath === undefined ? file.path : `${file.oldPath} → ${file.path}`),
    nameRoom,
  );
  return (
    <Text wrap="truncate-end" color={isMuted ? theme.muted : theme.text} bold={!isMuted}>
      <Text color={theme.accent}>{lead}</Text>
      <Text color={stateColor(theme, file.state)}>{word}</Text>
      {name}
      {" ".repeat(Math.max(0, nameRoom - cells(name)))}
      <Text color={theme.success}>{added}</Text>
      <Text color={theme.danger}>{removed}</Text>
      {right}
    </Text>
  );
}

/** Changed lines with their numbers, as in the card in the chat. */
export function DiffLines({
  theme,
  rows,
  indent = 2,
}: WithTheme & { readonly rows: readonly DiffRow[]; readonly indent?: number }) {
  const color = (kind: DiffRow["kind"]): string =>
    kind === "add"
      ? theme.success
      : kind === "del"
        ? theme.danger
        : kind === "hunk"
          ? theme.accent
          : theme.muted;
  return rows.map((row, index) => (
    <Text key={index} wrap="truncate-end">
      {" ".repeat(indent)}
      {row.kind === "file" ? null : <Text color={theme.dim}>{`${row.numbers}  `}</Text>}
      <Text color={color(row.kind)} bold={row.kind === "file" || row.kind === "hunk"}>
        {row.text || " "}
      </Text>
    </Text>
  ));
}

function Keys({
  theme,
  width,
  forms,
}: WithTheme & { readonly width: number; readonly forms: readonly string[] }) {
  const text = forms.find((form) => cells(form) <= width - 2) ?? forms.at(-1)!;
  return <Text color={theme.muted} wrap="truncate-end">{`  ${text}`}</Text>;
}
