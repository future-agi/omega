/**
 * What one `ask_agent` or `ask_agent_result` call came to, as a person-facing view shows it.
 *
 * {@link askOutcome} reads the result's own structured fields (`status`, `code`, `agent`, `asks`, `open`, `runId`) and
 * not its message text, so a view shows the ask's outcome rather than the tool call's. Given the run's trace events, it
 * also reads whether a later ask_agent_result call collected an ask_agent call's open ask (`agent.ask.collected`). An ask's outcome is
 * run state, not content: it carries no answer, request or message.
 */
import { ASK_AGENT_RESULT_TOOL_NAME, ASK_AGENT_TOOL_NAME } from "./ask-agent.js";
import type { TraceEvent } from "./types.js";

/**
 * How an ask came out: `done` (answered), `refused` (the target, its settings or the call refused it), `not_sent` (a
 * depth, concurrency or per-run limit held it back; a result an older runtime kept as `refused` with a limit's code
 * reads as `not_sent` too), `timed_out`, `failed`, or `open` (a handle: the asked agent works on).
 */
export type AskOutcomeStatus = "done" | "refused" | "not_sent" | "timed_out" | "failed" | "open";

/** One ask's outcome. A field the result does not hold as its own is null. */
export interface AskOutcome {
  readonly status: AskOutcomeStatus;
  readonly code: string | null;
  readonly agentId: string | null;
  readonly agentName: string | null;
  /** Asks sent for this request when the result was made (a collected answer: by the collecting request), and askAgents.maxPerRun. */
  readonly sent: number | null;
  readonly limit: number | null;
  /** The asked agent's run, once it ran. */
  readonly runId: string | null;
  /** Whether the ask stays open for `ask_agent_result` to collect: false once a later call collected it. */
  readonly open: boolean;
  /** Set on an ask_agent call when a later ask_agent_result call collected its open ask (then `open` is false); absent otherwise. */
  readonly collectedBy?: AskCollectedBy;
}

/** The ask_agent_result call that collected an open ask: its call id, and the milliseconds from the ask's start to the collection. */
export interface AskCollectedBy {
  readonly callId: string;
  readonly afterMs: number;
}

/** The codes of an ask a limit held back, for a result an older runtime kept as `refused`. */
const NOT_SENT_CODES = new Set(["ask_run_limit", "ask_depth_limit", "ask_concurrency_limit"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function own(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * The outcome of an `ask_agent` or `ask_agent_result` call from its result `value`, read from the result's own fields.
 * Undefined for another tool, or for a value that is not an ask result (no own `status` of a known kind). With the
 * run's trace `events`, the open ask of an `ask_agent` call that a later ask_agent_result call collected (the first
 * `agent.ask.collected` event of its askId that names the collecting call) carries `collectedBy` and is not open. An
 * ask_agent_result call that came back open (a poll) carries no `collectedBy`: the collection is the ask_agent call's.
 */
export function askOutcome(toolName: string, value: unknown, events?: readonly TraceEvent[]): AskOutcome | undefined {
  if (toolName !== ASK_AGENT_TOOL_NAME && toolName !== ASK_AGENT_RESULT_TOOL_NAME) return undefined;
  if (!isRecord(value)) return undefined;
  const raw = own(value, "status");
  const code = text(own(value, "code"));
  let status: AskOutcomeStatus;
  if (raw === "done" || raw === "failed" || raw === "timed_out" || raw === "not_sent") status = raw;
  else if (raw === "running") status = "open";
  else if (raw === "refused") status = code !== null && NOT_SENT_CODES.has(code) ? "not_sent" : "refused";
  else return undefined;
  const agent = own(value, "agent");
  const asks = own(value, "asks");
  const open = status === "open" || (status === "timed_out" && own(value, "open") === true);
  // The collection is recorded on the ask_agent call that sent the ask; an ask_agent_result call that came back open (a
  // poll) stays open.
  const collectedBy = open && events !== undefined && toolName === ASK_AGENT_TOOL_NAME ? collectedFrom(events, text(own(value, "askId"))) : undefined;
  return {
    status,
    code,
    agentId: isRecord(agent) ? capped(text(own(agent, "id"))) : null,
    agentName: isRecord(agent) ? capped(text(own(agent, "name"))) : null,
    sent: isRecord(asks) ? count(own(asks, "sent")) : null,
    limit: isRecord(asks) ? count(own(asks, "limit")) : null,
    runId: text(own(value, "runId")),
    open: open && collectedBy === undefined,
    ...(collectedBy !== undefined ? { collectedBy } : {})
  };
}

/** The first `agent.ask.collected` event of `askId` that names its collecting call and a time, as `collectedBy`. */
function collectedFrom(events: readonly TraceEvent[], askId: string | null): AskCollectedBy | undefined {
  if (askId === null) return undefined;
  for (const event of events) {
    if (!isRecord(event) || own(event, "kind") !== "agent.ask.collected") continue;
    const data = own(event, "data");
    if (!isRecord(data) || own(data, "askId") !== askId) continue;
    const callId = text(own(data, "callId"));
    const afterMs = count(own(data, "afterMs"));
    if (callId !== null && afterMs !== null && afterMs >= 0) return { callId, afterMs };
  }
  return undefined;
}

/** The most characters of an agent's id or name an outcome keeps (ask-agent.ts caps an ask's agent argument the same). */
const MAX_OUTCOME_AGENT_CHARS = 200;

/**
 * An agent's id or name cut at 200 characters, less the first half of a two-unit character the cut would split. An
 * outcome is kept outside a view's size cap on any content lane, and a host's own ask_agent tool (the app adds none
 * then) can put any text in its result's agent.
 */
function capped(value: string | null): string | null {
  if (value === null || value.length <= MAX_OUTCOME_AGENT_CHARS) return value;
  const cut = value.slice(0, MAX_OUTCOME_AGENT_CHARS);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}
