import type { Message, RunOutput } from "@omega/core";
import type { OmegaAgentSpecialistHistory, OmegaAgentSpecialistHistoryKey } from "./extension-types.js";
import { observeUntilAbort } from "./events.js";

export interface SpecialistHistoryLimits { readonly maxExchanges: number; readonly maxBytes: number }
export interface ResolvedSpecialistHistory extends SpecialistHistoryLimits {
  readonly load: OmegaAgentSpecialistHistory["load"];
  readonly save: OmegaAgentSpecialistHistory["save"];
}

export function resolveSpecialistHistory(history: OmegaAgentSpecialistHistory | undefined): ResolvedSpecialistHistory | undefined {
  if (history === undefined) return undefined;
  if (!history || typeof history.load !== "function" || typeof history.save !== "function") throw new Error("delegation.history requires load and save functions");
  const maxExchanges = history.maxExchanges ?? 8, maxBytes = history.maxBytes ?? 64_000;
  if (!Number.isSafeInteger(maxExchanges) || maxExchanges < 1 || maxExchanges > 64) throw new Error("delegation.history.maxExchanges must be an integer in 1..64");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 2_000_000) throw new Error("delegation.history.maxBytes must be an integer in 1024..2000000");
  return { load: history.load.bind(history), save: history.save.bind(history), maxExchanges, maxBytes };
}

/** Keep the newest suffix of whole exchanges; never turn old system/developer text into instructions. */
export function boundSpecialistHistory(messages: readonly Message[], limits: SpecialistHistoryLimits): Message[] {
  const exchanges: Message[][] = [];
  for (const message of messages) {
    if (message.role === "system" || message.role === "developer") continue;
    if (message.role === "user") exchanges.push([]);
    // Ignore an orphan prefix rather than restoring a tool result without its user exchange.
    exchanges.at(-1)?.push(message);
  }
  let start = exchanges.length, bytes = 2; // JSON array brackets, including for empty history.
  for (let i = exchanges.length - 1; i >= Math.max(0, exchanges.length - limits.maxExchanges); i--) {
    const nextBytes = bytes + Buffer.byteLength(JSON.stringify(exchanges[i]), "utf8") - 2 + (start < exchanges.length ? 1 : 0);
    if (nextBytes > limits.maxBytes) break;
    bytes = nextBytes; start = i;
  }
  return structuredClone(exchanges.slice(start).flat());
}

/** One serial delegation owns load -> run -> save, all under the parent's cancel/deadline and slot. */
export async function runWithSpecialistHistory(history: ResolvedSpecialistHistory, key: OmegaAgentSpecialistHistoryKey,
  signal: AbortSignal, run: (messages: Message[]) => Promise<RunOutput>): Promise<RunOutput> {
  signal.throwIfAborted();
  const loaded = await observeUntilAbort(history.load(key, signal), signal);
  signal.throwIfAborted();
  const output = await run(boundSpecialistHistory(loaded ?? [], history));
  signal.throwIfAborted();
  if (output.handoff) throw new Error("Specialists cannot hand off");
  await observeUntilAbort(history.save(key, boundSpecialistHistory(output.messages, history), signal), signal);
  signal.throwIfAborted();
  return output;
}
