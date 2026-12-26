/**
 * X-6 (b) — THE PER-RUN ACCUMULATOR, OFFERED TO THE MODEL.
 *
 * `packages/core/src/runtime.ts` accumulates `toolResults` (`{name, ok, error, content}`) for the
 * duration of a run. That accumulator feeds the screen (tool cards, the HUD) and the evals (run
 * receipts, benchmark grading) — and it is never put in front of the model. The consequence the
 * owner hit verbatim: *"the agent is not aware whats happening, like i asked status, it canno
 * reply."* Asked "what are you doing / what just failed", the model has no source of truth for its
 * OWN run and either guesses or refuses.
 *
 * This module is the read-side of that accumulator, kept by the surface rather than the core: the
 * TUI already sees every `model.stream.tool_call` and every `onToolResult`, so it can maintain the
 * same tally and hand it to the model through a read-only status organ (`harness_status.thisRun`).
 *
 * Three properties matter and are tested:
 *  1. LIVE MID-TURN — a tool call the model made two steps ago is visible to a `harness_status` call
 *     it makes now. Without this, "what have you tried?" is unanswerable during the very turn where
 *     it matters most.
 *  2. SURVIVES THE TURN — the owner asked "status" as a FOLLOW-UP message, after `web_search` hung.
 *     By then the core's per-run array is gone, so the ledger keeps a bounded ring of recent turns.
 *  3. NEVER LIES — counts come only from observed events. Nothing is inferred, no field is
 *     fabricated when a value was not seen, and every string is redacted and clamped.
 *
 * Pure, dependency-light, and never throws: a bookkeeping failure must not be able to break a turn.
 */
import { redactSensitiveText } from "./local-diagnostics.js";

export const CHAT_RUN_ACTIVITY_PROTOCOL = "omega-chat-run-activity/v0" as const;

/** Longest free-text field kept in the ledger (model-facing, so budget-conscious). */
const MAX_TEXT = 160;
/** Default number of settled turns retained after the current one. */
const DEFAULT_MAX_TURNS = 6;
/** Default number of tool records retained per turn (oldest dropped, count preserved). */
const DEFAULT_MAX_TOOLS_PER_TURN = 24;

export type ChatRunTurnState = "running" | "settled" | "failed" | "interrupted";

/** One settled tool call, as the model should see it. */
export interface ChatRunToolRecord {
  readonly name: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly elapsedMs?: number;
  /** Which lane ran it when it was not the main model turn — e.g. `"team: researcher"`. */
  readonly via?: string;
}

/** One turn of this session, as the model should see it. */
export interface ChatRunTurnRecord {
  readonly turn: number;
  readonly state: ChatRunTurnState;
  readonly request: string;
  readonly startedAt: string;
  readonly toolsStarted: number;
  readonly toolsSettled: number;
  readonly toolsFailed: number;
  readonly tools: readonly ChatRunToolRecord[];
  readonly droppedToolRecords?: number;
  readonly durationMs?: number;
  readonly route?: string;
  readonly agents?: number;
  readonly error?: string;
}

/** What `harness_status.thisRun` reports. */
export interface ChatRunActivitySnapshot {
  readonly protocol: typeof CHAT_RUN_ACTIVITY_PROTOCOL;
  readonly observed: true;
  readonly turnsStarted: number;
  readonly toolCallsStarted: number;
  readonly toolCallsSettled: number;
  readonly toolCallsFailed: number;
  readonly current?: ChatRunTurnRecord;
  readonly inFlightTools: readonly string[];
  readonly recentTurns: readonly ChatRunTurnRecord[];
  readonly lastError?: string;
  readonly note: string;
}

export interface ChatRunActivityLedgerOptions {
  readonly maxTurns?: number;
  readonly maxToolsPerTurn?: number;
  readonly now?: () => number;
}

export interface ChatRunActivityToolResultInput {
  readonly id?: string;
  readonly name: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly elapsedMs?: number;
  /** Set for a lane whose START is not observable here (society/team members report results only). */
  readonly via?: string;
}

export interface ChatRunActivitySettleInput {
  readonly state: Exclude<ChatRunTurnState, "running">;
  readonly error?: string;
  readonly route?: string;
  readonly agents?: number;
}

