// Who started a run: one concern. The stamp is worked out once, when the run starts, and kept in the run's policy row
// (runs/durability.ts), so it reads the same after a restart and is never copied to a fork, a Run again or a replay:
//
//   - a Studio page's chat send, edit or "Asked for the reply again" (the chat routes) is a person, `via` chat, edit or retry;
//   - a Studio page's own Graph start (x-studio-started-in: graph) is a person, `via` graph;
//   - any other start is an API client, with the userId it sent and whether it sent metadata of its own.
//
// Under omega serve the key is named as GET /studio/v1/info names the caller (receipts/caller.ts) and a person by their
// principal id: the display name the serve front verified for this request is never stored (auth-user-seam S6), so a
// named user whose id reads as an email address is kept unnamed. Under omega dev every request comes from the person at
// this Studio, who has no name here. The userId and the metadata are
// the caller's own words: Studio keeps them as sent and does not check them.

import { STUDIO_STARTED_IN_HEADER, type JsonObject, type StudioCaller, type StudioRunListItem, type StudioRunStarter, type StudioRunStarterSchedule } from "@omega/studio-protocol";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import type { StudioStoredRunPolicy } from "../runs/durability.js";
import { studioCaller } from "../receipts/caller.js";
import { studioTrustedChannelRun } from "../http/body.js";
import { ownField } from "../own-fields.js";
import { isServerOwnedMetadataKey } from "./server-owned-metadata.js";

const CHAT_VIA: ReadonlyArray<readonly [RegExp, NonNullable<StudioRunStarter["via"]>]> = [
  [/^\/studio\/v1\/threads\/[^/]+\/chat\/messages$/, "chat"],
  [/^\/studio\/v1\/threads\/[^/]+\/chat\/turns\/[^/]+\/edit$/, "edit"],
  [/^\/studio\/v1\/threads\/[^/]+\/chat\/replies\/[^/]+\/retry$/, "retry"]
];

/** Whether the request names the Studio page's own Graph start: exactly one header, `graph`. */
function startedInGraph(context: Pick<StudioRouteContext, "req">): boolean {
  const raw = context.req.rawHeaders ?? [];
  let count = 0;
  for (let index = 0; index < raw.length; index += 2) if (raw[index]!.toLowerCase() === STUDIO_STARTED_IN_HEADER) count += 1;
  return count === 1 && context.req.headers[STUDIO_STARTED_IN_HEADER] === "graph";
}

/** Whether the caller sent metadata of its own (the keys the server owns, such as a preset's, are not the caller's). */
function sentMetadata(metadata: JsonObject | undefined): boolean {
  return metadata !== undefined && Object.keys(metadata).some((key) => !isServerOwnedMetadataKey(key) && key !== "channelInboxAdmission");
}

/**
 * The stamp of a run this request starts, or undefined for a Run again (`rerun`), whose lineage says where it came from.
 * `request` is the run request as the caller sent it (before a preset adds its keys).
 */
export function studioRunStarter(
  context: Pick<StudioRouteContext, "req" | "state" | "url" | "tokenAccepted">,
  request: { readonly userId?: string; readonly metadata?: JsonObject }, rerun: boolean
): StudioRunStarter | undefined {
  if (rerun) return undefined;
  const via = CHAT_VIA.find(([path]) => path.test(context.url.pathname))?.[1] ?? (startedInGraph(context) ? "graph" : undefined);
  const caller = context.state.identity?.mode === "serve" ? studioCaller(context) : null;
  const userId = Object.hasOwn(request, "userId") && typeof request.userId === "string" && request.userId !== "" ? request.userId : undefined;
  const asked = { ...(userId === undefined ? {} : { userId }), ...(sentMetadata(request.metadata) ? { hasMetadata: true as const } : {}) };
  // A schedule's own start, held in this process by the firing that sends it (not read from a header anyone could send).
  const key = context.req.headers["idempotency-key"];
  const schedule = typeof key === "string" ? heldSchedules.get(context.state.devStore)?.get(key) : undefined;
  if (schedule !== undefined) return { kind: "schedule", schedule, ...asked };
  // A message the serve's channel client forwarded (the key survives only there): the channel user, not the client, started it.
  const sender = studioTrustedChannelRun(context) && request.metadata !== undefined ? ownField(request.metadata, "channelStartedBy") : undefined;
  const senderChannel = sender !== null && typeof sender === "object" && !Array.isArray(sender) ? ownField(sender, "channel") : undefined;
  const senderUserId = sender !== null && typeof sender === "object" && !Array.isArray(sender) ? ownField(sender, "userId") : undefined;
  if (typeof senderChannel === "string" && typeof senderUserId === "string") {
    return { kind: "api", name: textStart(senderUserId, 64), channel: senderChannel.slice(0, 16) };
  }
  // A deployment token, the platform's service or a delegated key is a client of the API, whatever page sent it.
  if (caller !== null && caller.kind !== "user") return { kind: "api", name: caller.name, ...(via === undefined ? {} : { via }), ...asked };
  const name = caller === null ? undefined : storedUserName(caller);
  if (via !== undefined) return { kind: "person", ...(name === undefined ? {} : { name }), via };
  return { kind: "api", ...(name === undefined ? {} : { name }), ...asked };
}

