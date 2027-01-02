/**
 * The Ink chat app's state + reducer. Pure and testable (no Ink, no React) — the React app holds this
 * via useReducer and feeds it the controller's events through `applyTuiEvent`. Keeping the reducer pure
 * means the whole app's data behavior is verifiable without rendering.
 */
import type {
  TuiApprovalRequest,
  TuiDeliveryState,
  TuiMessage,
  TuiModelOption,
  TuiStatus,
  TuiThinking,
  TuiTool,
  TuiToolCard
} from "./types.js";
import { looksLikeDiff, summarizeDiff } from "./markdown-format.js";
import { withShortKeys } from "../typed-keys.js";
import type { SocietyTree } from "../../society/contract.js";
import { deriveTuiToolState } from "./tool-result-status.js";
import { cellWidth, cutToCells } from "../cell-width.js";
import { surfacePad, surfaceWidth } from "./page.js";
import { classifyToolProgressCategory, coalesceProgressSegments } from "./tool-progress.js";

export interface TuiAppState {
  readonly messages: readonly TuiMessage[];
  /** Live assistant text streaming for the current turn (empty when not streaming). */
  readonly streaming: string;
  readonly thinking?: TuiThinking | undefined;
  readonly tools: readonly TuiTool[];
  /** Settled tools waiting for a text/turn boundary, where read-only bursts can be coalesced. */
  readonly toolRun: readonly TuiToolCard[];
  readonly status: TuiStatus;
  /** Pending approvals in arrival order; resolution is always correlated by id. */
  readonly approvals: readonly TuiApprovalRequest[];
  readonly modelOptions: readonly TuiModelOption[];
  readonly showModelPicker: boolean;
  readonly showCommandPalette: boolean;
  readonly onboarding: boolean;
  /** Live society org tree for the in-flight society turn (undefined when no society turn is running). */
  readonly societyTree?: SocietyTree | undefined;
  /**
   * Count of GENUINE turn/command completions (status frames carrying `settledTurn: true`), plus the
   * one startup-ready frame (`sessionReady: true`) that ends the "starting" busy period. The App's
   * queue drain keys on this — never on a bare busy edge, which also fires on interrupt (Esc and
   * Ctrl-C hold the queue) and on a slash command finishing while a model turn is still streaming.
   */
  readonly turnsSettled: number;
  /** Count of rows whose text was replaced in place; scrollback output has to be redrawn to show it. */
  readonly rowRewrites: number;
  readonly exited: boolean;
}

export function initialTuiState(status: TuiStatus, onboarding = false): TuiAppState {
  const messages: readonly TuiMessage[] = [];
  cleanMessagesCache.add(messages);
  return {
    messages,
    streaming: "",
    tools: [],
    toolRun: [],
    status,
    approvals: [],
    modelOptions: [],
    showModelPicker: false,
    showCommandPalette: false,
    onboarding,
    turnsSettled: 0,
    rowRewrites: 0,
    exited: false
  };
}

export type TuiEvent =
  | { readonly type: "message"; readonly message: TuiMessage }
  /**
   * `after`: what was said behind the row with this id stays, under the messages.
   * `goesOn`: it is the chat that was open, after /rewind for example, and not another one.
   */
  | { readonly type: "loadTranscript"; readonly messages: readonly TuiMessage[]; readonly after?: string; readonly goesOn?: true }
  | { readonly type: "streamDelta"; readonly text: string }
  | { readonly type: "streamEnd" }
  | { readonly type: "tool"; readonly tool: TuiTool }
  | { readonly type: "thinking"; readonly thinking: TuiThinking }
  | { readonly type: "status"; readonly status: Partial<TuiStatus> }
  | { readonly type: "approval"; readonly request: TuiApprovalRequest }
  | { readonly type: "approvalResolved"; readonly id: string }
  | { readonly type: "modelOptions"; readonly options: readonly TuiModelOption[] }
  | { readonly type: "societyTree"; readonly tree: SocietyTree | undefined }
  | { readonly type: "showModelPicker"; readonly show: boolean }
  | { readonly type: "showCommandPalette"; readonly show: boolean }
  | { readonly type: "onboarding"; readonly show: boolean }
  | { readonly type: "localEcho"; readonly text: string; readonly steered?: true; readonly echoId?: string; readonly delivery?: TuiDeliveryState }
  | { readonly type: "updateLocalEcho"; readonly echoId: string; readonly delivery: TuiDeliveryState; readonly text?: string; readonly steered?: true }
  | { readonly type: "system"; readonly text: string; readonly steerEchoId?: string }
  | { readonly type: "clear" }
  | { readonly type: "exit" };

let messageSeq = 0;
function nextId(prefix: string): string {
  messageSeq += 1;
  return `${prefix}-${messageSeq}`;
}

