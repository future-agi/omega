/**
 * CALM-B — the ⌃A "Society Watch" drill-in. The always-on society view is now one calm line
 * (SocietySummaryLine); this overlay is the ONE place the per-member detail lives, opened on demand.
 *
 * Overlay grammar mirrors the transcript pager / session picker verbatim: a bordered card, a single
 * `useInput` owner, `↑↓/jk` to select a member, Enter/→ to expand the selected member to its FULL
 * ledger, `q`/Esc/⌃A to close, mouse-wheel parity for selection. Each member is a section — glyph +
 * status · "member i/N" · subtask · elapsed — with its recent activity underneath: `← delegated`
 * (SW-3 start), `⎿ <tool>` per member tool call (SW-1), the narration deltas, and `→ joined` (SW-3
 * end) carrying the member's final line verbatim. Everything comes from the pure
 * {@link SocietyWatchLedger}; this is a thin Ink shell.
 */
import { useEffect, useRef, useState } from "react";
import { Box, Text, useInput, useStdout, type DOMElement, type Key } from "ink";
import type { WithTheme } from "../types.js";
import type { SocietyStatus } from "../../../society/contract.js";
import type {
  SocietyBoardApprovalGroup,
  SocietyBoardModel,
  SocietyBoardGroupBy,
  SocietyBoardMember,
  SocietyBoardRollup,
} from "@omega/studio-protocol";
import { societyBoardPlacement } from "@omega/studio-protocol";
import type { TuiSocietyControl } from "../society-control.js";
import { parseMouseEvent } from "../mouse.js";
import { consentShortcutsArmed } from "../consent-gesture.js";
import { laidOutOnScreen } from "../hardware-cursor.js";
import { asConsentKey } from "../terminal-input-guard.js";
import { useLiveState } from "../live-state.js";
import { filterChunkText, usePickerInput, type PickerKeyOutcome } from "../picker-input.js";
import {
  boardApprovalWaitOf,
  boardMemberEnded,
  boardQuestionFault,
  boardQuestionRefused,
  boardQuestionText,
  boardTargetFault,
  boardTargetOf,
  splitBoardKeys,
  type BoardQuestion,
  type BoardTarget,
  type BoardVerb,
} from "./society-board-question.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { fmtDuration } from "./SocietyActivityPanel.js";
import {
  EMPTY_WATCH_LEDGER,
  watchMembers,
  watchRunningCount,
  type SocietyWatchLedger,
  type SocietyWatchLine,
  type SocietyWatchMember,
} from "../society-watch-ledger.js";

/** Lines shown per member when it is NOT the expanded selection (recent tail); Enter expands to all. */
const COLLAPSED_LINES = 3;

export interface SocietyWatchOverlayProps extends WithTheme {
  /** Legacy tree ledger. The board model is preferred for Society Watch v2. */
  readonly ledger?: SocietyWatchLedger;
  /** Incremental board model fed by the canonical society stream. */
  readonly board?: SocietyBoardModel;
  /** Maximum member/team rows painted in one frame. */
  readonly viewportRows?: number;
  /** Live in-process control seam; control events return through the canonical board stream. */
  readonly control?: TuiSocietyControl;
  /** W2-12 — motion level; `off` freezes the live per-member elapsed clock. Default: full. */
  readonly motion?: MotionLevel;
  /** Pending approvals are collapsed here as one row per fingerprint, not one row per member. */
  readonly approvalGroups?: readonly SocietyBoardApprovalGroup[];
  readonly onClose: () => void;
}

function statusGlyph(status: SocietyStatus): string {
  return status === "ok" ? "✓" : status === "failed" ? "✗" : "◐";
}
function statusColor(theme: WithTheme["theme"], status: SocietyStatus): string {
  return status === "ok" ? theme.success : status === "failed" ? theme.danger : theme.accent;
}

/** Live per-member elapsed: running → now−start; settled → end−start. Undefined when unstamped. */
export function memberElapsedMs(member: SocietyWatchMember, now: number): number | undefined {
  if (member.startedAt === undefined) return undefined;
  const end = member.status === "running" ? now : (member.endedAt ?? now);
  return Math.max(0, end - member.startedAt);
}

/** The tail of a member's lines to show when collapsed (keeps the delegated head if it fits). */
export function collapsedLines(lines: readonly SocietyWatchLine[]): readonly SocietyWatchLine[] {
  if (lines.length <= COLLAPSED_LINES) return lines;
  const head = lines[0];
  const tail = lines.slice(lines.length - (COLLAPSED_LINES - 1));
  return head !== undefined && head.kind === "delegated" ? [head, ...tail] : lines.slice(lines.length - COLLAPSED_LINES);
}

