/**
 * All steps of the chat (Ctrl+O, `/steps`), at any time, also while the agent works. The list opens on the newest step
 * and follows the work until somebody goes up; from then on no row moves. The chosen step shows the end of its output,
 * Enter or a click opens all of it. Only the rows in the window are read from the {@link StepSource}.
 */
import { useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { Box, Text, useStdout, type DOMElement } from "ink";
import { sanitizeExternalTerminalText } from "../../terminal-text-sanitizer.js";
import { useLiveState } from "../live-state.js";
import { parseMouseEvent, WHEEL_LINE_STEP } from "../mouse.js";
import { filterChunkText, usePickerInput } from "../picker-input.js";
import type { StepRow, StepSource } from "../step-source.js";
import {
  cells,
  clockTime,
  count,
  fit,
  lastLines,
  linesOf,
  longTime,
  plural,
  spread,
} from "../step-words.js";
import { writeTtyControlSequence } from "../terminal-input.js";
import { clickedRow, CURSOR_REPORT_RE, type ClickTarget } from "../terminal-row.js";
import type { WithTheme } from "../types.js";

/** What `/steps …` asks for. */
export type StepsRequest =
  | { readonly kind: "all" }
  | { readonly kind: "failed" }
  | { readonly kind: "step"; readonly n: number }
  | { readonly kind: "words"; readonly words: string };

export function stepsRequest(args: string): StepsRequest {
  const text = args.trim();
  if (text === "") return { kind: "all" };
  if (/^failed$/iu.test(text)) return { kind: "failed" };
  const n = /^#?(\d[\d,]*)$/u.exec(text)?.[1];
  return n === undefined
    ? { kind: "words", words: text }
    : { kind: "step", n: Number(n.replaceAll(",", "")) };
}

export interface StepsViewProps extends WithTheme {
  readonly source: StepSource;
  /** Called when a step came or ended, so that the list is drawn anew. */
  readonly subscribe: (listener: () => void) => () => void;
  readonly version: () => unknown;
  readonly request: StepsRequest;
  /** The agent works right now. */
  readonly working: boolean;
  /** Details are saved as open (`/verbose`): the first row says how to close them. */
  readonly allOpen: boolean;
  readonly columns: number;
  /** Rows of the window. */
  readonly rows: number;
  readonly onClose: () => void;
  readonly onCopy: (text: string) => string;
  /** Tab: the board of agents, while a team works. */
  readonly onAgents?: () => void;
}

interface Place {
  /** The row at the top, by its place in the chat; undefined while the list follows the newest step. */
  readonly top: number | undefined;
  readonly chosen: number | undefined;
}

export function StepsView({
  theme,
  source,
  subscribe,
  version,
  request,
  working,
  allOpen,
  columns,
  rows,
  onClose,
  onCopy,
  onAgents,
}: StepsViewProps) {
  useSyncExternalStore(subscribe, version);
  const [, again] = useReducer((n: number) => n + 1, 0);
  const { stdout } = useStdout();
  const [onlyFailed, setOnlyFailed, liveOnlyFailed] = useLiveState(request.kind === "failed");
  const [place, setPlace, livePlace] = useLiveState<Place>({
    top: undefined,
    chosen: working ? undefined : newestStep(source),
  });
  const [draft, setDraft, liveDraft] = useLiveState<string | undefined>(undefined);
  const [found, setFound, liveFound] = useLiveState<
    | { readonly words: string; readonly rows: readonly StepRow[]; readonly done: boolean }
    | undefined
  >(undefined);
  const [opened, setOpened, liveOpened] = useLiveState<
    { readonly row: StepRow; readonly from: number } | undefined
  >(undefined);
  const [said, setSaid] = useState<string | undefined>(undefined);
  /** Steps counted when the list was left standing: "7 new steps below". */
  const [stoodAt, setStoodAt] = useState(0);
  const listRef = useRef<DOMElement | null>(null);
  const pendingClick = useRef<ClickTarget | undefined>(undefined);
  const search = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => search.current?.abort(), []);

  const width = Math.max(20, columns - 1);
  const tailRows = rows >= 20 ? 3 : 0;
  const listRows = Math.max(3, rows - (tailRows > 0 ? 13 : 9));

  // ── what is in the list ─────────────────────────────────────────────────────────────────────────────────────────────
  const size = (): number => liveFound()?.rows.length ?? source.size(liveOnlyFailed());
  const page = (from: number, n: number): readonly StepRow[] =>
    liveFound()?.rows.slice(from, from + n) ?? source.page(from, n, liveOnlyFailed());
  /** Where a row stands now; the next one when it is no longer kept. */
  const indexOf = (seq: number): number => {
    let low = 0;
    let high = size();
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((page(middle, 1)[0]?.seq ?? Number.MAX_SAFE_INTEGER) < seq) low = middle + 1;
      else high = middle;
    }
    return Math.min(low, Math.max(0, size() - 1));
  };
  const topIndex = (at: Place): number => {
    const last = Math.max(0, size() - listRows);
    return at.top === undefined ? last : Math.min(indexOf(at.top), last);
  };
  const chosenIndex = (at: Place): number =>
    at.chosen === undefined ? Math.max(0, size() - 1) : indexOf(at.chosen);
  const choose = (index: number): void => {
    const n = size();
    if (n === 0) return;
    const at = Math.min(Math.max(0, index), n - 1);
    if (at === n - 1) {
      setPlace({ top: undefined, chosen: undefined });
      return;
    }
    const before = livePlace();
    const top = Math.min(Math.max(topIndex(before), at - listRows + 1), at);
    if (before.top === undefined) setStoodAt(source.total());
    setPlace({ top: page(top, 1)[0]?.seq, chosen: page(at, 1)[0]?.seq });
  };
  const chosenRow = (): StepRow | undefined => page(chosenIndex(livePlace()), 1)[0];

  // ── searching ───────────────────────────────────────────────────────────────────────────────────────────────────────
  const endSearch = (): void => {
    const row = chosenRow();
    search.current?.abort();
    search.current = undefined;
    setFound(undefined);
    if (row !== undefined) goTo(row.seq);
  };
  const goTo = (seq: number): void => choose(indexOf(seq));
  const find = (words: string): void => {
    const wanted = stepsRequest(words);
    if (wanted.kind === "all") return endSearch();
    if (wanted.kind === "step") {
      const all = source.page(0, Number.MAX_SAFE_INTEGER, false);
      const hit = all.find((row) => row.n === wanted.n);
      setFound(undefined);
      setOnlyFailed(false);
      if (hit !== undefined) goTo(hit.seq);
      setSaid(
        hit !== undefined
          ? undefined
          : wanted.n > source.total()
            ? `There is no step ${count(wanted.n)} yet.`
            : `Step ${count(wanted.n)} is counted, not kept.`,
      );
      return;
    }
    const text = words.trim();
    search.current?.abort();
    const own = new AbortController();
    search.current = own;
    setOnlyFailed(false);
    setPlace({ top: undefined, chosen: undefined });
    setFound({ words: text, rows: [], done: false });
    void source.find(text, own.signal).then((hits) => {
      if (own.signal.aborted) return;
      setFound({ words: text, rows: hits, done: true });
    });
  };
  useEffect(() => {
    if (request.kind === "step") find(String(request.n));
    if (request.kind === "words") find(request.words);
  }, [request]);

  // ── one step, opened ────────────────────────────────────────────────────────────────────────────────────────────────
  const openedLines = useMemo(
    () => (opened === undefined ? [] : wholeStep(opened.row, source.output(opened.row), width - 2)),
    [opened?.row, width],
  );
  const openRows = Math.max(3, rows - 8);
  const open = (row: StepRow | undefined): void => {
    if (row !== undefined) setOpened({ row, from: 0 });
  };
  const scroll = (to: (from: number) => number): void => {
    const now = liveOpened();
    if (now === undefined) return;
    setOpened({
      row: now.row,
      from: Math.min(Math.max(0, to(now.from)), Math.max(0, openedLines.length - openRows)),
    });
  };

  const click = (target: ClickTarget): void => {
    const line = clickedRow(listRef.current, target, stdout);
    if (line === undefined) return;
    if (liveOpened() !== undefined) return setOpened(undefined);
    const at = topIndex(livePlace()) + line;
    if (line < 0 || line >= listRows || at >= size()) return;
    choose(at);
    open(page(at, 1)[0]);
  };

  usePickerInput((ch, key, pasted) => {
    setSaid(undefined);
    if (pasted) {
      const text = liveDraft() === undefined ? undefined : filterChunkText(ch);
      if (text !== undefined) setDraft((now) => (now ?? "") + text);
      return;
    }
    const report = CURSOR_REPORT_RE.exec(ch);
    if (report !== null) {
      const target = pendingClick.current;
      pendingClick.current = undefined;
      if (target !== undefined) click({ ...target, cursorRow: Number(report[1]) });
      return;
    }
    if (key.ctrl && (ch === "c" || ch === "o")) {
      onClose();
      return "closed";
    }
    const mouse = parseMouseEvent(ch);
    if (mouse !== undefined) {
      if (mouse.kind === "click") {
        pendingClick.current = { row: mouse.row, cursorRow: undefined };
        // The terminal says where the cursor stands, and so where these rows are.
        if (process.stdout.isTTY === true) writeTtyControlSequence(process.stdout, "\x1b[6n");
        return;
      }
      const by = mouse.kind === "wheel-up" ? -WHEEL_LINE_STEP : WHEEL_LINE_STEP;
      if (liveOpened() !== undefined) scroll((from) => from + by);
      else choose(chosenIndex(livePlace()) + by);
      return;
    }
    const typed = liveDraft();
    if (typed !== undefined) {
      if (key.return) {
        setDraft(undefined);
        find(typed);
      } else if (key.escape) setDraft(undefined);
      else if (key.backspace || key.delete) setDraft(typed.slice(0, -1));
      else if (ch.length > 0 && !key.ctrl && !key.meta && ch >= " ") setDraft(typed + ch);
      return;
    }
    if (liveOpened() !== undefined) {
      if (key.escape || key.return || ch === "q") setOpened(undefined);
      else if (key.upArrow || ch === "k") scroll((from) => from - 1);
      else if (key.downArrow || ch === "j") scroll((from) => from + 1);
      else if (key.pageUp || ch === "b") scroll((from) => from - openRows + 1);
      else if (key.pageDown || ch === " ") scroll((from) => from + openRows - 1);
      else if (ch === "g") scroll(() => 0);
      else if (ch === "G") scroll(() => openedLines.length);
      else if (ch === "c") copy(liveOpened()!.row);
      return;
    }
    const at = chosenIndex(livePlace());
    if (key.escape && liveFound() !== undefined) endSearch();
    else if (key.escape && liveOnlyFailed()) showFailed(false);
    else if (key.escape || ch === "q") {
      onClose();
      return "closed";
    } else if (key.tab && onAgents !== undefined) {
      onAgents();
      return "closed";
    } else if (key.return) open(chosenRow());
    else if (key.upArrow || ch === "k" || ch === "N") choose(at - 1);
    else if (key.downArrow || ch === "j" || ch === "n") choose(at + 1);
    else if (key.pageUp || ch === "b") choose(at - listRows + 1);
    else if (key.pageDown || ch === " ") choose(at + listRows - 1);
    else if (ch === "g") choose(0);
    else if (ch === "G") choose(size() - 1);
    else if (ch === "/") setDraft("");
    else if (ch === "f") showFailed(!liveOnlyFailed());
    else if (ch === "c") copy(chosenRow());
    again();
  });
  const showFailed = (on: boolean): void => {
    const row = chosenRow();
    search.current?.abort();
    setFound(undefined);
    setOnlyFailed(on);
    if (row === undefined || on) setPlace({ top: undefined, chosen: undefined });
    else goTo(row.seq);
  };
  const copy = (row: StepRow | undefined): void => {
    if (row === undefined) return;
    const output = source.output(row);
    setSaid(onCopy(output === undefined || output === "" ? row.what : output));
  };

  // ── drawing ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  if (opened !== undefined) {
    const { row, from } = opened;
    const shown = openedLines.slice(from, from + openRows);
    const until = Math.min(from + openRows, openedLines.length);
    const title = `${row.n === undefined ? "" : `Step ${count(row.n)} · `}${row.word}${row.right[0] === undefined ? "" : ` · ${row.right[0]}`}`;
    const keys =
      openedLines.length > openRows
        ? `Up Down scroll, ${count(from + 1)} to ${count(until)} of ${count(openedLines.length)} · g first · G last · `
        : "";
    return (
      <Box flexDirection="column" marginTop={1} ref={listRef}>
        <Title theme={theme} text={spread(title, "Esc back", width - 2)} />
        <Text> </Text>
        {shown.map((line, index) => (
          <Text
            key={index}
            wrap="truncate-end"
            color={from + index === 0 ? theme.accent : theme.text}
          >{`  ${line === "" ? " " : line}`}</Text>
        ))}
        <Text> </Text>
        <Text
          color={theme.muted}
          wrap="truncate-end"
        >{`  ${said ?? firstThatFits([`${keys}c copies · Enter closes`, "c copies · Enter closes"], width - 2)}`}</Text>
      </Box>
    );
  }
  const n = size();
  const top = topIndex(place);
  const at = chosenIndex(place);
  const shown = page(top, listRows);
  const chosen = page(at, 1)[0];
  const newer = place.top === undefined ? 0 : source.total() - stoodAt;
  const tail = tailRows === 0 || chosen === undefined ? [] : endOf(chosen, source, tailRows);
  return (
    <Box flexDirection="column" marginTop={1}>
      <Title
        theme={theme}
        text={spread(
          `All steps   ${count(source.total())}${working ? ", still working" : ""}`,
          "Esc back",
          width - 2,
        )}
      />
      <Text color={theme.muted} wrap="truncate-end">
        {`  ${fit(headline({ draft, found, onlyFailed, source, allOpen, agents: onAgents !== undefined, width: width - 2 }), width - 2)}`}
      </Text>
      <Text> </Text>
      <Box flexDirection="column" ref={listRef}>
        {n === 0 ? (
          <Text
            color={theme.muted}
          >{`  ${found === undefined ? (onlyFailed ? "No step failed." : "No step yet.") : found.done ? "Nothing found." : "Searching …"}`}</Text>
        ) : (
          shown.map((row, index) => (
            <ListRow
              key={row.seq}
              theme={theme}
              row={row}
              chosen={top + index === at}
              width={width}
              numbers={count(source.total()).length}
            />
          ))
        )}
      </Box>
      {tailRows === 0 ? null : (
        <>
          <Text
            color={theme.dim}
            wrap="truncate-end"
          >{`  ${"─".repeat(Math.max(1, width - 2))}`}</Text>
          {Array.from({ length: tailRows }, (_, index) => (
            <Text key={index} color={theme.muted} wrap="truncate-end">
              {tail[index] === undefined ? " " : `      ${fit(tail[index]!, width - 6)}`}
            </Text>
          ))}
        </>
      )}
      <Text
        color={theme.muted}
        wrap="truncate-end"
      >{`  ${said ?? keyRow(newer, chosen, source, width - 2)}`}</Text>
    </Box>
  );
}

