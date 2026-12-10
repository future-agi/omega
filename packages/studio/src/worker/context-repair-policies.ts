// Promoted context repair policies for the runs a Studio worker executes: one concern. The worker's
// environment names the policy records and the context records they prefer: by `omega serve
// --context-repair-policy-record-store <file> [--context-store <file>]`, or by default the project's
// `.omega/context-repair-policy-records.json` (and `.omega/contexts.json`) when it exists as the host starts
// (`omega dev` and `omega serve`). An empty OMEGA_STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE applies none. Each
// attempt then runs inside runWithContextRepairPolicies, so a run of the project's app (which passes no
// `contextRepairPolicies` of its own) is shaped by the promoted policy of its agent, org and user, as
// `createOmega({ contextRepairPolicies })` would shape it. Unset, attempts run as before.

import {
  FileContextRepairPolicyStore, FileContextVersionRegistry, SqliteContextRepairPolicyStore, type ContextRepairPolicyScope
} from "@omega/core";

import { STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE_ENV, STUDIO_CONTEXT_STORE_ENV } from "./context-repair-policy-env.js";
export { STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE_ENV, STUDIO_CONTEXT_STORE_ENV, studioProjectContextRepairPolicyEnv } from "./context-repair-policy-env.js";

let cached: { readonly key: string; readonly scope: ContextRepairPolicyScope | undefined } | undefined;

/** The scope the environment names, or `undefined` when it names no policy store. Built once per worker; its file stores read their files again when they change. */
export function contextRepairPolicyScopeFromEnv(env: NodeJS.ProcessEnv = process.env): ContextRepairPolicyScope | undefined {
  const recordStore = env[STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE_ENV];
  const contextStore = env[STUDIO_CONTEXT_STORE_ENV];
  const key = `${recordStore ?? ""}\u0000${contextStore ?? ""}`;
  if (cached?.key === key) return cached.scope;
  let scope: ContextRepairPolicyScope | undefined;
  if (recordStore !== undefined && recordStore !== "") {
    let opened: Promise<SqliteContextRepairPolicyStore> | undefined;
    let identity: SqliteContextRepairPolicyStore | undefined;
    const store = /\.(?:sqlite|sqlite3|db)$/iu.test(recordStore)
      ? {
          get [Symbol.for("omega.contextRepairPolicyStoreIdentity")]() { return identity; },
          list: async (filter?: Parameters<SqliteContextRepairPolicyStore["list"]>[0]) =>
            (await (opened ??= SqliteContextRepairPolicyStore.open(recordStore).then((value) => (identity = value)))).list(filter)
        }
      : new FileContextRepairPolicyStore(recordStore);
    scope = { store, ...(contextStore !== undefined && contextStore !== "" ? { contextVersions: new FileContextVersionRegistry(contextStore) } : {}) };
  }
  cached = { key, scope };
  return scope;
}
