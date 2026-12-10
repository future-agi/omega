import { OmegaRunLimitExceededError, type RuntimeMiddleware } from "@omega/core";
import type { OmegaAgentBudgetExhaustion, OmegaAgentSessionStatus } from "./types.js";

/** Core's internal model-call room key (a registered symbol, so no public export is needed). */
const MODEL_CALL_ROOM = Symbol.for("omega.modelCallRoom");

/**
 * One model-call budget for everything a run sends: the runtime's own requests AND helper calls such as
 * compaction summaries, which core's `maxModelCalls` deliberately does not count. A helper call claims
 * only when at least one request remains for the run afterwards; otherwise it is skipped, never overdrawn.
 */
export class ModelCallLedger {
  private runtimeCalls = 0;
  private helperCalls = 0;
  /** Set when a request was refused for budget, so the outcome is classified even if a caller wraps the error. */
  exhausted: OmegaRunLimitExceededError | undefined;

  readonly limit: number;
  /** `spent` is already in the session total on resume; only new segment calls consume its remainder. */
  constructor(limit: number, private readonly spent = 0, private readonly session?: { readonly limit: number; readonly used: number }) {
    this.runtimeCalls = spent;
    this.limit = session ? Math.min(limit, spent + Math.max(0, session.limit - session.used)) : limit;
  }

  get used(): number { return this.runtimeCalls + this.helperCalls; }
  get helpers(): number { return this.helperCalls; }
  get sessionExhaustion(): { limit: number; used: number } | undefined {
    if (!this.session) return undefined;
    const used = this.session.used + (this.used - this.spent);
    return used >= this.session.limit ? { limit: this.session.limit, used } : undefined;
  }
  get sessionLimitMessage(): string | undefined {
    const exhausted = this.sessionExhaustion;
    return exhausted ? `Session model-call limit maxSessionModelCalls ${exhausted.limit} reached (${exhausted.used} calls used).` : undefined;
  }

  /** Runtime request gate (a `beforeModel` middleware): refuses the request that would pass the limit. */
  claimRuntime(turn: number): void {
    if (this.used + 1 > this.limit) {
      this.exhausted = new OmegaRunLimitExceededError({ code: "OMEGA_MODEL_CALL_LIMIT", limit: this.limit, attempted: this.used + 1, turn });
      if (this.sessionLimitMessage) this.exhausted.message = this.sessionLimitMessage;
      throw this.exhausted;
    }
    this.runtimeCalls++;
  }

  /** Helper request gate: true when claimed; false (nothing spent) when it would leave the run no request. */
  claimHelper(): boolean {
    if (this.limit - this.used < 2) return false;
    this.helperCalls++;
    return true;
  }

  /**
   * The runtime gate. It also reports the run's remaining room to core's follow-through check, under core's registered
   * room key. `helperReserve` holds back calls a helper (a compaction summary) may claim between the send-back and its answer.
   */
  middleware(helperReserve = 0): RuntimeMiddleware {
    const gate: RuntimeMiddleware = { name: "omega-agents-model-budget", beforeModel: (_request, context) => { this.claimRuntime(context.turn); return undefined; } };
    return Object.defineProperty(gate, MODEL_CALL_ROOM, { value: () => this.limit - this.used - helperReserve, enumerable: false });
  }
}

/** Named-session executions, not planned calls: one synchronous gate shared by all tool bodies. */
export class SessionToolCallLedger {
  private calls = 0;
  /** Slots held for a call whose physical start comes later (a delegate whose specialist runs first). Never persisted. */
  private reserved = 0;
  exhausted: OmegaRunLimitExceededError | undefined;
  constructor(readonly limit: number | undefined, private readonly spent: number) {}
  get segmentCalls(): number { return this.calls; }
  get used(): number { return this.spent + this.calls + this.reserved; }
  /** Refuse an already-spent allowance before approval or durable journal setup; do not charge a plan. */
  check(toolName: string, turn: number): void {
    // Even uncapped counters must remain representable by the persisted session schema.
    const limit = this.limit ?? Number.MAX_SAFE_INTEGER;
    if (this.used >= limit) {
      this.exhausted ??= new OmegaRunLimitExceededError({ code: "OMEGA_TOOL_CALL_LIMIT", toolName, limit, attempted: this.used + 1, turn });
      this.exhausted.message = `Session tool-call limit maxSessionToolCalls ${limit} reached (${this.used} calls used).`;
      throw this.exhausted;
    }
  }
  claim(toolName: string, turn: number): void {
    // Recheck at physical start: concurrent calls may have passed admission together.
    this.check(toolName, turn);
    this.calls++;
  }
  /** Hold a slot before the call's physical start; other calls see it as used. */
  reserve(toolName: string, turn: number): void {
    this.check(toolName, turn);
    this.reserved++;
  }
  /** The reserved call physically started: its held slot becomes its one persisted charge (no recheck). */
  consumeReservation(): void {
    if (this.reserved > 0) this.reserved--;
    this.calls++;
  }
  /** A reservation whose call will never physically start and whose specialist never started is dropped. */
  releaseReservation(): void {
    if (this.reserved > 0) this.reserved--;
  }