/** The newest step when something was said after it; the list then opens on the step, not on the remark. */
function newestStep(source: StepSource): number | undefined {
  const end = source.page(Math.max(0, source.size(false) - 50), 50, false);
  const at = end.map((row) => row.n !== undefined).lastIndexOf(true);
  return at < 0 || at === end.length - 1 ? undefined : end[at]!.seq;
}

function Title({ theme, text }: WithTheme & { readonly text: string }) {
  return (
    <Text wrap="truncate-end" color={theme.text}>
      <Text color={theme.accent} bold>
        {"▌ "}
      </Text>
      {text}
    </Text>
  );
}

function ListRow({
  theme,
  row,
  chosen,
  width,
  numbers,
}: WithTheme & {
  readonly row: StepRow;
  readonly chosen: boolean;
  readonly width: number;
  readonly numbers: number;
}) {
  const wide = width >= 72;
  const right = row.state === "running" ? [longTime(Date.now() - row.at)] : row.right;
  const edge =
    right.find((form) => cells(form) <= Math.floor(width * (wide ? 0.32 : 0.24))) ??
    right.at(-1) ??
    "";
  const number = (row.n === undefined ? "" : count(row.n)).padStart(Math.max(5, numbers));
  const lead = `${number}  ${wide ? `${clockTime(row.at, true)}  ` : ""}${row.word.padEnd(10)}`;
  const room = width - 2 - cells(lead);
  const color = chosen ? theme.text : row.state === "text" ? theme.muted : theme.dim;
  return (
    <Text wrap="truncate-end" color={chosen ? theme.text : theme.muted} bold={chosen}>
      <Text color={theme.accent}>{chosen ? "› " : "  "}</Text>
      <Text color={color}>{lead}</Text>
      {spread(row.what, edge, room)}
    </Text>
  );
}

