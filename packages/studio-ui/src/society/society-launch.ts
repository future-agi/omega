// What a society may use before it starts: one concern, pure. How many agents it may have and at how many tokens it
// stops. Both are always set; more agents than a chat starts without a question need their number typed again. The
// numbers are the ones of `omega chat` and `omega society run` (cli chat/swarm-question.ts, chat/hard-budget.ts).

/** So many agents start without a typed yes. */
export const FEW_AGENTS = 10;
export const TOKENS_PER_AGENT = 1_000_000;
/** The run metadata that carries the limits to the server. */
export const SOCIETY_LIMITS_METADATA_KEY = "studioSocietyLimits";

export interface SocietyLimits {
  readonly maxAgents: number;
  readonly tokens: number;
}

/** The card's fields as they stand in it. */
export interface LaunchDraft {
  readonly agents: string;
  /** Undefined until it is changed: the default follows the number of agents. */
  readonly tokens?: string | undefined;
  /** The number of agents, typed a second time. */
  readonly typed: string;
}

export const FIRST_DRAFT: LaunchDraft = { agents: String(FEW_AGENTS), typed: "" };

export type LaunchCheck =
  | { readonly ok: true; readonly limits: SocietyLimits }
  | { readonly ok: false; readonly field: keyof LaunchDraft; readonly message: string };

/** A whole number of at least 1, also with the commas that the card shows; undefined for anything else. */
function wholeNumber(text: string): number | undefined {
  const digits = text.trim().replaceAll(",", "");
  const value = /^[1-9][0-9]*$/.test(digits) ? Number(digits) : Number.NaN;
  return Number.isSafeInteger(value) ? value : undefined;
}

export function agentsOf(draft: LaunchDraft): number | undefined {
  return wholeNumber(draft.agents);
}

export function tokensText(draft: LaunchDraft): string {
  return (
    draft.tokens ??
    (Math.max(agentsOf(draft) ?? 0, FEW_AGENTS) * TOKENS_PER_AGENT).toLocaleString("en-US")
  );
}

export function needsTypedYes(draft: LaunchDraft): boolean {
  return (agentsOf(draft) ?? 0) > FEW_AGENTS;
}

export function checkLaunch(draft: LaunchDraft): LaunchCheck {
  const maxAgents = agentsOf(draft);
  if (maxAgents === undefined)
    return {
      ok: false,
      field: "agents",
      message: "Type how many agents it may have: a whole number from 1.",
    };
  const tokens = wholeNumber(tokensText(draft));
  if (tokens === undefined)
    return {
      ok: false,
      field: "tokens",
      message:
        "Type at how many tokens it stops: a whole number from 1. No society starts without a limit.",
    };
  if (needsTypedYes(draft) && wholeNumber(draft.typed) !== maxAgents) {
    return {
      ok: false,
      field: "typed",
      message: `Type ${maxAgents.toLocaleString("en-US")} to allow that many agents.`,
    };
  }
  return { ok: true, limits: { maxAgents, tokens } };
}

export function launchMetadata({ maxAgents, tokens }: SocietyLimits): {
  readonly [SOCIETY_LIMITS_METADATA_KEY]: { readonly maxAgents: number; readonly tokens: number };
} {
  return { [SOCIETY_LIMITS_METADATA_KEY]: { maxAgents, tokens } };
}
