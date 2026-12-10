// Internal shared scope, used by policy resolution and the default registry's eviction protection.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ContextRepairPolicyScope } from "./contexts.js";

// Studio and a project may load separate copies of core in one process.
export const contextRepairPolicyScope = ((globalThis as Record<symbol, unknown>)[Symbol.for("omega.contextRepairPolicyScope")] ??=
  new AsyncLocalStorage<ContextRepairPolicyScope>()) as AsyncLocalStorage<ContextRepairPolicyScope>;
