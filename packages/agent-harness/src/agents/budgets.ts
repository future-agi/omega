import {
  createSpendBudgetLedger, createSpendBudgetedModelProvider, OmegaSpendBudgetExceededError, ZERO_SPEND,
  type ModelProvider, type OmegaSpend, type OmegaSpendBudgetLedger, type OmegaSpendBudgetPolicy
} from "@omega/core";
import type { CreateOmegaAgentOptions } from "./types.js";

/** Application options map to core's physical-attempt ledger; no parallel pricing or inference path. */
export function resolveAgentSpendPolicy(options: Pick<CreateOmegaAgentOptions, "maxTokens" | "maxUsd" | "priceTable">): OmegaSpendBudgetPolicy | undefined {
  if (options.maxTokens !== undefined && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens < 0)) throw new Error("maxTokens must be a non-negative safe integer");
  if (options.maxUsd !== undefined && (!Number.isFinite(options.maxUsd) || options.maxUsd < 0)) throw new Error("maxUsd must be a non-negative finite number");
  if (options.maxTokens === undefined && options.maxUsd === undefined) {
    if (options.priceTable !== undefined) throw new Error("priceTable requires maxTokens or maxUsd");
    return undefined;
  }
  return parseAgentSpendPolicy({ ...(options.maxTokens !== undefined ? { maxRunTokens: options.maxTokens } : {}),
    ...(options.maxUsd !== undefined ? { maxRunUsd: options.maxUsd } : {}), ...(options.priceTable !== undefined ? { priceTable: options.priceTable } : {}) });
}

/** Strict durable policy parsing. A suspended run carries its original ceilings AND price table. */
export function parseAgentSpendPolicy(value: unknown): OmegaSpendBudgetPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("spendBudget must be an object");
  const p = value as Record<string, unknown>;
  if (Object.keys(p).some((key) => !["maxRunTokens", "maxRunUsd", "priceTable"].includes(key))) throw new Error("spendBudget has unknown fields");
  if (p.priceTable !== undefined && (!p.priceTable || typeof p.priceTable !== "object" || Array.isArray(p.priceTable))) throw new Error("priceTable must be an object");
  const policy = structuredClone(p) as OmegaSpendBudgetPolicy;
  // Canonical validation includes positive finite paid prices and a real non-negative ceiling.
  createSpendBudgetLedger({ policy });
  for (const price of Object.values(policy.priceTable ?? {})) Object.freeze(price);
  if (policy.priceTable) Object.freeze(policy.priceTable);
  return Object.freeze(policy);
}

/** Stored spent totals are never silently replaced with zero if damaged or absent. */
export function parseAgentSpend(value: unknown): OmegaSpend {
  const keys = ["inputTokens", "outputTokens", "totalTokens", "usd"];
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("spend must be an object");
  const s = value as Record<string, unknown>;
  if (Object.keys(s).length !== keys.length || keys.some((key) => typeof s[key] !== "number" || !Number.isFinite(s[key]) || (s[key] as number) < 0)) throw new Error("spend must contain non-negative finite totals");
  if (keys.slice(0, 3).some((key) => !Number.isSafeInteger(s[key])) || s.totalTokens !== (s.inputTokens as number) + (s.outputTokens as number)) throw new Error("spend token totals must be safe integers and add up");
  return { inputTokens: s.inputTokens as number, outputTokens: s.outputTokens as number, totalTokens: s.totalTokens as number, usd: s.usd as number };
}

const add = (a: OmegaSpend, b: OmegaSpend): OmegaSpend => ({ inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens, totalTokens: a.totalTokens + b.totalTokens, usd: a.usd + b.usd });

/**
 * One canonical ledger for the main provider, specialists, helper calls and physical retries/fallbacks.
 * The durable shadow includes in-flight reservations BEFORE dispatch. A crash keeps those conservative
 * charges; it cannot reset paid work to zero. Only completed settlements replace them with actual usage.
 */
export class AgentSpendBudget {
  readonly ledger: OmegaSpendBudgetLedger;
  exhausted: OmegaSpendBudgetExceededError | undefined;
  private committed: OmegaSpend;
  private readonly holds = new Map<string, OmegaSpend>();
  private pending: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(policy: OmegaSpendBudgetPolicy, initialSpend: OmegaSpend = ZERO_SPEND,
    private readonly persist?: (spent: OmegaSpend) => Promise<void>) {
    this.committed = { ...initialSpend };
    this.ledger = createSpendBudgetLedger({ policy: { ...policy, [Symbol.for("omega.spend.limit-names")]: { usd: "maxUsd", tokens: "maxTokens" } }, initialSpend,
      onReserve: async (reservation) => {
        this.assertOpen();
        if (this.exhausted) throw this.exhausted;
        this.holds.set(reservation.id, reservation.reservedSpend);
        await this.save();
      },
      onSettle: async (settlement) => {
        this.assertOpen();
        this.committed = settlement.spend;
        this.holds.delete(settlement.reservation.id);
        await this.save();
      }
    });
    this.ledger.subscribe((event) => {
      if (event.kind === "blocked") this.exhausted ??= new OmegaSpendBudgetExceededError(event.decision);
    });
  }

  /** This SAME bound provider must be used by every app and summarizer in the logical run. */
  provider(provider: ModelProvider, signal: AbortSignal): ModelProvider {
    return createSpendBudgetedModelProvider(provider, this.ledger, { signal });
  }

  /** Includes unsettled reservations, explicitly conservative when a provider did not settle. */
  snapshot(): OmegaSpend { return [...this.holds.values()].reduce(add, { ...this.committed }); }

  /** Fence late provider completions before releasing a durable session's process claim. */
  async close(): Promise<void> { this.closed = true; await this.pending; }

  private assertOpen(): void { if (this.closed) throw new Error("The agent spend ledger is closed; an unsettled call keeps its reserved charge"); }
  private save(): Promise<void> {
    const spent = this.snapshot();
    // FIFO snapshots, including concurrent reservations and settlements. A failed save poisons future
    // dispatch: no catch-and-continue, and no provider starts before its own reservation is durable.
    this.pending = this.pending.then(() => this.persist?.(spent));
    return this.pending;
  }
}