/**
 * Hard character cap on `output` and `raw` retained on settled tool cards inside `TuiAppState.messages`.
 * Compact card rendering truncates at 4,000 chars and verbose mode renders a bounded window; capping
 * settled payloads prevents 200+ turn TUI sessions from retaining megabytes of raw tool dumps.
 */
export const MAX_SETTLED_TOOL_CARD_CHARS = 16_384;
const SETTLED_TOOL_CARD_HEAD_CHARS = 4_096;
/** Newest settled tool cards in `TuiAppState.messages` that retain full `MAX_SETTLED_TOOL_CARD_CHARS` output/raw bodies. */
export const RECENT_FULL_SETTLED_TOOL_CARDS = 24;
/** Compact preview cap for older settled tool cards so long 100+ turn transcripts stay flat in RAM. */
const OLDER_SETTLED_TOOL_PREVIEW_CHARS = 512;
const OLDER_SETTLED_DIFF_HEADER_CHARS = 1_024;

/** Copy a sliced substring into a standalone flat string so V8 can GC the multi-KB parent string. */
function detachSlicedString(value: string): string {
  return value.length === 0 ? "" : Buffer.from(value, "utf16le").toString("utf16le");
}

function capSettledToolText(text: string): string {
  if (text.length <= MAX_SETTLED_TOOL_CARD_CHARS) return text;
  const tailChars = MAX_SETTLED_TOOL_CARD_CHARS - SETTLED_TOOL_CARD_HEAD_CHARS;
  const hiddenChars = text.length - MAX_SETTLED_TOOL_CARD_CHARS;
  const head = detachSlicedString(text.slice(0, SETTLED_TOOL_CARD_HEAD_CHARS));
  const tail = detachSlicedString(text.slice(-tailChars));
  return `${head}\n…(${hiddenChars} chars truncated)\n${tail}`;
}

/** Preserve diff file headers (`diff --git`, `---`, `+++`, `@@`) on old cards so `writerCardDiffs` keeps every touched file. */
function compactOlderDiffText(text: string): string {
  if (text.length <= OLDER_SETTLED_DIFF_HEADER_CHARS) return text;
  const headerLines: string[] = [];
  let chars = 0;
  for (const line of text.split("\n")) {
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("@@ ")
    ) {
      if (chars + line.length + 1 > OLDER_SETTLED_DIFF_HEADER_CHARS) break;
      headerLines.push(detachSlicedString(line));
      chars += line.length + 1;
    }
  }
  if (headerLines.length > 0) {
    return `${headerLines.join("\n")}\n… (${text.length - chars} chars truncated)`;
  }
  return `${detachSlicedString(text.slice(0, OLDER_SETTLED_TOOL_PREVIEW_CHARS))}\n… (${text.length - OLDER_SETTLED_TOOL_PREVIEW_CHARS} chars truncated)`;
}

function compactOlderToolCard(card: TuiToolCard): TuiToolCard {
  const outputLimit =
    card.output !== undefined && looksLikeDiff(card.output)
      ? OLDER_SETTLED_DIFF_HEADER_CHARS
      : OLDER_SETTLED_TOOL_PREVIEW_CHARS;
  const needsOutputCompact = card.output !== undefined && card.output.length > outputLimit + 64;
  const needsRawCompact = card.raw !== undefined && card.raw.length > 0;
  if (!needsOutputCompact && !needsRawCompact) return card;
  const nextRaw = card.raw !== undefined ? "" : undefined;
  const nextOutput = needsOutputCompact
    ? looksLikeDiff(card.output!)
      ? compactOlderDiffText(card.output!)
      : `${detachSlicedString(card.output!.slice(0, OLDER_SETTLED_TOOL_PREVIEW_CHARS))}\n… (${card.output!.length - OLDER_SETTLED_TOOL_PREVIEW_CHARS} chars truncated)`
    : card.output;
  return {
    ...card,
    ...(nextOutput !== undefined ? { output: nextOutput } : {}),
    ...(nextRaw !== undefined ? { raw: nextRaw } : {}),
  };
}

/**
 * Compact heavy `output`/`raw` payloads on settled tool cards older than the newest
 * {@link RECENT_FULL_SETTLED_TOOL_CARDS}, keeping every `TuiMessage` row, summary, `outputPath`,
 * and diff filename header intact for `/history`, `/export`, scrollback, and `writerCardDiffs`.
 */
