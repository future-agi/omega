/**
 * Background agents and their provider. Those on one provider ask it one at a time until the first has an answer
 * (background-lane-gate.ts), so while that one waits for a limit to pass, the ones behind it wait too. A chat makes a new
 * provider object for each provider, model and account that is chosen, and an agent on another one is asked at once.
 *
 * All of them share the chat's retry layer, whose line on the screen belongs to the chat's own turn. An agent's wait is
 * kept at its task instead, for `/tasks`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ModelProvider } from "@omega/core";
import { waitInWords } from "./asked-wait.js";
import { createBackgroundLaneGate, type BackgroundLaneGate } from "./background-lane-gate.js";
import { providerPause } from "./turn-retry-reason.js";

export interface ProviderWait {
  /** What the provider asked for, in words. */
  readonly reason: string;
  /** When it is asked again, in milliseconds since 1970. */
  readonly until: number;
}

/** A task that can say whether its agent waits for the provider now. */
export interface ProviderWaiter {
  providerWait?: () => ProviderWait | undefined;
}

const agentOfCall = new AsyncLocalStorage<(wait: ProviderWait | undefined) => void>();

/** For the retry layers: a call waits before it is sent again. Does nothing for a call that is no background agent's. */
export function tellAgentOfWait(error: unknown, delayMs: number): void {
  const reason = providerPause(error);
  if (reason !== undefined) agentOfCall.getStore()?.({ reason, until: Date.now() + delayMs });
}

/** The call goes out again. */
export function tellAgentOfResume(): void {
  agentOfCall.getStore()?.(undefined);
}

/** Runs an agent's attempt when its turn at `provider` has come. `leftProvider` says that its first call was answered. */
export type InLaneTurn = <T>(
  task: ProviderWaiter,
  provider: ModelProvider,
  signal: AbortSignal,
  attempt: (leftProvider: () => void) => Promise<T>,
) => Promise<T>;

/** The turns of one chat's background agents. */
export function createLaneTurns(): InLaneTurn {
  const lines = new WeakMap<
    ModelProvider,
    { readonly gate: BackgroundLaneGate; wait?: ProviderWait | undefined }
  >();
  return async (task, provider, signal, attempt) => {
    const line = lines.get(provider) ?? { gate: createBackgroundLaneGate() };
    lines.set(provider, line);
    let own: ProviderWait | undefined;
    let answered = false;
    const waits = (): ProviderWait | undefined => own ?? (answered ? undefined : line.wait);
    const tell = (wait: ProviderWait | undefined): void => {
      own = wait;
      if (!answered) line.wait = wait;
    };
    task.providerWait = waits;
    try {
      return await line.gate.throughFirstModelCall(signal, async (leftProvider) => {
        try {
          return await agentOfCall.run(tell, () =>
            attempt(() => {
              answered = true;
              leftProvider();
            }),
          );
        } finally {
          tell(undefined);
        }
      });
    } finally {
      if (task.providerWait === waits) delete task.providerWait;
    }
  };
}

/** `The provider asks for a pause; trying again in 12 s, at 14:05:12` */
export function providerWaitText({ reason, until }: ProviderWait): string {
  const left = until - Date.now();
  if (left <= 0) return `${reason}; trying again now`;
  return `${reason}; trying again in ${waitInWords(left)}, at ${new Date(until).toLocaleTimeString("en-GB")}`;
}
