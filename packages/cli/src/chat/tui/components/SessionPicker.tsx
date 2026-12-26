import { Box, Text, useStdout, type Key } from "ink";
import { useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import type { ChatSessionSummary } from "../../session-controls.js";
import {
  transcriptPeekLines,
  type PeekSourceMessage
} from "../../session-search.js";
import { orderResumableSessions } from "../../session-switch.js";
import { replaceControlCharsWithSpaces } from "../../terminal-text-sanitizer.js";
import { folderInWords } from "../../other-folder-chats.js";
import type { OtherFolderChat } from "../../session-controls.js";
import { QUESTION_NEW_MS } from "../consent-gesture.js";
import { ChoiceHint, markOf } from "./choice-hint.js";
import { usePaintAtOnce, usePromptClock } from "./use-shown-ms.js";
import { cellWidth, cutToCells, padToCells } from "../../cell-width.js";
import { modelPickerAction } from "./ModelPicker.js";
import { parseMouseEvent } from "../mouse.js";
import { filterChunkText, usePickerInput } from "../picker-input.js";

/** A short, human relative age for an ISO timestamp (pure — `now` injected for tests). */
export function relativeAge(timestamp: string, now: number): string {
  const t = Date.parse(timestamp);
  if (Number.isNaN(t)) {
    return "";
  }
  const sec = Math.max(0, Math.round((now - t) / 1000));
  if (sec < 45) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  if (day === 1) return "yesterday";
  return `${day}d ago`;
}

/** Short session id for display (first 8 chars). */
export function shortSessionId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

/** The shortest prefix length that still tells every id in a set apart. */
const SESSION_ID_MIN_LABEL = 8;

/**
 * Labels for a WHOLE picker list, widened until no two rows read the same.
 *
 * A fixed 8-character cut is only distinguishing when the entropy is at the FRONT of the id. Real
 * chat ids are `chat-` plus a time-ordered suffix, so the fixed prefix eats five of the eight
 * characters and two sessions created in the same bucket both render as `chat-mt1`. Measured in a
 * live multi-chat drive: the resume picker listed
 *
 *     1. chat-mt1 - 1 turn - just now  * current
 *     2. chat-mt1 - 1 turn - just now
 *
 * — two rows, identical labels, on the one surface whose entire job is choosing between them. The
 * `* current` marker moved correctly on resume, so the switching worked; you simply could not tell
 * which row you were switching to.
 *
 * This widens like a git short hash: start at the same 8 characters, and only grow when a collision
 * forces it, so the common case is unchanged and the pathological case stays readable.
 */
export function sessionIdLabels(ids: readonly string[]): readonly string[] {
  if (ids.length === 0) return [];
  const longest = ids.reduce((max, id) => Math.max(max, id.length), 0);
  for (let len = SESSION_ID_MIN_LABEL; len < longest; len += 1) {
    const cut = ids.map((id) => (id.length > len ? id.slice(0, len) : id));
    if (new Set(cut).size === cut.length) return cut;
  }
  // Nothing shorter separates them — show the ids whole. If two are genuinely equal this still
  // repeats, which is honest: the duplication is in the data, not in the rendering.
  return [...ids];
}

/** How many chats the list shows at once; the mark moves on through the others, and typing searches them. */
export const SESSION_PICKER_MAX_VISIBLE = 20;
/** The rows around the list: an empty one, title, line above, two empty ones, the hint, and the message box with the rows below. */
const ROWS_AROUND = 12;

/** Sessions (order kept) whose id, title or first message matches the typed filter (pure — unit-testable). */
export function filterSessions<T extends ChatSessionSummary>(
  sessions: readonly T[],
  query: string
): readonly T[] {
  const q = query.trim().toLowerCase();
  if (q.length === 0) {
    return sessions;
  }
  return sessions.filter((s) =>
    s.id.toLowerCase().includes(q) ||
    (s.title !== undefined && s.title.toLowerCase().includes(q)) ||
    (s.firstMessage !== undefined && s.firstMessage.toLowerCase().includes(q)) ||
    (s.lastMessage !== undefined && s.lastMessage.toLowerCase().includes(q)) ||
    folderNameOf(s)?.toLowerCase().includes(q) === true
  );
}

const folderNameOf = (session: ChatSessionSummary | OtherFolderChat): string | undefined =>
  "folderName" in session ? session.folderName : undefined;

const inOneLine = (text: string | undefined): string =>
  text === undefined ? "" : replaceControlCharsWithSpaces(text).replace(/\s+/gu, " ").trim();

/** What a row says a chat was about: its name, else its first message, as one line. */
function sessionSummaryText(session: ChatSessionSummary): string {
  return inOneLine(session.title ?? session.firstMessage) || "(no message text)";
}

const LAST = ", last: ";
/** Each of the two messages gets at least this many cells, or only the last one is shown. */
const LEAST_OF_A_MESSAGE = 16;

/**
 * The words of a row in `room` cells. A chat that went on to something else says that too, `create me a game, last: now a quiz page`:
 * the row "Last chat" at the start names it by that.
 */
function rowWords(session: ChatSessionSummary, room: number): string {
  const first = sessionSummaryText(session);
  const last = inOneLine(session.lastMessage);
  if (last === "" || last === inOneLine(session.firstMessage)) return cutToCells(first, room);
  const forBoth = room - cellWidth(LAST);
  if (forBoth < 2 * LEAST_OF_A_MESSAGE) return cutToCells(session.title === undefined ? last : first, room);
  const forFirst = Math.min(cellWidth(first), Math.max(Math.floor(forBoth / 2), forBoth - cellWidth(last)));
  return `${cutToCells(first, forFirst)}${LAST}${cutToCells(last, forBoth - forFirst)}`;
}

/** The most a row shows of a chat's name or first message, in cells. */
export const SESSION_PICKER_SUMMARY_MAX = 60;
const SESSION_PICKER_SUMMARY_MIN = 16;

/** How long the chat is, and what a server says it used; never an invented 0. */
function sizeLabel(session: Pick<ChatSessionSummary, "turns" | "turnsUnknown" | "usage">): string {
  const parts: string[] = [];
  if (session.turnsUnknown !== true) {
    parts.push(`${session.turns} message${session.turns === 1 ? "" : "s"}`);
  }
  const totalTokens = session.usage?.totalTokens;
  if (totalTokens !== undefined) {
    parts.push(`${totalTokens.toLocaleString("en-US")} tokens`);
  }
  const costUsd = session.usage?.costUsd;
  if (costUsd !== undefined && session.usage?.costPriced !== false) {
    parts.push(costUsd >= 1 ? `~$${costUsd.toFixed(2)}` : `~$${costUsd.toFixed(4)}`);
  }
  return parts.join(" · ");
}

/** One row: what the chat was about, and what stands dim beside it. */
export interface SessionPickerRowText {
  readonly summary: string;
  readonly more: string;
}

/**
 * Lay out the visible rows (pure) in two columns: the words of the chat, and dim beside them the folder, the age and the
 * number of messages. In a narrow window the number of messages goes first. Two rows that would read alike show their ids.
 */
export function sessionPickerRowTexts(
  visible: readonly (ChatSessionSummary | OtherFolderChat)[],
  columns: number,
  now: number
): readonly SessionPickerRowText[] {
  const ages = visible.map((s) => relativeAge(s.updatedAt ?? s.createdAt, now));
  const told = visible.map((s, i) => [sessionSummaryText(s), folderNameOf(s), ages[i], sizeLabel(s)].join("\n"));
  const labels = sessionIdLabels(visible.map((s) => s.id));
  const moreOf = (withSize: boolean): readonly string[] =>
    visible.map((s, i) => [
      folderNameOf(s),
      s.current ? "this chat" : ages[i],
      ...(withSize ? [sizeLabel(s)] : []),
      told.indexOf(told[i]!) !== told.lastIndexOf(told[i]!) ? labels[i] : undefined
    ].filter((part) => part !== undefined && part.length > 0).join(" · "));
  const widest = (values: readonly string[]): number => values.reduce((max, value) => Math.max(max, cellWidth(value)), 0);
  // Two cells of space on each side, the mark (2), and two cells between the columns.
  const roomFor = (more: readonly string[]): number => columns - 4 - 2 - 2 - widest(more);
  const whole = moreOf(true);
  const more = roomFor(whole) >= SESSION_PICKER_SUMMARY_MIN * 2 ? whole : moreOf(false);
  const budget = Math.max(SESSION_PICKER_SUMMARY_MIN, Math.min(SESSION_PICKER_SUMMARY_MAX, roomFor(more)));
  const cut = visible.map((s) => rowWords(s, budget));
  const width = widest(cut);
  return cut.map((summary, i) => ({ summary: padToCells(summary, width), more: more[i] ?? "" }));
}

export interface SessionPickerProps extends WithTheme {
  /** This project's sessions in any order; the picker shows {@link orderResumableSessions} of them. */
  readonly sessions: readonly ChatSessionSummary[];
  readonly now?: number;
  /** The chats of other folders: shown when this one has none, and behind the last line when it has some. */
  readonly elsewhere?: readonly OtherFolderChat[];
  /** The name of the folder that is open. */
  readonly folder?: string;
  /** How many things still run here. They end when a chat of another folder is opened. */
  readonly running?: number;
  /** Opens a chat of another folder; asked before, because Omega then works there. */
  readonly onOpenElsewhere?: (chat: OtherFolderChat) => void;
  /** Terminal size; defaults to the live one. */
  readonly columns?: number;
  readonly rows?: number;
  readonly onResume: (id: string) => void;
  readonly onCancel: () => void;
  /**
   * W2-09: load a session's transcript for the Ctrl+E peek (the App wires the controller's
   * `loadSessionTranscript`). When absent, the peek key is neither advertised nor handled.
   */
  readonly loadPeek?: (id: string) => Promise<readonly PeekSourceMessage[]>;
}

/** The Ctrl+E peek state: which session, and its last lines once loaded. */
interface PeekState {
  readonly id: string;
  readonly lines: readonly string[];
  readonly loading: boolean;
}

/** The parts of Ink's key the picker reads (a replayed chunk step sets only the one it stands for). */
type SessionPickerKey = Partial<Pick<Key, "upArrow" | "downArrow" | "return" | "escape" | "ctrl" | "meta" | "tab" | "backspace" | "delete">>;

/** The line below the chats of this folder that shows the others. */
const OTHERS = "Chats in other folders";

/**
 * The list of saved chats: one row each, what it was about and when. {@link orderResumableSessions} gives the order: the
 * most recently active first, the open chat last; an empty start is never listed. Up and Down move, Enter opens (the App runs
 * the real `/resume <id>`), Esc goes back one step. Typed or pasted text searches words, id and folder; `1` to `9` open the
 * row of that number while nothing is searched, and Ctrl+E shows the end of a chat. A folder without chats shows those of the
 * person's other folders; opening one is asked first, because Omega then works in that folder.
 *
 * Every key acts on the state that the keys before it produced, however fast they come, and a chunk that mixes text with
 * Enter or backspaces replays as those keys (an Enter inside a bracketed paste is text).
 */
export function SessionPicker({ theme, sessions, elsewhere = [], folder, running = 0, now, columns, rows, onResume, onOpenElsewhere, onCancel, loadPeek }: SessionPickerProps) {
  const [sel, setSelState] = useState(0);
  const [query, setQueryState] = useState("");
  const [peek, setPeekState] = useState<PeekState | undefined>(undefined);
  // Key handling reads the picker's state from `live`, written the moment a key changes it, never
  // from this render's closure. Ink subscribes the input handler in a passive effect after each
  // render, so a key that lands between a state change and that effect (Enter right after a typed
  // filter, a digit right after a letter, Esc right after Ctrl+E) reaches the previous render's
  // handler. Read from `live`, every key acts on the state the keys before it produced.
  const own = orderResumableSessions(sessions);
  const others = onOpenElsewhere === undefined ? [] : elsewhere;
  const [atOthers, setAtOthersState] = useState(own.length === 0 && others.length > 0);
  const [asked, setAskedState] = useState<OtherFolderChat | undefined>(undefined);
  const [answer, setAnswerState] = useState(0);
  const [isTooEarly, setTooEarly] = useState(false);
  const live = useRef<{ query: string; sel: number; peek: PeekState | undefined; atOthers: boolean; asked: OtherFolderChat | undefined; answer: number }>({
    query: "",
    sel: 0,
    peek: undefined,
    atOthers,
    asked: undefined,
    answer: 0
  });
  const setAtOthers = (next: boolean): void => {
    live.current.atOthers = next;
    setAtOthersState(next);
  };
  const setAsked = (next: OtherFolderChat | undefined): void => {
    live.current.asked = next;
    setAskedState(next);
    live.current.answer = 0;
    setAnswerState(0);
    setTooEarly(false);
  };
  // A second Enter, or one that is held down, was meant for the list and answers nothing in the question.
  const questionClock = usePromptClock(asked === undefined ? undefined : `open ${asked.folder} ${asked.id}`);
  const setQuery = (next: (current: string) => string): void => {
    live.current.query = next(live.current.query);
    setQueryState(live.current.query);
  };
  const setSel = (next: (current: number) => number): void => {
    live.current.sel = next(live.current.sel);
    setSelState(live.current.sel);
  };
  const setPeek = (next: (current: PeekState | undefined) => PeekState | undefined): void => {
    live.current.peek = next(live.current.peek);
    setPeekState(live.current.peek);
  };
  const { stdout } = useStdout();
  const clock = now ?? Date.now();
  const cols = columns ?? stdout?.columns ?? 80;

  /** The chats to show, as of the latest render: keys can come before the next one. */
  const lists = useRef({ own, others });
  lists.current = { own, others };
  const liveListed = (): readonly (ChatSessionSummary | OtherFolderChat)[] =>
    filterSessions<ChatSessionSummary | OtherFolderChat>(live.current.atOthers ? lists.current.others : lists.current.own, live.current.query);
  /** Below the chats of this folder one more line leads to the others, while a search only when it finds some there. */
  const leadsToOthers = (): boolean =>
    !live.current.atOthers && lists.current.own.length > 0 && filterSessions(lists.current.others, live.current.query).length > 0;
  const countOfRows = (): number => liveListed().length + (leadsToOthers() ? 1 : 0);
  const listed = atOthers ? others : own;
  const filtered = filterSessions<ChatSessionSummary | OtherFolderChat>(listed, query);
  const room = Math.max(3, Math.min(SESSION_PICKER_MAX_VISIBLE, (rows ?? Number.POSITIVE_INFINITY) - ROWS_AROUND));
  const from = Math.max(0, Math.min(sel - Math.floor(room / 2), filtered.length - room));
  const visible = filtered.slice(from, from + room);
  const rowTexts = sessionPickerRowTexts(visible, cols, clock);
  const foundThere = atOthers || own.length === 0 ? 0 : filterSessions(others, query).length;
  const hasLine = foundThere > 0;

  const showOthers = (next: boolean): void => {
    setAtOthers(next);
    if (!next) setQuery(() => ""); // on the way there a search goes on
    setSel(() => 0);
    setPeek(() => undefined);
  };
  const resume = (index: number): boolean => {
    const picked = liveListed()[index];
    if (picked === undefined) {
      if (index === liveListed().length && leadsToOthers()) showOthers(true);
      return false;
    }
    if ("folder" in picked) {
      setAsked(picked);
      return false;
    }
    onResume(picked.id);
    return true;
  };
  /** A key of the question before a chat of another folder. True when it was answered with yes. */
  const answerKey = (ch: string, key: SessionPickerKey, pasted: boolean, chat: OtherFolderChat): "closed" | "drop" | "for-message" | undefined => {
    if (pasted) return "for-message";
    if (/^\d$/u.test(ch) || parseMouseEvent(ch) !== undefined) return "drop";
    const action = modelPickerAction(ch, key, live.current.answer, 2);
    if (action.kind === "move") {
      questionClock.tookKey();
      live.current.answer += action.delta;
      setAnswerState(live.current.answer);
      return undefined;
    }
    if (action.kind === "cancel") {
      setAsked(undefined);
      return undefined;
    }
    if (action.kind !== "select") return "drop";
    if (questionClock.shownMs() < QUESTION_NEW_MS || questionClock.keyHeld()) {
      setTooEarly(true);
      return "drop";
    }
    questionClock.tookKey();
    if (action.index === 1) {
      setAsked(undefined);
      return "drop";
    }
    questionClock.answered();
    onOpenElsewhere?.(chat);
    return "closed";
  };

  /** Handle one key; true when it closed the picker (resumed or cancelled), so nothing after it runs. */
  const handleKey = (ch: string, key: SessionPickerKey, pasted: boolean): boolean => {
    // W4-03 — mouse: the wheel moves the highlight (arrow-key parity), a left-click opens the
    // highlighted session (there is no terminal-position oracle for a bordered overlay, so a click
    // activates the current row rather than guessing which row the pointer landed on). Handled FIRST
    // so the raw SGR sequence never falls through into the type-to-filter buffer.
    const mouse = parseMouseEvent(ch);
    if (mouse !== undefined) {
      if (mouse.kind === "wheel-up") {
        setSel((s) => Math.max(0, s - 1));
      } else if (mouse.kind === "wheel-down") {
        const count = countOfRows();
        setSel((s) => Math.min(Math.max(0, count - 1), s + 1));
      } else if (mouse.kind === "click" && mouse.button === "left") {
        return resume(live.current.sel);
      }
      return false;
    }
    // Esc closes an open peek first; only an Esc with no peek open cancels the picker (audit PWR-15).
    if (key.escape === true && live.current.peek !== undefined) {
      setPeek(() => undefined);
      return false;
    }
    // From the other folders Esc goes back to the chats of this one, when there are some.
    if (key.escape === true && live.current.atOthers && lists.current.own.length > 0) {
      showOthers(false);
      return false;
    }
    // W2-09: Ctrl+E toggles a last-lines peek of the highlighted session (loaded from its
    // persisted transcript — never a model claim). Pressing it on the peeked session closes it.
    if (key.ctrl === true && ch === "e") {
      const target = liveListed()[live.current.sel];
      if (loadPeek === undefined || target === undefined || "folder" in target) {
        return false;
      }
      if (live.current.peek?.id === target.id) {
        setPeek(() => undefined);
        return false;
      }
      setPeek(() => ({ id: target.id, lines: [], loading: true }));
      void loadPeek(target.id)
        .then((messages) => {
          setPeek((prev) => prev?.id === target.id
            ? { id: target.id, lines: transcriptPeekLines(messages), loading: false }
            : prev);
        })
        .catch(() => {
          setPeek((prev) => prev?.id === target.id
            ? { id: target.id, lines: [], loading: false }
            : prev);
        });
      return false;
    }
    if (key.backspace === true || key.delete === true) {
      if (live.current.query.length > 0) {
        setQuery((q) => Array.from(q).slice(0, -1).join(""));
        setSel(() => 0);
      }
      return false;
    }
    // Typed or pasted text builds the filter, a whole chunk at a time. While the filter is EMPTY, a
    // lone digit keeps its 1-9 quick-pick meaning (handled by the shared key machine below); once
    // filtering, digits type into the query.
    const text = key.ctrl !== true && key.meta !== true && key.return !== true && key.escape !== true && key.tab !== true
      ? filterChunkText(ch)
      : undefined;
    const digitQuickPick = !pasted && live.current.query.length === 0 && /^[0-9]$/.test(ch);
    if (text !== undefined && !digitQuickPick) {
      setQuery((q) => q + text);
      setSel(() => 0);
      return false;
    }
    const count = countOfRows();
    const action = modelPickerAction(ch, key, live.current.sel, count);
    if (action.kind === "select") {
      return resume(action.index);
    }
    if (action.kind === "move") {
      setSel((s) => Math.min(Math.max(0, s + action.delta), count - 1));
    } else if (action.kind === "cancel") {
      onCancel();
      return true;
    }
    return false;
  };

  usePickerInput((ch, key, pasted) => {
    const question = live.current.asked;
    if (question !== undefined) return answerKey(ch, key, pasted, question);
    if (handleKey(ch, key, pasted)) return "closed";
    return live.current.asked !== undefined ? "drop" : undefined; // the rest of this read came before the question was seen
  });
  usePaintAtOnce(JSON.stringify([sel, query, atOthers, asked?.id, answer, isTooEarly]));

  if (asked !== undefined) {
    const place = folderInWords(asked.folder);
    const notes = [
      `Omega then works in ${place}${folder === undefined ? "" : `, no longer in ${folder}`}.`,
      ...(running === 0 ? [] : [running === 1 ? "What still runs here ends." : `The ${running} things that still run here end.`])
    ];
    return (
      <Box flexDirection="column" marginTop={1} paddingX={2}>
        <Text color={theme.text} bold wrap="truncate-end">
          {`Open "${cutToCells(sessionSummaryText(asked), Math.max(10, Math.min(SESSION_PICKER_SUMMARY_MAX, cols - 14)))}"?`}
        </Text>
        {notes.map((note) => <Text key={note} color={theme.muted}>{note}</Text>)}
        <Box flexDirection="column" marginTop={1}>
          {["Yes", "Not now"].map((words, index) => (
            <Text key={words}>
              <Text color={theme.accentBright}>{markOf(index === answer)}</Text>
              <Text color={theme.text} bold={index === answer}>{words}</Text>
            </Text>
          ))}
        </Box>
        <Box marginTop={1}>
          <ChoiceHint theme={theme} {...(isTooEarly ? { text: "That was too early: press Enter again · Esc back" } : {})} />
        </Box>
      </Box>
    );
  }

  const above = query.length > 0
    ? `Search: ${query} · ${filtered.length} found`
    : atOthers && own.length === 0
      ? `No chats in ${folder ?? "this folder"} yet. These are from your other folders.`
      : filtered.length > visible.length
        ? `${from + visible.length} of ${filtered.length}. Type to search.`
        : undefined;
  return (
    <Box flexDirection="column" marginTop={1} paddingX={2}>
      <Text bold color={theme.text}>{atOthers ? OTHERS : "Open a saved chat"}</Text>
      {above !== undefined ? <Text color={theme.muted} wrap="truncate-end">{above}</Text> : null}
      <Box flexDirection="column" marginTop={1}>
        {listed.length === 0 ? (
          <Text color={theme.muted}>There are no saved chats yet.</Text>
        ) : visible.length === 0 ? (
          <Text color={theme.muted}>{hasLine ? "Nothing found here." : "Nothing found."}</Text>
        ) : (
          visible.map((s, i) => {
            const active = sel === from + i;
            const row = rowTexts[i];
            return (
              <Text key={`${folderNameOf(s) ?? ""} ${s.id}`} wrap="truncate-end">
                <Text color={theme.accentBright}>{markOf(active)}</Text>
                <Text color={theme.text} bold={active}>{row?.summary ?? ""}</Text>
                <Text color={theme.muted}>{`  ${row?.more ?? ""}`}</Text>
              </Text>
            );
          })
        )}
        {hasLine ? (
          <Text>
            <Text color={theme.accentBright}>{markOf(sel === filtered.length)}</Text>
            <Text color={theme.text} bold={sel === filtered.length}>{OTHERS}</Text>
            <Text color={theme.muted}>{query.length > 0 ? `  ${foundThere} found` : ""}</Text>
          </Text>
        ) : null}
      </Box>
      {peek !== undefined ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.muted}>How this chat ends:</Text>
          {peek.loading ? (
            <Text color={theme.dim}>{"loading…"}</Text>
          ) : peek.lines.length === 0 ? (
            <Text color={theme.dim}>Nothing is saved in it yet.</Text>
          ) : (
            peek.lines.map((line, i) => <Text key={`peek-${i}`} color={theme.dim}>{`  ${line}`}</Text>)
          )}
        </Box>
      ) : null}
      <Box marginTop={1}>
        <ChoiceHint theme={theme} />
      </Box>
    </Box>
  );
}
