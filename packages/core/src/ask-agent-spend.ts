/**
 * The asked agent's spend counts to the asking run's budget. Internal: no package entry exports this module.
 *
 * A run with a hard spend budget enters its own spend ledger here (`enterAskSpendScope`), so the tool calls of that run
 * see it. The ask tool runs the asked agent inside `askSpendCharged`, and the asked agent's run wraps its model
 * provider with every ledger of the asking chain (`askChargedProvider`): each of its model calls reserves and settles on
 * the asking run's ledger too, so it must fit what is left of the asker's budget, and the asker's later calls see it.
 * Everything an asked agent runs, nested runs of its tools included, counts to the asking chain. A nested run that a
 * tool of a run nobody asked starts is not charged here.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createRunCappedModelProvider, type OmegaSpendBudgetLedger } from "./spend-budget.js";
import type { ModelProvider } from "./types.js";

interface AskSpendScope {
  /** The hard-budget ledgers of the runs this work runs under, outermost first. */
  readonly ledgers: readonly OmegaSpendBudgetLedger[];
  /** True inside an ask: a run started here charges `ledgers`. */
  readonly charge: boolean;
}

const scopes = new AsyncLocalStorage<AskSpendScope>();

/** Runs `run` (an asked agent's run) so that its model calls charge the asking chain's ledgers. */
export function askSpendCharged<T>(run: () => T): T {
  const current = scopes.getStore();
  return scopes.run({ ledgers: current?.ledgers ?? [], charge: true }, run);
}

/**
 * The ledgers of the asking chain a run must also charge, read once when the run starts: none for a run nobody asked.
 * The run's own provider ledger (`shared`) is left out, since it counts the call already, and each ledger is listed once.
 */
export function askChargeLedgers(shared: OmegaSpendBudgetLedger | undefined): readonly OmegaSpendBudgetLedger[] {
  const scope = scopes.getStore();
  if (scope === undefined || !scope.charge) return [];
  return [...new Set(scope.ledgers)].filter((ledger) => ledger !== shared);
}

/** `provider` capped by each of `ledgers` too: every physical call reserves and settles on each of them. */
export function askChargedProvider(provider: ModelProvider, ledgers: readonly OmegaSpendBudgetLedger[], options: { readonly signal?: AbortSignal }): ModelProvider {
  let charged = provider;
  for (const ledger of ledgers) charged = createRunCappedModelProvider(charged, ledger, options);
  return charged;
}

/** Enters this run's own ledger for the rest of the run, so an ask its tools make charges it. */
export function enterAskSpendScope(own: OmegaSpendBudgetLedger): void {
  const current = scopes.getStore();
  const ledgers = current?.ledgers ?? [];
  scopes.enterWith({ ledgers: ledgers.includes(own) ? ledgers : [...ledgers, own], charge: current?.charge ?? false });
}