function compactOlderToolCardsInMessages(messages: readonly TuiMessage[]): readonly TuiMessage[] {
  let seenCards = 0;
  let firstCompactIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const row = messages[i]!;
    if (row.tool !== undefined) {
      seenCards += 1;
      if (seenCards > RECENT_FULL_SETTLED_TOOL_CARDS) {
        const compacted = compactOlderToolCard(row.tool);
        if (compacted !== row.tool) {
          firstCompactIndex = i;
          break;
        }
      }
    } else if (row.toolGroup !== undefined) {
      seenCards += row.toolGroup.length;
      if (seenCards > RECENT_FULL_SETTLED_TOOL_CARDS) {
        if (row.toolGroup.some((card) => compactOlderToolCard(card) !== card)) {
          firstCompactIndex = i;
          break;
        }
      }
    }
  }
  if (firstCompactIndex < 0) return messages;
  const next = messages.slice();
  let cardsFromEnd = 0;
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const row = next[i]!;
    if (row.tool !== undefined) {
      cardsFromEnd += 1;
      if (cardsFromEnd > RECENT_FULL_SETTLED_TOOL_CARDS) {
        const compacted = compactOlderToolCard(row.tool);
        if (compacted !== row.tool) next[i] = { ...row, tool: compacted };
      }
    } else if (row.toolGroup !== undefined) {
      let groupChanged = false;
      const compactedGroup = row.toolGroup.map((card, idx) => {
        const rankFromEnd = cardsFromEnd + (row.toolGroup!.length - idx);
        if (rankFromEnd <= RECENT_FULL_SETTLED_TOOL_CARDS) return card;
        const compacted = compactOlderToolCard(card);
        if (compacted !== card) groupChanged = true;
        return compacted;
      });
      cardsFromEnd += row.toolGroup.length;
      if (groupChanged) next[i] = { ...row, toolGroup: compactedGroup };
    }
  }
  return next;
}

function toolCardFromEvent(tool: TuiTool): TuiToolCard {
  const fullDiffSource =
    tool.raw !== undefined && looksLikeDiff(tool.raw) && tool.raw.length > (tool.output?.length ?? 0)
      ? tool.raw
      : tool.output !== undefined && looksLikeDiff(tool.output)
        ? tool.output
        : undefined;
  const diffTruncated = fullDiffSource !== undefined && fullDiffSource.length > MAX_SETTLED_TOOL_CARD_CHARS;
  const diffSummary = diffTruncated ? summarizeDiff(fullDiffSource) : undefined;
  const diffTotalLines = diffTruncated ? fullDiffSource.split("\n").length : undefined;
  return {
    name: tool.name,
    state: tool.state,
    ...(tool.detail !== undefined ? { detail: tool.detail } : {}),
    ...(tool.output !== undefined ? { output: capSettledToolText(tool.output) } : {}),
    ...(tool.outputPath !== undefined ? { outputPath: tool.outputPath } : {}),
    ...(tool.raw !== undefined ? { raw: capSettledToolText(tool.raw) } : {}),
    ...(tool.summary !== undefined ? { summary: tool.summary } : {}),
    ...(tool.elapsedMs !== undefined ? { elapsedMs: tool.elapsedMs } : {}),
    ...(tool.executionTarget !== undefined ? { executionTarget: tool.executionTarget } : {}),
    ...(diffSummary !== undefined ? { diffSummary } : {}),
    ...(diffTruncated ? { diffTruncated: true } : tool.shownWhole === true ? { shownWhole: true } : {}),
    ...(diffTotalLines !== undefined ? { diffTotalLines } : {})
  };
}

const TOOL_RUN_COALESCE_MIN = 2;

function flushToolRun(state: TuiAppState): Pick<TuiAppState, "messages" | "toolRun"> {
  if (state.toolRun.length === 0) return { messages: state.messages, toolRun: [] };

  const messages = [...state.messages];
  for (const segment of coalesceProgressSegments(state.toolRun, TOOL_RUN_COALESCE_MIN)) {
    if (segment.kind === "group") {
      messages.push({ id: nextId("toolgroup"), role: "tool", text: "", toolGroup: segment.tools });
    } else {
      messages.push({ id: nextId("tool"), role: "tool", text: segment.tool.detail ?? "", tool: segment.tool });
    }
  }
  return { messages: compactOlderToolCardsInMessages(messages), toolRun: [] };
}

/** Add a new row. Row ids are render keys, so a row whose id is taken is shown under a free one. */
function appendTuiMessage(messages: readonly TuiMessage[], message: TuiMessage): readonly TuiMessage[] {
  const taken = (id: string): boolean => messages.some((row) => row.id === id);
  if (!taken(message.id)) return [...messages, message];
  let suffix = messages.length;
  while (taken(`${message.id}:${suffix}`)) suffix += 1;
  return [...messages, { ...message, id: `${message.id}:${suffix}` }];
}

/** Put a message in the transcript: a marked update replaces its row, everything else is a new row. */
function placeTuiMessage(
  state: TuiAppState,
  messages: readonly TuiMessage[],
  message: TuiMessage
): Pick<TuiAppState, "messages" | "rowRewrites"> {
  const index = message.updatesRow === true ? messages.findIndex((row) => row.id === message.id) : -1;
  if (index < 0) return { messages: appendTuiMessage(messages, message), rowRewrites: state.rowRewrites };
  return {
    messages: messages.map((row, rowIndex) => (rowIndex === index ? message : row)),
    rowRewrites: state.rowRewrites + (messages[index]?.text === message.text ? 0 : 1)
  };
}

