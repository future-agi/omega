/**
 * ProcessPanel (Phase U) — a scannable, dense view of everything currently running under the chat session:
 * background tasks, the active society, governed shell jobs, scheduled jobs, and connected MCP servers.
 * PURE consumer: its only inputs are a normalized `RunningProcess[]` (from `process-registry`) + the theme;
 * it imports NOTHING from the engine or the live runtime, so it is fully render-testable in isolation.
 *
 * Enter opens what can be done with the marked one, and "Stop it" there calls `onCancel`: the live controller does the rest.
 */
import { Text } from "ink";
import { useState } from "react";
import { usePickerInput } from "../picker-input.js";
import type { WithTheme } from "../types.js";
import { partHiddenFirst } from "../../terminal-text-sanitizer.js";
import { processStatusGlyph, summarizeProcesses, type ProcessStatus, type RunningProcess } from "../../process-registry.js";
import { formatHostResourceUsage, type HostResourceUsage } from "../../process-resource-usage.js";
import { parseMouseEvent } from "../mouse.js";
import { rolesOf } from "../theme.js";
import { ChoiceHint, PAGE_HINT } from "./choice-hint.js";
import { ChoiceScreen, linesInView } from "./ChoiceScreen.js";
import { ListFrame } from "./ListFrame.js";
import { listCardRows } from "./surface/ListCard.js";
import { MarkedRow } from "./surface/MarkedRow.js";
import type { Tone } from "./surface/Words.js";

/** What a key means while the panel is on screen. */
export type ProcessPanelKeyAction =
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  | { readonly kind: "close" }
  /** Follow the selected background lane without affecting the foreground turn. */
  | { readonly kind: "followSelected" }
  /** W2-05 — act on the SELECTED row only (scheduled → cancel, task → cancel, shell → kill its tree). */
  | { readonly kind: "noop" };

interface ProcessPanelKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly escape?: boolean;
  readonly return?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

/**
 * Pure key dispatch for the panel. `k`/`c` are DESTRUCTIVE here (cancel a task, SIGTERM→SIGKILL a shell
 * tree), and Ink reports Ctrl-C as `c` with `key.ctrl` — so a modified key never reaches them: Ctrl-C is
 * the universal "get me out" and closes the panel, Ctrl-K is nothing. The wheel moves the selection;
 * a click is consumed and ignored (it has no row oracle and must never fall through to a kill).
 */
export function processPanelKeyAction(input: string, key: ProcessPanelKey): ProcessPanelKeyAction {
  const mouse = parseMouseEvent(input);
  if (mouse !== undefined) {
    return mouse.kind === "wheel-up"
      ? { kind: "move", delta: -1 }
      : mouse.kind === "wheel-down" ? { kind: "move", delta: 1 } : { kind: "noop" };
  }
  if (key.escape === true || (key.ctrl === true && input === "c")) { return { kind: "close" }; }
  if (key.upArrow === true) { return { kind: "move", delta: -1 }; }
  if (key.downArrow === true) { return { kind: "move", delta: 1 }; }
  if (key.return === true) { return { kind: "followSelected" }; }
  return { kind: "noop" };
}

// W2-05 — the glyph comes from the registry (stale ⇒ ↻ resumable, never the failure ✗).
const statusGlyph = processStatusGlyph;

const TONES: ReadonlyMap<ProcessStatus, Tone> = new Map<ProcessStatus, Tone>([
  ["done", "good"],
  ["failed", "bad"],
  ["stale", "waits"], // W2-05 — resumable + attention-worthy, NOT an error
]);

/** A short, fixed-width kind tag so rows align (`[task ] [agent] [shell] …`). */
function kindTag(kind: RunningProcess["kind"]): string {
  switch (kind) {
    case "background-task":
      return "task ";
    case "society":
      return "agent";
    case "shell":
      return "shell";
    case "scheduled":
      return "sched";
    case "mcp":
      return "mcp  ";
    default:
      return "?    ";
  }
}

function ProcessRow({
  theme,
  proc,
  selected
}: WithTheme & { readonly proc: RunningProcess; readonly selected: boolean }) {
  const inOneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();
  return (
    <>
      <MarkedRow
        theme={theme}
        isMarked={selected}
        words={[{ text: `${statusGlyph(proc.status)} `, tone: proc.attention?.needsYou === true || proc.attention?.stalled !== undefined ? "waits" : TONES.get(proc.status) ?? "omega" }, { text: `[${kindTag(proc.kind)}] `, tone: "muted" }, partHiddenFirst(inOneLine(proc.label))]}
        {...(proc.detail === undefined ? {} : { more: inOneLine(proc.detail) })}
      />
      {selected && proc.output !== undefined && proc.output.trim().length > 0 ? (
        <Text color={rolesOf(theme).dim} wrap="truncate-end">{`  ${inOneLine(proc.output)}`}</Text>
      ) : null}
    </>
  );
}

/** Below the list: the rows at the bottom of the window, and the one that Ink keeps free. */
const ROWS_BELOW = 3;