function LineRow({ theme, line }: WithTheme & { readonly line: SocietyWatchLine }) {
  switch (line.kind) {
    case "delegated":
      return <Text color={theme.dim} wrap="truncate-end">{`      ← delegated: ${line.text}`}</Text>;
    case "tool":
      return <Text color={line.ok === false ? theme.danger : theme.dim} wrap="truncate-end">{`      ⎿ ${line.text}`}</Text>;
    case "joined":
      return (
        <Text color={line.ok === false ? theme.danger : theme.muted} wrap="truncate-end">
          {`      ${line.ok === false ? "→ failed" : "→ joined"}${line.text.length > 0 ? ` — ${line.text}` : ""}`}
        </Text>
      );
    default:
      return <Text color={theme.dim} wrap="truncate-end">{`        ${line.text}`}</Text>;
  }
}

function MemberSection({ theme, member, index, total, selected, expanded, now }: WithTheme & {
  readonly member: SocietyWatchMember;
  readonly index: number;
  readonly total: number;
  readonly selected: boolean;
  readonly expanded: boolean;
  readonly now: number;
}) {
  const elapsed = memberElapsedMs(member, now);
  const lines = selected && expanded ? member.lines : collapsedLines(member.lines);
  const hiddenAbove = member.lines.length - lines.length;
  return (
    <Box flexDirection="column" marginTop={index === 0 ? 0 : 1}>
      {/* Only the subtask may shrink (and truncate). The label and the clock are fixed: squeezed, they
          wrapped to "member" / "1/1" and "·" / "0:03" on a long delegated task. */}
      <Box>
        <Box flexShrink={0}>
          <Text color={selected ? theme.accentBright : theme.dim}>{selected ? "▸ " : "  "}</Text>
          <Text color={statusColor(theme, member.status)} bold={member.status === "running"}>{`${statusGlyph(member.status)} `}</Text>
          <Text color={selected ? theme.accentBright : theme.text} bold={selected}>{`member ${index + 1}/${total}`}</Text>
        </Box>
        <Box flexShrink={1}>
          <Text color={theme.muted} wrap="truncate-end">{`  ${member.subtask}`}</Text>
        </Box>
        {elapsed !== undefined ? (
          <Box flexShrink={0}>
            <Text color={theme.dim}>{`  ·  ${fmtDuration(elapsed)}`}</Text>
          </Box>
        ) : null}
      </Box>
      {hiddenAbove > 0 ? (
        <Text color={theme.dim}>{`      ⋯ ${hiddenAbove} earlier — enter expands`}</Text>
      ) : null}
      {lines.map((line, i) => <LineRow key={`${member.id}-${hiddenAbove + i}`} theme={theme} line={line} />)}
    </Box>
  );
}

/**
 * The Society Watch overlay. Thin shell over the pure ledger: it owns only the selection + expand view
 * state and the dismiss/nav keys while mounted (App stands its global handler down, same as every
 * overlay). Live elapsed clocks tick through motion.ts.
 */
function SocietyWatchLedgerOverlay({ theme, ledger = EMPTY_WATCH_LEDGER, motion = DEFAULT_MOTION_LEVEL, approvalGroups = [], viewportRows = DEFAULT_VIEWPORT_ROWS, onClose }: SocietyWatchOverlayProps) {
  const members = watchMembers(ledger);
  const total = members.length;
  const working = watchRunningCount(ledger);
  const [sel, setSel] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const active = working > 0;
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: 1000, active, onTick: () => setNow(Date.now()) }),
    [motion, active],
  );

  const selected = total > 0 ? Math.min(sel, total - 1) : 0;
  const shown = windowAround(members.map((member, i) => sectionRows(member, i === selected && expanded)), selected, viewportRows);

  useInput((ch, key) => {
    // Mouse wheel moves the selection (arrow-key parity); handled first so the raw SGR never leaks.
    const mouse = parseMouseEvent(ch);
    if (mouse !== undefined) {
      if (mouse.kind === "wheel-up") { setSel((s) => Math.max(0, s - 1)); setExpanded(false); }
      else if (mouse.kind === "wheel-down") { setSel((s) => Math.min(Math.max(0, total - 1), s + 1)); setExpanded(false); }
      return;
    }
    if (key.escape || ch === "q" || (key.ctrl && (ch === "a" || ch === "c"))) { onClose(); return; }
    if (key.ctrl || key.meta) { return; } // no other chord is a watch key (Ctrl-K is not `k`)
    if (ch === "j" || key.downArrow) { setSel((s) => Math.min(Math.max(0, total - 1), s + 1)); setExpanded(false); return; }
    if (ch === "k" || key.upArrow) { setSel((s) => Math.max(0, s - 1)); setExpanded(false); return; }
    if (key.pageDown || key.pageUp) { setSel(pageStep(selected, shown, total, key.pageDown)); setExpanded(false); return; }
    if (key.return || key.rightArrow) { setExpanded((e) => !e); return; }
    if (key.leftArrow) { setExpanded(false); return; }
  });

  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      <Box>
        <Text color={theme.highlight} bold>{"⧉ society"}</Text>
        <Text color={theme.muted}>{`   ${total} member${total === 1 ? "" : "s"} · `}</Text>
        {/* "all joined" is a claim about members; with none in the ledger yet it contradicted "0 members". */}
        <Text color={working > 0 || total === 0 ? theme.accent : theme.success}>{working > 0 ? `${working} working` : total === 0 ? "forming" : "all joined"}</Text>
      </Box>
      {approvalGroups.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.highlight} bold>{`⚑ needs you · ${approvalGroups.length} approval group${approvalGroups.length === 1 ? "" : "s"}`}</Text>
          {approvalGroups.map((group) => (
            <Text key={group.fingerprint} color={theme.text} wrap="truncate-end">
              {`  ${group.tool} · ${group.risk} risk · ${group.count} waiting`}
            </Text>
          ))}
        </Box>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        {total === 0 ? (
          <Text color={theme.muted}>{"no member activity yet — the society is still forming."}</Text>
        ) : (
          members.slice(shown.start, shown.end).map((member, i) => (
            <MemberSection
              key={member.id}
              theme={theme}
              member={member}
              index={shown.start + i}
              total={total}
              selected={shown.start + i === selected}
              expanded={expanded}
              now={now}
            />
          ))
        )}
        <WindowLine theme={theme} shown={shown} total={total} />
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{"↑/↓ select · enter/→ expand · q/esc/⌃A close"}</Text>
      </Box>
    </Box>
  );
}

