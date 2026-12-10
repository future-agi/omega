// Compiled by `pnpm --filter @omega/sdk typecheck`, not run: the LangGraph call shapes of the thread calls type-check on the LangGraph-compatible client.
import type { RemoteThreads, RemoteThreadSelected, RemoteThreadStateOptions } from "../src/index.js";
import type { LangGraphAgentClient } from "../src/langgraph/index.js";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export async function forms(client: LangGraphAgentClient, controller: AbortController) {
  const { threads } = client;
  const state = await threads.getState("t1", "cp1", { subgraphs: true, signal: controller.signal, select: ["values", "next"] });
  await threads.getState("t1", { checkpoint_id: "cp1", checkpoint_ns: "" });
  await threads.getState("t1", undefined, { select: ["checkpoint", "interrupts"] });
  await threads.getState("t1", { checkpointId: "cp1" });
  const written = await threads.updateState("t1", [{ count: 1 }]);
  await threads.getState("t1", written.checkpoint);
  await threads.patchState("t1", { team: "a" });
  await threads.patchState({ configurable: { thread_id: "t1" } }, { team: "a" }, { signal: controller.signal });
  const found: RemoteThreadSelected[] = await threads.search({ select: ["thread_id", "created_at", "updated_at", "name"] });
  await threads.getHistory("t1", { before: { configurable: { checkpoint_id: "cp1" } }, select: ["checkpoint"] });
  await threads.getHistory("t1", { before: { checkpoint_id: "cp1" } });
  return [state.checkpoint?.checkpoint_id, state.interrupts?.[0]?.value, found[0]?.thread_id];
}

// `Parameters` of an overloaded member reads its last overload, so getState declares the request-first form last.
export const getStateOptions: Same<Parameters<RemoteThreads["getState"]>[1], RemoteThreadStateOptions | undefined> = true;
