// A node's calls in words: one concern, pure. How long a call took, the tokens a model reported (or that it
// reported none), the cost as Studio priced it when it was recorded (`$—` when it was not, with why; `$0.00` with why
// for a model that runs on this machine), a tool call's state, and the one line a collapsed row shows. Words carry the
// meaning; colour only adds to it.

import {
  STUDIO_TESTS_REVIEWER_ID, studioGeneratedTokens, type StudioModelCall, type StudioPriceRates, type StudioNodeToolCall, type StudioPromptSource,
  type StudioToolCallApproval, type StudioTraceSpan
} from "@omega/studio-protocol/client";
import { awaited, owner, waitingWords } from "../run/reader-words.js";

export function durationWords(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "time unknown";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

export function tokenWords(usage: StudioModelCall["usage"]): string {
  if (usage === null) return "Tokens unavailable";
  const parts = [
    usage.inputTokens === null ? undefined : `${usage.inputTokens} in`,
    usage.outputTokens === null ? undefined : `${usage.outputTokens} out`,
    usage.reasoningTokens === undefined ? undefined : `${usage.reasoningTokens} thinking`
  ].filter((part): part is string => part !== undefined);
  if (parts.length === 0) return usage.totalTokens === null ? "Tokens unavailable" : `${usage.totalTokens} tokens`;
  return `${parts.join(" · ")} tokens`;
}

/** The one wording for a model that has no price, wherever cost is shown. */
export function noPriceSet(model: string): string {
  return `No price set for ${model}`;
}

/** The models whose calls carry no cost because they have no price (and still have none), in the order they were called. */
export function modelsWithoutPrice(unpriced: ReadonlyArray<{ readonly model: string; readonly reason: string; readonly pricedNow: boolean }>): readonly string[] {
  return [...new Set(unpriced.filter((item) => item.reason === "no-price" && !item.pricedNow).map((item) => item.model))];
}

/** "No price set for <model>", or "No price set for 2 models"; undefined when every unpriced call has another reason. */
export function noPriceSetWords(unpriced: ReadonlyArray<{ readonly model: string; readonly reason: string; readonly pricedNow: boolean }>): string | undefined {
  const models = modelsWithoutPrice(unpriced);
  return models.length === 0 ? undefined : models.length === 1 ? noPriceSet(models[0]!) : `No price set for ${models.length} models`;
}

export const UNKNOWN_USAGE_COST = "cost unknown (no call reported tokens)";

/** A call's cost as Studio priced it when it recorded the call; `$—` when it was not priced (spec 6.4); `$0.00` when it cost nothing. */
export function costWords(costUsd: number | null): string {
  if (costUsd === null) return "$—";
  return costUsd === 0 ? "$0.00" : `$${costUsd.toFixed(costUsd < 0.01 ? 4 : 2)}`;
}

/** A call's cost to the last digit it was priced at (whole picodollars): what stands before the "=" of how it was worked out. */
export function exactCostWords(costUsd: number): string {
  const [whole, digits = ""] = costUsd.toFixed(12).replace(/0+$/, "").split(".");
  return `$${whole}.${digits.padEnd(2, "0")}`;
}

/** Why a call whose model runs on this machine costs nothing (the run line says it too, run-line.ts). */
export const RUNS_HERE_WORDS = "Runs on this machine, no provider bill";
/** A total of exactly $0 over priced calls: true whether the calls ran here or are priced at $0 (totals cannot tell). */
export const NOTHING_BILLED_WORDS = "Nothing billed: each call ran on this machine or is priced at $0";

/**
 * Whether a call's model ran on this machine: priced at $0 with no rates, as servers recorded such calls before they
 * recorded them unpriced when no price is set (packages/studio prices/priced-event.ts). A call priced from a price,
 * $0 included, keeps the rates it was priced at.
 */
export function ranOnThisMachine(call: Pick<StudioModelCall, "costUsd" | "price">): boolean {
  return call.costUsd === 0 && call.price === undefined;
}

/** A rate in US dollars, as a price page writes it: two decimals, or every decimal it has when it has more ($0.075). */
export function rateWords(usd: number): string {
  return Number(usd.toFixed(2)) === usd ? `$${usd.toFixed(2)}` : `$${usd}`;
}

/** The price a call was priced at when it was recorded (per million tokens; thinking is billed as output). */
export function priceWords(price: StudioPriceRates): string {
  return `${rateWords(price.inputPerMillionUsd)} in · ${rateWords(price.outputPerMillionUsd)} out, per million tokens; thinking is billed as output`;
}

/**
 * How a priced call's cost was worked out, from what the call shows: its input at the input rate plus what it generated
 * (output and thinking, by the rule the server priced with, protocol prices.ts) at the output rate. Undefined when the
 * call was not priced, or was recorded before Studio kept its rates.
 */
export function costWorkWords(call: Pick<StudioModelCall, "usage" | "costUsd" | "price">): string | undefined {
  if (call.costUsd === null || call.price === undefined || call.usage === null || call.usage.inputTokens === null) return undefined;
  const generated = studioGeneratedTokens(call.usage);
  if (generated === null) return undefined;
  return `${call.usage.inputTokens} × ${rateWords(call.price.inputPerMillionUsd)} + ${generated} × ${rateWords(call.price.outputPerMillionUsd)}, per million tokens`;
}

/**
 * Why a call has no cost, read off the call by the rule the server prices with (protocol prices.ts): it reported too
 * few token counts to price, or its model had no price when the call was recorded; or why it cost nothing, when its
 * model runs on this machine. Undefined for any other priced call.
 */
export function costHint(call: Pick<StudioModelCall, "model" | "usage" | "costUsd" | "price">): string | undefined {
  if (call.costUsd !== null) return ranOnThisMachine(call) ? RUNS_HERE_WORDS : undefined;
  const counted = call.usage !== null && call.usage.inputTokens !== null && studioGeneratedTokens(call.usage) !== null;
  return counted ? noPriceSet(call.model) : `${call.model} reported too few token counts to price this call`;
}

/** A call's or a trace span's status in the words the run's header uses (run/status.ts). */
export const TOOL_STATUS_WORDS: Readonly<Record<StudioNodeToolCall["status"] | StudioTraceSpan["status"], string>> = {
  running: "Running", get waiting() { return waitingWords(); }, paused: "Paused", succeeded: "Done", failed: "Failed", cancelled: "Stopped",
  interrupted: "Interrupted", "not-run": "Not run", get waited() { return `Waited for ${awaited()}`; }
};

/** How long a trace span took: its duration, or why it has none (it still runs or waits, or its end was never recorded). */
export function spanTookWords(span: Pick<StudioTraceSpan, "status" | "startedAt" | "endedAt">): string {
  if (span.endedAt !== null) return durationWords(Date.parse(span.endedAt) - Date.parse(span.startedAt));
  return span.status === "running" || span.status === "waiting" ? "still open" : "no end recorded";
}

export const PROMPT_SOURCE_WORDS: Readonly<Record<StudioPromptSource, string>> = {
  "step-input": "The agent's instructions and the step's input (memory or skills the runtime adds are not shown).",
  transcript: "The chat the runtime kept before this call."
};

export function modelRequestFailed(call: StudioModelCall): boolean {
  return Object.hasOwn(call, "status") && call.status === "failed";
}

/** The one line a collapsed model call shows: what it asked for, how it failed, or the start of its reply. */
export function modelSummary(call: StudioModelCall): string {
  if (modelRequestFailed(call)) return "Model request failed";
  if (call.toolCalls.length > 0) return `Asked for ${call.toolCalls.map((tool) => tool.name).join(", ")}`;
  const reply = call.content?.response.trim() ?? "";
  if (call.content === null) return "Replied";
  return reply === "" ? "Replied with no text" : firstLine(reply);
}

/**
 * Who let a call that asked first run, in words, never an id: "Approved by the tests" in a test's run, "Approved by
 * you" for this machine's person (actor `local`, as a decided wait row says), else by the actor named.
 */
export function approvalWords(approval: StudioToolCallApproval): string {
  if (approval.reviewerId === STUDIO_TESTS_REVIEWER_ID) return "Approved by the tests";
  return approval.reviewerId === "local" ? `Approved by ${owner()}` : `Approved by ${approval.reviewerId}`;
}

/** The one line a collapsed tool call shows: who approved it (when it asked first), then its error or latest progress. */
export function toolSummary(call: StudioNodeToolCall): string {
  const approved = call.approval === undefined ? [] : [approvalWords(call.approval)];
  if (call.error !== null) return [...approved, firstLine(call.error)].join(" · ");
  const last = call.progress.at(-1);
  if (last !== undefined) return [...approved, `${call.progress.length} ${call.progress.length === 1 ? "update" : "updates"} · last: ${compact(last)}`].join(" · ");
  return approved.join("");
}

/** A JSON value on one line. */
export function compact(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

function firstLine(text: string): string {
  const line = text.split("\n")[0] ?? "";
  return line.length > 90 ? `${line.slice(0, 89)}…` : line;
}