type BoardDisplayRow =
  | { readonly kind: "member"; readonly key: string; readonly member: SocietyBoardMember }
  | { readonly kind: "team"; readonly key: string; readonly group: string; readonly rollup: SocietyBoardRollup; readonly expanded: boolean };

const BOARD_GROUPS: readonly SocietyBoardGroupBy[] = ["node", "status", "role"];

function boardGroupKey(member: SocietyBoardMember, groupBy: SocietyBoardGroupBy): string {
  if (groupBy === "node") return member.nodeId;
  if (groupBy === "role") return member.role ?? "unassigned";
  return member.status;
}

function boardGroupLabel(group: string, groupBy: SocietyBoardGroupBy): string {
  return groupBy === "node" ? `team ${group}` : `${groupBy} ${group}`;
}

function statusLabel(status: SocietyBoardMember["status"]): string {
  switch (status) {
    case "paused": return "pauses at next task";
    case "stopping": return "stopping…";
    case "stopped": return "stopped";
    case "abandoned": return "abandoned";
    case "awaiting_approval": return "awaiting approval";
    case "over_budget": return "over budget";
    case "stalled": return "stalled";
    case "ok": return "done";
    case "failed": return "failed";
    default: return "running";
  }
}

function boardStatusGlyph(status: SocietyBoardMember["status"]): string {
  if (status === "ok") return "✓";
  if (status === "failed" || status === "abandoned") return "✗";
  if (status === "paused") return "Ⅱ";
  if (status === "stopping") return "…";
  return "◐";
}

function boardDisplayRows(
  view: ReturnType<SocietyBoardModel["view"]>,
  expandedGroups: ReadonlySet<string>,
): readonly BoardDisplayRow[] {
  const rollupSource = view.groupBy === "node" ? view.rollups.byNode : view.groupBy === "role" ? view.rollups.byRole : view.rollups.byStatus;
  const rollups = new Map(rollupSource.map((rollup) => [rollup.key, rollup]));
  const rows: BoardDisplayRow[] = [];
  const seenGroups = new Set<string>();
  for (const member of view.rows) {
    const group = boardGroupKey(member, view.groupBy);
    const needsYou = member.needsYouReasons.length > 0;
    if (needsYou || expandedGroups.has(group) || view.groupBy !== "node") {
      rows.push({ kind: "member", key: `member:${member.id}`, member });
      continue;
    }
    if (seenGroups.has(group)) continue;
    seenGroups.add(group);
    const rollup = rollups.get(group) ?? { key: group, total: 1, statuses: { [member.status]: 1 } };
    rows.push({ kind: "team", key: `team:${view.groupBy}:${group}`, group, rollup, expanded: false });
  }
  return rows;
}

function boardSpend(value: number): string {
  return `$${value.toFixed(2)}`;
}

