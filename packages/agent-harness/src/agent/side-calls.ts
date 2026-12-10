// Organ side calls — one concern: `sideCallCaching` (cache marks, output allowance, budget); on unless `false`.
import type { ModelProvider, ModelRequest } from "@omega/core";
import type { OrganToggles, SideCallCachingConfig, SideCallEvent } from "./profiles.js";

const DEFAULT_BUDGET = 40;
const DEFAULT_ALLOWANCE = { metacognition: 1_024, skeptic: 4_096 } as const;

export type SideCallKind = SideCallEvent["kind"];

/** Running counts of the side calls one organ wiring sent and refused. */
export interface SideCallLedger {
  snapshot(): { readonly used: number; readonly refused: number; readonly budget: number };
}

export interface SideCalls {
  readonly ledger: SideCallLedger;
  /** The request fields a side call of this kind adds: cache marks on the stable prefix, and the sized allowance. */
  requestFields(kind: SideCallKind, provider: ModelProvider): Pick<ModelRequest, "promptCache" | "maxOutputTokens">;
  /** Counts the call against the budget. `false`: the budget is spent and the call must not be sent. */
  admit(kind: SideCallKind): boolean;
}

/** The settings behind `OrganToggles.sideCallCaching`, or `undefined` when it is off (absent or `false`). */
export function createSideCalls(option: OrganToggles["sideCallCaching"]): SideCalls | undefined {
  if (option === undefined || option === false) return undefined;
  const config: SideCallCachingConfig = option === true ? {} : option;
  const budget = config.budget ?? DEFAULT_BUDGET;
  if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError(`sideCallCaching.budget must be a nonnegative integer, got ${String(budget)}.`);
  let used = 0;
  let refused = 0;
  return {
    ledger: { snapshot: () => ({ used, refused, budget }) },
    admit(kind) {
      const sent = used < budget;
      if (sent) used += 1; else refused += 1;
      config.onSideCall?.({ kind, status: sent ? "sent" : "refused", used, budget });
      return sent;
    },
    requestFields(kind, provider) {
      // A reasoning route spends output on thinking, so its allowance stays the review provider's own.
      const reasoning = provider.capabilities?.reasoningEffort?.value === "yes";
      const wanted = kind === "metacognition"
        ? config.metacognitionMaxOutputTokens ?? DEFAULT_ALLOWANCE.metacognition
        : config.skepticMaxOutputTokens ?? DEFAULT_ALLOWANCE.skeptic;
      const maximum = provider.limits?.outputTokens?.value;
      const allowance = typeof maximum === "number" && Number.isSafeInteger(maximum) && maximum > 0 ? Math.min(wanted, maximum) : wanted;
      return {
        // The side call's own prefix, as it shares none with the agent's request: the monitor's judge instructions
        // (its system message), the skeptic's last message (its prompt, after the system instructions of the compact verdict,
        // which repeats an identical resubmitted answer within the cache's lifetime). `cacheMarks: false` keeps the other two levers only.
        ...(config.cacheMarks === false ? {} : { promptCache: { breakpoints: [kind === "metacognition" ? "system" : "lastMessage"] as const } }),
        ...(provider.honorsMaxOutputTokens === true && !reasoning ? { maxOutputTokens: allowance } : {})
      };
    }
  };
}
