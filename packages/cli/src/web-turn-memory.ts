/**
 * The memory of earlier turns belongs to one conversation.
 *
 * The runtime recalls the answers of earlier turns by itself (`embodiment`), and holds one such memory for all its runs.
 * In the terminal a runtime serves one conversation. `omega web` serves many with one runtime, so an answer of one
 * conversation came up as a "prior turn" in every other one. Here each session has its own.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { OmegaRuntime, OmegaRuntimeOptions } from "@omega/core";
import { ownField } from "./own-fields.js";

type TurnMemory = NonNullable<OmegaRuntimeOptions["embodiment"]>;

/** The session of `POST /api/chat` when the caller sends no `sessionId`. A script that sends none finds everything as before. */
export const DEFAULT_WEB_SESSION = "web";
/** How many sessions keep their memory; the one used longest ago goes first. */
const SESSIONS_MAX = 200;

export interface WebTurnMemory {
  /** The runtime option: one memory to the runtime, one per session behind it. */
  readonly organ: Pick<OmegaRuntimeOptions, "embodiment">;
  /** Every run of `runtime` uses the memory of its own session from now on. */
  follow(runtime: OmegaRuntime): void;
  /** Runs in here that have no session of their own, such as the cases of an eval, use the memory of `session`. */
  within<T>(session: string, work: () => T): T;
}

export function createWebTurnMemory(make: () => TurnMemory | undefined): WebTurnMemory {
  const shared = make();
  if (shared === undefined)
    return { organ: {}, follow: () => undefined, within: (_, work) => work() };
  const session = new AsyncLocalStorage<string>();
  const memories = new Map<string, TurnMemory>();
  /** The memory of the session that runs here. The default session and a run without one, such as an eval case, share one. */
  const own = (): TurnMemory => {
    const id = session.getStore();
    if (id === undefined || id === DEFAULT_WEB_SESSION) return shared;
    const memory = memories.get(id) ?? make() ?? shared;
    memories.delete(id);
    memories.set(id, memory);
    if (memories.size > SESSIONS_MAX) memories.delete(memories.keys().next().value!);
    return memory;
  };
  return {
    organ: {
      embodiment: {
        ...shared,
        beforeTurn: (context) => own().beforeTurn(context),
        afterTurn: (context, outcome) => own().afterTurn(context, outcome),
      },
    },
    follow(runtime) {
      const run = runtime.run.bind(runtime);
      runtime.run = (agent, input, options) => {
        const id = ownField(input, "sessionId");
        return id === undefined
          ? run(agent, input, options)
          : session.run(id, () => run(agent, input, options));
      };
    },
    within: (id, work) => session.run(id, work),
  };
}