function BoardMemberRow({ theme, member, selected, expanded }: WithTheme & {
  readonly member: SocietyBoardMember;
  readonly selected: boolean;
  readonly expanded: boolean;
}) {
  const lines = boardMemberLines(member, expanded);
  return (
    <Box flexDirection="column">
      <Box>
        <Text color={selected ? theme.accentBright : theme.dim}>{selected ? "▸ " : "  "}</Text>
        <Text color={member.status === "failed" || member.status === "abandoned" ? theme.danger : member.status === "ok" ? theme.success : theme.accent}>
          {`${boardStatusGlyph(member.status)} `}
        </Text>
        <Text color={selected ? theme.accentBright : theme.text} bold={selected} wrap="truncate-end">
          {`${member.role ?? member.nodeId} · ${member.task ?? member.id}`}
        </Text>
        <Text color={theme.dim}>{` · ${statusLabel(member.status)} · ${boardSpend(member.spend.usd)}${member.placement === null && member.pool === null ? "" : ` · ${societyBoardPlacement(member)}`}`}</Text>
      </Box>
      {member.needsYouReasons.length > 0 ? <Text color={theme.warn}>{`    ⚑ ${member.needsYouReasons.join(", ")}`}</Text> : null}
      {lines.map((line, index) => <Text key={`${member.id}-${index}`} color={line.kind === "control" ? theme.accent : theme.dim} wrap="truncate-end">{`    · ${line.text}`}</Text>)}
    </Box>
  );
}

function boardMemberLines(member: SocietyBoardMember, expanded: boolean): SocietyBoardMember["lines"] {
  return expanded ? member.lines : member.lines.filter((line) => line.kind === "control").slice(-1);
}

function BoardTeamRow({ theme, group, rollup, selected, expanded }: WithTheme & {
  readonly group: string;
  readonly rollup: SocietyBoardRollup;
  readonly selected: boolean;
  readonly expanded: boolean;
}) {
  const running = rollup.statuses.running ?? 0;
  return (
    <Text color={selected ? theme.accentBright : theme.text} bold={selected}>
      {`${selected ? "▸ " : "  "}${expanded ? "▾" : "▸"} ${group} · ${rollup.total} member${rollup.total === 1 ? "" : "s"}${running > 0 ? ` · ${running} running` : ""}`}
    </Text>
  );
}

/** Approval groups painted at once; the rest are counted. */
const APPROVAL_GROUP_ROWS = 5;
const WINDOW_TOO_SMALL = "the window is too small to show the question: make it taller, then press y";
const NO_CONTROLS = "controls are not available for this run";
/** The keys that act on the selected member. */
const BOARD_CONTROLS: ReadonlyMap<string, "pause" | "steer" | "retry" | BoardVerb> = new Map([
  ["p", "pause"], ["x", "stop"], ["s", "steer"], ["a", "approve"], ["r", "reject"], ["R", "retry"],
] as const);
const VERB_KEYS: Readonly<Record<BoardVerb, string>> = { stop: "x", approve: "a", reject: "r" };

const NO_APPROVALS = "approval controls are not available for this run";

/** The selected row, by what it is and not by where it stands: rows move while a key is on its way. */
interface BoardSelection {
  readonly board: SocietyBoardModel;
  readonly key: string;
  /** The node of the row, whose team row stands for a member that is folded into it. */
  readonly team: string;
}

/** The open input line. The member a steer goes to is fixed when `s` is pressed. */
type BoardInput =
  | { readonly mode: "filter"; readonly text: string }
  | { readonly mode: "steer"; readonly text: string; readonly target: BoardTarget };

/** Where the selected row stands in `rows`; -1 when it is not shown. Nothing selected yet is the first row. */
function selectedRowIndex(rows: readonly BoardDisplayRow[], selection: BoardSelection | undefined): number {
  if (selection === undefined) return rows.length > 0 ? 0 : -1;
  const at = rows.findIndex((row) => row.key === selection.key);
  return at >= 0 ? at : rows.findIndex((row) => row.kind === "team" && row.group === selection.team);
}

