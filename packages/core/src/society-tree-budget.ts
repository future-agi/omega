/**
 * society-tree-budget.ts — the hierarchical token budget and usage of a society tree (F-TREE-02).
 *
 * Every node of a `runSocietyTree` run gets one ledger entry under its parent's. A model call the node's society
 * makes through its counted providers (`workerProvider`, `decompositionProvider` and your `emergenceProvider`) is
 * charged to the node and to every ancestor. A node may start a call only while neither its own `Charter.budget.tokens`
 * nor any ancestor's is spent, so a child with no budget of its own is bounded by the nearest ancestor that has one,
 * and a seeded team or a grown helper draws from its parent's remainder. The entry implements `SocietyTokenBudget`,
 * so `tokenBudgetedModelProvider` (society-token-budget.ts) wraps providers with it unchanged.
 */
import { SocietyTokenBudgetExceededError, createSocietyBudgetedCalls, createSocietyTokenBudget, societyBudgetStart, type SocietyBudgetedCalls, type SocietyTokenBudget } from "./society-token-budget.js";

/** The model calls and tokens of one society tree node, its own and its subtree's. */
export interface SocietyTreeNodeUsage {
  /** Model calls this node's own society made through its counted providers: a `generate` once it returns (one that throws is not counted), a stream once it ends. */
  readonly modelCalls: number;
  /** Tokens of those calls: reported usage, else an estimate of about four characters a token (0 for a `billing: "free"` provider). */
  readonly tokens: number;
  /** Model calls of this node and every node below it (seeded teams and grown helpers). */
  readonly subtreeModelCalls: number;
  /** Tokens of this node and every node below it. This is what the node's `tokenLimit` caps. */
  readonly subtreeTokens: number;
  /** The node's own `Charter.budget.tokens`, when it has one. */
  readonly tokenLimit?: number;
}

/** One node's entry in the tree ledger. */
export interface SocietyTreeNodeBudget extends SocietyTokenBudget {
  /** The fewest tokens left on this node's chain (its own cap and every ancestor's); `Infinity` when none has a cap. */
  remaining(): number;
  /** What this node and its subtree have spent so far. */
  usage(): SocietyTreeNodeUsage;
}

interface Entry {
  readonly parent?: Entry;
  readonly cap?: SocietyTokenBudget;
  readonly tokenLimit?: number;
  ownCalls: number;
  ownTokens: number;
  subtreeCalls: number;
  subtreeTokens: number;
}

const ledgers = new WeakMap<object, Map<string, { readonly entry: Entry; readonly budget: SocietyTreeNodeBudget }>>(), budgetedCalls = new WeakMap<object, SocietyBudgetedCalls>();

function chain(entry: Entry): Entry[] {
  const out: Entry[] = [];
  for (let cursor: Entry | undefined = entry; cursor !== undefined; cursor = cursor.parent) out.push(cursor);
  return out;
}

/** The entry whose cap is spent, nearest first. */
function spentEntry(entry: Entry): Entry | undefined {
  return chain(entry).find((e) => e.cap?.blockReason() !== undefined);
}

function usageOf(entry: Entry): SocietyTreeNodeUsage {
  return {
    modelCalls: entry.ownCalls,
    tokens: entry.ownTokens,
    subtreeModelCalls: entry.subtreeCalls,
    subtreeTokens: entry.subtreeTokens,
    ...(entry.tokenLimit !== undefined ? { tokenLimit: entry.tokenLimit } : {}),
  };
}

/** A node's usage before it made any call (a node the tree blocked or escalated before its society ran). */
export function emptySocietyTreeNodeUsage(tokenLimit: number | undefined): SocietyTreeNodeUsage {
  return { modelCalls: 0, tokens: 0, subtreeModelCalls: 0, subtreeTokens: 0, ...(tokenLimit !== undefined ? { tokenLimit } : {}) };
}

/**
 * The ledger entry of `nodeId` in the run identified by `run` (the run's options object), opened under its
 * parent's entry the first time it is asked for. `tokenLimit` is the node's own `Charter.budget.tokens`.
 */
