// A local deployment's audit events. They are recorded at write time (local-record.ts writeRecord compares the record on disk with the
// one it writes and appends one entry per committed transition); an old record without them shows what it holds. The page has the
// control plane's shape (deployment-events.ts), with a real local sha256 chain as its integrity.
import { createHash } from "node:crypto";
import type { DeploymentAuditEvent, DeploymentEvents } from "./deployment-events.js";
import type { LocalDeploymentRecord } from "./local-record.js";

/** What the record keeps of one event; the page adds the chain. */
export interface LocalRecordEvent {
  readonly seq: number;
  readonly at: string;
  readonly action: string;
  readonly outcome: "succeeded" | "failed";
  readonly operation: "deploy" | "rollback" | "stop" | "start" | "teardown";
  readonly revision: number | null;
  readonly previousRevision: number | null;
  /** Who made the change, as the record holds it (a stop's `by`); absent on events from before it was kept, and on writes that name no one. */
  readonly actor?: string;
}

const KEPT = 1000;
/** The most characters of an actor an event keeps (the record's own bound for a stop's `by`). */
const ACTOR_MAX = 256;

/** A stop's actor as the record holds it, or undefined when it names no one (absent, not a string, blank or over the bound). */
function stopActor(record: LocalDeploymentRecord): string | undefined {
  const stopped = record.stopped as unknown;
  if (stopped === null || typeof stopped !== "object" || Array.isArray(stopped)) return undefined;
  const field = Object.getOwnPropertyDescriptor(stopped, "by");
  const by = field && Object.hasOwn(field, "value") ? field.value : undefined;
  return typeof by === "string" && by.trim() !== "" && by.length <= ACTOR_MAX ? by : undefined;
}

/**
 * The name a person reads for a recorded actor: the deployment token (a Studio or API caller holding it) and this CLI are named in
 * plain words, a revision-control copy is named as its actor, and any other actor is shown as it was recorded.
 */
export function localActorName(actor: string): string {
  const named = localActorKnownName(actor);
  if (named !== undefined) return named;
  const bare = actor.startsWith("revision-control:") ? actor.slice("revision-control:".length) : actor;
  // The page's display name is at most 80 characters (deployment-events.ts reads it so).
  return bare.length > 80 ? `${bare.slice(0, 79)}…` : bare;
}

/**
 * The plain-words name of an actor Omega itself records (this CLI, the deployment token, a signed-in user, the platform service, a
 * dispatch credential, or a revision-control copy of one), or undefined for free text a stop request sent as its `by`.
 */
export function localActorKnownName(actor: string): string | undefined {
  const bare = actor.startsWith("revision-control:") ? actor.slice("revision-control:".length) : actor;
  if (bare === "omega deploy") return "omega deploy (the command line)";
  // The same names as status and start (cli deploy-local-management.ts stopActorName): who, by the kind the actor was recorded as.
  const named = namedActorKind(bare);
  return named === undefined ? undefined : named.length > 80 ? `${named.slice(0, 79)}…` : named;
}
/**
 * A recorded actor named by its kind: the deployment token (a caller holding it, Studio or the API, with no user known), a signed-in
 * user by the id the serve front verified ("user:<id>", Studio receipt-actor.ts), a user whose id was not printable ("user"), the
 * platform's service identity, and a dispatch credential by its subject. Undefined for any other actor, which is shown as recorded.
 */
function namedActorKind(actor: string): string | undefined {
  if (actor === "token") return "the deployment token (Studio or the API)";
  if (actor === "user") return "a signed-in user (via Studio or the API)";
  if (actor === "service") return "the platform service";
  if (actor.startsWith("user:") && actor.length > 5) return `${actor.slice(5)} (signed in, via Studio or the API)`;
  if (actor.startsWith("dispatch:") && actor.length > 9) return `the dispatch credential ${actor.slice(9)}`;
  return undefined;
}
type Draft = Omit<LocalRecordEvent, "seq" | "at">;

/** Events for a record written before it kept any: one per revision at its createdAt, then the stop it holds. */
export function derivedRecordEvents(record: Pick<LocalDeploymentRecord, "revisions" | "stopped" | "current">): LocalRecordEvent[] {
  const drafts: { at: string; draft: Draft }[] = [...record.revisions].sort((a, b) => a.revision - b.revision).map((item) => ({ at: item.createdAt,
    draft: { action: item.status === "failed" ? "deployment.revision_failed" : "deployment.revision_live", outcome: item.status === "failed" ? "failed" : "succeeded",
      operation: "deploy", revision: item.revision, previousRevision: null } }));
  const stoppedAt = typeof record.stopped === "object" && record.stopped !== null && Object.hasOwn(record.stopped, "at") ? (record.stopped as { at?: unknown }).at : undefined;
  if (typeof stoppedAt === "string") drafts.push({ at: stoppedAt, draft: { action: "deployment.stopped", outcome: "succeeded", operation: "stop", revision: record.current, previousRevision: null } });
  return drafts.sort((a, b) => a.at.localeCompare(b.at)).map((item, index) => ({ seq: index + 1, at: item.at, ...item.draft }));
}

/** Revisions a write marks: `placeholder` is kept as a failed entry before its cutover is reserved (writeCandidatePlaceholder), so
 * it is not reported as failed by that write; `settles` is such a placeholder whose reservation was not made, and the write reports
 * its failure (writeCandidateFailure). A reserved placeholder is reported by the write that settles the reservation. */
