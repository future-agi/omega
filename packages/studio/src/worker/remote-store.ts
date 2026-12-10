// A `--workflow` module's own `store` export, used from the parent: one concern. The store object lives in
// the worker (it is the module's code), so the parent reaches it through calls: save, get and list as they
// are, and saveIf as a compare-and-set loop. The parent reads the record, builds the next one, and the
// worker saves it only if the record is still the one read (by digest), inside the store's own saveIf;
// otherwise the parent reads again. `build` is pure, so the loop keeps saveIf's atomic meaning.

import { createHash } from "node:crypto";
import { canonicalJson, type AgentWorkflowRunStatus, type WorkflowRunCreate, type WorkflowRunRecord, type WorkflowRunStore } from "@omega/core";
import type { StudioWorkerStoreCall, StudioWorkerStoreMethod, StudioWorkerStoreResult } from "./messages.js";

const MAX_CAS_ATTEMPTS = 20;

/** The digest compare-and-set compares: the record's canonical JSON, or null for no record. */
export function studioRecordDigest(record: WorkflowRunRecord | undefined | null): string | null {
  return record === undefined || record === null ? null : createHash("sha256").update(canonicalJson(record)).digest("hex");
}

export type StudioStoreCaller = (call: StudioWorkerStoreCall) => Promise<StudioWorkerStoreResult>;

/** The module store as a WorkflowRunStore; saveIf only when the module's store has one. */
export function remoteRunStore(call: StudioStoreCaller, methods: readonly StudioWorkerStoreMethod[]): WorkflowRunStore {
  const store: WorkflowRunStore = {
    save: async (record: WorkflowRunCreate) => (await call({ method: "save", record })) as WorkflowRunRecord,
    get: async (id: string) => ((await call({ method: "get", id })) as WorkflowRunRecord | null) ?? undefined,
    list: async (status?: AgentWorkflowRunStatus) => (await call({ method: "list", ...(status === undefined ? {} : { status }) })) as WorkflowRunRecord[]
  };
  if (!methods.includes("saveIf")) return store;
  return {
    ...store,
    saveIf: async (id, build) => {
      for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
        const current = await store.get(id);
        const next = build(current);
        if (next === undefined) return undefined;
        const saved = (await call({ method: "casSave", id, record: next, expected: studioRecordDigest(current) })) as WorkflowRunRecord | null;
        if (saved !== null) return saved;
      }
      throw new Error(`saveIf for run ${id} kept losing to concurrent writers of the module's store`);
    }
  };
}