function BoardSocietyWatchOverlay({ theme, board, viewportRows = DEFAULT_VIEWPORT_ROWS, control, approvalGroups, onClose }: SocietyWatchOverlayProps & { readonly board: SocietyBoardModel }) {
  // Everything a key changes is live state: several keys can arrive before the board is drawn again.
  const [selection, setSelection, readSelection] = useLiveState<BoardSelection | undefined>(undefined);
  const [groupBy, setGroupBy, readGroupBy] = useLiveState<SocietyBoardGroupBy>("node");
  const [expandedGroups, setExpandedGroups, readExpandedGroups] = useLiveState<ReadonlySet<string>>(new Set());
  const [expandedMember, setExpandedMember] = useLiveState<string | undefined>(undefined);
  const [filter, setFilter, readFilter] = useLiveState("");
  const [input, setInput, readInput] = useLiveState<BoardInput | undefined>(undefined);
  const [question, setQuestion, readQuestion] = useLiveState<BoardQuestion | undefined>(undefined);
  const heldRef = useRef(false);
  const questionRow = useRef<DOMElement>(null);
  const { stdout } = useStdout();
  const [notice, setNotice] = useState<string | undefined>();
  const viewOf = (text: string, group: SocietyBoardGroupBy) => board.view({
    ...(text.length > 0 ? { filter: text } : {}),
    groupBy: group,
    needsYouFirst: true, // every row, so that each team has its line; the screen shows a window of the lines
  });
  const view = viewOf(filter, groupBy);
  const displayRows = boardDisplayRows(view, expandedGroups);
  /** The rows the keys walk: those on the screen, or the ones a key just changed them to. */
  const rowsRef = useRef(displayRows);
  rowsRef.current = displayRows;
  const ownSelection = (value: BoardSelection | undefined) => value?.board === board ? value : undefined;
  const selectedAt = selectedRowIndex(displayRows, ownSelection(selection));
  /** Where the selection was last seen, to go on from there when its row is gone. */
  const lastSelectedAt = useRef(0);
  if (selectedAt >= 0) lastSelectedAt.current = selectedAt;
  const drawnAt = Math.max(0, Math.min(selectedAt >= 0 ? selectedAt : lastSelectedAt.current, displayRows.length - 1));
  /** The part of the list that is drawn, around the selected row. */
  const listed = windowAround(displayRows.map((row) => boardRowLines(row, expandedMember)), drawnAt, viewportRows);
  const memberCount = view.totals.members;
  const running = view.rollups.byStatus.find((rollup) => rollup.key === "running")?.total ?? 0;
  const cap = view.totals.spendCapUsd;
  const groups = approvalGroups ?? view.approvalGroups;

  const selectRow = (row: BoardDisplayRow | undefined): void =>
    setSelection(row === undefined ? undefined : { board, key: row.key, team: row.kind === "team" ? row.group : row.member.nodeId });
  // The row the board opens on is selected as that row, so a member that moves above it does not take its place.
  useEffect(() => {
    if (ownSelection(readSelection()) === undefined && displayRows[0] !== undefined) selectRow(displayRows[0]);
  });

  const fault = question === undefined ? undefined : boardQuestionFault(question, board);
  const asked = fault === undefined ? question : undefined;
  /**
   * The question that was drawn last and since when all of it is on the screen: `y` answers that one only, and
   * only once it could be read. No `at`: the window is too small for it, which the board says right away.
   */
  const shown = useRef<{ readonly question: BoardQuestion; readonly at: number | undefined } | undefined>(undefined);
  useEffect(() => {
    if (asked === undefined) { shown.current = undefined; return; }
    const fits = laidOutOnScreen(questionRow.current, stdout?.rows);
    const before = shown.current?.question === asked ? shown.current.at : undefined;
    shown.current = { question: asked, at: fits ? before ?? Date.now() : undefined };
    if (!fits) setNotice(WINDOW_TOO_SMALL);
    else if (notice === WINDOW_TOO_SMALL) setNotice(undefined);
  });
  const dropQuestion = (reason: string | undefined): void => { setQuestion(undefined); setNotice(reason); };
  useEffect(() => {
    if (question !== undefined && fault !== undefined && readQuestion() === question) dropQuestion(boardQuestionRefused(question.verb, fault));
  }, [question, fault]);

  const move = (delta: number): void => {
    const rows = rowsRef.current;
    const at = selectedRowIndex(rows, ownSelection(readSelection()));
    const next = Math.max(0, Math.min(rows.length - 1, at < 0 ? lastSelectedAt.current : at + delta));
    lastSelectedAt.current = next;
    selectRow(rows[next]);
  };
  /** After a key changed which rows there are: keep the selected one, or take the first one of its team, or the first. */
  const refreshRows = (): void => {
    const rows = boardDisplayRows(viewOf(readFilter(), readGroupBy()), readExpandedGroups());
    rowsRef.current = rows;
    const current = ownSelection(readSelection());
    if (current !== undefined && selectedRowIndex(rows, current) >= 0) return;
    const team = rows.filter((row) => row.kind === "member" && row.member.nodeId === current?.team);
    selectRow(team.find((row) => row.kind === "member" && row.member.needsYouReasons.length === 0) ?? team[0] ?? rows[0]);
  };

  // Only the fixed society takes controls: on the other routes every verb says so.
  const controlled = (): boolean => control !== undefined && control.available?.() !== false;

  const sendSteer = (target: BoardTarget, text: string): void => {
    const gone = boardTargetFault(target, board);
    if (gone !== undefined) { setNotice(`${gone}: the steer was not sent`); return; }
    if (control === undefined || !controlled()) { setNotice(NO_CONTROLS); return; }
    setNotice(`steer queued for ${target.label}`);
    void Promise.resolve(control.steer(target.taskId, text)).then((outcome) => {
      const status = typeof outcome === "object" && outcome !== null && Object.hasOwn(outcome, "status")
        ? (outcome as { readonly status?: unknown }).status : undefined;
      if (status === "delivered") setNotice(`steer delivered to ${target.label}`);
      else if (status === "queued") setNotice(`steer queued for ${target.label}; it reaches the member's next input`);
      else if (status === "not_delivered") setNotice(`${target.label} finished before reading the steer; it was not delivered`);
      else if (status === "not_running") setNotice(`${target.label} is not running; the steer was not delivered`);
      else if (status === "unavailable") setNotice(NO_CONTROLS);
      else setNotice(`the steer for ${target.label} was not delivered`);
    }, () => setNotice(`the steer for ${target.label} failed`));
  };

  const pressInInput = (open: BoardInput, ch: string, key: Key): PickerKeyOutcome => {
    if (key.escape) { setInput(undefined); return; }
    if (key.return) {
      const text = open.text.trim();
      setInput(undefined);
      if (open.mode === "filter") { setFilter(text); refreshRows(); }
      else if (text.length > 0) sendSteer(open.target, text);
      return "drop";
    }
    if (key.backspace || key.delete) { setInput({ ...open, text: open.text.slice(0, -1) }); return; }
    const typed = key.ctrl || key.meta ? undefined : filterChunkText(ch);
    if (typed !== undefined) setInput({ ...open, text: open.text + typed });
  };

  const pressAtQuestion = (open: BoardQuestion, ch: string, key: Key): PickerKeyOutcome => {
    if (key.escape || /^[nN]$/u.test(ch)) { dropQuestion(undefined); return "drop"; }
    if (key.ctrl || key.meta || filterChunkText(ch) === undefined) return;
    if (!/^[yY]+$/u.test(ch)) {
      // The key that asked may still be held down. Any other text is not for this question, so its `y` is not either.
      if (Array.from(ch).some((typed) => typed !== VERB_KEYS[open.verb])) dropQuestion(boardQuestionRefused(open.verb));
      return "drop";
    }
    const gone = boardQuestionFault(open, board);
    if (gone !== undefined) { dropQuestion(boardQuestionRefused(open.verb, gone)); return "drop"; }
    const read = shown.current;
    if (read?.question === open && !laidOutOnScreen(questionRow.current, stdout?.rows)) {
      setNotice(WINDOW_TOO_SMALL);
      return "drop";
    }
    if (read?.question !== open || read.at === undefined || !consentShortcutsArmed({ shownMs: Date.now() - read.at, strayText: false, arrivalBarrier: false })) {
      setNotice("read the question first, then press y");
      return "drop";
    }
    setQuestion(undefined);
    const { taskId, label } = open.target;
    if (open.verb === "stop") {
      setNotice(control === undefined || control.stop(taskId) === false ? NO_CONTROLS : `stopping ${label}…`);
      return "drop";
    }
    const decide = open.verb === "approve" ? control?.approve : control?.reject;
    if (decide === undefined || !controlled()) setNotice(NO_APPROVALS);
    else {
      decide.call(control, taskId);
      setNotice(open.verb === "approve" ? `approval sent for ${label}` : `rejection sent for ${label}`);
    }
    return "drop";
  };

  /** p, x, s, a, r and R, on the member as it is now and not as it was drawn. */
  const pressControl = (verb: "pause" | "steer" | "retry" | BoardVerb, memberId: string): void => {
    const member = board.members.get(memberId);
    if (member === undefined) return;
    const target = boardTargetOf(board, member);
    if (verb === "approve" || verb === "reject") {
      if (control?.[verb] === undefined || !controlled()) { setNotice(NO_APPROVALS); return; }
      const approval = boardApprovalWaitOf(board, member);
      if (approval === undefined) { setNotice(`${target.label} does not wait for an approval`); return; }
      setNotice(undefined);
      setQuestion({ verb, target, approval });
      return;
    }
    if (control === undefined || !controlled()) { setNotice(NO_CONTROLS); return; }
    // The controls take the member's task id, which its own task events carry once the task starts.
    if (member.taskId === null) { setNotice(`${target.label} has not started a task yet`); return; }
    // The swarm hub runs a member's work again, also after the member has ended.
    if (verb === "retry") {
      if (control.retry === undefined) { setNotice(NO_CONTROLS); return; }
      setNotice(`retry requested for ${target.label}`);
      void control.retry(target.taskId).then(
        (status) => setNotice(status === "delivered" ? `${target.label} is queued to run again` : `retry needs a remote swarm run; ${target.label} was not retried`),
        () => setNotice(`retry for ${target.label} failed`),
      );
      return;
    }
    if (boardMemberEnded(member)) { setNotice(`${target.label} has ended`); return; }
    if (verb === "pause") {
      const resuming = member.status === "paused";
      const took = resuming ? control.resume(target.taskId) : control.pause(target.taskId);
      setNotice(took === false ? NO_CONTROLS : resuming ? `resume queued for ${target.label}` : `${target.label} pauses at its next task`);
      return;
    }
    setNotice(undefined);
    if (verb === "stop") setQuestion({ verb, target });
    else setInput({ mode: "steer", text: "", target });
  };

  const pressBoardKey = (ch: string, key: Key): PickerKeyOutcome => {
    if (key.escape || ch === "q" || (key.ctrl && ch === "a")) { onClose(); return "closed"; }
    if (key.ctrl || key.meta) return;
    if (ch === "j" || key.downArrow) { move(1); return; }
    if (ch === "k" || key.upArrow) { move(-1); return; }
    if (key.pageDown || key.pageUp) { const page = Math.max(1, listed.end - listed.start - 1); move(key.pageDown ? page : -page); return; }
    if (ch === "/") { setInput({ mode: "filter", text: readFilter() }); return; }
    if (ch === "g") {
      setGroupBy((current) => BOARD_GROUPS[(BOARD_GROUPS.indexOf(current) + 1) % BOARD_GROUPS.length]!);
      refreshRows();
      return;
    }
    if (ch === "H" || ch === "h") {
      const took = control === undefined ? false : heldRef.current ? control.release() : control.hold();
      if (took === false) { setNotice(NO_CONTROLS); return; }
      heldRef.current = !heldRef.current;
      setNotice(heldRef.current ? "swarm held: no new work" : "swarm released");
      return;
    }
    const rows = rowsRef.current;
    const selected = rows[selectedRowIndex(rows, ownSelection(readSelection()))];
    const verb = BOARD_CONTROLS.get(ch);
    // Control keys act only on a selected member row, never on a member of another team.
    if (selected?.kind !== "member") {
      if (verb !== undefined) setNotice(selected === undefined ? "select a member first" : "select a member: press enter to expand the team");
      else if (selected !== undefined && (key.return || key.rightArrow)) {
        setExpandedGroups((open) => new Set([...open, selected.group]));
        refreshRows();
      }
      return;
    }
    const { id } = selected.member;
    if (key.return || key.rightArrow) setExpandedMember((open) => open === id ? undefined : id);
    else if (key.leftArrow) setExpandedMember(undefined);
    else if (verb !== undefined) pressControl(verb, id);
  };

  const press = (ch: string, key: Key, pasted: boolean): PickerKeyOutcome => {
    if (key.ctrl && ch === "c") { onClose(); return "closed"; } // from the inputs and the questions too
    const open = readInput();
    const pending = readQuestion();
    const mouse = parseMouseEvent(ch);
    if (mouse !== undefined) {
      if (open === undefined && pending === undefined && mouse.kind === "wheel-up") move(-1);
      if (open === undefined && pending === undefined && mouse.kind === "wheel-down") move(1);
      return;
    }
    if (open !== undefined) return pressInInput(open, ch, key);
    if (pasted) return; // text for no input: a pasted letter is not a board key
    return pending !== undefined ? pressAtQuestion(pending, ch, key) : pressBoardKey(ch, key);
  };

  /** True for the rest of a read in which text stood behind an Esc: it was typed for what the Esc closed. */
  const readSpent = useRef(false);
  usePickerInput((ch, key, pasted) => {
    if (!pasted && !key.meta && asConsentKey(key).meta) {
      readSpent.current = true;
      queueMicrotask(() => { readSpent.current = false; });
    }
    if (readSpent.current && !key.escape) return "drop";
    const several = !pasted && !key.ctrl && !key.meta && Array.from(ch).length > 1;
    if (!several || parseMouseEvent(ch) !== undefined || readInput() !== undefined || readQuestion() !== undefined) return press(ch, key, pasted);
    // Keys that arrived as one text are taken one by one; other text is not for the board.
    const typed = splitBoardKeys(ch);
    if (typed === undefined) return "drop";
    for (const one of typed.keys) {
      const outcome = press(one, key, false);
      if (outcome !== undefined) return outcome;
    }
    if (typed.text.length > 0) press(typed.text, key, false);
    // A steer that was opened and written in one read is shown first: its Enter does not send it unseen.
    return readInput()?.mode === "steer" ? "drop" : undefined;
  }, { breaksAreText: () => readInput() !== undefined });

  const header = `${running} running · ${view.totals.done} done · ${view.totals.failed} failed · ⚑ ${view.needsYou.length} need you · ${boardSpend(view.totals.usd)}/${cap === null ? "—" : boardSpend(cap)} · ${fmtDuration(view.totals.elapsedMs)}`;
  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      {/* A full screen shows the top of a board that does not fit, so this notice stands there too. */}
      <Text color={theme.highlight} bold>{asked !== undefined && notice === WINDOW_TOO_SMALL ? WINDOW_TOO_SMALL : "⧉ society board"}</Text>
      <Text color={theme.muted}>{header}</Text>
      {filter.length > 0 ? <Text color={theme.accent}>{`filter: ${filter}`}</Text> : null}
      {input !== undefined ? <Text color={theme.accentBright} wrap="truncate-end">{`${input.mode === "filter" ? "filter" : `steer ${input.target.label}`}: ${input.text}▌`}</Text> : null}
      {asked === undefined && notice !== undefined ? <Text color={theme.muted}>{notice}</Text> : null}
      {view.needsYou.length > 0 ? <Text color={theme.warn}>{`⚑ Needs-you · ${view.needsYou.length}`}</Text> : null}
      {groups.slice(0, APPROVAL_GROUP_ROWS).map((group) => (
        <Text key={group.fingerprint} color={theme.text} wrap="truncate-end">{`  ${group.tool} · ${group.risk} risk · ${group.count} waiting`}</Text>
      ))}
      {groups.length > APPROVAL_GROUP_ROWS ? <Text color={theme.dim}>{`  +${groups.length - APPROVAL_GROUP_ROWS} more approval groups`}</Text> : null}
      <Box flexDirection="column" marginTop={1}>
        {memberCount === 0 ? <Text color={theme.muted}>{"no member activity yet — the society is still forming."}</Text> : displayRows.slice(listed.start, listed.end).map((row, index) =>
          row.kind === "team"
            ? <BoardTeamRow key={row.key} theme={theme} group={boardGroupLabel(row.group, groupBy)} rollup={row.rollup} selected={listed.start + index === selectedAt} expanded={expandedGroups.has(row.group)} />
            : <BoardMemberRow key={row.key} theme={theme} member={row.member} selected={listed.start + index === selectedAt} expanded={expandedMember === row.member.id} />
        )}
        <WindowLine theme={theme} shown={listed} total={displayRows.length} />
      </Box>
      {asked === undefined ? (
        <Text color={theme.dim}>{"↑/↓ select · / filter · g group · enter expand · p pause · x stop · s steer · R retry · H hold · a/r approval · q close"}</Text>
      ) : (
        // At the end of the board, which a small window still shows when it cuts off the top. Wrapped, never
        // cut: whom and what it is about, and the y/n, are what the answer rests on.
        <Box ref={questionRow} flexDirection="column">
          <Text color={theme.warn} wrap="wrap">{boardQuestionText(asked)}</Text>
          {notice !== undefined ? <Text color={theme.muted}>{notice}</Text> : null}
        </Box>
      )}
    </Box>
  );
}

