import { createHash } from "node:crypto";
import type { ContentPart, JsonObject } from "@omega/core";
import type { StudioRunView } from "@omega/studio-protocol";
import type { StudioClient } from "@omega/studio-protocol/client";
import type { ChannelInbox, ChannelInboxItem } from "./channel-inbox.js";

const fault = () => new Error("Channel run recovery failed");

/** Display-only verified channel user recorded on trusted channel-started runs. */
export interface ChannelStartedBy {
  readonly channel: "Teams" | "Telegram";
  readonly userId: string;
}

/** Reconcile an uncertain POST against durable run metadata, not Studio's expiring idempotency cache. */
export async function recoverChannelRun(client: StudioClient, inbox: ChannelInbox, item: ChannelInboxItem, options: {
  readonly threadId: string; readonly entryId: string; /** Plain text, or inline content parts when the message carried attachments. */
  readonly input: string | ContentPart[]; readonly idempotencyKey: string;
  /** Stable sender identity from the verified inbound channel event. */
  readonly startedBy?: ChannelStartedBy;
}) {
  const current = inbox.get(item), { threadId, entryId } = options;
  if (!current || current.state !== "admitted" || (current.threadId !== undefined && current.threadId !== threadId)) throw fault();
  if (current.runId !== undefined) return { id: current.runId, entryId, threadId };
  // Pre-upgrade admissions cannot be matched reliably: even identical input may belong to another event.
  if (current.runAttempted === undefined) { inbox.deadLetter(current); throw fault(); }
  const stamp = createHash("sha256").update(JSON.stringify([current.channel, current.installation, current.eventId])).digest("hex");
  let run: StudioRunView | undefined;
  if (current.runAttempted) {
    run = await findAdmittedRun(client, { threadId, entryId, stamp });
    if (run === undefined) { inbox.deadLetter(current); throw fault(); }
  }
  if (run === undefined) {
    // An empty part list is never posted: it is what a channel passes for a message whose attachments were not read.
    if (Array.isArray(options.input) && options.input.length === 0) throw fault();
    // Commit intent and thread binding before POST, including when the request never reaches Studio.
    inbox.recordRunAttempt(current, threadId);
    const startedBy = options.startedBy;
    const metadata: JsonObject = startedBy !== undefined && startedBy.userId !== ""
      ? { channelInboxAdmission: stamp, channelStartedBy: { channel: startedBy.channel, userId: startedBy.userId } }
      : { channelInboxAdmission: stamp };
    run = await client.runOnThread(threadId, { entry: entryId, input: options.input, metadata },
      { background: true, idempotencyKey: options.idempotencyKey });
  }
  if (!run.id || run.entryId !== entryId || run.threadId !== threadId) throw fault();
  inbox.recordRun(current, run.id, threadId);
  return run;
}

/**
 * The one run of `threadId` that an earlier attempt started for this admission `stamp`, or undefined when there is not
 * exactly one. Any failed or malformed lookup throws: inability to reconcile is never permission to start another run.
 */
export async function findAdmittedRun(client: StudioClient, options: { readonly threadId: string; readonly entryId: string; readonly stamp: string }) {
  const { threadId, entryId, stamp } = options;
  const matches: StudioRunView[] = [];
  // Lists have no metadata. Read each candidate, preserving the channel's bound authorization on every call.
  const listed = await client.threadRuns(threadId);
  if (!Array.isArray(listed.runs)) throw fault();
  for (const candidate of listed.runs) {
    if (!candidate.id || candidate.entryId !== entryId || candidate.threadId !== threadId) throw fault();
    const existing = await client.getRun(candidate.id);
    if (existing.id !== candidate.id || existing.entryId !== entryId || existing.threadId !== threadId) throw fault();
    // Reruns name policy.rerunOf; forks, replays and copies have lineage. Their stamp was inherited.
    if (existing.metadata?.channelInboxAdmission === stamp && existing.lineage === undefined &&
      (existing.policy?.rerunOf ?? null) === null) matches.push(existing);
  }
  // Metadata is not an authoritative identity: index-only views can omit it, retention or rollback can remove the
  // run together with its idempotency row, and copied runs can carry it. Adopt only an unambiguous match; an
  // attempted admission without one is never created again (operator reconciliation via the dead-letter state).
  return matches.length === 1 ? matches[0] : undefined;
}