function headline(input: {
  readonly draft: string | undefined;
  readonly found:
    | { readonly words: string; readonly rows: readonly StepRow[]; readonly done: boolean }
    | undefined;
  readonly onlyFailed: boolean;
  readonly source: StepSource;
  readonly allOpen: boolean;
  readonly agents: boolean;
  readonly width: number;
}): string {
  const { draft, found, onlyFailed, source, allOpen, agents, width } = input;
  if (draft !== undefined) return `/${draft}▌  Enter searches · Esc ends it`;
  const lost = source.lost();
  if (found !== undefined) {
    const back = lost > 0 ? `, searched back to step ${count(lost + 1)}` : "";
    return `"${fit(found.words, 30)}": ${found.done ? `${count(found.rows.length)} found${back}` : "searching"} · Esc ends the search`;
  }
  if (onlyFailed) return `${count(source.failed())} failed · f shows all again · / search`;
  if (lost > 0) {
    return firstThatFits(
      [
        `Steps 1 to ${count(lost)} are counted, not kept. Omega keeps the newest 2,000 and 500 that failed.`,
        `Steps 1 to ${count(lost)} are counted, not kept.`,
      ],
      width,
    );
  }
  if (allOpen)
    return firstThatFits(
      [
        "Everything stays open in the chat. /verbose compact closes it.",
        "/verbose compact closes the steps in the chat.",
      ],
      width,
    );
  return `/ search · f failed only${agents ? " · Tab agents" : ""}`;
}