/** The lines the lists take when the screen's height is not given. */
const DEFAULT_VIEWPORT_ROWS = 24;

interface ShownWindow {
  readonly start: number;
  readonly end: number;
}

/**
 * The entries to draw: all when they fit in `rows` lines, else as many as fit around the selected one, less a line that
 * says which they are. `heights` holds the lines each entry takes. A society can have hundreds of members, and none is
 * out of reach.
 */
export function windowAround(heights: readonly number[], selected: number, rows: number): ShownWindow {
  const viewport = Math.max(1, Math.floor(rows));
  if (heights.reduce((sum, height) => sum + height, 0) <= viewport) return { start: 0, end: heights.length };
  let start = selected;
  let end = selected + 1;
  let left = viewport - 1 - (heights[selected] ?? 1);
  for (let grew = true; grew; ) {
    grew = false;
    const below = heights[end];
    if (below !== undefined && below <= left) {
      end += 1;
      left -= below;
      grew = true;
    }
    const above = heights[start - 1];
    if (above !== undefined && above <= left) {
      start -= 1;
      left -= above;
      grew = true;
    }
  }
  return { start, end };
}

/** The lines a row of the board takes: a member's flag and its open activity have lines of their own. */
function boardRowLines(row: BoardDisplayRow, expandedMember: string | undefined): number {
  if (row.kind === "team") return 1;
  const { member } = row;
  const lines = boardMemberLines(member, expandedMember === member.id);
  return 1 + (member.needsYouReasons.length > 0 ? 1 : 0) + lines.length;
}