/** Replayed or restored records may contain the same id more than once; keep the latest payload once. */
function dedupeTuiMessages(messages: readonly TuiMessage[]): readonly TuiMessage[] {
  const deduped: TuiMessage[] = [];
  const positions = new Map<string, number>();
  for (const message of messages) {
    const index = positions.get(message.id);
    if (index === undefined) {
      positions.set(message.id, deduped.length);
      deduped.push(message);
    } else {
      deduped[index] = message;
    }
  }
  return deduped;
}

/** Remove the transient `pendingTurn` marker cleanly under `exactOptionalPropertyTypes: true`. */
function withoutPendingTurn(row: TuiMessage): TuiMessage {
  if (row.pendingTurn === undefined) return row;
  const { pendingTurn: _, ...rest } = row;
  return rest;
}

/** The rows behind the one with this id. */
function saidAfter(messages: readonly TuiMessage[], id: string | undefined): readonly TuiMessage[] {
  const at = id === undefined ? -1 : messages.findIndex((message) => message.id === id);
  return at < 0 ? [] : messages.slice(at + 1);
}

/**
 * Arrays known to contain zero busy-time echoes (`waiting` / `steering` / `pendingTurn`) or steer
 * receipts (`steerEchoId`), enabling O(1) fast paths across long multi-thousand-turn sessions.
 */
const cleanMessagesCache = new WeakSet<readonly TuiMessage[]>();

function isCleanMessageRow(row: TuiMessage): boolean {
  return (
    row.delivery !== "waiting" &&
    row.delivery !== "steering" &&
    row.pendingTurn !== true &&
    row.steerEchoId === undefined
  );
}

function markCleanIf(
  next: readonly TuiMessage[],
  prev: readonly TuiMessage[],
  added?: TuiMessage,
): readonly TuiMessage[] {
  if (cleanMessagesCache.has(prev) && (added === undefined || isCleanMessageRow(added))) {
    cleanMessagesCache.add(next);
  }
  return next;
}

/**
 * Split `messages` into:
 * - `committed`: history belonging to completed work / the current turn;
 * - `deliveredPending`: mid-turn steers already delivered into the STILL-running turn (`pendingTurn: true`)
 *   and their linked steer receipts — kept after the running turn's committed output so they never jump above
 *   active work, yet strictly BEFORE queued future-turn messages;
 * - `queuedTrailing`: undelivered busy echoes (`waiting` / `steering`) and their linked steer receipts.
 *
 * Any settled output from the running turn (`message`, `streamEnd`, `tool`, non-linked `system`) appends to
 * `committed` BEFORE `deliveredPending` and `queuedTrailing`, keeping the transcript strictly chronological
 * (`You 1 -> Omega 1 -> Steer 1 -> You 2 -> Omega 2`).
 */
function partitionTrailingBusyMessages(messages: readonly TuiMessage[]): {
  readonly committed: readonly TuiMessage[];
  readonly deliveredPending: readonly TuiMessage[];
  readonly queuedTrailing: readonly TuiMessage[];
} {
  if (messages.length === 0 || cleanMessagesCache.has(messages)) {
    return { committed: messages, deliveredPending: [], queuedTrailing: [] };
  }
  const deliveredPendingIds = new Set<string>();
  const queuedTrailingIds = new Set<string>();
  let allClean = true;
  for (const row of messages) {
    if (!isCleanMessageRow(row)) allClean = false;
    if (row.echoId !== undefined) {
      if (row.delivery === "waiting" || row.delivery === "steering") {
        queuedTrailingIds.add(row.echoId);
      } else if (row.pendingTurn === true) {
        deliveredPendingIds.add(row.echoId);
      }
    }
  }
  if (allClean) cleanMessagesCache.add(messages);
  if (deliveredPendingIds.size === 0 && queuedTrailingIds.size === 0) {
    return { committed: messages, deliveredPending: [], queuedTrailing: [] };
  }
  const committed: TuiMessage[] = [];
  const deliveredPending: TuiMessage[] = [];
  const queuedTrailing: TuiMessage[] = [];
  for (const row of messages) {
    const isQueued =
      (row.echoId !== undefined && queuedTrailingIds.has(row.echoId)) ||
      (row.steerEchoId !== undefined && queuedTrailingIds.has(row.steerEchoId));
    if (isQueued) {
      queuedTrailing.push(row);
      continue;
    }
    const isDeliveredPending =
      (row.echoId !== undefined && deliveredPendingIds.has(row.echoId)) ||
      (row.steerEchoId !== undefined && deliveredPendingIds.has(row.steerEchoId));
    if (isDeliveredPending) {
      deliveredPending.push(row);
      continue;
    }
    committed.push(row);
  }
  return { committed, deliveredPending, queuedTrailing };
}