export interface RecordEventMarks { readonly placeholder?: number; readonly settles?: number }

/** The events a write of `next` over `existing` adds to the record's list (kept to the newest 1000). */
export function nextRecordEvents(existing: LocalDeploymentRecord | undefined, next: LocalDeploymentRecord, at: string, marks: RecordEventMarks = {}): LocalRecordEvent[] {
  const kept: readonly LocalRecordEvent[] = existing === undefined ? [] : Array.isArray(existing.events) ? existing.events : derivedRecordEvents(existing);
  const was = new Map((existing?.revisions ?? []).map((item) => [item.revision, item.status]));
  const reserved = Object.hasOwn(next, "pendingBootstrap") || Object.hasOwn(next, "pendingCutover");
  const heldBefore = existing !== undefined && (Object.hasOwn(existing, "pendingBootstrap") || Object.hasOwn(existing, "pendingCutover"));
  // The last thing the record said about a revision: a failure it already reported is not reported again by the write that settles its reservation.
  const lastFor = (revision: number) => [...kept].reverse().find((item) => item.revision === revision)?.action;
  const releasesHeldForTeardown = heldBefore && existing?.current != null && next.current === null;
  const drafts: Draft[] = [];
  for (const item of [...next.revisions].sort((a, b) => a.revision - b.revision)) {
    const before = item.revision === marks.settles ? undefined : was.get(item.revision);
    if (item.status === "live" && before !== "live") {
      // A rollback records a new revision serving the target's image (`change: "rollback"`); an older record made the target live again.
      const rollback = before === "replaced" || item.change === "rollback";
      drafts.push({ action: rollback ? "deployment.rolled_back" : "deployment.revision_live", outcome: "succeeded",
        operation: rollback ? "rollback" : "deploy", revision: item.revision, previousRevision: existing?.current ?? null });
    } else if (item.status === "failed" && !reserved && item.revision !== marks.placeholder && (before !== "failed" || heldBefore) && lastFor(item.revision) !== "deployment.revision_failed"
      // A keep-data teardown that releases a held candidate that did not serve records the teardown only: the candidate stays failed in the revisions.
      && !(releasesHeldForTeardown && before === "failed")) {
      drafts.push({ action: "deployment.revision_failed", outcome: "failed", operation: "deploy", revision: item.revision, previousRevision: existing?.current ?? null });
    }
  }
  const stopped = (record: LocalDeploymentRecord | undefined) => record !== undefined && record.stopped !== undefined && record.stopped !== null;
  if (!stopped(existing) && stopped(next)) {
    const actor = stopActor(next);
    drafts.push({ action: "deployment.stopped", outcome: "succeeded", operation: "stop", revision: next.current, previousRevision: null, ...(actor === undefined ? {} : { actor }) });
  }
  if (stopped(existing) && !stopped(next)) drafts.push({ action: "deployment.started", outcome: "succeeded", operation: "start", revision: next.current, previousRevision: null });
  // A failure that only settles a held reservation (a keep-data teardown releasing it) does not stand for the teardown.
  const settledHeld = (draft: Draft) => heldBefore && draft.revision !== null && was.get(draft.revision) === "failed";
  if (existing?.current != null && next.current === null && !reserved && !drafts.some((draft) => draft.outcome === "failed" && !settledHeld(draft))) {
    drafts.push({ action: "deployment.torn_down", outcome: "succeeded", operation: "teardown", revision: null, previousRevision: existing.current });
  }
  let seq = kept.at(-1)?.seq ?? 0;
  return [...kept, ...drafts.map((draft): LocalRecordEvent => ({ seq: ++seq, at, ...draft }))].slice(-KEPT);
}

/** The audit page of a local record, oldest first, chained: each event's hash covers the one before. */
export function localEventsPage(record: LocalDeploymentRecord): DeploymentEvents {
  const stored = Array.isArray(record.events) ? record.events : derivedRecordEvents(record);
  let previous: string | null = null;
  const events = stored.map((item): DeploymentAuditEvent => {
    // An event that names its actor hashes it too; one from before actors were kept hashes exactly as it did, so old chains stay whole.
    const actor = typeof item.actor === "string" ? item.actor : undefined;
    const hashed: unknown[] = [previous, item.seq, item.at, item.action, item.outcome, item.operation, item.revision, item.previousRevision];
    if (actor !== undefined) hashed.push(actor);
    const hash: string = createHash("sha256").update(JSON.stringify(hashed)).digest("hex");
    const event: DeploymentAuditEvent = { id: `local-${item.seq}`, seq: item.seq, at: item.at, recordedAt: item.at, actor: actor ?? "local", actorDisplayName: actor === undefined ? null : localActorName(actor),
      action: item.action, outcome: item.outcome, operation: item.operation, revision: item.revision, previousRevision: item.previousRevision, bundleSha256: null,
      requestId: null, operationId: null, message: null, previousHash: previous, hash, changes: null };
    previous = hash;
    return event;
  });
  return { schemaVersion: "omega-workspace-deployments/v1", deploymentId: record.name, name: record.name, deleted: null, events,
    integrity: { count: events.length, headHash: previous, verified: true, firstBreak: null, matchesTombstone: null } };
}