  middleware(): RuntimeMiddleware {
    return { name: "omega-agents-session-tool-budget", beforeTool: (call, context) => { this.check(call.name, context.turn); } };
  }
}

/** Write-tool outcomes, so a stopped run never reports a started-but-unfinished effect as done. */
export class WriteLedger {
  private readonly started = new Map<string, string>();
  private readonly completed = new Set<string>();
  constructor(private readonly writeTools: ReadonlySet<string>) {}
  start(name: string, callId: string): void { if (this.writeTools.has(name)) this.started.set(callId, `${name}:${callId}`.slice(0, 300)); }
  settle(name: string, callId: string, ok: boolean): void { if (ok && this.writeTools.has(name) && this.started.has(callId)) this.completed.add(callId); }
  outcome(): { completed: string[]; uncertain: string[] } {
    const completed: string[] = [], uncertain: string[] = [];
    for (const [id, label] of this.started) (this.completed.has(id) ? completed : uncertain).push(label);
    return { completed: completed.slice(0, 100), uncertain: uncertain.slice(0, 100) };
  }
}

const LIMIT_OPTION = {
  model_calls: ["maxModelCalls", "--max-model-calls"],
  tool_calls: ["maxToolCalls", "--max-tool-calls"],
  time: ["maxDurationMs", "--timeout-ms"],
  tokens: ["maxTokens", undefined],
  usd: ["maxUsd", undefined],
  capability: ["provider hard-budget capabilities", undefined]
} as const;

/** The structured stop record with an actionable continuation hint (from the EE budget-exhaustion idea). */
export function budgetExhaustion(input: {
  readonly dimension: OmegaAgentBudgetExhaustion["dimension"];
  readonly limit: number;
  readonly used: number;
  readonly reason?: string;
  readonly sessionModelCalls?: boolean;
  readonly sessionToolCalls?: boolean;
  readonly session?: OmegaAgentSessionStatus;
  readonly writes: { readonly completed: readonly string[]; readonly uncertain: readonly string[] };
}): OmegaAgentBudgetExhaustion {
  const [option, flag] = LIMIT_OPTION[input.dimension];
  const raise = input.sessionToolCalls ? `raise maxSessionToolCalls above ${input.limit} or start a new session id`
    : input.sessionModelCalls ? `raise maxSessionModelCalls above ${input.limit} or start a new session id`
    : input.dimension === "capability" ? "configure a provider with hard-budget input estimation, output-cap enforcement and known pricing"
    : `raise ${option}${flag ? ` (CLI ${flag})` : ""} above ${input.limit} or narrow the task`;
  const done = input.writes.completed.length ? ` Completed writes: ${input.writes.completed.join(", ")}.` : "";
  const unknown = input.writes.uncertain.length ? ` Writes with UNKNOWN effect (inspect before retrying): ${input.writes.uncertain.join(", ")}.` : "";
  const s = input.session;
  let continuation: string;
  if (s && s.durable && s.execution === "idle") {
    continuation = `Session "${s.id}" is saved at revision ${s.revision} (${s.messages} messages) and can continue: rerun with the same session id and ${raise}.`;
  } else if (s && s.execution === "interrupted") {
    continuation = `Session "${s.id}" kept revision ${s.revision} (${s.messages} messages) but is marked interrupted because a write had started; it is refused until you inspect the workspace and continue in a new session id (then ${raise}).`;
  } else if (s) {
    continuation = `Session "${s.id}" could not record this stop; the next run reports it as interrupted. Inspect the workspace, then continue in a new session id and ${raise}.`;
  } else {
    continuation = `This run was independent: no conversation was saved. To continue, ${raise}, or use a named session so later runs keep the committed turns.`;
  }
  return {
    dimension: input.dimension, limit: input.limit, used: input.used, ...(input.reason ? { reason: input.reason } : {}),
    ...(s ? { committed: { sessionId: s.id, revision: s.revision, messages: s.messages, durable: s.durable, execution: s.execution } } : {}),
    completedWrites: [...input.writes.completed], uncertainWrites: [...input.writes.uncertain],
    continuation: `${input.reason ? `${input.reason} ` : ""}${continuation}${done}${unknown}`
  };
}