function combineTrailing(
  deliveredPending: readonly TuiMessage[],
  queuedTrailing: readonly TuiMessage[],
): readonly TuiMessage[] {
  if (deliveredPending.length === 0) return queuedTrailing;
  if (queuedTrailing.length === 0) return deliveredPending;
  return [...deliveredPending, ...queuedTrailing];
}

function settleDeliveredPending(rows: readonly TuiMessage[]): readonly TuiMessage[] {
  return rows.filter((row) => row.steerEchoId === undefined).map(withoutPendingTurn);
}

/** Place a steer-linked system receipt directly after its echoed user row, replacing any prior receipt for the same echo. */
function placeSteerReceipt(messages: readonly TuiMessage[], receipt: TuiMessage): readonly TuiMessage[] {
  const echoId = receipt.steerEchoId;
  if (echoId === undefined) return appendTuiMessage(messages, receipt);
  const withoutOld = messages.filter((row) => row.steerEchoId !== echoId);
  const echoIndex = withoutOld.findIndex((row) => row.echoId === echoId);
  if (echoIndex < 0) return appendTuiMessage(withoutOld, receipt);
  let insertAt = echoIndex + 1;
  while (insertAt < withoutOld.length && withoutOld[insertAt]?.steerEchoId === echoId) {
    insertAt += 1;
  }
  const taken = (id: string): boolean => withoutOld.some((row) => row.id === id);
  let placed = receipt;
  if (taken(receipt.id)) {
    let suffix = withoutOld.length;
    while (taken(`${receipt.id}:${suffix}`)) suffix += 1;
    placed = { ...receipt, id: `${receipt.id}:${suffix}` };
  }
  return [...withoutOld.slice(0, insertAt), placed, ...withoutOld.slice(insertAt)];
}

/**
 * Partition `messages` while a turn is actively streaming/working so busy-time echoes (waiting, steering,
 * or mid-turn steers still belonging to the live turn) and their linked receipts render BELOW the active
 * turn's live streaming/RunStatus block instead of jumping above already-printed output.
 */
export function partitionActiveTurnEchoes(
  messages: readonly TuiMessage[],
  turnActive: boolean,
): { readonly history: readonly TuiMessage[]; readonly pending: readonly TuiMessage[] } {
  if (!turnActive || messages.length === 0 || cleanMessagesCache.has(messages)) {
    return { history: messages, pending: [] };
  }
  const { committed, deliveredPending, queuedTrailing } = partitionTrailingBusyMessages(messages);
  const pending = combineTrailing(deliveredPending, queuedTrailing);
  if (pending.length === 0) return { history: messages, pending: [] };
  return { history: committed, pending };
}

/**
 * Cap the number of busy-time pending echo groups rendered inside the fixed `flexShrink={0}` chrome
 * region so 12+ queued messages on an 80×24 terminal never push the composer or footer off-screen.
 * Linked steer receipts stay grouped with their parent user echo and are never counted separately.
 */
export function boundPendingBusyEchoes(
  pending: readonly TuiMessage[],
  rows: number,
  columns?: number,
): { readonly visible: readonly TuiMessage[]; readonly hiddenCount: number } {
  if (pending.length === 0) return { visible: pending, hiddenCount: 0 };
  const groups: TuiMessage[][] = [];
  for (const row of pending) {
    if (row.steerEchoId !== undefined && groups.length > 0) {
      groups.at(-1)!.push(row);
    } else {
      groups.push([row]);
    }
  }
  const maxGroups = rows <= 14 ? 1 : rows < 40 ? 2 : 3;
  const hiddenCount = Math.max(0, groups.length - maxGroups);
  const kept = hiddenCount > 0 ? groups.slice(-maxGroups) : groups;
  const placeRoom =
    columns !== undefined ? Math.max(12, surfaceWidth(columns) - 2 * surfacePad(columns)) : undefined;
  const truncateToOneLine = rows <= 36 || (columns !== undefined && columns <= 120);
  const visible = kept.flatMap((group) =>
    group.map((row) => {
      if (row.role !== "user") {
        if (rows <= 14 && placeRoom !== undefined && cellWidth(row.text) > placeRoom) {
          return { ...row, text: cutToCells(row.text.replace(/\s+/gu, " ").trim(), placeRoom) };
        }
        return row;
      }
      if (!truncateToOneLine) return row;
      const collapsed = row.text.includes("\n") ? row.text.replace(/\s+/gu, " ").trim() : row.text;
      if (placeRoom === undefined) {
        return collapsed === row.text ? row : { ...row, text: collapsed };
      }
      // Reserve `❯ ` (2 cells, where the window has no column for it) + inline delivery label + 2-cell gap so every waiting/steering echo fits on 1 line.
      const noteCells =
        row.delivery === "steering"
          ? 14
          : row.delivery === "waiting"
            ? 7
            : row.delivery === "refused"
              ? 10
              : row.delivery === "restored"
                ? 17
                : 0;
      const maxCells = Math.max(8, placeRoom - 2 - noteCells);
      const bounded = cellWidth(collapsed) > maxCells ? cutToCells(collapsed, maxCells) : collapsed;
      return bounded === row.text ? row : { ...row, text: bounded };
    }),
  );
  return { visible, hiddenCount };
}

