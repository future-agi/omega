import { AsyncLocalStorage } from "node:async_hooks";

/** True inside a tool call the model made: a navigation there is the model's, and releases nothing; its denial window is the agent's. */
export const modelToolCalls = new AsyncLocalStorage<true>();

/** Inside `hostNavigation`: the content screen key of the provider the host marked; the only positive signal that a call is the host's, and it counts for that provider alone. */
export const hostCalls = new AsyncLocalStorage<object>();

/**
 * Inside the runtime's own work on a provider (a detour it makes, the governed session's `navigate` and `act`): the content screen key of the provider it drives.
 * The call is not the model's, so its denial window is the host's own and it neither raises nor consumes what the agent has not been told; unlike `hostCalls`
 * it is not the host's navigation, so it releases no content hold.
 */
export const runtimeCalls = new AsyncLocalStorage<object>();
