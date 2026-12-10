/**
 * Which stored records are THE SAME operational lesson: same fingerprint, same tenancy.
 *
 * A lesson refresh deletes the copy it replaces, and it finds that copy over the administrator's `list()`, which
 * returns every tenant's records. It used to match on the agent id and fingerprint alone, so in a store shared by
 * several workspaces or tenants (the TUI with `--memory-store` is one: its agent id is always `omega-chat`) a lesson
 * observed in one workspace deleted another workspace's copy and re-homed it. A lesson is now merged only within
 * exactly its tenancy, compared with ingestion's `sameTenancy` over the same tuple the write copies onto the
 * record, so a lesson's own earlier copy always matches and no other workspace's or tenant's copy can.
 *
 * Internal: the lesson writer and the legacy sweep share it; neither barrel re-exports it.
 */
import type { MemoryRecord } from "./types.js";
import type { MemoryDocumentBinding } from "./ingest/types.js";
import { sameTenancy } from "./ingest/pipeline.js";
import { OPERATIONAL_LESSON_SCOPE, operationalLessonClassification } from "./memory-operational-provenance.js";
import { ownField, ownJsonCopy } from "./internal/own-fields.js";

/** The ids that place a lesson: its agent, and the owner, organization, workspace and session it names. */
export interface OperationalLessonTenancyIds {
  readonly agentId: string;
  readonly ownerId?: string | undefined;
  readonly orgId?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly sessionId?: string | undefined;
}

/** A lesson's tenancy: the same tuple ingestion binds a document to, with the scope always `agent`. */
export type OperationalLessonTenancy = MemoryDocumentBinding;

/**
 * The tenancy a lesson is written under and merged within: the `agent` scope plus exactly the ids `ids` holds as its own
 * properties, in a frozen object with no prototype. An id only a prototype holds (a polluted `Object.prototype.orgId`) is
 * absent here and in every later read of the tenancy (its key, the copies it matches, the record a refresh writes), so it
 * never selects, refreshes or deletes another tenancy's lesson (P-POLL B2, the PFL-R2-S5-P1 residual).
 */
export function operationalLessonTenancy(ids: OperationalLessonTenancyIds): OperationalLessonTenancy {
  const tenancy = Object.create(null) as { -readonly [K in keyof OperationalLessonTenancy]: OperationalLessonTenancy[K] };
  tenancy.scope = OPERATIONAL_LESSON_SCOPE;
  tenancy.agentId = ownField(ids, "agentId") as string; // required by the type; a JavaScript caller's absent one stays undefined
  for (const field of ["ownerId", "orgId", "workspaceId", "sessionId"] as const) {
    const value = ownField(ids, field);
    if (value !== undefined) tenancy[field] = value;
  }
  return Object.freeze(tenancy);
}

/** The native copies of one lesson in exactly `tenancy`: the only records a refresh may replace and delete. */
export function operationalLessonCopies(
  records: readonly MemoryRecord[],
  tenancy: OperationalLessonTenancy,
  fingerprint: string
): MemoryRecord[] {
  return records.filter((record) =>
    operationalLessonClassification(record) === "native" &&
    sameTenancy(record, tenancy) &&
    record.metadata?.operationalLessonFingerprint === fingerprint
  );
}

/** One key per (tenancy, fingerprint): the unit a refresh merges within and a sweep defers or counts by. */
export function operationalLessonKey(tenancy: OperationalLessonTenancy, fingerprint: string): string {
  return JSON.stringify(ownJsonCopy([ // no inherited toJSON rewrites the key (P-POLL B2.4, toJSON mode)
    ownField(tenancy, "agentId") ?? null, // own ids only, as operationalLessonTenancy holds them
    ownField(tenancy, "ownerId") ?? null,
    ownField(tenancy, "orgId") ?? null,
    ownField(tenancy, "workspaceId") ?? null,
    ownField(tenancy, "sessionId") ?? null,
    fingerprint
  ]));
}