export function applyTuiEvent(state: TuiAppState, event: TuiEvent): TuiAppState {
  switch (event.type) {
    case "message": {
      if (event.message.steerEchoId !== undefined) {
        return {
          ...state,
          messages: placeSteerReceipt(state.messages, event.message),
          rowRewrites: state.rowRewrites + 1,
        };
      }
      const flushed = flushToolRun(state);
      const { committed, deliveredPending, queuedTrailing } = partitionTrailingBusyMessages(flushed.messages);
      const trailing = combineTrailing(deliveredPending, queuedTrailing);
      // A notice must never erase the answer the operator is reading: only an assistant message (the
      // text that replaces the stream) or an explicit `discard` clears the live buffer.
      const disposition = event.message.liveStream ?? (event.message.role === "assistant" ? "discard" : "keep");
      const repositioned = trailing.length > 0 ? 1 : 0;
      if (disposition === "keep") {
        const placed = placeTuiMessage(state, committed, event.message);
        const messages = trailing.length === 0 ? placed.messages : [...placed.messages, ...trailing];
        return { ...state, messages, rowRewrites: placed.rowRewrites + repositioned, toolRun: [] };
      }
      const folded: readonly TuiMessage[] = disposition === "fold" && state.streaming.trim().length > 0
        ? [{ id: nextId("a"), role: "assistant", text: state.streaming }]
        : [];
      const placed = placeTuiMessage(state, [...committed, ...folded], event.message);
      const messages = trailing.length === 0 ? placed.messages : [...placed.messages, ...trailing];
      return {
        ...state,
        messages,
        rowRewrites: placed.rowRewrites + repositioned,
        toolRun: [],
        streaming: "",
        thinking: undefined,
      };
    }
    case "loadTranscript": {
      // Replace the transcript wholesale (resume reload, SE1b). Carry any pending busy echoes so waiting/steering user rows never vanish before delivery.
      const base = dedupeTuiMessages([...event.messages, ...saidAfter(state.messages, event.after)]);
      const seenEchoIds = new Set(base.map((row) => row.echoId).filter((id): id is string => id !== undefined));
      const pendingEchoes = state.messages.filter(
        (row) =>
          row.echoId !== undefined &&
          (row.delivery === "waiting" || row.delivery === "steering") &&
          !seenEchoIds.has(row.echoId),
      );
      return {
        ...state,
        messages: pendingEchoes.length > 0 ? [...base, ...pendingEchoes] : base,
        toolRun: [],
        streaming: "",
        tools: [],
        thinking: undefined,
        societyTree: undefined,
      };
    }
    case "streamDelta":
      return { ...state, streaming: state.streaming + event.text };
    case "streamEnd": {
      // The society tree is turn-scoped progress (like tools) — clear it when the turn settles; the final
      // answer has already folded into the assistant message.
      const flushed = flushToolRun(state);
      const { committed, deliveredPending, queuedTrailing } = partitionTrailingBusyMessages(flushed.messages);
      const settledDelivered = settleDeliveredPending(deliveredPending);
      const flushedToolsBeforeTrailing = state.toolRun.length > 0 && queuedTrailing.length > 0;
      if (state.streaming.length === 0) {
        const nextMessages =
          deliveredPending.length === 0 && queuedTrailing.length === 0
            ? committed
            : [...committed, ...settledDelivered, ...queuedTrailing];
        const rewrote = deliveredPending.length > 0 || flushedToolsBeforeTrailing;
        return {
          ...state,
          messages: nextMessages,
          rowRewrites: state.rowRewrites + (rewrote ? 1 : 0),
          toolRun: [],
          tools: [],
          societyTree: undefined,
          ...(state.thinking !== undefined ? { thinking: undefined } : {}),
        };
      }
      const finalized: TuiMessage = { id: nextId("a"), role: "assistant", text: state.streaming };
      const nextMessages =
        deliveredPending.length === 0 && queuedTrailing.length === 0
          ? markCleanIf([...committed, finalized], committed, finalized)
          : [...committed, finalized, ...settledDelivered, ...queuedTrailing];
      const rewrote = deliveredPending.length > 0 || queuedTrailing.length > 0;
      return {
        ...state,
        messages: nextMessages,
        rowRewrites: state.rowRewrites + (rewrote ? 1 : 0),
        toolRun: [],
        streaming: "",
        tools: [],
        thinking: undefined,
        societyTree: undefined
      };
    }
    case "tool": {
      const effectiveState = deriveTuiToolState(event.tool);
      const eventTool = effectiveState === event.tool.state ? event.tool : { ...event.tool, state: effectiveState };
      const idx = state.tools.findIndex((t) => t.id === eventTool.id);
      const tools = idx >= 0
        ? state.tools.map((t) => (t.id === eventTool.id ? eventTool : t))
        : [...state.tools, eventTool];
      if (eventTool.state === "ok" || eventTool.state === "failed") {
        const remaining = tools.filter((t) => t.id !== eventTool.id);
        const card = toolCardFromEvent(eventTool);
        if (eventTool.state === "ok" && classifyToolProgressCategory(card) !== "other") {
          return { ...state, tools: remaining, toolRun: [...state.toolRun, card] };
        }
        const flushed = flushToolRun(state);
        const { committed, deliveredPending, queuedTrailing } = partitionTrailingBusyMessages(flushed.messages);
        const trailing = combineTrailing(deliveredPending, queuedTrailing);
        const standalone: TuiMessage = { id: `tool-${eventTool.id}-${eventTool.state}`, role: "tool", text: eventTool.detail ?? "", tool: card };
        const appended = compactOlderToolCardsInMessages(appendTuiMessage(committed, standalone));
        return {
          ...state,
          tools: remaining,
          toolRun: [],
          messages: trailing.length === 0 ? appended : [...appended, ...trailing],
          rowRewrites: state.rowRewrites + (trailing.length > 0 ? 1 : 0),
        };
      }
      return { ...state, tools };
    }
    case "thinking":
      return { ...state, thinking: event.thinking };
    case "status": {
      // A settle frame BUMPS the completion counter (the drain trigger) instead of parking a sticky
      // flag in `status` — later partial frames must not read as fresh completions.
      const { settledTurn, sessionReady, interrupted: _interrupted, ...statusPatch } = event.status;
      const turnEnded = settledTurn === true || sessionReady === true || statusPatch.busy === false;
      let nextMessages = state.messages;
      let rewroteOnSettle = false;
      if (turnEnded && state.messages.length > 0 && !cleanMessagesCache.has(state.messages)) {
        const { committed, deliveredPending, queuedTrailing } = partitionTrailingBusyMessages(state.messages);
        // Preserve linked notices for waiting/steering echoes AND refused echoes (so refusal reasons never disappear at settle).
        const preservedReceiptIds = new Set<string>();
        for (const row of queuedTrailing) {
          if (row.echoId !== undefined) preservedReceiptIds.add(row.echoId);
        }
        for (const row of committed) {
          if (row.echoId !== undefined && row.delivery === "refused") preservedReceiptIds.add(row.echoId);
        }
        const hasOrphanedReceipt = committed.some(
          (row) => row.steerEchoId !== undefined && !preservedReceiptIds.has(row.steerEchoId),
        );
        if (deliveredPending.length > 0 || hasOrphanedReceipt) {
          const cleanCommitted = hasOrphanedReceipt
            ? committed.filter((row) => row.steerEchoId === undefined || preservedReceiptIds.has(row.steerEchoId))
            : committed;
          const settledDelivered = settleDeliveredPending(deliveredPending);
          const cleaned = [...cleanCommitted, ...settledDelivered, ...queuedTrailing];
          if (queuedTrailing.length === 0 && cleaned.every(isCleanMessageRow)) {
            cleanMessagesCache.add(cleaned);
          }
          nextMessages = cleaned;
          rewroteOnSettle = true;
        }
      }
      return {
        ...state,
        messages: nextMessages,
        rowRewrites: state.rowRewrites + (rewroteOnSettle ? 1 : 0),
        status: { ...state.status, ...statusPatch },
        ...(settledTurn === true || sessionReady === true ? { turnsSettled: state.turnsSettled + 1 } : {})
      };
    }
    case "approval": {
      const index = state.approvals.findIndex((request) => request.id === event.request.id);
      const approvals = index < 0
        ? [...state.approvals, event.request]
        : state.approvals.map((request, requestIndex) => requestIndex === index ? event.request : request);
      return { ...state, approvals };
    }
    case "approvalResolved": {
      const index = state.approvals.findIndex((request) => request.id === event.id);
      if (index < 0) return state;
      return { ...state, approvals: state.approvals.filter((request) => request.id !== event.id) };
    }
    case "modelOptions":
      return { ...state, modelOptions: event.options };
    case "societyTree":
      return { ...state, societyTree: event.tree };
    case "showModelPicker":
      return { ...state, showModelPicker: event.show };
    case "showCommandPalette":
      return { ...state, showCommandPalette: event.show };
    case "onboarding":
      return { ...state, onboarding: event.show };
    case "localEcho": {
      const isPendingBusy = event.delivery === "waiting" || event.delivery === "steering";
      // Do NOT flush Turn 1's active toolRun when echoing a busy follow-up/steer: toolRun belongs to Turn 1.
      const base = isPendingBusy ? { messages: state.messages, toolRun: state.toolRun } : flushToolRun(state);
      const nextText = withShortKeys(event.text);
      if (event.echoId !== undefined) {
        const existingIndex = base.messages.findIndex((row) => row.echoId === event.echoId);
        if (existingIndex >= 0) {
          const prev = base.messages[existingIndex]!;
          const updated: TuiMessage = {
            ...(isPendingBusy ? prev : withoutPendingTurn(prev)),
            text: nextText,
            ...(event.steered === true ? { steered: true as const } : {}),
            ...(event.delivery !== undefined ? { delivery: event.delivery } : {}),
            ...(isPendingBusy ? { pendingTurn: true as const } : {}),
          };
          const changed = prev.text !== updated.text || prev.delivery !== updated.delivery || prev.steered !== updated.steered;
          return {
            ...state,
            toolRun: base.toolRun,
            messages: base.messages.map((row, i) => (i === existingIndex ? updated : row)),
            rowRewrites: state.rowRewrites + (changed ? 1 : 0),
          };
        }
      }
      const added: TuiMessage = {
        id: nextId("u"),
        role: "user",
        text: nextText,
        at: Date.now(),
        ...(event.steered === true ? { steered: true as const } : {}),
        ...(event.echoId !== undefined ? { echoId: event.echoId } : {}),
        ...(event.delivery !== undefined ? { delivery: event.delivery } : {}),
        ...(isPendingBusy ? { pendingTurn: true as const } : {}),
      };
      return {
        ...state,
        toolRun: base.toolRun,
        messages: markCleanIf([...base.messages, added], base.messages, added),
      };
    }
    case "updateLocalEcho": {
      const index = state.messages.findIndex((row) => row.echoId === event.echoId);
      if (index < 0) return state;
      const prev = state.messages[index]!;
      const nextText = event.text !== undefined ? withShortKeys(event.text) : prev.text;
      // Keep mid-turn delivered steers below the STILL-running turn until it settles, so they never jump above active work.
      // Queued waiting echoes that just drained (`prev.delivery === "waiting" -> "delivered"`) become the active new turn header.
      const turnActive =
        state.status.busy || state.streaming.length > 0 || state.tools.length > 0 || state.toolRun.length > 0;
      const keepPendingTurn =
        event.delivery === "waiting" ||
        event.delivery === "steering" ||
        (event.delivery === "delivered" && prev.delivery === "steering" && turnActive);
      const updated: TuiMessage = {
        ...(keepPendingTurn ? prev : withoutPendingTurn(prev)),
        text: nextText,
        delivery: event.delivery,
        ...(event.steered === true ? { steered: true as const } : {}),
        ...(keepPendingTurn ? { pendingTurn: true as const } : {}),
      };
      const dropLinkedReceipts = prev.delivery !== event.delivery;
      const nextMessages = state.messages
        .map((row, i) => (i === index ? updated : row))
        .filter((row) => !(dropLinkedReceipts && row.steerEchoId === event.echoId));
      const changed =
        prev.text !== updated.text ||
        prev.delivery !== updated.delivery ||
        prev.steered !== updated.steered ||
        nextMessages.length !== state.messages.length;
      return {
        ...state,
        messages: nextMessages,
        rowRewrites: state.rowRewrites + (changed ? 1 : 0),
      };
    }
    case "system": {
      if (event.steerEchoId !== undefined) {
        const receipt: TuiMessage = {
          id: nextId("s"),
          role: "system",
          text: event.text,
          steerEchoId: event.steerEchoId,
        };
        return {
          ...state,
          messages: placeSteerReceipt(state.messages, receipt),
          rowRewrites: state.rowRewrites + 1,
        };
      }
      const flushed = flushToolRun(state);
      const { committed, deliveredPending, queuedTrailing } = partitionTrailingBusyMessages(flushed.messages);
      const trailing = combineTrailing(deliveredPending, queuedTrailing);
      const added: TuiMessage = { id: nextId("s"), role: "system", text: event.text };
      return {
        ...state,
        toolRun: [],
        messages: trailing.length === 0 ? [...committed, added] : [...committed, added, ...trailing],
        rowRewrites: state.rowRewrites + (trailing.length > 0 ? 1 : 0),
      };
    }
    case "clear":
      return { ...state, messages: [], toolRun: [], streaming: "", tools: [], thinking: undefined, societyTree: undefined };
    case "exit":
      return { ...state, exited: true };
    default:
      return state;
  }
}