function firstThatFits(forms: readonly string[], width: number): string {
  return forms.find((form) => cells(form) <= width) ?? forms.at(-1)!;
}

function keyRow(
  newer: number,
  chosen: StepRow | undefined,
  source: StepSource,
  width: number,
): string {
  const { all, kept } = linesOf((chosen === undefined ? undefined : source.output(chosen)) ?? "");
  const opens =
    all <= 3
      ? "Enter opens"
      : kept === all
        ? `Enter opens all ${count(all)} lines`
        : `Enter opens ${count(kept)} of ${count(all)} lines`;
  const below = newer > 0 ? `${plural(newer, "new step")} below, G · ` : "";
  return firstThatFits(
    [
      `${below}Up Down choose · ${opens} · g first · G newest · c copies · Esc back`,
      `${below}${opens} · g first · G newest · c copies · Esc back`,
      `${below}Enter opens · g first · G newest · c copies · Esc back`,
      `${below}Enter opens · Esc back`,
      "Enter opens · Esc back",
    ],
    width,
  );
}

/** The end of the chosen step: its last lines, or the first ones of what somebody said. */
function endOf(row: StepRow, source: StepSource, rows: number): readonly string[] {
  if (row.state === "running") return ["It runs now."];
  const output = source.output(row);
  if (row.outputLost === true && output === undefined)
    return ["The output of this step is no longer kept."];
  if (row.state === "text") return wrapped(output ?? row.what, 90).slice(0, rows);
  if (row.tail.length > 0) return row.tail;
  return output === undefined || output === "" ? ["No output."] : lastLines(output, rows);
}

/** The command or file, then everything the step printed. */
function wholeStep(row: StepRow, output: string | undefined, width: number): readonly string[] {
  if (row.state === "text") return wrapped(output ?? row.what, width);
  const body =
    output === undefined
      ? row.outputLost === true
        ? "The output of this step is no longer kept."
        : row.state === "running"
          ? "It runs now."
          : "No output."
      : output;
  return [...wrapped(row.what, width), "", ...wrapped(body.replace(/\n+$/u, ""), width)];
}

/** Lines as they are, long ones broken at the window's edge. */
function wrapped(text: string, width: number): readonly string[] {
  return text.split("\n").flatMap((raw) => {
    const line = sanitizeExternalTerminalText(raw).replaceAll("\t", "  ");
    if (line.length <= width && cells(line) <= width) return [line];
    const out: string[] = [];
    let part = "";
    let used = 0;
    for (const character of line) {
      const wide = cells(character);
      if (used + wide > width) {
        out.push(part);
        part = "";
        used = 0;
      }
      part += character;
      used += wide;
    }
    return [...out, part];
  });
}