/** A user caller as the stamp keeps it: the principal id, never the display name the front verified for this request. */
function storedUserName(caller: StudioCaller): string | undefined {
  if (caller.unnamed === true) return caller.name;
  return caller.id === undefined || caller.id === "" ? undefined : caller.id;
}

/**
 * The stamp a run's view shows, from its stored policy. A schedule's stamp keeps what the schedule was when the run started;
 * whether it has been deleted since is read at each read, from this store's crons (a run store URL keeps its crons elsewhere: unsaid there).
 */
export function shownRunStarter(state: StudioServerState, policy: StudioStoredRunPolicy | undefined): StudioRunStarter | undefined {
  const starter = policy?.startedBy;
  const schedule = starter?.schedule;
  if (starter === undefined || schedule === undefined || schedule.deleted === true || state.devStore.runStoreExternal) return starter;
  const kept = state.devStore.sqlite.prepare("SELECT 1 AS kept FROM studio_crons WHERE id = ?").get(schedule.id) !== undefined;
  return kept ? starter : { ...starter, schedule: { ...schedule, deleted: true } };
}

const heldSchedules = new WeakMap<object, Map<string, StudioRunStarterSchedule>>();

/**
 * Holds what a schedule's start stamps its run with, while the request that starts it (the firing's, on Studio's own port)
 * is in flight: keyed by that request's Idempotency-Key, in this process and for this store only. Returns the release, which
 * the firing calls once Studio has answered. `store` is the dev store both the cron loop and Studio's routes use.
 */
export function holdStudioScheduleStart(store: object, idempotencyKey: string, schedule: StudioRunStarterSchedule): () => void {
  let held = heldSchedules.get(store);
  if (held === undefined) { held = new Map(); heldSchedules.set(store, held); }
  const map = held;
  map.set(idempotencyKey, schedule);
  return () => { if (map.get(idempotencyKey) === schedule) map.delete(idempotencyKey); };
}

/** A page of listed runs with each one's stamp: read for the page only, after the filters and the paging. */
export async function withRunStarters(state: StudioServerState, runs: readonly StudioRunListItem[]): Promise<StudioRunListItem[]> {
  const remote = state.devStore.runStoreExternal ? state.devStore.records.policies : undefined;
  return await Promise.all(runs.map(async (run) => {
    const startedBy = shownRunStarter(state, remote === undefined ? state.devStore.policies.get(run.id) : await remote.get(run.id));
    return startedBy === undefined ? run : { ...run, startedBy };
  }));
}

/**
 * The listed runs a schedule started (its firings and its Run nows), by their stamps: in this store's SQLite file with one
 * query, and on a run store URL by each listed run's policy there.
 */
export async function startedBySchedule(state: StudioServerState, runs: readonly StudioRunListItem[], cronId: string): Promise<StudioRunListItem[]> {
  if (!state.devStore.runStoreExternal) {
    const ids = new Set(state.devStore.sqlite.prepare("SELECT run_id FROM studio_run_policies WHERE json_extract(policy_json, '$.startedBy.schedule.id') = ?")
      .all(cronId).map((row) => String(row.run_id)));
    return runs.filter((run) => ids.has(run.id));
  }
  const policies = state.devStore.records.policies;
  const kept = await Promise.all(runs.map(async (run) => (policies === undefined ? state.devStore.policies.get(run.id) : await policies.get(run.id))?.startedBy?.schedule?.id === cronId));
  return runs.filter((_run, index) => kept[index]);
}
import { textStart } from "../whole-text.js";
