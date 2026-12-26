import type { OmegaSpendBudgetPolicy } from "./spend-budget.js";

/**
 * What a person reads when a limit stops the work: which limit, how much of it is used, and what is left. `held` is the most
 * that calls still running can cost; `next` names the provider of the call that no longer fits. The last sentence names the
 * option that raises the limit: the policy's own field, or what the surface that made the policy calls it. A limit that only
 * warns stops nothing, so its message has no such sentence.
 */
export function limitReached(
  policy: OmegaSpendBudgetPolicy,
  kind: "tokens" | "usd",
  used: number,
  held = 0,
  next?: string,
): string {
  const limit = (kind === "usd" ? policy.maxRunUsd : policy.maxRunTokens) ?? 0;
  const amount = (value: number): string =>
    kind === "usd" ? dollars(value) : Math.max(0, Math.floor(value)).toLocaleString("en-US");
  const name = kind === "usd" ? "Cost limit" : "Token limit",
    costs = kind === "usd" ? "cost" : "use",
    option = (policy as { readonly [LIMIT_NAMES]?: Partial<Record<"tokens" | "usd", string>> })[
      LIMIT_NAMES
    ]?.[kind];
  const raise =
    policy.mode === "warn"
      ? ""
      : ` Raise the budget (${option ?? (kind === "usd" ? "maxRunUsd" : "maxRunTokens")}) to go on.`;
  if (next !== undefined && used <= 0 && held <= 0) {
    return `${name} too low (${amount(limit)}). The next call to ${next} could ${costs} more than that.${raise}`;
  }
  const running = held > 0 ? `, ${amount(held)} held for calls that are still running` : "";
  const left = `${amount(limit - used - held)} ${kind === "usd" ? "that is" : "tokens that are"} left`;
  const call =
    next === undefined ? "" : ` The next call to ${next} could ${costs} more than the ${left}.`;
  return `${name} reached (${amount(used)} of ${amount(limit)} used${running}).${call}${raise}`;
}

/** On a policy: the names of the options by which a person raises its limits. A surface with options of its own sets it. */
const LIMIT_NAMES: unique symbol = Symbol.for("omega.spend.limit-names");

/** Cents from one dollar on, and as many places as a small amount needs, six at the most. */
function dollars(value: number): string {
  const amount = Math.max(0, value);
  const places = amount === 0 || amount >= 1 ? 2 : amount >= 0.01 ? 4 : 6;
  const [whole, cents = ""] = amount.toFixed(places).split(".");
  return `$${whole}.${cents.replace(/0+$/, "").padEnd(2, "0")}`;
}