/** Where PgUp and PgDn go: one screen of entries on. */
function pageStep(selected: number, shown: ShownWindow, total: number, down: boolean): number {
  const step = Math.max(1, shown.end - shown.start - 1);
  return Math.max(0, Math.min(total - 1, down ? selected + step : selected - step));
}

/** The lines a member's section takes, its top margin included. */
function sectionRows(member: SocietyWatchMember, expanded: boolean): number {
  const lines = expanded ? member.lines.length : collapsedLines(member.lines).length;
  return 2 + lines + (lines < member.lines.length ? 1 : 0);
}

function WindowLine({ theme, shown, total }: WithTheme & { readonly shown: ShownWindow; readonly total: number }) {
  if (shown.end - shown.start >= total) return null;
  return <Text color={theme.muted}>{`  ${shown.start + 1}–${shown.end} of ${total} · PgUp/PgDn`}</Text>;
}

/**
 * Society Watch v2. The board model path is incremental and viewport-bounded; the ledger shows the members of a run
 * whose controller sends trees but no board events.
 */
export function SocietyWatchOverlay(props: SocietyWatchOverlayProps) {
  const ledgerOnly = props.board?.totals.members === 0 && watchMembers(props.ledger ?? EMPTY_WATCH_LEDGER).length > 0;
  return props.board !== undefined && !ledgerOnly
    ? <BoardSocietyWatchOverlay {...props} board={props.board} />
    : <SocietyWatchLedgerOverlay {...props} ledger={props.ledger ?? EMPTY_WATCH_LEDGER} />;
}
