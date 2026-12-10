import { AsyncLocalStorage } from "node:async_hooks";
import type { JsonObject } from "@omega/core";

const ambient = new AsyncLocalStorage<JsonObject>();

/**
 * Runs `run` with `values` as the configurable a LangGraph bridge run started inside it receives, under the run's own
 * `metadata.configurable` (which wins on a name clash). The values travel in the async context, not in the run request,
 * so they reach the bridge child but never the stored run, its events or a receipt.
 */
export function withBridgeConfigurable<T>(values: JsonObject, run: () => T): T {
  return Object.keys(values).length === 0 ? run() : ambient.run(values, run);
}

/** The values the current async context hands to a LangGraph bridge run, if any. */
export function ambientBridgeConfigurable(): JsonObject | undefined {
  return ambient.getStore();
}

/**
 * Runs `run` outside any request's values: work that is not part of one request (a queue pump, its timer, a delayed or
 * queued start) must never inherit the values of whichever request happened to trigger it.
 */
export function withoutBridgeConfigurable<T>(run: () => T): T {
  return ambient.exit(run);
}