export interface ProcessPanelProps extends WithTheme {
  /** Of the window: only the lines around the marked one are drawn that it has room for. */
  readonly rows?: number | undefined;
  readonly processes: readonly RunningProcess[];
  /** Current resource sample for the main Omega process and its workspace filesystem. */
  readonly resources?: HostResourceUsage;
  /** Highlight the selected row (the controller drives selection + the kill on it). */
  readonly selectedId?: string;
  /** Cancel/kill callback — surfaced in the hint row; the integrator invokes it from the live controller. */
  readonly onCancel?: (id: string | undefined) => void;
  /** The answer goes on without waiting for this command, which runs on beside the chat. */
  readonly onLetGo?: (id: string) => void;
  /**
   * The panel's keys, delivered only while the panel is MOUNTED. The handler used to live in App behind
   * `isActive: processPanelOpen`, independent of which overlay actually rendered — so with a session
   * picker on top, a `k` typed into its filter also killed a process.
   */
  readonly onKey?: (action: Exclude<ProcessPanelKeyAction, { readonly kind: "noop" }>) => void;
  /** Text is the begin of a message and goes there; the caller closes the page. */
  readonly onText?: ((text: string, isPaste: boolean) => void) | undefined;
}

/**
 * Render the process list. Header summarizes "N running" of the total; each row shows a status glyph, a
 * fixed-width kind tag, the label, and an optional detail. Empty list → a single muted line. The kill hint
 * appears only when `onCancel` is wired (the integrator owns the actual interrupt).
 */
export function ProcessPanel({ rows, theme, processes, resources, selectedId, onCancel, onLetGo, onKey, onText }: ProcessPanelProps) {
  const summary = summarizeProcesses(processes);
  // Enter opens what can be done with the marked one. No letter stops anything: it would be the begin of a message.
  const [openId, setOpenId] = useState<string | undefined>(undefined);
  const open = onKey === undefined || onCancel === undefined ? undefined : processes.find(({ id }) => id === openId);
  usePickerInput((input, key, pasted) => {
    if (pasted) return "for-message";
    const action = processPanelKeyAction(input, key);
    if (action.kind === "followSelected") {
      if (processes.some(({ id }) => id === selectedId)) setOpenId(selectedId);
      else onCancel?.(selectedId); // it is over by now, or none is marked: the chat says so
      return "drop"; // an Enter in the same read came before the lines were on the screen
    }
    if (action.kind !== "noop") { onKey?.(action); }
    return action.kind === "close" ? "closed" : undefined;
  }, { isActive: onKey !== undefined && open === undefined, onText });
  if (open !== undefined) {
    const isOver = open.status === "done" || open.status === "failed";
    return (
      <ChoiceScreen<"follow" | "keep" | "let-go" | "stop">
        key={open.id}
        theme={theme}
        title={open.label}
        digits={false}
        lines={[
          ...(open.kind === "background-task" ? [{ value: "follow" as const, words: "See what it does" }] : []),
          { value: "keep", words: isOver ? "Close" : "Let it run" },
          ...(isOver || open.holdsChat !== true || onLetGo === undefined ? [] : [{ value: "let-go" as const, words: "Go on while it runs" }]),
          ...(isOver ? [] : [{ value: "stop" as const, words: "Stop it" }]),
        ]}
        onChoose={(chosen) => {
          setOpenId(undefined);
          if (chosen === "follow") onKey?.({ kind: "followSelected" });
          else if (chosen === "let-go") onLetGo?.(open.id);
          else if (chosen === "stop") onCancel?.(open.id);
        }}
        onBack={() => setOpenId(undefined)}
        onText={onText}
      />
    );
  }

  const marked = processes.findIndex(({ id }) => id === selectedId);
  // The empty row above, the use of the machine, and what the marked one has printed last.
  const around = 1 + (resources === undefined ? 0 : 1) + ((processes[marked]?.output ?? "").trim() === "" ? 0 : 1);
  const room = rows === undefined ? processes.length : rows - ROWS_BELOW - listCardRows(theme, rows) - around;
  const { start, end } = linesInView(processes.length, Math.max(0, marked), room);
  const isCut = end - start < processes.length;
  return (
    <ListFrame
      theme={theme}
      rows={rows}
      title="Running work"
      note={isCut ? `${summary.running} active · ${start + 1} to ${end} of ${summary.total}` : `${summary.running} active · ${summary.total} total`}
      head={resources === undefined ? undefined : <Text color={rolesOf(theme).muted} wrap="truncate-end">{formatHostResourceUsage(resources)}</Text>}
      foot={
        processes.length > 0 && onCancel !== undefined ? (
          <ChoiceHint theme={theme} />
        ) : onKey !== undefined ? (
          <ChoiceHint theme={theme} text={PAGE_HINT} />
        ) : undefined
      }
    >
      {processes.length === 0 ? (
        <Text color={rolesOf(theme).muted}>Nothing runs right now.</Text>
      ) : (
        processes.slice(start, end).map((proc) => (
          <ProcessRow key={proc.id} theme={theme} proc={proc} selected={proc.id === selectedId} />
        ))
      )}
    </ListFrame>
  );
}