export function societyTreeNodeBudget(run: object, nodeId: string, parentId: string | undefined, tokenLimit: number | undefined): SocietyTreeNodeBudget {
  let ledger = ledgers.get(run);
  if (ledger === undefined) { ledger = new Map(); ledgers.set(run, ledger); budgetedCalls.set(run, createSocietyBudgetedCalls()); }
  const existing = ledger.get(nodeId);
  if (existing !== undefined) return existing.budget;
  const parent = parentId !== undefined ? ledger.get(parentId)?.entry : undefined;
  const entry: Entry = {
    ...(parent !== undefined ? { parent } : {}),
    ...(tokenLimit !== undefined ? { cap: createSocietyTokenBudget(tokenLimit), tokenLimit } : {}),
    ownCalls: 0, ownTokens: 0, subtreeCalls: 0, subtreeTokens: 0,
  };
  const calls = budgetedCalls.get(run)!, caps = chain(entry).flatMap((e) => (e.cap !== undefined ? [e.cap] : [])); // one queue for the run: a call waits for room in every cap of its chain
  const budget: SocietyTreeNodeBudget = {
    /** The cap that stops this node (the spent one, else the nearest), `Infinity` when its chain has none. */
    get limit(): number {
      const binding = spentEntry(entry) ?? chain(entry).find((e) => e.cap !== undefined);
      return binding?.cap?.limit ?? Number.POSITIVE_INFINITY;
    },
    used(): number {
      const binding = spentEntry(entry) ?? chain(entry).find((e) => e.cap !== undefined);
      return binding?.cap?.used() ?? entry.subtreeTokens;
    },
    blockReason: () => spentEntry(entry)?.cap?.blockReason(),
    start: societyBudgetStart(calls, caps.map(spendLimitOf), () => budget.blockReason() === undefined ? undefined : new SocietyTokenBudgetExceededError(budget.limit, budget.used())),
    record(tokens: number, outputTokens?: number, expected?: () => number): void {
      calls.output.finished(outputTokens); if (caps.length > 0 && expected !== undefined) calls.scale.finished(expected(), tokens);
      const counted = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
      entry.ownCalls += 1;
      entry.ownTokens += counted;
      for (const e of chain(entry)) {
        e.subtreeCalls += 1;
        e.subtreeTokens += counted;
        e.cap?.record(counted);
      }
    },
    remaining(): number {
      return Math.min(...chain(entry).map((e) => (e.cap !== undefined ? Math.max(0, e.cap.limit - e.cap.used()) : Number.POSITIVE_INFINITY)));
    },
    usage: () => usageOf(entry),
  };
  ledger.set(nodeId, { entry, budget });
  return budget;
}

/**
 * The token budget a grown helper's charter gets: half the parent's own cap, rounded up, and never more than the
 * parent's chain has left. Undefined when the parent has no cap of its own (the ledger still bounds the helper by
 * the nearest ancestor that has one).
 */
export function helperTokenBudget(parentTokens: number | undefined, parentBudget: SocietyTreeNodeBudget): number | undefined {
  if (parentTokens === undefined) return undefined;
  return Math.min(Math.ceil(parentTokens / 2), Math.max(0, Math.floor(parentBudget.remaining())));
}

/** True when `error` is a counted provider refusing a call because the node's chain spent its tokens. */
export function isSocietyTokenBudgetStop(error: unknown): boolean {
  return error instanceof SocietyTokenBudgetExceededError;
}

const spendLimits = new WeakMap<SocietyTokenBudget, SpendLimit>();
/** One cap as the spend queue holds it: the same object for every node below it, so their calls share its room. */
function spendLimitOf(cap: SocietyTokenBudget): SpendLimit {
  const limit = spendLimits.get(cap) ?? { limit: cap.limit, spent: () => cap.used() };
  spendLimits.set(cap, limit);
  return limit;
}
import type { SpendLimit } from "./spend-queue.js";