export interface ChatRunActivityLedger {
  beginTurn(turn: number, request: string, meta?: { readonly route?: string }): void;
  recordToolStart(id: string, name: string): void;
  recordToolResult(result: ChatRunActivityToolResultInput): void;
  settleTurn(input: ChatRunActivitySettleInput): void;
  /** The chat of the turns so far was deleted: what was asked in them is not told any more. */
  forgetRequests(): void;
  snapshot(): ChatRunActivitySnapshot;
}

interface MutableTurn {
  turn: number;
  state: ChatRunTurnState;
  request: string;
  startedAt: string;
  startedMs: number;
  toolsStarted: number;
  toolsSettled: number;
  toolsFailed: number;
  tools: ChatRunToolRecord[];
  dropped: number;
  durationMs?: number;
  route?: string;
  agents?: number;
  error?: string;
}

/** Redact, collapse to one line, clamp. Model-facing text is never raw provider/tool output. */
export function clampRunActivityText(value: string, max = MAX_TEXT): string {
  const flat = redactSensitiveText(value).replace(/\s+/gu, " ").trim();
  if (flat.length === 0) {
    return "";
  }
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * A one-line English gloss of the snapshot. The model gets the structured record AND this line so a
 * small model that skims can still answer "what are you doing right now" correctly.
 */
export function summarizeRunActivity(snapshot: ChatRunActivitySnapshot): string {
  if (snapshot.turnsStarted === 0) {
    return "No turn has run in this session yet — nothing has been attempted.";
  }
  const current = snapshot.current;
  const head = current !== undefined && current.state === "running"
    ? `Turn ${current.turn} is running right now: ${current.toolsSettled}/${current.toolsStarted} tool calls settled` +
      (snapshot.inFlightTools.length > 0 ? `, waiting on ${snapshot.inFlightTools.join(", ")}` : "")
    : `No turn is running; ${snapshot.turnsStarted} turn(s) have run this session`;
  const tally = `${snapshot.toolCallsSettled} tool call(s) settled, ${snapshot.toolCallsFailed} failed`;
  const failure = snapshot.lastError !== undefined ? ` Most recent failure: ${snapshot.lastError}.` : "";
  return `${head}. Session totals: ${tally}.${failure}`;
}

function freezeTurn(turn: MutableTurn): ChatRunTurnRecord {
  return {
    turn: turn.turn,
    state: turn.state,
    request: turn.request,
    startedAt: turn.startedAt,
    toolsStarted: turn.toolsStarted,
    toolsSettled: turn.toolsSettled,
    toolsFailed: turn.toolsFailed,
    tools: [...turn.tools],
    ...(turn.dropped > 0 ? { droppedToolRecords: turn.dropped } : {}),
    ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
    ...(turn.route !== undefined ? { route: turn.route } : {}),
    ...(turn.agents !== undefined ? { agents: turn.agents } : {}),
    ...(turn.error !== undefined ? { error: turn.error } : {}),
  };
}

/**
 * Build the ledger. `maxTurns` bounds the retained history (the current turn is always kept on top
 * of it); `maxToolsPerTurn` bounds per-turn detail while the COUNTS stay exact — a truncated turn
 * reports `droppedToolRecords` rather than silently under-reporting what it did.
 */
export function createChatRunActivityLedger(
  options: ChatRunActivityLedgerOptions = {},
): ChatRunActivityLedger {
  const maxTurns = Math.max(1, options.maxTurns ?? DEFAULT_MAX_TURNS);
  const maxToolsPerTurn = Math.max(1, options.maxToolsPerTurn ?? DEFAULT_MAX_TOOLS_PER_TURN);
  const now = options.now ?? (() => Date.now());
  const settled: ChatRunTurnRecord[] = [];
  const inFlight = new Map<string, string>();
  let current: MutableTurn | undefined;
  let turnsStarted = 0;
  let toolCallsStarted = 0;
  let toolCallsSettled = 0;
  let toolCallsFailed = 0;
  let lastError: string | undefined;

  const pushSettled = (record: ChatRunTurnRecord): void => {
    settled.unshift(record);
    if (settled.length > maxTurns) {
      settled.length = maxTurns;
    }
  };

  return {
    beginTurn(turn, request, meta) {
      // A turn beginning while another is still open (supersede/queue drain) settles the previous one
      // as interrupted rather than dropping it — the ledger must never lose a turn that really ran.
      if (current !== undefined && current.state === "running") {
        current.state = "interrupted";
        current.durationMs = Math.max(0, now() - current.startedMs);
        pushSettled(freezeTurn(current));
      } else if (current !== undefined) {
        pushSettled(freezeTurn(current));
      }
      inFlight.clear();
      turnsStarted += 1;
      const startedMs = now();
      current = {
        turn,
        state: "running",
        request: clampRunActivityText(request),
        startedAt: new Date(startedMs).toISOString(),
        startedMs,
        toolsStarted: 0,
        toolsSettled: 0,
        toolsFailed: 0,
        tools: [],
        dropped: 0,
        ...(meta?.route !== undefined ? { route: meta.route } : {}),
      };
    },

    recordToolStart(id, name) {
      toolCallsStarted += 1;
      inFlight.set(id, name);
      if (current !== undefined) {
        current.toolsStarted += 1;
      }
    },

    recordToolResult(result) {
      const key = result.id ?? result.name;
      // A result whose START was never observed still means a call that ran — society/team member
      // lanes report results only. Count the start here so `started >= settled` stays true and a
      // member's work is never invisible to the model asking what this turn did.
      if (!inFlight.has(key)) {
        toolCallsStarted += 1;
        if (current !== undefined) {
          current.toolsStarted += 1;
        }
      }
      inFlight.delete(key);
      toolCallsSettled += 1;
      const error = result.error !== undefined ? clampRunActivityText(result.error) : undefined;
      if (!result.ok) {
        toolCallsFailed += 1;
        if (error !== undefined && error.length > 0) {
          lastError = `${result.name}: ${error}`;
        } else {
          lastError = `${result.name}: failed with no reported cause`;
        }
      }
      if (current === undefined) {
        return;
      }
      current.toolsSettled += 1;
      if (!result.ok) {
        current.toolsFailed += 1;
      }
      current.tools.push({
        name: result.name,
        ok: result.ok,
        ...(error !== undefined && error.length > 0 ? { error } : {}),
        ...(typeof result.elapsedMs === "number" && Number.isFinite(result.elapsedMs)
          ? { elapsedMs: Math.max(0, Math.round(result.elapsedMs)) }
          : {}),
        ...(result.via !== undefined && result.via.trim().length > 0
          ? { via: clampRunActivityText(result.via, 48) }
          : {}),
      });
      if (current.tools.length > maxToolsPerTurn) {
        current.tools.shift();
        current.dropped += 1;
      }
    },

    settleTurn(input) {
      if (current === undefined) {
        return;
      }
      current.state = input.state;
      current.durationMs = Math.max(0, now() - current.startedMs);
      if (input.error !== undefined) {
        const error = clampRunActivityText(input.error);
        if (error.length > 0) {
          current.error = error;
          lastError = error;
        }
      }
      if (input.route !== undefined) {
        current.route = input.route;
      }
      if (typeof input.agents === "number" && Number.isFinite(input.agents)) {
        current.agents = Math.max(0, Math.round(input.agents));
      }
      inFlight.clear();
    },

    forgetRequests() {
      settled.length = 0;
      lastError = undefined;
    },

    snapshot() {
      const snapshot: ChatRunActivitySnapshot = {
        protocol: CHAT_RUN_ACTIVITY_PROTOCOL,
        observed: true,
        turnsStarted,
        toolCallsStarted,
        toolCallsSettled,
        toolCallsFailed,
        ...(current !== undefined ? { current: freezeTurn(current) } : {}),
        inFlightTools: [...inFlight.values()],
        recentTurns: [...settled],
        ...(lastError !== undefined ? { lastError } : {}),
        note:
          "Observed by this chat surface from the live run: every entry corresponds to a tool call " +
          "this session actually made. Absent fields were never observed — do not infer them.",
      };
      return snapshot;
    },
  };
}
